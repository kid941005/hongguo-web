// H.266/VVC 服务端转码：浏览器的解码器里没有 VVC（Chrome/Edge/Firefox 都没有），
// 所以红果 360P–720P 这几档官方 VVC 流送进 <video> 只能黑屏。
// 这里把服务端已解密的 VVC 分片重排为 Annex B，交给 ffmpeg 转成 H.264；
// 封装由 hls-tc.mjs 用 fMP4 分片（HLS）完成，播放器因此有真实时长、可拖动进度。
//
// 上游的 VVC 文件有两个坑（实测）：
//   1. 采样描述里的 4CC 写的是 hvc1（HEVC），实际码流是 VVC → 必须自己按 stsz/stco/stsc 剥出 NAL；
//   2. 配置盒是 bv2C（非标准），ffmpeg 会当成 extradata 解析失败 → 只取码流，不依赖容器。
// 音轨另存一份“去掉视频轨”的 MP4 让 ffmpeg 直接读，避免自己实现 ADTS 封装。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fail } from "./errors.mjs";

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
// 数值型 env 必须校验：NaN/Infinity/<=0 会让大小上限或读超时形同虚设，非法值回退默认并夹到安全区间。
function positiveIntEnv(name, fallback, max) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}
const MAX_INPUT = positiveIntEnv("TRANSCODE_MAX_INPUT_BYTES", 64 * 1024 * 1024, 1024 * 1024 * 1024);
const READ_TIMEOUT_MS = positiveIntEnv("TRANSCODE_READ_TIMEOUT_MS", 60 * 1000, 30 * 60 * 1000);
const HERE = path.dirname(fileURLToPath(import.meta.url));
// 暂存目录按 DATA_DIR 派生实例标识隔离：同机多实例/开发实例互不扫描、互不删除对方目录。
const INSTANCE_ID = createHash("sha256")
  .update(path.resolve(process.env.DATA_DIR || path.join(HERE, "..", "data")))
  .digest("hex")
  .slice(0, 12);
const STAGE_ROOT = process.env.TRANSCODE_STAGE_ROOT
  ? path.resolve(String(process.env.TRANSCODE_STAGE_ROOT))
  : path.join(os.tmpdir(), "hg-tc", INSTANCE_ID);
const STAGE_DIRS = new Set();
const STAGE_REMOVALS = new Set();
let availability = null;
let availabilityAt = 0;
let availabilityProbe = null;
const AVAILABILITY_RETRY_MS = 60 * 1000;

export function transcodeStageRoot() {
  return STAGE_ROOT;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

// 启动时只清本实例目录里「目录名带 pid 且该 pid 已不存在」的陈旧暂存目录；活进程目录（含当前进程）一律保留。
export function cleanupStaleTranscodeStageDirs() {
  let removed = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(STAGE_ROOT, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /-p(\d+)-/.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || pidAlive(pid)) continue;
    try {
      fs.rmSync(path.join(STAGE_ROOT, entry.name), { recursive: true, force: true });
      removed += 1;
    } catch { /* 下一轮启动或系统临时目录清理会继续处理 */ }
  }
  return removed;
}

function mkStageDir() {
  fs.mkdirSync(STAGE_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(STAGE_ROOT, "s-p" + process.pid + "-"));
  STAGE_DIRS.add(dir);
  return dir;
}

function removeStageDirSync(dir) {
  if (!dir) return;
  STAGE_DIRS.delete(dir);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不覆盖原始错误 */ }
}

// 关停/空闲清理：不再等运行中的 HLS 任务，只回收当前登记的全部暂存目录并等待删除完成。
// 调用顺序：先 await hls-tc 的 shutdownHlsTranscode()（其内部会在任务 settle 后调用本函数）。
export async function shutdownTranscode() {
  const dirs = Array.from(STAGE_DIRS);
  const tasks = dirs.map((dir) => dropStage(dir));
  for (const pending of STAGE_REMOVALS) tasks.push(pending);
  await Promise.allSettled(tasks);
  return { stageDirsRemoved: dirs.length, remaining: STAGE_DIRS.size };
}

export async function stopAllTranscode() {
  return shutdownTranscode();
}

// 统一异步子进程探测：不经 shell、固定超时、输出有上限，绝不阻塞事件循环。
function runFfmpegProbe(args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(
        FFMPEG,
        args,
        { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, windowsHide: true, encoding: "utf8" },
        (error, stdout, stderr) => {
          resolve({ ok: !error, stdout: String(stdout || ""), stderr: String(stderr || ""), error });
        }
      );
    } catch (error) {
      resolve({ ok: false, stdout: "", stderr: "", error });
    }
  });
}

function availabilityCached() {
  if (availability === true) return true;
  if (availability === false && Date.now() - availabilityAt < AVAILABILITY_RETRY_MS) return false;
  return null;
}

// ffmpeg 是否存在：可用结果长期缓存；不可用时 60 秒后重探，避免运行期装上 ffmpeg 也永远被判无转码。
// 异步单飞：并发调用共享同一个探测子进程；调用方（catalog/hls-tc）用 await ensureTranscodeAvailable()。
export function ensureTranscodeAvailable() {
  const cached = availabilityCached();
  if (cached !== null) return Promise.resolve(cached);
  if (availabilityProbe) return availabilityProbe;
  let probe = null;
  probe = runFfmpegProbe(["-hide_banner", "-version"], 5000).then(({ ok }) => {
    availability = ok;
    availabilityAt = Date.now();
    return ok;
  });
  availabilityProbe = probe;
  const cleanup = () => { if (availabilityProbe === probe) availabilityProbe = null; };
  probe.then(cleanup, cleanup);
  return probe;
}

// 同步兼容入口：只读缓存；未知/过期时启动异步单飞探测并保守返回 false（不阻塞事件循环）。
export function transcodeAvailable() {
  const cached = availabilityCached();
  if (cached !== null) return cached;
  ensureTranscodeAvailable().catch(() => {});
  return false;
}

// ---- 硬件编码（QSV / VAAPI / NVENC）----
// TRANSCODE_ENCODER 取值：x264（默认，行为不变）/ qsv / vaapi / nvenc / auto（nvenc→qsv→vaapi→x264）。
// 选硬编时先做一次小样本试编，确认编码器与驱动/设备真的可用；不可用自动退回 libx264，
// 避免低配机器/没挂载显卡的容器一开硬编就整条转码链路起不来。
// 1080P 默认码率上限 6000k/缓冲 12000k（原 2500k/5000k 会让重编码明显降质，issue #45）。
const VIDEO_MAXRATE = process.env.TRANSCODE_MAXRATE || "6000k";
const VIDEO_BUFSIZE = process.env.TRANSCODE_BUFSIZE || "12000k";
const VAAPI_BITRATE = process.env.TRANSCODE_VAAPI_BITRATE || "5000k";
const NVENC_PRESET = process.env.TRANSCODE_NVENC_PRESET || "p4";
const NVENC_CQ = process.env.TRANSCODE_NVENC_CQ || "23";
const VAAPI_DEVICE = process.env.VAAPI_DEVICE || "/dev/dri/renderD128";
const ENCODER_RETRY_MS = 60 * 1000;
let encoderInfo = null;
let encoderInfoAt = 0;
let encoderProbe = null;
let encoderGeneration = 0;

async function ffmpegEncoders() {
  const result = await runFfmpegProbe(["-hide_banner", "-encoders"], 5000);
  return result.ok ? result.stdout : "";
}

async function probeEncoder(name) {
  // 先用 ffmpeg -encoders 确认这个编码器编进了二进制，再做一次小样本试编，
  // 后者能顺带验证驱动/设备（QSV/VAAPI 的 /dev/dri，NVENC 的显卡运行时）是否真的可用。
  const encoders = await ffmpegEncoders();
  const codec = name === "qsv" ? "h264_qsv" : (name === "nvenc" ? "h264_nvenc" : "h264_vaapi");
  if (!new RegExp("(^|\\s)" + codec + "(\\s|$)", "m").test(encoders)) return "当前 ffmpeg 未包含 " + codec;
  // NVENC 走显卡运行时，不依赖 /dev/dri（Windows Docker Desktop 透传的是 /dev/dxg）。
  if (name !== "nvenc" && process.platform === "linux" && !fs.existsSync("/dev/dri")) return "未检测到 /dev/dri（容器需挂载 /dev/dri）";
  if (name === "vaapi" && !fs.existsSync(VAAPI_DEVICE)) return "未检测到 VAAPI 设备 " + VAAPI_DEVICE;
  const args = ["-hide_banner", "-v", "error"];
  if (name === "vaapi") args.push("-vaapi_device", VAAPI_DEVICE);
  if (name === "nvenc") {
    // NVENC 对最小分辨率有要求（128x72 会报 Frame Dimension less than the minimum supported value），
    // 所以试编用 640x360；参数与生产编码同构，避免试编通过而实际命令失败。
    args.push("-f", "lavfi", "-i", "testsrc=size=640x360:rate=25:duration=0.2");
    args.push("-pix_fmt", "yuv420p", "-c:v", "h264_nvenc", "-preset", NVENC_PRESET, "-tune", "hq",
      "-rc", "vbr", "-cq", NVENC_CQ, "-b:v", "0", "-maxrate", VIDEO_MAXRATE, "-bufsize", VIDEO_BUFSIZE);
  } else {
    args.push("-f", "lavfi", "-i", "testsrc=size=128x72:rate=5:duration=0.2");
    if (name === "vaapi") {
      // 显式 VBR：只用 -qp 会强制 CQP，maxrate/bufsize 被静默忽略（issue #45）。
      args.push("-vf", "format=nv12,hwupload", "-c:v", "h264_vaapi", "-rc_mode", "VBR", "-b:v", VAAPI_BITRATE,
        "-maxrate", VIDEO_MAXRATE, "-bufsize", VIDEO_BUFSIZE);
    } else args.push("-c:v", "h264_qsv", "-global_quality", "23", "-maxrate", VIDEO_MAXRATE, "-bufsize", VIDEO_BUFSIZE);
  }
  args.push("-f", "null", "-");
  const result = await runFfmpegProbe(args, 20000);
  if (result.ok) return "";
  const detail = result.stderr || String((result.error && result.error.message) || "unknown");
  return codec + " 试编失败：" + detail.split("\n")[0].slice(0, 160);
}

export function transcodeEncoderConfigured() {
  return String(process.env.TRANSCODE_ENCODER || "x264").toLowerCase();
}

// 已探测到的编码器信息；未探测过返回 null。供 /health 这类必须快速返回的接口使用，
// 避免把 ffmpeg 试编放进健康检查导致超时。
export function transcodeEncoderCached() {
  return encoderInfo;
}

function staticEncoderInfo(configured) {
  let active = "x264";
  let reason = "";
  if (configured !== "x264" && configured !== "qsv" && configured !== "vaapi" && configured !== "nvenc" && configured !== "auto") {
    reason = "未知 TRANSCODE_ENCODER=" + configured + "，已回退 libx264";
  }
  return { configured, active, hardware: false, device: "", reason };
}

function encoderFresh() {
  return encoderInfo && Date.now() - encoderInfoAt < ENCODER_RETRY_MS ? encoderInfo : null;
}

// 异步单飞探测：qsv/vaapi/auto 的 -encoders 与试编全部走异步 execFile，同一时刻只跑一个探测。
// 结果缓存 60 秒；resetTranscodeEncoderCache 用 generation 防止旧探测回写覆盖新配置。
export function ensureTranscodeEncoderInfo() {
  const fresh = encoderFresh();
  if (fresh) return Promise.resolve(fresh);
  const configured = transcodeEncoderConfigured();
  if (configured !== "qsv" && configured !== "vaapi" && configured !== "nvenc" && configured !== "auto") {
    encoderInfo = staticEncoderInfo(configured);
    encoderInfoAt = Date.now();
    return Promise.resolve(encoderInfo);
  }
  if (encoderProbe) return encoderProbe;
  const generation = encoderGeneration;
  let probe = null;
  probe = (async () => {
    let active = "x264";
    let reason = "";
    if (configured === "nvenc" || configured === "auto") {
      reason = await probeEncoder("nvenc");
      if (!reason) active = "nvenc";
      else if (configured === "nvenc") reason = "已回退 libx264：" + reason;
    }
    if (active === "x264" && (configured === "qsv" || configured === "auto")) {
      reason = await probeEncoder("qsv");
      if (!reason) active = "qsv";
      else if (configured === "qsv") reason = "已回退 libx264：" + reason;
    }
    if (active === "x264" && (configured === "vaapi" || configured === "auto")) {
      const vaapiReason = await probeEncoder("vaapi");
      if (!vaapiReason) { active = "vaapi"; reason = ""; }
      else if (configured === "vaapi") reason = "已回退 libx264：" + vaapiReason;
      else if (!reason) reason = vaapiReason;
    }
    const info = { configured, active, hardware: active !== "x264", device: active === "vaapi" ? VAAPI_DEVICE : (active === "qsv" ? "/dev/dri" : (active === "nvenc" ? "nvidia" : "")), reason };
    if (generation === encoderGeneration) {
      encoderInfo = info;
      encoderInfoAt = Date.now();
    }
    return info;
  })();
  encoderProbe = probe;
  const cleanup = () => { if (encoderProbe === probe) encoderProbe = null; };
  probe.then(cleanup, cleanup);
  return probe;
}

// 同步兼容入口：x264/未知配置立即得出结果（selftest 依赖）；需要试编的硬编配置只读缓存并触发后台单飞探测。
export function transcodeEncoderInfo() {
  const fresh = encoderFresh();
  if (fresh) return fresh;
  const configured = transcodeEncoderConfigured();
  if (configured !== "qsv" && configured !== "vaapi" && configured !== "nvenc" && configured !== "auto") {
    encoderInfo = staticEncoderInfo(configured);
    encoderInfoAt = Date.now();
    return encoderInfo;
  }
  ensureTranscodeEncoderInfo().catch(() => {});
  return { configured, active: "x264", hardware: false, device: "", reason: "编码器探测进行中，暂按 libx264 处理", pending: true };
}

export function transcodeEncoder() {
  return transcodeEncoderInfo().active;
}

// 仅供 selftest 在修改 TRANSCODE_ENCODER 后清缓存。
export function resetTranscodeEncoderCache() {
  encoderGeneration += 1;
  encoderInfo = null;
  encoderInfoAt = 0;
  encoderProbe = null;
}

export function transcodeStats() {
  return { available: transcodeAvailable(), encoder: transcodeEncoderInfo() };
}

// 1080P 档是 HEVC(hvc1)：Chrome/Edge 默认解不了，但 ffmpeg 可以。
// 用 HONGGUO_HEVC_TRANSCODE=0 可关掉这条链路（弱 NAS 上省 CPU），默认开启。
export function hevcTranscodeEnabled() {
  return String(process.env.HONGGUO_HEVC_TRANSCODE || "1") !== "0";
}

function boxes(buf, start, end) {
  const list = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    let hdr = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(off + 8));
      hdr = 16;
    } else if (size === 0) size = end - off;
    if (size < 8 || off + size > end) break;
    list.push({ type, start: off, body: off + hdr, size });
    off += size;
  }
  return list;
}

function stblOf(buf, trak) {
  const mdia = boxes(buf, trak.body, trak.start + trak.size).find((b) => b.type === "mdia");
  if (!mdia) return null;
  const minf = boxes(buf, mdia.body, mdia.start + mdia.size).find((b) => b.type === "minf");
  if (!minf) return null;
  return boxes(buf, minf.body, minf.start + minf.size).find((b) => b.type === "stbl") || null;
}

// 解析 moov：分出视频/音频轨，返回重建音轨 MP4 与视频 Annex B 所需的一切。
function analyse(buf) {
  const top = boxes(buf, 0, buf.length);
  const moov = top.find((b) => b.type === "moov");
  if (!moov) throw new Error("不是 MP4（缺 moov）");
  const kids = boxes(buf, moov.body, moov.start + moov.size);
  const traks = kids.filter((b) => b.type === "trak");
  let video = null;
  let audio = null;
  for (const trak of traks) {
    const stbl = stblOf(buf, trak);
    if (!stbl) continue;
    const stsd = boxes(buf, stbl.body, stbl.start + stbl.size).find((b) => b.type === "stsd");
    if (!stsd) continue;
    const entry = buf.toString("latin1", stsd.body + 12, stsd.body + 16);
    if (/^(hvc1|hev1|vvc1|bv2C)$/.test(entry)) video = { trak, stbl, entry };
    else if (/^mp4a$/.test(entry)) audio = { trak, stbl, entry };
  }
  if (!video) throw new Error("找不到视频轨");
  return { moov, kids, video, audio };
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

// 原生 VVC 是裸 Annex B 视频流，没有容器时间戳；ffmpeg 的 raw vvc demuxer 默认按 25fps
// 计 PTS。红果片源实际多为 30fps，直接按默认值转码会把视频拉长 20%，几秒后音画就明显
// 不同步（#30）。从视频轨的 mdhd.timescale + stts 样本时长推出原始帧率，以有理数字符串
// 返回给 -framerate；表不完整或超出合理范围时返回空串，让调用方沿用 ffmpeg 默认值。
export function vvcFrameRate(buf, video) {
  try {
    if (!video || !video.trak || !video.stbl) return "";
    const mdia = boxes(buf, video.trak.body, video.trak.start + video.trak.size).find((b) => b.type === "mdia");
    if (!mdia) return "";
    const mdhd = boxes(buf, mdia.body, mdia.start + mdia.size).find((b) => b.type === "mdhd");
    if (!mdhd) return "";
    const version = buf[mdhd.body];
    const timescale = version === 1 ? buf.readUInt32BE(mdhd.body + 20) : buf.readUInt32BE(mdhd.body + 12);
    const stbl = video.stbl;
    const stts = boxes(buf, stbl.body, stbl.start + stbl.size).find((b) => b.type === "stts");
    if (!timescale || !stts) return "";
    const entries = buf.readUInt32BE(stts.body + 4);
    let samples = 0;
    let ticks = 0;
    for (let i = 0; i < entries; i += 1) {
      const count = buf.readUInt32BE(stts.body + 8 + i * 8);
      const delta = buf.readUInt32BE(stts.body + 12 + i * 8);
      samples += count;
      ticks += count * delta;
    }
    if (!samples || !ticks || !Number.isSafeInteger(ticks)) return "";
    const fps = (samples * timescale) / ticks;
    if (!(fps >= 1 && fps <= 240)) return "";
    const num = samples * timescale;
    const g = gcd(num, ticks);
    return `${num / g}/${ticks / g}`;
  } catch {
    return "";
  }
}

function audioOnlyMp4(buf, { moov, kids, audio }) {
  if (!audio) return null;
  const keep = kids.filter((k) => k.type !== "trak" || k.start === audio.trak.start);
  const inner = keep.reduce((n, k) => n + k.size, 0);
  // 关键：moov 在 mdat 前面（faststart），音轨的 stco/co64 是**绝对文件偏移**。
  // 去掉视频轨后 moov 变短，mdat 会前移 → 音轨偏移全部指错 → ffmpeg 读到垃圾 AAC
  // （症状：invalid band type / channel element not allocated）。
  // 所以用 free 盒把 moov 总长度补回原值，mdat 位置不变，音轨样本表无需改动。
  const pad = moov.size - (8 + inner);
  if (pad < 8) throw new Error("音轨重建失败：moov 余量不足（" + pad + " 字节）");
  const size = 8 + inner + pad;
  const head = Buffer.alloc(size);
  head.writeUInt32BE(size, 0);
  head.write("moov", 4, "latin1");
  let off = 8;
  for (const k of keep) {
    buf.copy(head, off, k.start, k.start + k.size);
    off += k.size;
  }
  head.writeUInt32BE(pad, off);      // free 盒：垫齐 moov 原始长度
  head.write("free", off + 4, "latin1");
  return Buffer.concat([buf.subarray(0, moov.start), head, buf.subarray(moov.start + moov.size)]);
}

// 按 stsc/stsz/stco 定位每个样本，把长度前缀的 NAL 改成 Annex B 起始码。
function annexB(buf, video) {
  const stbl = video.stbl;
  const find = (type) => boxes(buf, stbl.body, stbl.start + stbl.size).find((b) => b.type === type);
  const stsz = find("stsz");
  const stco = find("stco");
  const co64 = find("co64");
  const stsc = find("stsc");
  if (!stsz || (!stco && !co64) || !stsc) throw new Error("样本表不完整");
  const fixed = buf.readUInt32BE(stsz.body + 4);
  const count = buf.readUInt32BE(stsz.body + 8);
  const sizes = new Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixed || buf.readUInt32BE(stsz.body + 12 + i * 4);
  const chunkCount = buf.readUInt32BE((co64 || stco).body + 4);
  const chunkOffsets = new Array(chunkCount);
  for (let i = 0; i < chunkCount; i++)
    chunkOffsets[i] = co64
      ? Number(buf.readBigUInt64BE(co64.body + 8 + i * 8))
      : buf.readUInt32BE(stco.body + 8 + i * 4);
  const stscCount = buf.readUInt32BE(stsc.body + 4);
  const runs = [];
  for (let i = 0; i < stscCount; i++)
    runs.push({
      first: buf.readUInt32BE(stsc.body + 8 + i * 12),
      per: buf.readUInt32BE(stsc.body + 12 + i * 12),
    });
  const startCode = Buffer.from([0, 0, 0, 1]);
  const parts = [];
  let sample = 0;
  for (let ci = 0; ci < chunkCount && sample < count; ci++) {
    let per = 1;
    for (const run of runs) if (ci + 1 >= run.first) per = run.per;
    let off = chunkOffsets[ci];
    for (let k = 0; k < per && sample < count; k++, sample++) {
      const end = off + sizes[sample];
      while (off + 4 <= end) {
        const len = buf.readUInt32BE(off);
        off += 4;
        if (len <= 0 || off + len > end) break;
        parts.push(startCode, buf.subarray(off, off + len));
        off += len;
      }
      off = end;
    }
  }
  return Buffer.concat(parts);
}

function throwIfAborted(signal) {
  if (!signal || !signal.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  const error = new Error(reason == null ? "转码任务已取消" : String(reason));
  error.name = "AbortError";
  throw error;
}

async function readAll(stream, signal) {
  const CH = 1024 * 1024;
  const total = Number(stream.total) || 0;
  if (!total) throw new Error("分片总长为 0");
  if (total > MAX_INPUT) throw fail("SOURCE_OOM", "该集文件过大，超出转码上限（" + MAX_INPUT + " 字节）");
  const parts = [];
  const startedAt = Date.now();
  for (let off = 0; off < total; off += CH) {
    throwIfAborted(signal);
    if (Date.now() - startedAt > READ_TIMEOUT_MS) throw fail("UPSTREAM_TIMEOUT", "拉取该集分片超时，已放弃转码");
    parts.push(await stream.chunk(off, Math.min(off + CH - 1, total - 1), { signal }));
    // 超时/无人观看可能在一次分片下载期间发生：不再继续读取剩余分片。
    throwIfAborted(signal);
  }
  // 注意：这里会把整集读进内存（峰值约 2×MAX_INPUT），默认上限已压到 64 MB，避免并发转码把进程撑爆。
  const buf = Buffer.concat(parts);
  return buf.subarray(0, total);
}

// 把已解密的整集 mp4 拆成「Annex B 视频 + 纯音频 mp4」并落到临时目录，供 ffmpeg 读取。
// 旧的分片 MP4 直推和新的 HLS 转码共用这一段（两条路都要求同样的上游预处理）。
export async function stageVvcInput(stream, signal) {
  throwIfAborted(signal);
  const buf = await readAll(stream, signal);
  const layout = analyse(buf);
  // hvc1 必须放行：红果的 VVC 流在 stsd 里写的就是 hvc1，按 4CC 判断会把真正需要转码的流挡在门外。
  if (!/^(vvc1|bv2C|hvc1)$/.test(layout.video.entry)) {
    throw fail("CODEC_UNSUPPORTED", "该档位不是 H.266/VVC，无需服务端转码");
  }
  const annex = annexB(buf, layout.video);
  const audio = audioOnlyMp4(buf, layout);
  const dir = mkStageDir();
  try {
    const vFile = path.join(dir, "v.h266");
    const aFile = path.join(dir, "a.mp4");
    fs.writeFileSync(vFile, annex);
    if (audio) fs.writeFileSync(aFile, audio);
    throwIfAborted(signal);
    return { dir, vFile, aFile, kind: "vvc", hasAudio: Boolean(audio), bytesIn: buf.length, frameRate: vvcFrameRate(buf, layout.video) };
  } catch (error) {
    // 写临时文件失败必须清掉刚建的目录，否则每次失败都泄漏一个 hg-tc-*。
    removeStageDirSync(dir);
    throw error;
  }
}

// P0-1：边下边转。红果的 HEVC MP4 是 faststart（moov 在 mdat 之前），先只读一小段
// （够解析出 moov 即可）就启动 ffmpeg，用 stdin 把剩余字节顺序泵进去——不用等整集下载完。
const HEAD_MAX = 8 * 1024 * 1024;

export async function stageHevcStream(stream, signal) {
  throwIfAborted(signal);
  // 首块只取 512KB：若 moov + mdat 盒头都在这一块内，比固定读 1MB 更早开始编码；
  // 若 moov 超出首块，后续仍按 1MB 读，最多多一次 Range 请求。
  const CH = 1024 * 1024;
  const FIRST_CH = 512 * 1024;
  const total = Number(stream.total) || 0;
  if (!total) throw new Error("分片总长为 0");
  if (total > MAX_INPUT) throw fail("SOURCE_OOM", "该集文件过大，超出转码上限（" + MAX_INPUT + " 字节）");
  const parts = [];
  let got = 0;
  let buf = null;
  let moov = null;
  let moovDone = false;
  let mdatStart = -1;
  // 只按「盒头」扫描：mdat 通常比一个读块大得多，用 boxes() 会因为盒体不完整而丢掉它，
  // 结果非要读完整集才认得出 mdat（等于退回「整集下载」）。这里允许最后一个盒被截断。
  const scan = (b) => {
    const list = [];
    let off = 0;
    while (off + 8 <= b.length) {
      let size = b.readUInt32BE(off);
      let hdr = 8;
      if (size === 1) {
        if (off + 16 > b.length) break;
        size = Number(b.readBigUInt64BE(off + 8));
        hdr = 16;
      } else if (size === 0) {
        size = b.length - off;
      }
      if (size < hdr) break;
      list.push({
        type: b.toString("latin1", off + 4, off + 8),
        start: off,
        size,
        complete: off + size <= b.length,
      });
      if (off + size > b.length) break; // 截断：只保留这个盒头，别继续往后扫
      off += size;
    }
    return list;
  };
  while (got < total && got < HEAD_MAX) {
    throwIfAborted(signal);
    const end = Math.min(got + (got === 0 ? FIRST_CH : CH) - 1, total - 1);
    const part = await stream.chunk(got, end, { signal });
    throwIfAborted(signal);
    parts.push(part);
    got += part.length;
    buf = Buffer.concat(parts);
    const top = scan(buf);
    moov = top.find((b) => b.type === "moov") || null;
    moovDone = !!(moov && moov.complete);
    const mdat = top.find((b) => b.type === "mdat");
    mdatStart = mdat ? mdat.start : -1;
    // moov 已完整、且 mdat 排在 moov 后面（faststart）→ 立刻开转，剩下的 mdat 边下边喂给 ffmpeg。
    if (moovDone && mdatStart > moov.start) break;
    if (mdat && mdat.start < (moov ? moov.start : Number.MAX_SAFE_INTEGER)) return null; // 非 faststart
    if (got >= total) break;
  }
  if (!moovDone || mdatStart < 0 || mdatStart <= moov.start) {
    return null; // 解析不了或非 faststart：让调用方回落到「整集下载」路径
  }
  const layout = analyse(buf);
  if (!/^(hvc1|hev1)$/.test(layout.video.entry)) {
    throw fail("CODEC_UNSUPPORTED", "该档位不是 HEVC，无需服务端转码");
  }
  return {
    kind: "hevc-stream",
    stream,
    total,
    head: buf.subarray(0, got),
    headLen: got,
    hasAudio: Boolean(layout.audio),
  };
}

// 把已读的 head 和剩余字节顺序写进 ffmpeg 的 stdin；ffmpeg 提前退出（EPIPE）时安静收场。
export async function pumpHevcStream(child, staged, signal) {
  const stdin = child && child.stdin;
  if (!stdin) throw new Error("ffmpeg stdin 不可用");
  stdin.on("error", () => { /* ffmpeg 提前关管道的 EPIPE 噪音，忽略 */ });
  const CH = 1024 * 1024;
  const write = (data) =>
    new Promise((resolve, reject) => {
      if (!data || !data.length) return resolve();
      if (stdin.destroyed || stdin.writableEnded) return reject(new Error("ffmpeg stdin 已关闭"));
      stdin.write(data, (err) => (err ? reject(err) : resolve()));
    });
  try {
    throwIfAborted(signal);
    if (staged.headLen) await write(staged.head);
    for (let off = staged.headLen; off < staged.total; off += CH) {
      throwIfAborted(signal);
      const end = Math.min(off + CH - 1, staged.total - 1);
      const part = await staged.stream.chunk(off, end, { signal });
      throwIfAborted(signal);
      await write(part);
    }
    throwIfAborted(signal);
    if (!stdin.destroyed) stdin.end();
  } catch (error) {
    try { stdin.destroy(); } catch { /* 已关闭 */ }
    throw error;
  }
}

// HEVC(hvc1) 档位：MP4 容器本身是标准的（moov/stbl 正常，ffmpeg 直接能读），
// 不需要像 VVC 那样手工剥 NAL，只要把整集落盘后交给 ffmpeg 重编码成 H.264。
export async function stageHevcInput(stream, signal) {
  throwIfAborted(signal);
  const buf = await readAll(stream, signal);
  const layout = analyse(buf);
  if (!/^(hvc1|hev1)$/.test(layout.video.entry)) {
    throw fail("CODEC_UNSUPPORTED", "该档位不是 HEVC，无需服务端转码");
  }
  const dir = mkStageDir();
  try {
    const mp4File = path.join(dir, "in.mp4");
    fs.writeFileSync(mp4File, buf);
    throwIfAborted(signal);
    return { dir, mp4File, kind: "hevc", hasAudio: Boolean(layout.audio), bytesIn: buf.length };
  } catch (error) {
    removeStageDirSync(dir);
    throw error;
  }
}

export function dropStage(dir) {
  if (!dir) return Promise.resolve();
  STAGE_DIRS.delete(dir);
  const task = fs.promises.rm(dir, { recursive: true, force: true })
    .catch(() => {})
    .finally(() => { STAGE_REMOVALS.delete(task); });
  STAGE_REMOVALS.add(task);
  return task;
}

cleanupStaleTranscodeStageDirs();

// 转码共用的编码参数（输出封装由调用方追加）。
// VVC：输入是裸 Annex B 码流（-f vvc）+ 另一份纯音频 MP4；
// HEVC：输入就是标准 MP4，音视频一起读，并加码率上限避免 1080P 转出过大的文件。
// 预设默认 superfast（原 veryfast）：1080P 实时转码余量约多 39%，弱 NAS 上 2× 播放不再抢不过转码；
// 需要更高画质可用 TRANSCODE_PRESET 覆盖（如 veryfast）。
const X264_PRESET = process.env.TRANSCODE_PRESET || "superfast";
// 编码器参数：硬编只替换「视频编码」这一段，输入/解码路径保持不变。
// - QSV 支持软件帧自动上传，所以 VVC 软解后也能交给 h264_qsv 编码；
// - VAAPI 需要先把帧转成 nv12 再 hwupload；
// - x264 保持原来的参数完全不变。
function encoderInputPrefix(enc) {
  return enc === "vaapi" ? ["-vaapi_device", VAAPI_DEVICE] : [];
}
function encoderVideoArgs(enc) {
  if (enc === "qsv") {
    return ["-c:v", "h264_qsv", "-preset", "veryfast", "-global_quality", "23",
      "-maxrate", VIDEO_MAXRATE, "-bufsize", VIDEO_BUFSIZE];
  }
  if (enc === "vaapi") {
    // 显式 VBR：只用 -qp 会强制 CQP，maxrate/bufsize 被静默忽略（issue #45）。
    return ["-vf", "format=nv12,hwupload", "-c:v", "h264_vaapi", "-rc_mode", "VBR",
      "-b:v", VAAPI_BITRATE, "-maxrate", VIDEO_MAXRATE, "-bufsize", VIDEO_BUFSIZE];
  }
  if (enc === "nvenc") {
    return ["-c:v", "h264_nvenc", "-preset", NVENC_PRESET, "-tune", "hq",
      "-rc", "vbr", "-cq", NVENC_CQ, "-b:v", "0",
      "-maxrate", VIDEO_MAXRATE, "-bufsize", VIDEO_BUFSIZE];
  }
  // 并发 4 路 1080P 时，x264 默认会按机器核数开线程（6C/12T 上约 18 线程/路），
  // 四路合计吃满 CPU 且每路约 770MB 内存。TRANSCODE_THREADS 可给每路限线程：
  // 实测 4 核机器每路 1 线程即可 4 路 1080p25 约 1.6× 实时（总约 3.95 核、1.2GB）。
  // 仅 x264 生效；QSV/VAAPI 的并行度由驱动/硬件决定，不传 -threads。
  const rawThreads = Number(process.env.TRANSCODE_THREADS || 0);
  const x264Threads = Number.isFinite(rawThreads) && rawThreads > 0 ? Math.min(64, Math.floor(rawThreads)) : 0;
  const args = ["-c:v", "libx264", "-preset", X264_PRESET, "-crf", "23", "-pix_fmt", "yuv420p",
    "-maxrate", VIDEO_MAXRATE, "-bufsize", VIDEO_BUFSIZE];
  if (x264Threads > 0) args.push("-threads", String(x264Threads));
  return args;
}
export function h264Args(staged, options) {
  const { vFile, aFile, hasAudio } = staged || {};
  const enc = (options && options.encoder) || transcodeEncoder();
  const prefix = encoderInputPrefix(enc);
  const video = encoderVideoArgs(enc);
  if (staged && staged.kind === "hevc") {
    const args = ["-hide_banner", "-v", "error", "-nostdin", ...prefix, "-i", staged.mp4File, "-map", "0:v:0"];
    if (hasAudio) args.push("-map", "0:a:0");
    args.push(...video, "-c:a", "copy");
    return args;
  }
  // hevc-stream：输入来自 stdin 管道（stageHevcStream 已把 moov 读进 head），无需落地整集。
  if (staged && staged.kind === "hevc-stream") {
    const args = ["-hide_banner", "-v", "error", "-nostdin", ...prefix, "-i", "pipe:0", "-map", "0:v:0"];
    if (staged.hasAudio) args.push("-map", "0:a:0");
    args.push(...video, "-c:a", "copy");
    return args;
  }
  const rateArgs = staged && staged.frameRate ? ["-framerate", String(staged.frameRate)] : [];
  const args = ["-hide_banner", "-v", "error", "-nostdin", ...prefix, "-f", "vvc", ...rateArgs, "-i", vFile];
  if (hasAudio) args.push("-i", aFile);
  args.push("-map", "0:v:0");
  if (hasAudio) args.push("-map", "1:a:0");
  args.push(...video, "-c:a", "copy");
  return args;
}
