#!/usr/bin/env node
// P2-12 专项回归：episode-cache 以「上游实际返回档位」作为缓存实体。
// F02 契约：显式档只命中同名实际档；aliases 只记录真实 actual（wanted 仅作来源记录，不参与命中）；
// auto/compat 只接受可浏览器直放的非 VVC 编码（显式 allowVvc 才放宽）；meta 必须带 policyVersion。
// 仅依赖 Node 内置模块与被测模块；可重复运行，失败退出非零。
//
// 基线对照：EPISODE_CACHE_MODULE=<baseline>/server/episode-cache.mjs node server/tests/p2-cache-tier.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const modulePath = process.env.EPISODE_CACHE_MODULE
  ? path.resolve(process.env.EPISODE_CACHE_MODULE)
  : path.resolve(HERE, "..", "episode-cache.mjs");
const { createEpisodeCache } = await import(pathToFileURL(modulePath).href);
const POLICY_VERSION = 2;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p2-cache-"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const made = new Map();
function dirFor(name) {
  if (!made.has(name)) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    made.set(name, dir);
  }
  return made.get(name);
}
function listDir(dir) {
  return fs.readdirSync(dir).sort();
}
function mp4(tag, total = 128) {
  const buf = Buffer.alloc(total);
  buf.writeUInt32BE(total, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write("isom", 8, "ascii");
  buf.fill(tag.charCodeAt(0), 16);
  return buf;
}
function makeProvider(handler) {
  const calls = [];
  return {
    calls,
    async stream(epId, options = {}) {
      const wanted = String(options.quality || "auto").toLowerCase();
      calls.push({ epId, wanted });
      const spec = await handler(epId, wanted);
      if (!spec) throw new Error("stub 未配置路由：" + epId + "/" + wanted);
      if (spec.delayMs) await sleep(spec.delayMs);
      if (spec.error) throw new Error(spec.error);
      const bytes = spec.bytes;
      return {
        total: bytes.length,
        quality: spec.quality,
        // 显式给出的空串保持为空（用于构造 codec 未知的实体）；未给出才用 stub 默认 h264。
        codec: spec.codec !== undefined ? spec.codec : "h264",
        channel: "stub",
        async chunk(start, end) {
          if (spec.chunkDelayMs) await sleep(spec.chunkDelayMs);
          return bytes.subarray(start, end + 1);
        },
      };
    },
  };
}
function makeCache(name, provider, extra = {}) {
  return createEpisodeCache({
    provider,
    dir: dirFor(name),
    maxFiles: 10,
    maxBytes: 16 * 1024 * 1024,
    maxFileBytes: 4 * 1024 * 1024,
    ttlMs: 60 * 60 * 1000,
    logger: () => {},
    ...extra,
  });
}
async function expectBytes(entry, bytes, label) {
  assert.ok(entry, label + "：应返回缓存条目");
  const got = await entry.chunk(0, bytes.length - 1);
  assert.equal(got.length, bytes.length, label + "：长度一致");
  assert.ok(got.equals(bytes), label + "：字节内容一致");
}
function readMeta(dir, base) {
  return JSON.parse(fs.readFileSync(path.join(dir, base + ".json"), "utf8"));
}

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

test("报告场景事实：连续两次 prewarm(1080p) 实际 720p 后的 fills/hits/目录/open", async () => {
  const dir = dirFor("report");
  const B720 = mp4("7");
  const provider = makeProvider(async () => ({ quality: "720p", bytes: B720, codec: "h265" }));
  const cache = makeCache("report", provider);
  await cache.prewarm("123456", "1080p");
  await sleep(20);
  await cache.prewarm("123456", "1080p");
  const opens = {
    "1080p": await cache.open("123456", "1080p"),
    "720p": await cache.open("123456", "720p"),
    auto: await cache.open("123456", "auto"),
  };
  const st = cache.stats();
  const files = listDir(dir);
  const fact = "fills=" + st.fills + " hits=" + st.hits + " calls=" + provider.calls.length
    + " files=[" + files.join(",") + "]"
    + " open1080=" + Boolean(opens["1080p"]) + " open720=" + Boolean(opens["720p"]) + " openAuto=" + Boolean(opens.auto);
  assert.equal(st.fills, 1, "fills 不应增长（" + fact + "）");
  assert.equal(st.hits, 3, "二次预热复用 1 + open(720p)/open(auto) 各 1 共 3 hits（" + fact + "）");
  assert.equal(st.misses, 3, "两次 prewarm(1080p) 均不命中 1080p + open(1080p) 共 3 misses（" + fact + "）");
  assert.equal(provider.calls.length, 2, "二次 prewarm(1080p) 不得复用 720p 冒充 1080p，需重新解析上游（" + fact + "）");
  assert.deepEqual(files, ["123456.720p.json", "123456.720p.mp4"], "目录只应有一份实际档实体（" + fact + "）");
  assert.equal(opens["1080p"], null, "open(1080p) 不得命中实际 720p 的实体（" + fact + "）");
  assert.equal(opens["720p"] && opens["720p"].quality, "720p", "open(720p) 应命中实际 720p（" + fact + "）");
  assert.equal(opens.auto && opens.auto.quality, "720p", "open(auto) 应命中实际 720p（" + fact + "）");
  const meta = readMeta(dir, "123456.720p");
  assert.equal(meta.wanted, "1080p", "meta.wanted 仅记录来源 wanted");
  assert.equal(meta.actual, "720p");
  assert.deepEqual(meta.aliases, ["720p"], "aliases 只反映真实 actual，不含 wanted 1080p/auto");
  assert.equal(meta.policyVersion, POLICY_VERSION, "meta 必须带当前 policyVersion");
});

test("回落档：wanted 1080p 实际 720p 只落一份有效文件，二次 prewarm/open 命中", async () => {
  const dir = dirFor("fallback");
  const B720 = mp4("7");
  const B540 = mp4("5");
  const BCompat = mp4("c");
  const provider = makeProvider(async (epId, wanted) => {
    if (wanted === "1080p" || wanted === "720p") return { quality: "720p", bytes: B720, codec: "h265" };
    if (wanted === "540p") return { quality: "540p", bytes: B540 };
    if (wanted === "compat") return { quality: "compat", bytes: BCompat, codec: "h264" };
    return { quality: "720p", bytes: B720 };
  });
  const cache = makeCache("fallback", provider);
  const first = await cache.prewarm("123456", "1080p", { reason: "p2" });
  assert.equal(first.quality, "720p", "返回实际档位");
  await expectBytes(first, B720, "首次落盘");
  const expected = ["123456.720p.json", "123456.720p.mp4"];
  assert.deepEqual(listDir(dir), expected, "目录只应有实际档位一份文件");
  const meta = readMeta(dir, "123456.720p");
  assert.equal(meta.wanted, "1080p", "meta 记录原始 wanted");
  assert.equal(meta.actual, "720p", "meta 记录实际 actual");
  assert.equal(meta.quality, "720p", "meta.quality 兼容字段为实际档位");
  assert.deepEqual(meta.aliases, ["720p"], "aliases 只记录真实 actual，1080p 回落不写成别名");
  assert.equal(meta.policyVersion, POLICY_VERSION, "meta 带当前 policyVersion");
  let st = cache.stats();
  assert.equal(st.fills, 1, "首次 fills=1");
  assert.equal(st.hits, 0, "首次无命中");
  assert.equal(provider.calls.length, 1, "首次只请求上游一次");

  await sleep(20);
  const second = await cache.prewarm("123456", "1080p");
  assert.equal(second && second.quality, "720p", "二次 prewarm 重新解析上游后复用实际档位条目");
  st = cache.stats();
  assert.equal(st.fills, 1, "二次 prewarm 不增加 fills");
  assert.equal(st.hits, 1, "二次 prewarm 复用实际 720p 实体计一次命中");
  assert.equal(provider.calls.length, 2, "1080p 无有效实体，二次 prewarm 需向上游重新确认实际档");
  assert.deepEqual(listDir(dir), expected, "二次预热后目录不变且无 wanted 废文件");

  assert.equal(await cache.open("123456", "1080p"), null, "open(1080p) 不得经 wanted 别名命中 720p 回落实体");
  for (const wanted of ["720p", "auto"]) {
    const entry = await cache.open("123456", wanted);
    assert.equal(entry && entry.quality, "720p", "open(" + wanted + ") 命中实际 720p");
    await expectBytes(entry, B720, "open(" + wanted + ")");
  }
  st = cache.stats();
  assert.equal(st.fills, 1, "open 命中不增加 fills");
  assert.equal(st.hits, 3, "二次预热 1 + open(720p)/open(auto) 2 命中");
  assert.equal(await cache.open("123456", "540p"), null, "不同显式档 540p 不串内容");
  assert.equal(await cache.open("123456", "compat"), null, "不同显式档 compat 不串内容");
  st = cache.stats();
  assert.equal(st.misses, 5, "两次 prewarm(1080p) + open(1080p) + open(540p) + open(compat) 共 5 misses");
  assert.equal(st.hits, 3, "未命中不增加 hits");
  assert.equal(st.fills, 1, "未命中不增加 fills");
  assert.equal(provider.calls.length, 2, "open 未命中不自行请求上游，仅两次 prewarm 各解析一次");
  assert.deepEqual(listDir(dir), expected, "全程目录只有一份实际档位文件");
});

test("兼容集：compat 独立存放，wanted 1080p 回落 compat 不写成别名、不串显式档", async () => {
  {
    const dir = dirFor("compat-direct");
    const BCompat = mp4("c");
    const provider = makeProvider(async () => ({ quality: "compat", bytes: BCompat, codec: "h264" }));
    const cache = makeCache("compat-direct", provider);
    const entry = await cache.prewarm("200", "compat");
    assert.equal(entry.quality, "compat");
    await expectBytes(entry, BCompat, "compat 落盘");
    const expected = ["200.compat.json", "200.compat.mp4"];
    assert.deepEqual(listDir(dir), expected, "compat 使用 id.compat 实体");
    const meta = readMeta(dir, "200.compat");
    assert.equal(meta.actual, "compat");
    assert.equal(meta.wanted, "compat");
    assert.deepEqual(meta.aliases, ["compat"], "aliases 只含真实 actual compat");
    assert.equal(meta.policyVersion, POLICY_VERSION);
    assert.equal((await cache.open("200", "compat") || {}).quality, "compat", "open(compat) 命中");
    assert.equal((await cache.open("200", "auto") || {}).quality, "compat", "open(auto) 命中兼容集");
    assert.equal(await cache.open("200", "1080p"), null, "compat 缓存不被显式 1080p 误用");
    assert.equal(await cache.open("200", "720p"), null, "compat 缓存不被显式 720p 误用");
    const again = await cache.prewarm("200", "compat");
    assert.equal(again.quality, "compat");
    const st = cache.stats();
    assert.equal(st.fills, 1, "compat 二次预热不重复落盘");
    assert.equal(st.hits, 3, "compat 二次预热 + open compat/auto");
    assert.equal(provider.calls.length, 1);
    assert.deepEqual(listDir(dir), expected);
  }
  {
    const dir = dirFor("compat-fallback");
    const BCompat = mp4("c");
    const B720 = mp4("7");
    const provider = makeProvider(async (epId, wanted) => {
      if (wanted === "1080p") return { quality: "compat", bytes: BCompat, codec: "h264" };
      if (wanted === "720p") return { quality: "720p", bytes: B720, codec: "h265" };
      return { quality: "compat", bytes: BCompat, codec: "h264" };
    });
    const cache = makeCache("compat-fallback", provider);
    const entry = await cache.prewarm("201", "1080p");
    assert.equal(entry.quality, "compat", "1080p 回落实际 compat");
    await expectBytes(entry, BCompat, "fallback compat 内容");
    assert.deepEqual(listDir(dir), ["201.compat.json", "201.compat.mp4"], "按实际 compat 落盘，无 1080p 废文件");
    const meta = readMeta(dir, "201.compat");
    assert.equal(meta.wanted, "1080p");
    assert.equal(meta.actual, "compat");
    assert.deepEqual(meta.aliases, ["compat"], "1080p 回落 compat 只记录真实 actual，不把 wanted 写成别名");
    assert.equal(meta.policyVersion, POLICY_VERSION);
    assert.equal(await cache.open("201", "1080p"), null, "open(1080p) 不得经别名命中 compat 回落实体");
    assert.equal((await cache.open("201", "compat") || {}).quality, "compat", "open(compat) 按实际档命中");
    assert.equal((await cache.open("201", "auto") || {}).quality, "compat", "open(auto) 命中 compat");
    assert.equal(await cache.open("201", "720p"), null, "open(720p) 不串用 compat 内容");
    const again = await cache.prewarm("201", "1080p");
    assert.equal(again.quality, "compat");
    assert.equal(cache.stats().fills, 1, "compat 回落二次预热不增长 fills（复用已有 compat 实体）");
    assert.equal(provider.calls.length, 2, "二次 prewarm(1080p) 重新解析上游后复用 compat 实体");
    await sleep(20);
    const real720 = await cache.prewarm("201", "720p");
    assert.equal(real720.quality, "720p");
    await expectBytes(real720, B720, "显式 720p 真正落 720p");
    assert.equal(cache.stats().fills, 2, "新增真实 720p 档才 fill");
    assert.deepEqual(listDir(dir), ["201.720p.json", "201.720p.mp4", "201.compat.json", "201.compat.mp4"], "compat 与 720p 各一份实际档文件");
    assert.equal(await cache.open("201", "1080p"), null, "真实 720p 落盘后 open(1080p) 仍不命中（不回落、不串档）");
    const hit720 = await cache.open("201", "720p");
    assert.equal(hit720.quality, "720p");
    await expectBytes(hit720, B720, "720p 命中真实 720p 内容");
    const hitAuto = await cache.open("201", "auto");
    assert.equal(hitAuto.quality, "720p", "open(auto) 优先具体实际档 720p 而非 compat");
    await expectBytes(hitAuto, B720, "open(auto) 返回真实 720p 内容");
    const hitCompat = await cache.open("201", "compat");
    assert.equal(hitCompat.quality, "compat");
    await expectBytes(hitCompat, BCompat, "open(compat) 仍命中 compat 内容");
  }
});

test("自动档与 actual=auto：auto 只按实际档存放；未知/空编码不被 auto 直放", async () => {
  const dir = dirFor("auto-720");
  const B720 = mp4("7");
  const B1080 = mp4("8");
  const BCompat = mp4("c");
  const provider = makeProvider(async (epId, wanted) => {
    if (wanted === "1080p") return { quality: "1080p", bytes: B1080, codec: "h265" };
    if (wanted === "720p") return { quality: "720p", bytes: B720, codec: "h265" };
    if (wanted === "compat") return { quality: "compat", bytes: BCompat, codec: "h264" };
    return { quality: "720p", bytes: B720, codec: "h265" };
  });
  const cache = makeCache("auto-720", provider);
  const first = await cache.prewarm("300", "auto");
  assert.equal(first.quality, "720p", "auto 取流实际 720p");
  await expectBytes(first, B720, "auto 落盘");
  assert.deepEqual(listDir(dir), ["300.720p.json", "300.720p.mp4"], "auto 预热按实际 720p 建实体");
  const meta = readMeta(dir, "300.720p");
  assert.equal(meta.wanted, "auto");
  assert.equal(meta.actual, "720p");
  assert.deepEqual(meta.aliases, ["720p"], "auto 预热只记录真实 actual 720p，不写 auto 别名");
  assert.equal(meta.policyVersion, POLICY_VERSION);
  assert.equal(cache.stats().fills, 1);
  assert.equal((await cache.open("300", "auto") || {}).quality, "720p", "open(auto) 命中");
  assert.equal((await cache.open("300", "720p") || {}).quality, "720p", "open(720p) 按实际档命中");
  assert.equal(await cache.open("300", "1080p"), null, "auto 实际 720p 的缓存不冒充 1080p");
  assert.equal(await cache.open("300", "compat"), null, "auto 实际 720p 的缓存不冒充 compat");
  await cache.prewarm("300", "auto");
  assert.equal(cache.stats().fills, 1, "auto 二次预热命中");
  assert.equal(provider.calls.length, 1, "auto 二次预热不再请求上游");
  await sleep(20);
  const real1080 = await cache.prewarm("300", "1080p");
  assert.equal(real1080.quality, "1080p");
  await expectBytes(real1080, B1080, "真实 1080p 落盘");
  assert.equal(cache.stats().fills, 2, "真实 1080p 与新实际档另落一份");
  assert.deepEqual(listDir(dir), ["300.1080p.json", "300.1080p.mp4", "300.720p.json", "300.720p.mp4"]);
  const e1080 = await cache.open("300", "1080p");
  assert.equal(e1080.quality, "1080p");
  await expectBytes(e1080, B1080, "open(1080p) 返回 1080p 内容而非 720p");
  const e720 = await cache.open("300", "720p");
  assert.equal(e720.quality, "720p");
  await expectBytes(e720, B720, "open(720p) 仍返回 720p 内容");
  const eAuto = await cache.open("300", "auto");
  assert.ok(eAuto && ["1080p", "720p"].includes(eAuto.quality), "open(auto) 命中某个有效实际档");
  await expectBytes(eAuto, eAuto.quality === "1080p" ? B1080 : B720, "open(auto) 内容与返回档位一致");
  await cache.prewarm("300", "1080p");
  await cache.prewarm("300", "720p");
  assert.equal(cache.stats().fills, 2, "多实际档并存时重复预热均命中");

  {
    const dir2 = dirFor("auto-actual");
    const BAuto = mp4("a");
    const B720 = mp4("7");
    const B540 = mp4("5");
    const provider2 = makeProvider(async (epId, wanted) => {
      if (wanted === "auto") return { quality: "auto", bytes: BAuto, codec: "" };
      if (wanted === "720p") return { quality: "720p", bytes: B720 };
      return { quality: undefined, bytes: B540 };
    });
    const cache2 = makeCache("auto-actual", provider2);
    const eAuto = await cache2.prewarm("301", "auto");
    assert.equal(eAuto.quality, "auto", "上游明确 actual=auto 时保留实际 auto");
    assert.deepEqual(listDir(dir2), ["301.auto.json", "301.auto.mp4"], "actual=auto 以 id.auto 为实体");
    const metaAuto = readMeta(dir2, "301.auto");
    assert.equal(metaAuto.wanted, "auto");
    assert.equal(metaAuto.actual, "auto");
    assert.equal(metaAuto.codec, "", "该实体 codec 为空");
    assert.equal(metaAuto.policyVersion, POLICY_VERSION);
    assert.deepEqual(metaAuto.aliases, ["auto"]);
    assert.equal(await cache2.open("301", "auto"), null, "codec 未知/空的 actual=auto 实体不得被 open(auto) 当可直放内容命中");
    assert.equal(await cache2.open("301", "720p"), null, "actual=auto 不被显式 720p 误用");
    assert.equal(await cache2.open("301", "1080p"), null, "actual=auto 不被显式 1080p 误用");
    await sleep(20);
    const noQuality = await cache2.prewarm("301", "540p");
    assert.equal(noQuality.quality, "540p", "上游未给 quality 时按 wanted 540p 记录实际档");
    assert.deepEqual(listDir(dir2), ["301.540p.json", "301.540p.mp4", "301.auto.json", "301.auto.mp4"]);
    const meta540 = readMeta(dir2, "301.540p");
    assert.equal(meta540.wanted, "540p");
    assert.equal(meta540.actual, "540p");
    assert.deepEqual(meta540.aliases, ["540p"]);
    assert.equal(meta540.policyVersion, POLICY_VERSION);
    assert.equal((await cache2.open("301", "540p") || {}).quality, "540p", "open(540p) 命中");
    const autoHit = await cache2.open("301", "auto");
    assert.equal(autoHit && autoHit.quality, "540p", "open(auto) 命中可直放 h264 的 540p，跳过未知编码的 auto 实体");
    await expectBytes(autoHit, B540, "open(auto) 返回 540p 内容");
    assert.equal(await cache2.open("301", "720p"), null, "显式 720p 仍不被未知档或 540p 冒充");
    assert.equal(cache2.stats().fills, 2);
    assert.equal((await cache2.open("301", "auto", { allowVvc: true }) || {}).quality, "540p", "allowVvc 只放宽 VVC 限制，不改变 auto 的画质优先顺序");
  }
});

test("不同显式档互不串内容，预热与 open 分别按 actual/alias 命中", async () => {
  const dir = dirFor("tiers");
  const data = { "1080p": mp4("8"), "720p": mp4("7"), "540p": mp4("5"), "compat": mp4("c") };
  const provider = makeProvider(async (epId, wanted) => {
    if (wanted === "auto") return { quality: "720p", bytes: data["720p"] };
    return { quality: wanted, bytes: data[wanted], codec: wanted === "compat" ? "h264" : "h265" };
  });
  const cache = makeCache("tiers", provider);
  await cache.prewarm("500", "720p");
  assert.equal(await cache.open("500", "1080p"), null, "只缓存 720 时 1080 未命中");
  assert.equal(await cache.open("500", "540p"), null, "只缓存 720 时 540 未命中");
  assert.equal(await cache.open("500", "compat"), null, "只缓存 720 时 compat 未命中");
  assert.equal((await cache.open("500", "auto") || {}).quality, "720p", "open(auto) 可选 720 缓存");
  assert.equal((await cache.open("500", "720p") || {}).quality, "720p");
  await cache.prewarm("500", "1080p");
  assert.equal(cache.stats().fills, 2);
  assert.equal((await cache.open("500", "1080p") || {}).quality, "1080p", "720 缓存不挡真实 1080 落盘");
  assert.equal((await cache.open("500", "auto") || {}).quality, "1080p", "open(auto) 优先更高具体档");
  await cache.prewarm("500", "540p");
  await cache.prewarm("500", "compat");
  assert.equal(cache.stats().fills, 4, "四种实际档各落一份");
  assert.deepEqual(listDir(dir), [
    "500.1080p.json", "500.1080p.mp4",
    "500.540p.json", "500.540p.mp4",
    "500.720p.json", "500.720p.mp4",
    "500.compat.json", "500.compat.mp4",
  ]);
  for (const [wanted, quality] of [["1080p", "1080p"], ["720p", "720p"], ["540p", "540p"], ["compat", "compat"]]) {
    const entry = await cache.open("500", wanted);
    assert.equal(entry && entry.quality, quality, "open(" + wanted + ") 命中自身档位");
    await expectBytes(entry, data[quality], "open(" + wanted + ") 内容");
    const again = await cache.prewarm("500", wanted);
    assert.equal(again.quality, quality, "prewarm(" + wanted + ") 命中自身档位");
  }
  await cache.prewarm("500", "auto");
  assert.equal(cache.stats().fills, 4, "所有命中场景 fills 不增长");
  assert.equal(provider.calls.length, 4, "每种实际档只请求上游一次");
});

test("别名与 LRU、maxFiles/maxBytes 淘汰、TTL 过期、clear 清理、统计一致", async () => {
  const dir = dirFor("lru");
  const A720 = mp4("a");
  const B720 = mp4("b");
  const C540 = mp4("c");
  const provider = makeProvider(async (epId, wanted) => {
    if (epId === "601") return { quality: "720p", bytes: A720 };
    if (epId === "602") return { quality: "720p", bytes: B720 };
    return { quality: "540p", bytes: C540 };
  });
  const cache = makeCache("lru", provider, { maxFiles: 2, maxBytes: 1024 * 1024, ttlMs: 60 * 60 * 1000 });
  await cache.prewarm("601", "1080p");
  assert.equal(cache.stats().entries, 1, "首次填后 entries=1");
  await sleep(40);
  await cache.prewarm("602", "720p");
  assert.equal(cache.stats().entries, 2, "两集后 entries=2");
  await sleep(40);
  assert.ok(await cache.open("601", "720p"), "通过真实实际档访问 601 应命中并刷新 LRU");
  assert.equal(await cache.open("601", "1080p"), null, "wanted 1080p 不是别名，不命中实际 720p");
  await sleep(40);
  await cache.prewarm("603", "1080p");
  let st = cache.stats();
  assert.equal(st.fills, 3);
  assert.equal(st.entries, 2, "超过 maxFiles 后 entries=2");
  assert.deepEqual(listDir(dir), ["601.720p.json", "601.720p.mp4", "603.540p.json", "603.540p.mp4"], "LRU 淘汰最久未用的 602，别名 601 仍完整保留");
  assert.equal(await cache.open("602", "720p"), null, "被淘汰集不再命中");
  assert.equal(await cache.open("601", "1080p"), null, "淘汰后 open(1080p) 仍不命中 601 实际 720p");
  assert.equal((await cache.open("601", "720p") || {}).quality, "720p", "实际档 720p 命中");
  await expectBytes(await cache.open("601", "720p"), A720, "淘汰后实际档内容一致");
  assert.equal((await cache.open("601", "auto") || {}).quality, "720p", "auto 命中");
  const beforeFills = cache.stats().fills;
  const beforeHits = cache.stats().hits;
  await cache.prewarm("601", "1080p");
  assert.equal(cache.stats().fills, beforeFills, "淘汰后再次预热 1080p 复用实际 720p 实体不 fill");
  assert.equal(cache.stats().hits, beforeHits + 1, "此次预热经复用记一次 hit");

  const clearedCount = await cache.clear();
  assert.equal(clearedCount, 4, "clear 删除 2 个实体的 mp4+json 共 4 个文件");
  st = cache.stats();
  assert.equal(st.entries, 0, "clear 后 entries=0");
  assert.equal(st.cleared, 4, "clear 统计删除数量");
  assert.deepEqual(listDir(dir), [], "clear 后目录为空（含别名指向的实体）");
  assert.equal(await cache.open("601", "1080p"), null, "clear 后 1080p 不命中");
  assert.equal(await cache.open("601", "720p"), null, "clear 后实际档不再命中");
  await cache.prewarm("601", "1080p");
  assert.equal(cache.stats().fills, 4, "clear 后重新预热正常 fill");
  assert.equal(cache.stats().entries, 1, "重新 fill 后 entries=1");
  assert.equal((await cache.open("601", "720p") || {}).quality, "720p");

  {
    const dir2 = dirFor("bytes");
    const X720 = mp4("x");
    const Y720 = mp4("y");
    const provider2 = makeProvider(async () => ({ quality: "720p", bytes: X720 }));
    const cache2 = makeCache("bytes", provider2, { maxFiles: 10, maxBytes: 200, ttlMs: 60 * 60 * 1000 });
    await cache2.prewarm("611", "1080p");
    await sleep(40);
    await cache2.prewarm("612", "720p");
    const st2 = cache2.stats();
    assert.equal(st2.entries, 1, "maxBytes=200 只容得下一个 128 字节实体");
    assert.deepEqual(listDir(dir2), ["612.720p.json", "612.720p.mp4"], "超 maxBytes 淘汰旧的别名实体");
    assert.equal(await cache2.open("611", "720p"), null, "maxBytes 淘汰后旧实体实际档不命中");
    assert.equal(await cache2.open("611", "1080p"), null, "maxBytes 淘汰后旧 wanted 也不命中");
    assert.equal((await cache2.open("612", "720p") || {}).quality, "720p", "新实体可命中");
    void Y720;
  }

  {
    const dir3 = dirFor("ttl");
    const T720 = mp4("t");
    const provider3 = makeProvider(async () => ({ quality: "720p", bytes: T720 }));
    const cache3 = makeCache("ttl", provider3, { ttlMs: 80 });
    await cache3.prewarm("621", "1080p");
    assert.equal(cache3.stats().entries, 1);
    assert.equal((await cache3.open("621", "720p") || {}).quality, "720p", "TTL 内实际档命中");
    await sleep(180);
    assert.equal(await cache3.open("621", "720p"), null, "TTL 过期后实际档不命中");
    assert.equal(await cache3.open("621", "1080p"), null, "TTL 过期后 wanted 1080p 也不命中");
    let st3 = cache3.stats();
    assert.equal(st3.expired, 1, "TTL 过期计数");
    assert.equal(st3.entries, 0, "TTL 过期删除后 entries 同步归零");
    assert.deepEqual(listDir(dir3), [], "TTL 过期删除实体 mp4+json");
    await sleep(40);
    await cache3.prewarm("621", "1080p");
    assert.equal(cache3.stats().fills, 2, "过期后可重新填充");
    assert.equal(cache3.stats().entries, 1);
    await sleep(180);
    const other = mp4("u");
    const provider4 = makeProvider(async (epId) => ({ quality: epId === "622" ? "720p" : "540p", bytes: other }));
    const cache4 = makeCache("ttl-sweep", provider4, { ttlMs: 80 });
    await cache4.prewarm("622", "1080p");
    assert.deepEqual(listDir(dirFor("ttl-sweep")), ["622.720p.json", "622.720p.mp4"]);
    await sleep(180);
    await cache4.prewarm("623", "1080p");
    assert.deepEqual(listDir(dirFor("ttl-sweep")), ["623.540p.json", "623.540p.mp4"], "后续 fill 的 cleanup 清理已过期旧实体");
    assert.equal(cache4.stats().entries, 1, "cleanup 后 entries 与目录一致");
  }
});

test("旧版 meta（无 policyVersion）失效：不命中且被清理，重新预热按实际档重建", async () => {
  const dir = dirFor("legacy");
  const B720 = mp4("7");
  const bytes = B720;
  fs.writeFileSync(path.join(dir, "605.1080p.mp4"), bytes);
  fs.writeFileSync(path.join(dir, "605.1080p.json"), JSON.stringify({
    epId: "605", wanted: "1080p", quality: "720p", codec: "h265", channel: "stub", bytes: bytes.length, createdAt: Date.now(),
  }));
  const provider = makeProvider(async () => ({ quality: "720p", bytes }));
  const cache = makeCache("legacy", provider);
  assert.equal(await cache.open("605", "1080p"), null, "无 policyVersion 的旧版 wanted=1080p 实体不得被 open(1080p) 读取");
  assert.equal(await cache.open("605", "720p"), null, "旧版实体（位于 1080p 名下）不得被 open(720p) 读取");
  assert.equal(await cache.open("605", "auto"), null, "旧版实体不得被 auto 读取");
  assert.equal(await cache.open("605", "540p"), null, "旧版条目不串给 540p");
  assert.deepEqual(listDir(dir), [], "读取旧版实体时即删除其 mp4/json，不占新策略缓存");
  assert.equal(cache.stats().hits, 0, "旧版实体不计命中");
  assert.equal(cache.stats().fills, 0, "尚未重建不计 fill");
  const rebuilt = await cache.prewarm("605", "1080p");
  assert.equal(rebuilt && rebuilt.quality, "720p", "重新预热按上游实际档 720p 重建");
  await expectBytes(rebuilt, bytes, "重建内容");
  assert.equal(cache.stats().fills, 1, "重建计一次 fill");
  assert.equal(provider.calls.length, 1, "旧版失效后重新预热需请求上游一次");
  assert.deepEqual(listDir(dir), ["605.720p.json", "605.720p.mp4"], "按实际档 720p 落新实体，带 policyVersion");
  const meta = readMeta(dir, "605.720p");
  assert.equal(meta.policyVersion, POLICY_VERSION);
  assert.equal(meta.actual, "720p");
  assert.deepEqual(meta.aliases, ["720p"]);
  assert.equal(await cache.open("605", "1080p"), null, "重建后 open(1080p) 仍不命中实际 720p");
  assert.equal((await cache.open("605", "720p") || {}).quality, "720p", "重建后 open(720p) 命中");
  assert.equal((await cache.open("605", "auto") || {}).quality, "720p", "重建后 open(auto) 命中");
});

test("并发预热同集不同 wanted 且实际档相同：只落一份文件、只计一次 fill", async () => {
  const dir = dirFor("race");
  const B720 = mp4("7");
  const provider = makeProvider(async (epId, wanted) => ({ quality: "720p", bytes: B720, delayMs: 30 }));
  const cache = makeCache("race", provider, { concurrency: 2 });
  const [a, b] = await Promise.all([cache.prewarm("700", "1080p"), cache.prewarm("700", "720p")]);
  assert.equal(a && a.quality, "720p");
  assert.equal(b && b.quality, "720p");
  await expectBytes(a, B720, "并发条目 a");
  await expectBytes(b, B720, "并发条目 b");
  assert.equal(cache.stats().fills, 1, "并发同实际档只 fill 一次");
  assert.deepEqual(listDir(dir), ["700.720p.json", "700.720p.mp4"], "并发后仅一份实际档文件且无 .part 残留");
  const meta = readMeta(dir, "700.720p");
  assert.equal(meta.actual, "720p");
  assert.deepEqual(meta.aliases, ["720p"], "并发后 aliases 只记录真实 actual，不合并 wanted 1080p");
  assert.equal(meta.policyVersion, POLICY_VERSION);
  assert.ok(["1080p", "720p"].includes(meta.wanted), "meta.wanted 为其中一个原始 wanted");
  assert.equal(await cache.open("700", "1080p"), null, "并发预热实际 720p 后 open(1080p) 不命中");
  assert.equal((await cache.open("700", "720p") || {}).quality, "720p");
  assert.equal((await cache.open("700", "auto") || {}).quality, "720p");
  assert.ok(provider.calls.length <= 2, "最多各 wanted 解析一次上游");
  assert.equal(cache.stats().fills, 1, "并发同实际档只 fill 一次");
});

test("上游失败不落残片/元数据、不增加 fills；重试成功落实际档", async () => {
  const dir = dirFor("failure");
  const B720 = mp4("7");
  let count = 0;
  const provider = makeProvider(async () => {
    count += 1;
    if (count === 1) return { error: "stub 上游失败" };
    return { quality: "720p", bytes: B720 };
  });
  const cache = makeCache("failure", provider);
  await assert.rejects(() => cache.prewarm("800", "1080p"), /stub 上游失败/);
  assert.equal(cache.stats().fills, 0, "失败不计 fill");
  assert.equal(cache.stats().failures, 1, "失败计数");
  assert.deepEqual(listDir(dir), [], "失败后目录无 mp4/json/.part 残留");
  await sleep(20);
  const entry = await cache.prewarm("800", "1080p");
  assert.equal(entry.quality, "720p");
  assert.equal(cache.stats().fills, 1);
  assert.deepEqual(listDir(dir), ["800.720p.json", "800.720p.mp4"], "重试按实际档落盘");
  const meta = readMeta(dir, "800.720p");
  assert.equal(meta.policyVersion, POLICY_VERSION);
  assert.equal(meta.actual, "720p");
  assert.deepEqual(meta.aliases, ["720p"], "失败重试落实际档后 aliases 只含真实 actual");
  assert.equal(await cache.open("800", "1080p"), null, "重试成功实际 720p 后 open(1080p) 不命中");
  assert.equal((await cache.open("800", "720p") || {}).quality, "720p", "重试成功实际 720p 后 open(720p) 命中");
});

let passed = 0;
const failures = [];
console.log("module: " + modulePath);
for (const item of cases) {
  try {
    await item.fn();
    passed += 1;
    console.log("PASS " + item.name);
  } catch (error) {
    failures.push(item);
    console.log("FAIL " + item.name);
    const lines = String((error && (error.message || error.stack)) || error).split("\n");
    console.log("  " + lines.slice(0, 8).join("\n  "));
  }
}
await fsp.rm(root, { recursive: true, force: true });
console.log("");
if (failures.length) {
  console.log("FAIL p2-cache-tier: " + passed + " passed, " + failures.length + " failed");
  process.exit(1);
}
console.log("PASS p2-cache-tier: " + passed + " passed");
