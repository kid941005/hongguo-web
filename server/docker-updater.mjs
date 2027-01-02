// Docker 镜像自动更新器（由 compose 的独立 docker-updater 服务运行）。
//
// 为什么独立成服务：能得到 /var/run/docker.sock 的进程等同于宿主机 root。主应用处理公网请求、
// 用户源与媒体解码，不应持有 socket。更新器只通过 Unix socket 调用 Docker Engine API，
// 不挂载数据卷、不监听端口、不访问外网；它以只读根文件系统运行，只负责把主容器升级到最新镜像。
//
// 更新流程：拉取镜像 → 比较镜像 ID → 用同一份容器配置创建新容器 → 停止旧容器 → 切换容器名 →
// 启动新容器 → 等待 Docker 健康检查通过 → 删除旧容器。新容器未通过健康确认时自动恢复旧容器。
// 主容器更新成功后，如更新器自身镜像也落后，会用一份一次性 helper 容器替换自己；旧版本更新器
// 也能调用新镜像里的同一入口，因此后续修复自动更新器本身时不需要再手工重建更新器。
import http from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const API_PREFIX = "/v1.41";
const DEFAULT_SOCKET = "/var/run/docker.sock";
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;

function asInt(value, fallback, min, max) {
  const raw = String(value == null ? "" : value).trim();
  if (!/^-?\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function readDockerUpdaterConfig(env = process.env) {
  const socketPath = String(env.DOCKER_SOCKET || DEFAULT_SOCKET).trim() || DEFAULT_SOCKET;
  if (!path.posix.isAbsolute(socketPath)) throw new Error("DOCKER_SOCKET 必须是绝对路径");
  const image = String(env.DOCKER_UPDATE_IMAGE || "ghcr.io/kid941005/hongguo-web:latest").trim();
  const container = String(env.DOCKER_UPDATE_CONTAINER || "hongguo-web").trim();
  const updaterContainer = String(env.DOCKER_UPDATER_CONTAINER || "hongguo-web-updater").trim();
  if (!container) throw new Error("DOCKER_UPDATE_CONTAINER 不能为空");
  splitImageRef(image);
  return {
    socketPath,
    image,
    container,
    updaterContainer,
    disabled: String(env.DOCKER_UPDATE_DISABLED || "0").trim() === "1",
    intervalMinutes: asInt(env.DOCKER_UPDATE_CHECK_INTERVAL_MINUTES, 30, 1, 7 * 24 * 60),
    startDelaySeconds: asInt(env.DOCKER_UPDATE_START_DELAY_SECONDS, 30, 0, 3600),
    healthTimeoutSeconds: asInt(env.DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS, 180, 5, 1800),
    noHealthGraceSeconds: asInt(env.DOCKER_UPDATE_NO_HEALTH_GRACE_SECONDS, 3, 1, 60),
    stopTimeoutSeconds: asInt(env.DOCKER_UPDATE_STOP_TIMEOUT_SECONDS, 15, 1, 120),
    requestTimeoutMs: asInt(env.DOCKER_UPDATE_REQUEST_TIMEOUT_MS, 15000, 1000, 300000),
    pollMs: asInt(env.DOCKER_UPDATE_POLL_MS, 1500, 10, 60000),
  };
}

/** 把 `registry/repo:tag` 拆为 Engine API 的 fromImage / tag；拒绝 digest 和空值。 */
export function splitImageRef(image) {
  const ref = String(image || "").trim();
  if (!ref || /\s/.test(ref)) throw new Error("镜像引用为空或包含空白");
  if (ref.includes("@")) throw new Error("DOCKER_UPDATE_IMAGE 必须是带标签的镜像引用（例如 :latest），不支持 digest 固定值");
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  if (colon > slash) {
    const name = ref.slice(0, colon);
    const tag = ref.slice(colon + 1);
    if (!name || !tag) throw new Error("镜像引用缺少仓库名或标签");
    return { name, tag };
  }
  return { name: ref, tag: "latest" };
}

function cloneJson(value) { return JSON.parse(JSON.stringify(value)); }
function stripLeadingSlash(value) { return String(value || "").replace(/^\/+/, ""); }

function sameJson(a, b) { return JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b); }
function normalizedField(field, value) {
  if (["Cmd", "Entrypoint", "Shell"].includes(field)) return Array.isArray(value) ? value : [];
  if (["User", "WorkingDir", "StopSignal"].includes(field)) return String(value == null ? "" : value);
  return value == null ? null : value;
}
function parseEnv(entries) {
  const map = new Map();
  for (const raw of (Array.isArray(entries) ? entries : [])) {
    const text = String(raw); const eq = text.indexOf("="); const key = eq >= 0 ? text.slice(0, eq) : text;
    map.set(key, { raw: text, value: eq >= 0 ? text.slice(eq + 1) : null });
  }
  return map;
}
function mergeEnv(containerEnv, oldDefaults, newDefaults) {
  const oldByKey = parseEnv(oldDefaults); const merged = new Map();
  for (const entry of (Array.isArray(newDefaults) ? newDefaults : [])) {
    const parsed = parseEnv([entry]); for (const [key, info] of parsed) merged.set(key, info.raw);
  }
  // Docker inspect 的容器 Env 是「镜像默认值 + 创建时覆盖值」的合并结果。旧镜像默认值不能当作用户配置抄走：
  // 必须丢弃旧默认并采用新镜像默认（APP_VERSION、PATH 等）。只有与旧镜像默认不同的值才是用户覆盖。
  for (const raw of (Array.isArray(containerEnv) ? containerEnv : [])) {
    const text = String(raw); const eq = text.indexOf("="); const key = eq >= 0 ? text.slice(0, eq) : text; const value = eq >= 0 ? text.slice(eq + 1) : null;
    const oldInfo = oldByKey.get(key);
    if (oldInfo && oldInfo.raw === text) continue;
    if (oldInfo && oldInfo.value === value) continue;
    merged.set(key, text);
  }
  return Array.from(merged.values());
}
function mergeLabels(containerLabels, oldDefaults, newDefaults) {
  const oldMap = oldDefaults && typeof oldDefaults === "object" ? oldDefaults : {};
  const merged = Object.assign({}, newDefaults && typeof newDefaults === "object" ? newDefaults : {});
  for (const [key, value] of Object.entries(containerLabels && typeof containerLabels === "object" ? containerLabels : {})) {
    if (Object.prototype.hasOwnProperty.call(oldMap, key) && String(oldMap[key]) === String(value)) continue;
    merged[key] = value;
  }
  return merged;
}
function mergeKeySets(containerSet, oldDefaults, newDefaults) {
  const oldMap = oldDefaults && typeof oldDefaults === "object" ? oldDefaults : {};
  const merged = Object.assign({}, newDefaults && typeof newDefaults === "object" ? newDefaults : {});
  for (const key of Object.keys(containerSet && typeof containerSet === "object" ? containerSet : {})) {
    if (!Object.prototype.hasOwnProperty.call(oldMap, key)) merged[key] = cloneJson(containerSet[key]);
  }
  return merged;
}

/**
 * 从旧容器 inspect 结果生成重建规格。保留挂载、端口、网络别名、设备、重启策略等以及用户显式覆盖的配置。
 * 传入 options.oldImageConfig / options.newImageConfig 时，与旧镜像默认值相同的容器字段改为继承新镜像默认值，
 * 避免把旧镜像的 APP_VERSION、健康检查、Cmd 等固化进新容器；与旧默认不同的用户覆盖原样保留。
 */
export function buildRecreateSpec(inspect, imageId, options = {}) {
  if (!inspect || typeof inspect !== "object" || !inspect.Config || !inspect.HostConfig) throw new Error("旧容器 inspect 结果不完整");
  if (!IMAGE_ID.test(String(imageId || ""))) throw new Error("目标镜像 ID 非 sha256 摘要");
  const config = cloneJson(inspect.Config);
  const hostConfig = cloneJson(inspect.HostConfig);
  const oldImage = options.oldImageConfig && typeof options.oldImageConfig === "object" ? options.oldImageConfig : null;
  const newImage = options.newImageConfig && typeof options.newImageConfig === "object" ? options.newImageConfig : null;
  config.Image = imageId;
  if (config.Hostname && inspect.Id && String(config.Hostname) === String(inspect.Id).slice(0, 12)) delete config.Hostname;
  if (oldImage && newImage) {
    config.Env = mergeEnv(config.Env, oldImage.Env, newImage.Env);
    if (config.Labels || oldImage.Labels || newImage.Labels) config.Labels = mergeLabels(config.Labels, oldImage.Labels, newImage.Labels);
    if (config.ExposedPorts || oldImage.ExposedPorts || newImage.ExposedPorts) config.ExposedPorts = mergeKeySets(config.ExposedPorts, oldImage.ExposedPorts, newImage.ExposedPorts);
    if (config.Volumes || oldImage.Volumes || newImage.Volumes) config.Volumes = mergeKeySets(config.Volumes, oldImage.Volumes, newImage.Volumes);
    for (const field of ["Cmd", "Entrypoint", "User", "WorkingDir", "StopSignal", "StopTimeout", "Healthcheck", "Shell"]) {
      if (sameJson(normalizedField(field, config[field]), normalizedField(field, oldImage[field]))) delete config[field];
    }
  }
  // 自更新时旧更新器可能继承了主应用的 HTTP 健康检查；更新器不监听端口，重建后必须明确禁用，
  // 否则 Docker 会把新更新器判为 unhealthy，waitHealthy 随即回滚，导致永远无法升级自身。
  if (options.disableHealthcheck) config.Healthcheck = { Test: ["NONE"] };
  const name = stripLeadingSlash(inspect.Name);
  if (!name) throw new Error("旧容器缺少名称");
  const spec = { name, config, hostConfig };
  const mode = String(hostConfig.NetworkMode || "");
  const networks = inspect.NetworkSettings && inspect.NetworkSettings.Networks;
  if (networks && typeof networks === "object" && !/^(?:host|none|container:)/.test(mode)) {
    const endpoints = {};
    for (const [networkName, endpoint] of Object.entries(networks)) {
      if (!endpoint || typeof endpoint !== "object") continue;
      const next = {};
      if (Array.isArray(endpoint.Aliases)) next.Aliases = endpoint.Aliases.slice();
      if (endpoint.IPAMConfig && typeof endpoint.IPAMConfig === "object" && Object.keys(endpoint.IPAMConfig).length) next.IPAMConfig = cloneJson(endpoint.IPAMConfig);
      if (Array.isArray(endpoint.Links)) next.Links = endpoint.Links.slice();
      if (endpoint.DriverOpts && typeof endpoint.DriverOpts === "object" && Object.keys(endpoint.DriverOpts).length) next.DriverOpts = cloneJson(endpoint.DriverOpts);
      if (endpoint.MacAddress) next.MacAddress = endpoint.MacAddress;
      if (endpoint.GwPriority !== undefined) next.GwPriority = endpoint.GwPriority;
      endpoints[networkName] = next;
    }
    if (Object.keys(endpoints).length) spec.networkingConfig = { EndpointsConfig: endpoints };
  }
  // 卷必须以旧容器实际挂载的 Name 写回新规格。镜像 VOLUME 生成的匿名卷、`-v /app/data` 和
  // Compose 的 long syntax {type: volume, target: /app/data} 都可能没有显式 source；直接复制旧
  // HostConfig 会让 Docker 新建一个空匿名卷，旧数据看似丢失。以下只处理实际为 volume 的 Mounts，
  // host bind / tmpfs / named pipe 等保持原配置。
  const normalizeMountTarget = (value) => value === undefined || value === null || value === "" ? "" : path.posix.normalize(String(value));
  const hostBinds = Array.isArray(hostConfig.Binds) ? hostConfig.Binds : [];
  const explicitMounts = Array.isArray(hostConfig.Mounts) ? hostConfig.Mounts : [];
  for (const mount of Array.isArray(inspect.Mounts) ? inspect.Mounts : []) {
    if (!mount || mount.Type !== "volume" || !mount.Destination) continue;
    const destination = normalizeMountTarget(mount.Destination);
    // 缺少 Name 时没有任何可靠源可以恢复；在创建新容器前拒绝，保持旧容器原样。
    if (!mount.Name) throw new Error("旧容器卷挂载缺少名称，无法安全保留：" + String(mount.Destination).slice(0, 200));
    let restored = false;
    for (let i = 0; i < hostBinds.length; i += 1) {
      const raw = String(hostBinds[i]);
      const parts = raw.split(":");
      // 纯目标短语法 `/app/data`（可带 :ro）split 后没有任何冒号分隔的 source，目标就是第 0 段。
      // host bind `/host/path:/app/data` 或省略 source 的 `:/app/data:ro`、命名卷则有至少两段。
      let targetIndex = raw.startsWith("/") && !raw.includes(":/") ? 0 : -1;
      if (targetIndex < 0) for (let j = parts.length - 1; j >= 1; j -= 1) if (parts[j].startsWith("/")) { targetIndex = j; break; }
      if (targetIndex < 0 || normalizeMountTarget(parts[targetIndex]) !== destination) continue;
      // Binds 的 source 若已是宿主机路径，则是 bind（真实 inspect 不会同时标成 volume）；不把 host path 改写为卷。
      const source = parts.slice(0, targetIndex).join(":");
      if (/^(?:[\\/]|[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/])/.test(source)) continue;
      // 空 source（`/app/data` 或 `:/app/data:ro`）与匿名卷短 ID 都统一改为旧卷真实名称，保留其余选项。
      hostBinds[i] = [mount.Name, ...parts.slice(targetIndex)].join(":");
      restored = true;
    }
    for (const entry of explicitMounts) {
      if (!entry || typeof entry !== "object" || (entry.Type && entry.Type !== "volume")) continue;
      const target = normalizeMountTarget(entry.Target || entry.Destination);
      if (target !== destination) continue;
      entry.Source = mount.Name;
      restored = true;
    }
    if (!restored) {
      hostConfig.Mounts = Array.isArray(hostConfig.Mounts) ? hostConfig.Mounts : [];
      hostConfig.Mounts.push({ Type: "volume", Source: mount.Name, Target: mount.Destination, ReadOnly: mount.RW === false });
    }
  }
  return spec;
}

/** 是否配置了固定 IP（Compose ipv4_address/ipv6_address 或 --ip）。 */
export function hasStaticNetworkAddress(inspect) {
  const networks = inspect && inspect.NetworkSettings && inspect.NetworkSettings.Networks;
  if (!networks || typeof networks !== "object") return false;
  return Object.values(networks).some((endpoint) => {
    const config = endpoint && endpoint.IPAMConfig;
    if (!config || typeof config !== "object") return false;
    return Object.values(config).some((value) => (typeof value === "string" && value.trim() !== "") || (Array.isArray(value) && value.length > 0));
  });
}

export class DockerEngine {
  constructor(options = {}) {
    this.socketPath = options.socketPath || DEFAULT_SOCKET;
    this.timeoutMs = options.timeoutMs || 15000;
  }

  /** 通过 Docker Unix socket 发一个 HTTP 请求，返回状态码与正文；不访问任何 TCP 地址。 */
  request(method, apiPath, options = {}) {
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : this.timeoutMs;
    const body = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body));
    const headers = { Host: "docker", Accept: "application/json", ...(options.headers || {}) };
    if (body) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = String(body.length); }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
      let req;
      try {
        req = http.request({ socketPath: this.socketPath, path: API_PREFIX + apiPath, method, headers, agent: false }, (res) => {
          const chunks = []; let size = 0; let timer = null;
          const fail = (error) => { finish(reject, error); res.destroy(); };
          const arm = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => fail(new Error("Docker Engine API 响应超时")), timeoutMs); if (timer.unref) timer.unref(); };
          arm();
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > 16 * 1024 * 1024) { fail(new Error("Docker Engine API 响应过大")); return; }
            chunks.push(chunk); arm();
          });
          res.on("end", () => { if (timer) clearTimeout(timer); finish(resolve, { status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }); });
          res.on("error", (error) => { if (timer) clearTimeout(timer); finish(reject, error); });
          res.on("aborted", () => { if (timer) clearTimeout(timer); finish(reject, new Error("Docker Engine API 响应被中断")); });
        });
      } catch (error) { finish(reject, error); return; }
      req.setTimeout(timeoutMs, () => req.destroy(new Error("Docker Engine API 请求超时")));
      req.on("error", (error) => finish(reject, new Error("无法连接 Docker Engine（" + this.socketPath + "）：" + String(error && error.message || error))));
      req.end(body || undefined);
    });
  }

  async call(method, apiPath, options = {}) {
    const expected = options.expected || [200];
    const response = await this.request(method, apiPath, options);
    if (!expected.includes(response.status)) {
      let detail = String(response.text || "").replace(/\s+/g, " ").slice(0, 500);
      try { const parsed = JSON.parse(response.text); if (parsed && parsed.message) detail = String(parsed.message).slice(0, 500); } catch {}
      const error = new Error("Docker Engine API " + method + " " + apiPath.split("?")[0] + " 返回 HTTP " + response.status + (detail ? "：" + detail : ""));
      error.status = response.status; throw error;
    }
    return response;
  }

  async inspectContainer(name) {
    const response = await this.request("GET", "/containers/" + encodeURIComponent(name) + "/json");
    if (response.status === 404) return null;
    if (response.status !== 200) await this.call("GET", "/containers/" + encodeURIComponent(name) + "/json");
    try { return JSON.parse(response.text); } catch { throw new Error("解析容器 inspect 响应失败"); }
  }

  async inspectImage(image) {
    const response = await this.call("GET", "/images/" + encodeURIComponent(image) + "/json");
    try { return JSON.parse(response.text); } catch { throw new Error("解析镜像 inspect 响应失败"); }
  }

  async pullImage(image) {
    const ref = splitImageRef(image);
    const query = new URLSearchParams({ fromImage: ref.name, tag: ref.tag }).toString();
    // 公开镜像由 Docker daemon 匿名取 token；不读取、不记录任何本机登录凭据。
    const response = await this.call("POST", "/images/create?" + query, { timeoutMs: 180000 });
    for (const line of String(response.text || "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      const message = item && (item.error || (item.errorDetail && item.errorDetail.message));
      if (message) throw new Error("拉取镜像失败：" + String(message).slice(0, 500));
    }
    const info = await this.call("GET", "/images/" + encodeURIComponent(image) + "/json");
    let parsed; try { parsed = JSON.parse(info.text); } catch { throw new Error("解析镜像 inspect 响应失败"); }
    if (!parsed || !IMAGE_ID.test(String(parsed.Id || ""))) throw new Error("拉取后未取得有效镜像 ID");
    return { image, imageId: parsed.Id, repoDigests: Array.isArray(parsed.RepoDigests) ? parsed.RepoDigests : [] };
  }

  async createContainer(name, spec, options = {}) {
    const body = { Image: spec.config.Image, ...spec.config, HostConfig: spec.hostConfig };
    if (spec.networkingConfig) body.NetworkingConfig = spec.networkingConfig;
    if (options.entrypoint) body.Entrypoint = options.entrypoint;
    if (options.cmd) body.Cmd = options.cmd;
    if (options.user) body.User = options.user;
    if (options.hostConfig) body.HostConfig = { ...body.HostConfig, ...options.hostConfig };
    const r = await this.call("POST", "/containers/create?name=" + encodeURIComponent(name), { body, expected: [201] });
    const parsed = JSON.parse(r.text || "{}"); if (!parsed.Id) throw new Error("Docker 未返回新容器 ID"); return parsed.Id;
  }

  async renameContainer(id, name) { await this.call("POST", "/containers/" + encodeURIComponent(id) + "/rename?name=" + encodeURIComponent(name), { expected: [204] }); }
  async startContainer(id) { await this.call("POST", "/containers/" + encodeURIComponent(id) + "/start", { expected: [204, 304] }); }
  async stopContainer(id, seconds) { await this.call("POST", "/containers/" + encodeURIComponent(id) + "/stop?t=" + encodeURIComponent(String(seconds)), { expected: [204, 304], timeoutMs: (Number(seconds) + 15) * 1000 }); }
  async removeContainer(id) { await this.call("DELETE", "/containers/" + encodeURIComponent(id) + "?force=1&v=0", { expected: [204, 404] }); }
}

function defaultSleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** 等待 Docker 健康检查通过；无 healthcheck 时要求持续 running 一个短观察窗。 */
export async function waitHealthy(engine, id, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 180000;
  const pollMs = Number(options.pollMs) > 0 ? Number(options.pollMs) : 1000;
  const noHealthGraceMs = Number(options.noHealthGraceMs) > 0 ? Number(options.noHealthGraceMs) : 3000;
  const sleep = options.sleep || defaultSleep;
  const now = options.now || Date.now;
  const started = now(); let healthySince = 0;
  for (;;) {
    let inspect;
    try { inspect = await engine.inspectContainer(id); } catch (error) { inspect = null; if (now() - started >= timeoutMs) return { ok: false, reason: String(error.message || error) }; }
    if (inspect && inspect.State) {
      const state = inspect.State;
      if (!state.Running) {
        if (["exited", "dead", "created"].includes(state.Status) || state.Restarting) return { ok: false, reason: "容器状态为 " + String(state.Status || "not-running") };
      } else {
        const health = state.Health && state.Health.Status;
        if (health === "healthy") return { ok: true, status: state.Status, health };
        if (health === "unhealthy") return { ok: false, reason: "Docker 健康检查为 unhealthy" };
        if (!state.Health) { if (!healthySince) healthySince = now(); if (now() - healthySince >= noHealthGraceMs) return { ok: true, status: state.Status, health: "none" }; }
      }
    }
    if (now() - started >= timeoutMs) return { ok: false, reason: "等待健康确认超时（" + Math.round(timeoutMs / 1000) + " 秒）" };
    await sleep(Math.min(pollMs, Math.max(1, timeoutMs - (now() - started))));
  }
}

function errorText(error) { return String(error && error.message || error); }

/**
 * 将主容器替换到 imageId；成功删除旧容器，失败尽力把旧容器恢复原名并重新启动。
 * 新容器先以临时名创建，创建失败不会触碰旧容器；切换容器名时保持数据卷、端口和网络配置。
 */
export async function recreateContainer(engine, options = {}) {
  const name = options.name;
  const imageId = options.imageId;
  const log = options.log || (() => {});
  const sleep = options.sleep || defaultSleep;
  const now = options.now || Date.now;
  const stopRequested = () => typeof options.shouldStop === "function" && Boolean(options.shouldStop());
  const stoppedBeforeSwitch = (id) => ({ changed: false, stopped: true, id, imageId });
  const original = await engine.inspectContainer(name);
  if (!original) throw new Error("找不到待更新容器：" + name);
  if (original.Image === imageId) return { changed: false, id: original.Id, imageId };
  const originalId = original.Id;
  const originalName = stripLeadingSlash(original.Name) || name;
  const suffix = now().toString(36) + "-" + randomBytes(3).toString("hex");
  const temporaryName = originalName + "-next-" + suffix;
  const backupName = originalName + "-previous-" + suffix;
  const defaults = { disableHealthcheck: Boolean(options.disableHealthcheck) };
  if (typeof engine.inspectImage === "function") {
    // 先读两代镜像配置（纯读，不触碰运行中的旧容器），据此区分继承默认值与用户覆盖值。
    const oldImage = await engine.inspectImage(original.Image);
    const newImage = await engine.inspectImage(imageId);
    if (!oldImage || !oldImage.Config || typeof oldImage.Config !== "object" || !newImage || !newImage.Config || typeof newImage.Config !== "object") throw new Error("无法读取旧镜像或新镜像的默认配置");
    defaults.oldImageConfig = oldImage.Config; defaults.newImageConfig = newImage.Config;
  }
  const spec = buildRecreateSpec(original, imageId, defaults);
  let newId = null; let oldStopped = false; let oldRenamed = false;
  // 创建临时容器前最后检查一次；SIGTERM 已到达就不再触碰运行中的旧容器。
  if (stopRequested()) { log("stop_before_switch", { container: originalName, stage: "before_create" }); return stoppedBeforeSwitch(originalId); }
  try {
    newId = await engine.createContainer(temporaryName, spec);
    if (stopRequested()) {
      // 仅有一个尚未启动的临时容器；清理它，旧容器完全未动。清理失败也不能进入切换事务或触发对旧容器的回滚。
      try { await engine.removeContainer(newId); }
      catch (error) { log("temp_container_remove_failed", { id: String(newId).slice(0, 12), message: errorText(error).slice(0, 300) }); }
      log("stop_before_switch", { container: originalName, stage: "after_create" });
      return stoppedBeforeSwitch(originalId);
    }
    log("replace_start", { container: originalName, fromImage: original.Image, toImage: imageId, newId: String(newId).slice(0, 12) });
    oldStopped = true;
    // 在发出 stop 前标记：若 daemon 已停容器但响应丢失/超时，也不能误以为旧容器没被触碰。
    await engine.stopContainer(originalId, options.stopTimeoutSeconds || 15);
    await engine.renameContainer(originalId, backupName);
    oldRenamed = true;
    await engine.renameContainer(newId, originalName);
    await engine.startContainer(newId);
    const verdict = await waitHealthy(engine, newId, { timeoutMs: options.healthTimeoutMs, pollMs: options.pollMs, noHealthGraceMs: options.noHealthGraceMs, sleep, now });
    if (!verdict.ok) throw new Error("新容器未通过健康确认：" + verdict.reason);
    try { await engine.removeContainer(originalId); }
    catch (error) { log("old_container_remove_failed", { id: String(originalId).slice(0, 12), message: errorText(error).slice(0, 300) }); }
    log("replace_ok", { container: originalName, fromImage: original.Image, toImage: imageId, newId: String(newId).slice(0, 12), health: verdict.health || "none" });
    return { changed: true, id: newId, previousId: originalId, primaryId: newId, imageId };
  } catch (error) {
    const primaryError = errorText(error);
    const warnings = [];
    log("replace_failed", { container: originalName, error: primaryError.slice(0, 500), rollingBack: Boolean(oldStopped || oldRenamed) });
    if (newId) {
      try { await engine.stopContainer(newId, Math.min(10, options.stopTimeoutSeconds || 15)); } catch (stopError) { warnings.push("停止新容器失败：" + errorText(stopError)); }
      try { await engine.removeContainer(newId); } catch (removeError) { warnings.push("移除新容器失败：" + errorText(removeError)); }
    }
    if (oldRenamed) { try { await engine.renameContainer(originalId, originalName); } catch (renameError) { warnings.push("恢复旧容器名称失败：" + errorText(renameError)); } }
    // 始终尽力确保旧容器处于启动状态：stop 请求可能已在 daemon 生效但响应丢失。
    // 旧容器仍在运行时 Docker 返回 304，引擎已将其视为成功，不会产生告警。
    try { await engine.startContainer(originalId); } catch (startError) { warnings.push("重新启动旧容器失败：" + errorText(startError)); }
    const detail = warnings.length ? primaryError + "；回滚告警：" + warnings.join("；") : primaryError;
    const failure = new Error("自动更新失败" + (warnings.length ? "（回滚不完整，请立即检查 Docker）" : (oldStopped || oldRenamed ? "，已恢复旧容器" : "，旧容器未切换")) + "：" + detail);
    failure.cause = error; failure.rollbackWarnings = warnings; throw failure;
  }
}

/** 拉取并更新主容器；不负责更新器自身。 */
export async function updateManagedContainer(engine, config, options = {}) {
  const log = options.log || (() => {});
  const pulled = await engine.pullImage(config.image);
  // pullImage 的 180 秒是各段空闲超时，完整拉取可能更久；收到 SIGTERM 后立刻放弃本轮，
  // 在 inspect/创建/停止之前退出，让 Docker 宽限期用于保持旧容器运行，而不是冒险切换。
  if (typeof options.shouldStop === "function" && options.shouldStop()) {
    log("stop_before_switch", { container: config.container, stage: "after_pull" });
    return { changed: false, stopped: true, container: config.container, imageId: pulled.imageId, version: pulled.imageId };
  }
  const current = await engine.inspectContainer(config.container);
  if (!current) throw new Error("找不到待更新容器：" + config.container);
  if (current.Image === pulled.imageId) { log("up_to_date", { container: config.container, image: config.image, imageId: pulled.imageId }); return { changed: false, imageId: pulled.imageId, version: pulled.imageId }; }
  if (hasStaticNetworkAddress(current)) {
    // 旧容器停止后 Docker 仍占用其静态 IP；直接新容器同 IP 必冲突。跳过自动替换，避免周期性停旧/失败/回滚。
    log("skip_static_ip", { container: config.container, fromImage: current.Image, toImage: pulled.imageId, message: "容器配置了固定 IP，已跳过自动替换以避免 IP 冲突；请按 README 手动处理" });
    return { changed: false, skipped: true, reason: "STATIC_NETWORK", container: config.container };
  }
  if (typeof options.shouldStop === "function" && options.shouldStop()) {
    log("stop_before_switch", { container: config.container, stage: "before_update" });
    return { changed: false, stopped: true, container: config.container, imageId: pulled.imageId, version: pulled.imageId };
  }
  log("update_available", { container: config.container, image: config.image, fromImage: current.Image, toImage: pulled.imageId });
  const result = await recreateContainer(engine, { name: config.container, imageId: pulled.imageId, healthTimeoutMs: config.healthTimeoutSeconds * 1000, noHealthGraceMs: config.noHealthGraceSeconds * 1000, stopTimeoutSeconds: config.stopTimeoutSeconds, pollMs: config.pollMs, log, sleep: options.sleep, now: options.now, shouldStop: options.shouldStop });
  return { ...result, imageId: pulled.imageId, version: pulled.imageId };
}

/**
 * 在独立一次性容器里替换更新器自身。用新镜像启动 helper，helper 完成替换后退出并被 Docker 自动删除。
 * 只挂载 socket，不挂应用数据卷，不暴露网络。
 */
export async function scheduleSelfReplace(engine, config, options = {}) {
  const log = options.log || (() => {});
  const self = await engine.inspectContainer(config.updaterContainer);
  if (!self) return { scheduled: false, reason: "未找到更新器自身容器，按其独立运行处理" };
  if (options.imageId && self.Image === options.imageId) return { scheduled: false, reason: "已是最新镜像" };
  const socketPath = config.socketPath;
  const mounts = Array.isArray(self.Mounts) ? self.Mounts : [];
  const socketMount = mounts.find((m) => m && m.Destination === socketPath && m.Type === "bind" && m.Source);
  if (!socketMount) return { scheduled: false, reason: "未找到更新器的 socket bind mount，跳过自更新" };
  if (!IMAGE_ID.test(String(options.imageId || ""))) throw new Error("自更新缺少有效镜像 ID");
  const suffix = (options.now ? options.now() : Date.now()).toString(36) + "-" + randomBytes(3).toString("hex");
  const helperName = "hongguo-web-updater-job-" + suffix;
  const helperSpec = {
    config: {
      Image: options.imageId,
      Entrypoint: ["node", "/app/server/docker-updater.mjs"],
      Cmd: ["replace", config.updaterContainer, options.imageId, socketPath],
      User: "0:0",
      AttachStdout: false, AttachStderr: false, Tty: false,
      Labels: { "hongguo.web/updater-job": "1" },
      Healthcheck: { Test: ["NONE"] },
    },
    hostConfig: {
      AutoRemove: true, NetworkMode: "none", ReadonlyRootfs: true,
      Binds: [socketMount.Source + ":" + socketPath],
      CapDrop: ["ALL"], CapAdd: ["DAC_OVERRIDE"],
      SecurityOpt: ["no-new-privileges:true"],
      Tmpfs: { "/tmp": "" },
    },
  };
  const id = await engine.createContainer(helperName, helperSpec);
  try { await engine.startContainer(id); }
  catch (error) { try { await engine.removeContainer(id); } catch {} throw error; }
  log("self_replace_scheduled", { container: config.updaterContainer, fromImage: self.Image, toImage: options.imageId, job: String(id).slice(0, 12) });
  return { scheduled: true, jobId: id };
}

export async function runUpdateOnce(engine, config, options = {}) {
  const log = options.log || ((line) => console.log(line));
  const result = await updateManagedContainer(engine, config, { ...options, log });
  let self = null;
  if (result && (result.skipped || result.stopped)) return { ...result, self };
  if (typeof options.shouldStop === "function" && options.shouldStop()) {
    // 主容器已处理完毕但进程正被停止：不再派生替换更新器自身的一次性 helper。
    return { ...result, self, stopped: true };
  }
  if (!config.disabled && config.updaterContainer) {
    try { self = await scheduleSelfReplace(engine, config, { ...options, log, imageId: result.imageId || result.version }); }
    catch (error) { log("self_replace_schedule_failed", { message: errorText(error).slice(0, 500) }); }
  }
  return { ...result, self };
}

export async function runDockerUpdater(options = {}) {
  const env = options.env || process.env;
  const config = options.config || readDockerUpdaterConfig(env);
  if (options.replaceTarget) {
    const args = options.replaceTarget;
    if (!IMAGE_ID.test(String(args.imageId || ""))) throw new Error("helper 缺少有效目标镜像 ID");
    if (args.socketPath) config.socketPath = args.socketPath;
    const engine = options.engine || new DockerEngine({ socketPath: config.socketPath, timeoutMs: config.requestTimeoutMs });
    await recreateContainer(engine, { name: args.name, imageId: args.imageId, disableHealthcheck: true, healthTimeoutMs: config.healthTimeoutSeconds * 1000, noHealthGraceMs: config.noHealthGraceSeconds * 1000, stopTimeoutSeconds: config.stopTimeoutSeconds, pollMs: config.pollMs, log: options.log });
    return;
  }
  if (config.disabled) {
    const logger = options.log || ((line) => console.log(line));
    try { logger(JSON.stringify({ event: "docker_updater_disabled", time: new Date().toISOString() })); } catch {}
    if (options.noSignals || options.engine) return;
    await new Promise((resolve) => {
      const stop = () => { process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop); resolve(); };
      process.once("SIGTERM", stop); process.once("SIGINT", stop);
    });
    return;
  }
  const engine = options.engine || new DockerEngine({ socketPath: config.socketPath, timeoutMs: config.requestTimeoutMs });
  const logger = options.log || ((line) => console.log(line));
  const log = (event, extra) => { try { logger(JSON.stringify({ event: "docker_updater_" + event, time: new Date().toISOString(), ...(extra || {}) })); } catch {} };
  const sleep = options.sleep || defaultSleep;
  let stopping = false; let wake = null;
  const stop = () => { stopping = true; if (wake) wake(); };
  if (!options.noSignals) { process.once("SIGTERM", stop); process.once("SIGINT", stop); }
  const wait = (ms) => new Promise((resolve) => {
    let done = false; let timer = null;
    const finish = () => { if (done) return; done = true; if (timer) clearTimeout(timer); if (wake === finish) wake = null; resolve(); };
    wake = finish; timer = setTimeout(finish, ms);
  });
  log("started", { container: config.container, image: config.image, intervalMinutes: config.intervalMinutes, startDelaySeconds: config.startDelaySeconds, socket: config.socketPath });
  await wait(config.startDelaySeconds * 1000);
  while (!stopping) {
    try {
      if (options.beforeTick) await options.beforeTick();
      const result = await runUpdateOnce(engine, config, { log: (event, extra) => log(event, extra), now: options.now, shouldStop: () => stopping });
      if (result.changed) log("updated", { container: config.container, image: result.imageId });
    } catch (error) { log("check_failed", { message: errorText(error).slice(0, 800) }); }
    if (stopping) break;
    await wait(config.intervalMinutes * 60 * 1000);
  }
  if (!options.noSignals) { process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop); }
}

// 真实入口：只有直接执行本文件才连接 Docker；测试 import 时不产生副作用。
const isDirect = (() => { try { return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isDirect) {
  const replaceMode = process.argv[2] === "replace";
  const target = replaceMode ? process.argv[3] : "";
  const imageId = replaceMode ? process.argv[4] : "";
  const socketPath = replaceMode ? process.argv[5] : "";
  runDockerUpdater({ replaceTarget: replaceMode ? { name: target, imageId, socketPath } : null }).catch((error) => {
    console.error(JSON.stringify({ event: "docker_updater_fatal", message: errorText(error).slice(0, 1000) }));
    process.exit(1);
  });
}
