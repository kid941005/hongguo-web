import { pipeline } from "node:stream/promises";
import { fail } from "./errors.mjs";
import { probeMp4Head } from "./mp4.mjs";
import { withTimeout } from "./util.mjs";
import { createLogThrottle } from "./log-throttle.mjs";
import { normalizeCodec, isVvcCodec, isBrowserDirectCodec } from "./episode-cache.mjs";

const CHUNK = 1024 * 1024;
// 同一集同一档位的取址去重计数（只统计，供 /api/metrics 观察效果）。
const DEDUPE = { lookups: 0, shared: 0 };
// 允许的清晰度参数：auto=最高可用档，compat=官网 360P 明文兜底，其余按档位名精确匹配。
// 导出给 http/transcode 复用：转码路径（?tc=1）也必须走同一份白名单，
// 否则它成了绕过档位校验的后门（review S2）。
export const QUALITIES = new Set(["auto", "1080p", "720p", "540p", "480p", "360p", "compat"]);

// 解析 Range 头；非法或不满足返回 null（调用方回 416）。
export function byteRange(value, total) {
  if (!value) return [0, total - 1];
  const m = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
  const end = m[1] ? (m[2] ? Math.min(Number(m[2]), total - 1) : total - 1) : total - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && start < total
    ? [start, end]
    : null;
}

// 内置红果分集流：服务端分块解密后按 Range 吐出，浏览器只连本站。
export function createStreamHandler({ provider, limit = 6, cache = null, log = console.log }) {
  let active = 0;
  // 首块结构异常通常是整批节点/签名一起失效，按 epId 节流后每个剧集每 30s 只留一行。
  const warnLog = createLogThrottle({ intervalMs: 30000, logger: (line) => log(line) });
  // 取址结果（含首块解密所需的 key/prepared）按 epId+档位复用：一集被多人同时点开时，
  // 只有第一个请求去打上游取址，其余共享同一个 Promise / 同一条上游流，不再各自触发一次风控。
  const inflight = new Map();

  function streamFor(epId, wanted, fresh) {
    const key = epId + "|" + wanted + (fresh ? "|fresh" : "");
    const running = inflight.get(key);
    if (running) {
      DEDUPE.shared += 1;
      return running;
    }
    DEDUPE.lookups += 1;
    const task = withTimeout(
      provider.stream(epId, fresh ? { quality: wanted, fresh: true } : { quality: wanted }),
      30000,
      "视频流初始化超时"
    ).finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
    });
    inflight.set(key, task);
    return task;
  }

  // 取流 + 解析 Range + 读首块。fresh=true 时绕过 provider 的取址缓存（换节点用）。
  async function resolveOnce(epId, wanted, rangeHeader, fresh, ac) {
    const stream = await streamFor(epId, wanted, fresh);
    const range = byteRange(rangeHeader, stream.total);
    if (!range) return { stream, range: null, first: null };
    const [start, end] = range;
    const first = await withTimeout(
      stream.chunk(start, Math.min(start + CHUNK - 1, end), { signal: ac.signal }),
      20000,
      "视频分块读取超时",
      "TIMEOUT",
      { signal: ac.signal, onTimeout: () => ac.abort() }
    );
    return { stream, range, first };
  }

  // 明确指定档位时先查该档编码：H.266/VVC 任何浏览器都解不了，直接 415 比给一段黑屏流更诚实。
  // 只查缓存过的档位信息，查不到就放行（不为了拒绝一个请求去打上游）。
  async function codecOfTier(epId, key) {
    if (typeof provider.quality !== "function") return "";
    try {
      const info = await provider.quality(epId);
      const tier = ((info && info.tiers) || []).find((item) => item.key === key);
      return tier ? String(tier.codec || "") : "";
    } catch {
      return "";
    }
  }

  // F02：缓存命中前的策略校验。缓存实体记录了真实 actual 档位与 codec：
  // - auto：默认只接受可浏览器直放的非 VVC 编码（allowVvc 显式放开）；不匹配则忽略缓存走上游。
  // - compat：必须是 compat 实体，且默认只接受可直放的非 VVC 编码；回落的高清实体不能被当成 compat。
  // - 显式档：actual 必须等于 wanted；非 allowVvc 命中 VVC 实体按既有语义 415（CODEC_UNSUPPORTED），
  //   其它编码/档位不符则忽略缓存回上游重新取流，绝不把 VVC 或错档内容以 video/mp4 直出。
  // 返回 "ok" | "ignore" | "unsupported"。
  function cachedVerdict(cached, wanted, allowVvc) {
    if (!cached || !(cached.total > 0)) return "ignore";
    const actual = String(cached.quality ?? cached.actual ?? "").trim().toLowerCase();
    const codec = normalizeCodec(cached.codec);
    if (wanted === "compat") {
      if (actual !== "compat") return "ignore";
      if (!allowVvc && !isBrowserDirectCodec(codec)) return "ignore";
      return "ok";
    }
    if (wanted === "auto") {
      if (!allowVvc && !isBrowserDirectCodec(codec)) return "ignore";
      return "ok";
    }
    if (actual !== wanted) return "ignore";
    if (!allowVvc) {
      if (isVvcCodec(codec)) return "unsupported";
      if (!isBrowserDirectCodec(codec)) return "ignore";
    }
    return "ok";
  }

  const serveStream = async function (req, res, epId, quality, allowVvc = false) {
    const wanted = String(quality || "auto").toLowerCase();
    if (!QUALITIES.has(wanted)) throw fail("BAD_INPUT", "清晰度参数无效");
    if (!["GET", "HEAD"].includes(req.method)) throw fail("BAD_METHOD", "只支持 GET / HEAD");
    if (!/^(?:[1-9]\d{0,29}|v1_[A-Za-z0-9_-]{20,40})$/.test(epId)) throw fail("BAD_INPUT", "剧集 id 无效");

    // HEAD 只回元数据：不去解析播放地址（要打上游取址接口）、不占用播放槽位。
    // 旧实现 HEAD 也会跑一遍 provider.stream，等于探活就触发一次上游风控。
    if (req.method === "HEAD") {
      res.writeHead(200, {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        "cache-control": "no-store",
      });
      return res.end();
    }
    // auto/compat 由服务端选档，不会挑 VVC；显式点档位时才需要这层拦截。
    if (!allowVvc && wanted !== "auto" && wanted !== "compat") {
      const codec = await codecOfTier(epId, wanted);
      if (codec === "vvc") {
        throw fail(
          "CODEC_UNSUPPORTED",
          "该清晰度是 H.266/VVC 编码，浏览器无法解码；需要直取请加 vvc=1"
        );
      }
    }
    if (active >= limit) throw fail("BUSY", "同时播放数已达上限（" + limit + "），请稍后重试");

    active++;
    // 客户端断开/超时时中止当前分块的上游请求与响应体；withTimeout 负责把取消立刻映射成 AbortError。
    const ac = new AbortController();
    const onClientClose = () => { if (!res.writableEnded) ac.abort(); };
    res.once("close", onClientClose);
    try {
      // 解密缓存命中：文件已经是完整 MP4，直接按 Range 从磁盘吐，不再逐块解密/打上游。
      if (cache) {
        const cached = await cache.open(epId, wanted, { allowVvc: allowVvc === true }).catch(() => null);
        const verdict = cachedVerdict(cached, wanted, allowVvc === true);
        if (verdict === "unsupported") {
          throw fail(
            "CODEC_UNSUPPORTED",
            "该清晰度是 H.266/VVC 编码，浏览器无法解码；需要直取请加 vvc=1"
          );
        }
        if (verdict === "ok" && cached && cached.total > 0) {
          const range = byteRange(req.headers.range, cached.total);
          if (!range) {
            res.writeHead(416, { "content-range": "bytes */" + cached.total });
            return res.end();
          }
          const [start, end] = range;
          const headers = {
            "content-type": "video/mp4",
            "accept-ranges": "bytes",
            "content-length": end - start + 1,
            "cache-control": "no-store",
            "x-stream-quality": String(cached.quality || wanted),
            "x-stream-codec": String(cached.codec || ""),
            "x-episode-cache": "hit",
          };
          if (req.headers.range) headers["content-range"] = "bytes " + start + "-" + end + "/" + cached.total;
          res.writeHead(req.headers.range ? 206 : 200, headers);
          try {
            await pipeline(cached.createReadStream(start, end), res);
          } catch {
            if (!res.destroyed) res.destroy();
          }
          return;
        }
      }

      let attempt = await resolveOnce(epId, wanted, req.headers.range, false, ac);
      if (!attempt.range) {
        res.writeHead(416, { "content-range": "bytes */" + attempt.stream.total });
        return res.end();
      }
      // 防御：auto/compat 的上游结果若意外是 VVC，绝不能以 video/mp4 直出给浏览器（缓存路径之外再兜一层）。
      if (!allowVvc && (wanted === "auto" || wanted === "compat") && isVvcCodec(attempt.stream && attempt.stream.codec)) {
        throw fail(
          "CODEC_UNSUPPORTED",
          "该清晰度是 H.266/VVC 编码，浏览器无法解码；需要直取请加 vvc=1"
        );
      }

      // 首块结构校验：只在从头取时做（Range 落在文件中间时首块本来就不是盒子头）。
      // 不合法说明取到的节点/模型已失效，清缓存重取一次，仍不对才报错。
      let headRetried = false;
      if (attempt.range[0] === 0 && attempt.first && attempt.first.length >= 8) {
        const probe = probeMp4Head(attempt.first);
        if (!probe.ok) {
          warnLog("stream_head_invalid|" + epId + "|" + wanted, {
            event: "stream_head_invalid",
            epId,
            quality: wanted,
            box: probe.box,
            size: probe.size,
            bytes: probe.bytes,
            reason: probe.reason,
          });
          headRetried = true;
          if (typeof provider.invalidate === "function") provider.invalidate(epId);
          attempt = await resolveOnce(epId, wanted, req.headers.range, true, ac);
          if (!attempt.range) {
            res.writeHead(416, { "content-range": "bytes */" + attempt.stream.total });
            return res.end();
          }
          const again = attempt.first && attempt.first.length >= 8 ? probeMp4Head(attempt.first) : { ok: true };
          if (!again.ok) {
            throw fail(
              "UPSTREAM_EMPTY",
              "红果播放源返回异常数据（首块不是 MP4），已重新取址一次仍失败，请稍后重试或切换数据源"
            );
          }
        }
      }

      const { stream, range, first } = attempt;
      const [start, end] = range;
      const headers = {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        "content-length": end - start + 1,
        "cache-control": "no-store",
        // 实际选中的档位与编码：前端/测试可据此判断是否发生了降级（如 1080p → 360P）。
        "x-stream-quality": String(stream.quality || wanted),
        "x-stream-codec": String(stream.codec || ""),
      };
      if (headRetried) headers["x-stream-head-retry"] = "1";
      if (req.headers.range) headers["content-range"] = "bytes " + start + "-" + end + "/" + stream.total;

      // 首块已经取到并校验过，这里才写头：解密失败时还能回错误码，而不是发出半截响应
      res.writeHead(req.headers.range ? 206 : 200, headers);

      for (let offset = start; offset <= end && !res.destroyed; offset += CHUNK) {
        const chunk = offset === start
          ? first
          : await withTimeout(
              stream.chunk(offset, Math.min(offset + CHUNK - 1, end), { signal: ac.signal }),
              20000,
              "视频分块读取超时",
              "TIMEOUT",
              { signal: ac.signal, onTimeout: () => ac.abort() }
            );
        if (res.destroyed) break;
        if (!res.write(chunk)) {
          // 只连不读的客户端永远不会 drain：等太久就主动断开，否则并发槽位被永久占住（review S8）。
          const drained = await new Promise((resolve) => {
            let timer = null;
            const finish = (ok) => {
              if (timer) clearTimeout(timer);
              res.off("drain", onDrain);
              res.off("close", onClose);
              resolve(ok);
            };
            const onDrain = () => finish(true);
            const onClose = () => finish(false);
            timer = setTimeout(() => {
              finish(false);
              res.destroy();
            }, 30000);
            if (timer.unref) timer.unref();
            res.once("drain", onDrain);
            res.once("close", onClose);
          });
          if (!drained) break;
        }
      }
      res.end();
    } finally {
      res.off("close", onClientClose);
      active--;
    }
  };

  // 供 /api/metrics 观察去重效果：shared 越多说明并发同集请求被合并得越多。
  serveStream.dedupe = () => ({ ...DEDUPE });
  // 活跃内置流数量：OTA 安全闸门据此判断能否自动重启（不暴露给前端）。
  serveStream.active = () => active;
  return serveStream;
}
