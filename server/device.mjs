import fs from "node:fs";
import path from "node:path";

// 设备身份（B3）：红果播放模型接口把「匿名注册的设备」当成风控维度。
// 同一个 device_id 被判定异常后，签名重算多少次都只会拿到 200 空正文；
// 换一份新注册的身份往往立刻恢复。所以身份要能持久、能校验、能按需轮换，
// 但轮换必须节流——每集失败都换一次身份等于主动喂风控。
//
// 边界：
// - 运维用 HONGGUO_DEVICE_ID（可选 HONGGUO_INSTALL_ID）钉死身份时不轮换，只在日志里拒绝一次；
// - 同一份身份 60 秒内最多换一次，超出直接返回 throttled，由调用方继续报错；
// - 身份只从「文件 / 注册 / 轮换」三条路来，任何来源都要过 10~20 位纯数字校验。

export const DEVICE_ID_RE = /^\d{10,20}$/;
export const ROTATE_INTERVAL_MS = 60 * 1000;

// 校验并归一化一个设备标识；不合法返回空串（调用方据此判断「没有可用身份」）。
export function validDeviceId(value) {
  const text = String(value == null ? "" : value).trim();
  return DEVICE_ID_RE.test(text) ? text : "";
}

// 日志里不落完整设备号：前后各留 4 位足够定位是哪一份身份。
export function maskDeviceId(value) {
  const text = String(value || "");
  return text.length <= 8 ? text : text.slice(0, 4) + "..." + text.slice(-4);
}

export function createDeviceStore(options = {}) {
  const file = options.file ? String(options.file) : "";
  const backupFile = file ? file + ".bak" : "";
  const disk = options.fileOps || fs;
  const register = options.register;
  const logger = typeof options.logger === "function" ? options.logger : (line) => console.log(line);
  if (typeof register !== "function") throw new Error("createDeviceStore 需要 register");
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : 6 * 60 * 60 * 1000;
  const rotateIntervalMs =
    Number(options.rotateIntervalMs) >= 0 ? Number(options.rotateIntervalMs) : ROTATE_INTERVAL_MS;

  const pinnedId = validDeviceId(options.envId);
  const pinnedIid = validDeviceId(options.envIid);
  if (String(options.envId || "").trim() && !pinnedId) {
    logger(
      JSON.stringify({ event: "device_env_invalid", message: "HONGGUO_DEVICE_ID 必须是 10~20 位纯数字，已忽略" })
    );
  }

  const stats = {
    source: pinnedId ? "env" : "none",
    registers: 0,
    rotates: 0,
    throttled: 0,
    rejected: 0,
    invalidFile: 0,
    lastRotateAt: 0,
    lastError: "",
  };

  let current = null;
  let currentAt = 0;
  let pending = null;
  let badFileLogged = false;
  let recoveredLogged = false;
  let rotating = false;
  let lastRotateAt = 0;
  let lastRotatedFrom = "";
  let envPartialWarned = false;

  function adopt(identity, source) {
    current = {
      device_id: identity.device_id,
      iid: identity.iid,
      time: Number(identity.time) || Date.now(),
      source,
    };
    currentAt = current.time;
    stats.source = source;
    return current;
  }

  function readStored(target, required) {
    try {
      const raw = JSON.parse(disk.readFileSync(target, "utf8"));
      const device_id = validDeviceId(raw && raw.device_id);
      const iid = validDeviceId(raw && raw.iid);
      if (!device_id || !iid) {
        if (required) {
          stats.invalidFile += 1;
          if (!badFileLogged) {
            badFileLogged = true;
            logger(JSON.stringify({ event: "device_file_invalid", file: target, message: "device_id / iid 不是 10~20 位纯数字" }));
          }
        }
        return { status: "invalid" };
      }
      return { status: "ok", value: { device_id, iid, time: Number(raw.time) || 0 } };
    } catch (error) {
      if (error && error.code === "ENOENT") return { status: "missing" };
      if (required) {
        stats.invalidFile += 1;
        if (!badFileLogged) {
          badFileLogged = true;
          logger(JSON.stringify({ event: "device_file_unreadable", file: target, message: String((error && error.message) || error) }));
        }
      }
      return { status: "invalid" };
    }
  }

  // 档案文件是「长期身份」，读出来就认，不按时间过期。
  // 主文件损坏/半写时回退上一次原子替换留下的备份；两份都存在却都无效时绝不当成
  // “首次运行”重新注册，否则一次坏盘就会悄悄轮换掉用户的风控身份。
  function readFile() {
    if (!file) return null;
    const primary = readStored(file, true);
    if (primary.status === "ok") return primary.value;
    const backup = readStored(backupFile, false);
    if (backup.status === "ok") {
      if (!recoveredLogged) {
        recoveredLogged = true;
        logger(JSON.stringify({ event: "device_file_recovered", file, message: "主身份文件无效，已回退上次备份" }));
      }
      return backup.value;
    }
    if (primary.status === "missing" && backup.status === "missing") return null;
    const error = new Error("设备身份文件损坏且没有可用备份；请修复或移走该文件后重启");
    error.code = "DEVICE_IDENTITY_CORRUPT";
    throw error;
  }

  // 写临时文件 → fsync → 原子替换；替换前把当前有效身份原子保存为 .bak。
  // 任一步失败都不覆盖旧主文件；返回 false 由 refresh 决定是否继续使用内存身份。
  function writeAtomic(target, text) {
    const temp = target + "." + process.pid + "." + Date.now() + "." + Math.random().toString(36).slice(2) + ".tmp";
    let fd = null;
    let renamed = false;
    try {
      fd = disk.openSync(temp, "wx", 0o600);
      disk.writeFileSync(fd, text, "utf8");
      disk.fsyncSync(fd);
      disk.closeSync(fd);
      fd = null;
      disk.renameSync(temp, target);
      renamed = true;
      try {
        const dirFd = disk.openSync(path.dirname(target), "r");
        try { disk.fsyncSync(dirFd); } finally { disk.closeSync(dirFd); }
      } catch {} // 个别文件系统/平台不支持目录 fsync，主文件已原子替换。
      return true;
    } catch (error) {
      if (fd !== null) { try { disk.closeSync(fd); } catch {} }
      if (!renamed) { try { disk.unlinkSync(temp); } catch {} }
      throw error;
    }
  }

  function persist(identity) {
    if (!file) return true;
    try {
      disk.mkdirSync(path.dirname(file), { recursive: true });
      const previous = disk.existsSync(file) ? readStored(file, false) : { status: "missing" };
      if (previous.status === "ok") {
        try { writeAtomic(backupFile, JSON.stringify(previous.value, null, 2)); }
        catch (error) {
          logger(JSON.stringify({ event: "device_backup_failed", message: String((error && error.message) || error) }));
        }
      }
      writeAtomic(file, JSON.stringify(identity, null, 2));
      return true;
    } catch (error) {
      stats.lastPersistError = String((error && error.message) || error);
      logger(JSON.stringify({ event: "device_persist_failed", message: stats.lastPersistError }));
      return false;
    }
  }

  // 只注册、不改状态：调用方决定这份身份是「新建」还是「轮换」。
  async function registerOnce() {
    const registered = await register();
    const device_id = validDeviceId(registered && registered.device_id);
    const iid = validDeviceId(registered && registered.iid);
    if (!device_id || !iid) throw new Error("设备注册返回了非法身份");
    stats.registers += 1;
    return { device_id, iid };
  }

  async function refresh(reason) {
    if (pending) return pending;
    pending = (async () => {
      const pair = await registerOnce();
      const identity = { ...pair, time: Date.now() };
      const saved = persist(identity);
      if (reason === "rotate" && file && !saved) {
        const error = new Error("新设备身份未能持久化，已保留旧身份");
        error.code = "DEVICE_PERSIST_FAILED";
        throw error;
      }
      return adopt(identity, reason === "rotate" ? "rotated" : "generated");
    })().finally(() => {
      pending = null;
    });
    return pending;
  }

  // 取当前身份：env 钉死 > 内存新鲜 > 文件 > 现注册。
  async function get(options = {}) {
    if (pinnedId) {
      if (pinnedIid) {
        return adopt({ device_id: pinnedId, iid: pinnedIid, time: Date.now() }, "env");
      }
      const stored = readFile();
      if (stored && stored.device_id === pinnedId) {
        const adopted = adopt(stored, "env");
        currentAt = Date.now();
        return adopted;
      }
      if (!envPartialWarned) {
        envPartialWarned = true;
        logger(
          JSON.stringify({
            event: "device_env_partial",
            message: "只钉了 HONGGUO_DEVICE_ID、没有 HONGGUO_INSTALL_ID：install id 由注册补一次",
          })
        );
      }
      // 只钉了 device_id：补到的 iid 必须落盘缓存，否则每次 get() 都重新注册（设备 churn 会抬高风险）。
      const pair = await registerOnce();
      const adopted = adopt({ device_id: pinnedId, iid: pair.iid, time: Date.now() }, "env");
      persist(adopted);
      return adopted;
    }
    const maxAge = Number(options.maxAgeMs) > 0 ? Number(options.maxAgeMs) : ttlMs;
    if (current && Date.now() - currentAt < maxAge) return current;
    const stored = readFile();
    if (stored) {
      const adopted = adopt(stored, "file");
      currentAt = Date.now();
      return adopted;
    }
    return refresh("missing");
  }

  // 换一份身份。返回 { rotated, reason }，调用方按结果决定错误文案。
  async function rotate(reason) {
    const why = String(reason || "risk");
    if (pinnedId) {
      stats.rejected += 1;
      logger(JSON.stringify({ event: "device_rotate_refused", reason: why, message: "env 钉死身份，不轮换" }));
      return { rotated: false, reason: "env" };
    }
    if (rotating) return { rotated: false, reason: "busy" };
    const now = Date.now();
    const elapsed = now - lastRotateAt;
    if (lastRotateAt && elapsed < rotateIntervalMs) {
      stats.throttled += 1;
      return { rotated: false, reason: "throttled", retryAfter: Math.ceil((rotateIntervalMs - elapsed) / 1000) };
    }
    const from = current ? current.device_id : "";
    rotating = true;
    try {
      // 时间戳只在注册、落盘、接管全部成功后提交；失败可以立即重试。
      const identity = await refresh("rotate");
      const at = Date.now();
      lastRotateAt = at;
      lastRotatedFrom = from;
      stats.lastRotateAt = at;
      stats.rotates += 1;
      logger(
        JSON.stringify({
          event: "device_rotated",
          reason: why,
          from: maskDeviceId(from),
          to: maskDeviceId(identity.device_id),
        })
      );
      return { rotated: true, reason: why, from, identity };
    } catch (error) {
      stats.lastError = String((error && error.message) || error).slice(0, 300);
      logger(JSON.stringify({ event: "device_rotate_failed", reason: why, message: stats.lastError }));
      return { rotated: false, reason: "error", error };
    } finally {
      rotating = false;
    }
  }

  return {
    get,
    refresh,
    rotate,
    valid: (value) => validDeviceId(value),
    stats() {
      return {
        ...stats,
        source: pinnedId ? "env" : current ? current.source : "none",
        device: maskDeviceId(pinnedId || (current ? current.device_id : "")),
        lastRotatedFrom: maskDeviceId(lastRotatedFrom),
        pinned: Boolean(pinnedId),
      };
    },
  };
}
