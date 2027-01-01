// HGhubX v1 单源 JSON 包（schemaVersion / manifest / code）的解析与校验。
// 包本身不执行；执行在 hghubx-worker.mjs → hghubx-thread.mjs 的隔离运行时里完成。

export const HGHUBX_SCHEMA_VERSION = 1;
export const HGHUBX_MAX_PACKAGE_BYTES = 2 * 1024 * 1024;
export const HGHUBX_MAX_CODE_BYTES = 2 * 1024 * 1024;

const ID_RE = /^[\w.\-]{1,64}$/;
const VERSION_RE = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:[-+][0-9A-Za-z.-]{1,32})?$/;

function byteLength(text) {
  return Buffer.byteLength(String(text), "utf8");
}

// 供管理器快速判断：以 { 开头的文本按 JSON 源包尝试解析，否则走糖葫芦 JS 源。
export function looksLikeHgPackage(text) {
  return typeof text === "string" && text.trimStart().startsWith("{");
}

function normalizeOrigins(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const origin = item.trim().replace(/\/+$/, "");
    if (origin && !out.includes(origin)) out.push(origin);
  }
  return out;
}

export function parseHgPackage(source) {
  const problems = [];
  const text = typeof source === "string" ? source : String(source ?? "");
  if (!text.trim()) return { ok: false, problems: ["源包为空"] };
  if (byteLength(text) > HGHUBX_MAX_PACKAGE_BYTES) return { ok: false, problems: ["源包超过 2MB 上限"] };
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (error) {
    return { ok: false, problems: ["不是有效的 JSON：" + String((error && error.message) || error).slice(0, 120)] };
  }
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return { ok: false, problems: ["源包顶层必须是 JSON 对象"] };
  if (pkg.schemaVersion !== HGHUBX_SCHEMA_VERSION) {
    problems.push("schemaVersion 必须为 1（HGhubX v1 单源包）");
  }
  const manifest = pkg.manifest;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    problems.push("缺少 manifest 对象（不是有效的 HGhubX 单源包）");
    return { ok: false, problems };
  }
  const code = pkg.code;
  if (typeof code !== "string" || !code.trim()) problems.push("缺少内联 code 脚本");
  else if (byteLength(code) > HGHUBX_MAX_CODE_BYTES) problems.push("code 脚本超过 2MB 上限");
  const id = typeof manifest.id === "string" ? manifest.id.trim() : "";
  if (!id) problems.push('manifest.id 缺失');
  else if (!ID_RE.test(id)) problems.push("manifest.id 只能包含字母、数字、下划线、点、横线（1–64 位）");
  const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
  if (!name) problems.push("manifest.name 缺失");
  const version = typeof manifest.version === "string" ? manifest.version.trim() : String(manifest.version ?? "");
  if (!version) problems.push("manifest.version 缺失");
  else if (!VERSION_RE.test(version)) problems.push("manifest.version 不是 x.y.z 形式");
  const apiVersion = manifest.apiVersion === undefined ? "1" : String(manifest.apiVersion);
  if (apiVersion !== "1") problems.push("manifest.apiVersion 仅支持 1");
  const runtime = manifest.runtime;
  if (!runtime || typeof runtime !== "object") problems.push("manifest.runtime 缺失");
  else {
    if (runtime.kind !== undefined && runtime.kind !== "quickjs") problems.push("manifest.runtime.kind 仅支持 quickjs");
    if (runtime.entry !== undefined && runtime.entry !== "inline") problems.push("manifest.runtime.entry 仅支持 inline（单文件源包）");
  }
  // 真实包把能力表写在 manifest.cap；官方文档早期写作 capabilities，两者都接受。
  const capabilities = (manifest.capabilities && typeof manifest.capabilities === "object")
    ? manifest.capabilities
    : ((manifest.cap && typeof manifest.cap === "object") ? manifest.cap : null);
  const network = (manifest.network && typeof manifest.network === "object") ? manifest.network : {};
  const origins = normalizeOrigins(network.origins);
  const publishOrigins = normalizeOrigins(network.publishOrigins);
  const mediaOrigins = normalizeOrigins(network.mediaOrigins);
  if (origins.length === 0 && publishOrigins.length === 0) problems.push("manifest.network.origins 缺失（源包必须声明可访问的 HTTPS 来源）");
  const updateUrls = [];
  if (Array.isArray(pkg.updateUrls)) {
    for (const item of pkg.updateUrls) {
      if (typeof item === "string" && /^https:\/\//i.test(item.trim()) && !updateUrls.includes(item.trim())) updateUrls.push(item.trim());
    }
  }
  if (problems.length) return { ok: false, problems };
  const catalog = (manifest.catalog && typeof manifest.catalog === "object") ? manifest.catalog : {};
  const manifestInfo = {
    id,
    name,
    version,
    apiVersion,
    description: typeof manifest.description === "string" ? manifest.description : "",
    author: typeof manifest.author === "string" ? manifest.author : "",
    capabilities: capabilities || {},
    catalog: {
      channels: Array.isArray(catalog.channels) ? catalog.channels.filter((c) => c && typeof c === "object").map((c) => ({
        id: String(c.id ?? ""),
        label: String(c.label ?? c.name ?? c.id ?? ""),
        kind: c.kind === undefined ? "" : String(c.kind),
      })).filter((c) => c.id) : [],
      shortcuts: Array.isArray(catalog.shortcuts) ? catalog.shortcuts.filter((c) => c && typeof c === "object").map((c) => ({
        id: String(c.id ?? ""),
        label: String(c.label ?? c.name ?? c.id ?? ""),
      })).filter((c) => c.id) : [],
    },
    network: { origins, mediaOrigins, publishOrigins },
  };
  return {
    ok: true,
    problems: [],
    meta: {
      id,
      name,
      version,
      updateUrl: updateUrls[0] || "",
      type: "hghubx",
      manifest: manifestInfo,
    },
    manifest: manifestInfo,
    code,
    updateUrls,
  };
}

// 与 runtime.validateMeta 同形的校验入口；供管理器在安装/更新前统一调用。
export function validateHgMeta(source) {
  const parsed = parseHgPackage(source);
  if (!parsed.ok) return { meta: { id: "", name: "", version: "", updateUrl: "" }, problems: parsed.problems };
  return { meta: parsed.meta, problems: [] };
}
