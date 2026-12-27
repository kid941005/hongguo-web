// p8-hevc-play.mjs — #45 后端 HEVC 原片直连与转码回退专项回归（自包含，不依赖真实 ffmpeg/GPU/网络）。
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(process.env.HONGGUO_TEST_APP_ROOT || path.join(HERE, "..", ".."));
const { createCatalog } = await import(pathToFileURL(path.join(APP_ROOT, "server", "catalog.mjs")).href);

let checks = 0;
function eq(actual, expected, message) { checks += 1; assert.deepEqual(actual, expected, message); }
function ok(value, message) { checks += 1; assert.ok(value, message); }

const TIERS = [
  { key: "1080p", label: "1080P", height: 1080, codec: "hevc" },
  { key: "720p", label: "720P", height: 720, codec: "vvc" },
  { key: "540p", label: "540P", height: 540, codec: "vvc" },
];
const provider = {
  async quality() { return { tiers: TIERS }; },
};
const sources = {
  get(id) { return id === "hongguo" ? { id: "hongguo", type: "builtin" } : null; },
  runtime() { throw new Error("内置源不应调用外部 JS 运行时"); },
};
function makeCatalog(canTranscode) {
  let probes = 0;
  const catalog = createCatalog({
    provider,
    sources,
    transcodeProbe: async () => { probes += 1; return canTranscode; },
  });
  return { catalog, probes: () => probes };
}
function opt(result, key) {
  return result.quality.options.find((o) => o.key === key);
}

// 1) 客户端支持 HEVC：1080P 与 auto 直接走原片，VVC 低档仍走服务端 HLS。
{
  const { catalog, probes } = makeCatalog(true);
  const r = await catalog.play("hongguo", { id: "9001", hevc: true });
  eq(probes(), 1, "每次 play 等待一次转码能力探测");
  eq(r.type, "native");
  eq(r.url, "/api/stream/9001?q=auto", "支持 HEVC 时 auto 返回直连原片");
  eq(r.contentType, "video/mp4");
  eq(opt(r, "auto"), { key: "auto", label: "自动（最高）", height: 1080, codec: "hevc", transcode: false, hls: false, url: "/api/stream/9001?q=auto" });
  eq(opt(r, "1080p"), { key: "1080p", label: "1080P", height: 1080, codec: "hevc", transcode: false, hls: false, url: "/api/stream/9001?q=1080p" });
  eq(opt(r, "720p"), { key: "720p", label: "720P", height: 720, codec: "vvc", transcode: true, hls: true, url: "/api/tc/9001/720p/index.m3u8" });
  eq(opt(r, "compat").url, "/api/stream/9001?q=compat");
  ok(r.quality.note.includes("已识别本机支持 HEVC，1080P 为原片直连"), "说明原片直连");
  ok(!r.quality.note.includes("已由服务端转码成 H.264 的 HLS 分片流（多数浏览器"), "支持 HEVC 时不应声称 1080P 被转码");
}

// 2) 不支持 HEVC：保留旧行为，1080P 与 auto 仍交给服务端 H.264 HLS。
{
  const { catalog } = makeCatalog(true);
  const r = await catalog.play("hongguo", { id: "9002", hevc: false });
  eq(r.url, "/api/tc/9002/1080p/index.m3u8");
  eq(r.contentType, "application/vnd.apple.mpegurl");
  eq(opt(r, "auto"), { key: "auto", label: "自动（最高）", height: 1080, codec: "hevc", transcode: true, hls: true, url: "/api/tc/9002/1080p/index.m3u8" });
  eq(opt(r, "1080p").hls, true);
  eq(opt(r, "1080p").transcode, true);
  eq(opt(r, "720p").url, "/api/tc/9002/720p/index.m3u8");
  ok(r.quality.note.includes("已由服务端转码成 H.264 的 HLS 分片流"), "不支持 HEVC 时说明转码");
}

// 3) 旧客户端不传 hevc 字段：默认按不支持处理，行为不回退。
{
  const { catalog } = makeCatalog(true);
  const r = await catalog.play("hongguo", { id: "9003" });
  eq(r.url, "/api/tc/9003/1080p/index.m3u8");
  eq(opt(r, "1080p").transcode, true);
}

// 4) 关闭 HEVC 服务端转码只影响不支持的客户端；支持 HEVC 的客户端照常原片直连。
{
  const prev = process.env.HONGGUO_HEVC_TRANSCODE;
  process.env.HONGGUO_HEVC_TRANSCODE = "0";
  try {
    const { catalog } = makeCatalog(true);
    const supported = await catalog.play("hongguo", { id: "9004", hevc: true });
    eq(supported.url, "/api/stream/9004?q=auto");
    eq(opt(supported, "1080p").hls, false);
    eq(opt(supported, "720p").hls, true, "VVC 转码不受 HEVC 开关影响");
    const unsupported = await catalog.play("hongguo", { id: "9004", hevc: false });
    eq(unsupported.url, "/api/stream/9004?q=auto", "关闭 HEVC 转码后不支持的客户端也只能直连，不伪造 HLS");
    eq(opt(unsupported, "1080p").transcode, false);
  } finally {
    if (prev === undefined) delete process.env.HONGGUO_HEVC_TRANSCODE;
    else process.env.HONGGUO_HEVC_TRANSCODE = prev;
  }
}

// 5) 服务端没有 ffmpeg：VVC 档不列入菜单，HEVC 最高档仍可直连。
{
  const { catalog } = makeCatalog(false);
  const r = await catalog.play("hongguo", { id: "9005", hevc: false });
  eq(r.url, "/api/stream/9005?q=auto");
  eq(r.contentType, "video/mp4");
  eq(opt(r, "720p"), undefined, "无法转码时隐藏 VVC 档");
  eq(opt(r, "1080p").hls, false);
  eq(opt(r, "compat").url, "/api/stream/9005?q=compat");
}

console.log("PASS p8-hevc-play: " + checks + " assertions");
