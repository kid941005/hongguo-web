// 下载目录内封面落盘：只接受真实图片字节，绝不让远端内容覆盖已有海报或写出目录。
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { safeFetch } from "./net.mjs";
const MAX_POSTER = 8 * 1024 * 1024;
const NAMES = ["poster.jpg", "poster.png", "poster.webp"];
function kind(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return "png";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return "";
}
function posterUrl(value) {
  const text = String(value || "").trim();
  try {
    const u = new URL(text.startsWith("//") ? "https:" + text : text);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "";
  } catch { return ""; }
}
export async function existingPoster(dir) {
  for (const name of NAMES) {
    try {
      const st = await fsp.lstat(path.join(dir, name));
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= MAX_POSTER) return name;
    } catch (e) { if (!e || e.code !== "ENOENT") return ""; }
  }
  return "";
}
// 已存在任一受管封面名（即使用户放置的）都不覆盖；下载失败只返回空串，由调用方记录非致命日志。
export async function fetchPoster({ dir, cover }) {
  const have = await existingPoster(dir);
  if (have) return have;
  for (const name of NAMES) { try { await fsp.lstat(path.join(dir, name)); return ""; } catch (e) { if (e.code !== "ENOENT") return ""; } }
  const url = posterUrl(cover);
  if (!url) return "";
  let response = null;
  const tmp = path.join(dir, ".poster-" + process.pid + "-" + crypto.randomBytes(6).toString("hex") + ".tmp");
  try {
    response = await safeFetch(url, { method: "GET", redirect: "follow", timeoutMs: 10000 });
    if (!response.ok) { response.discard(); return ""; }
    const buf = Buffer.from(await response.arrayBuffer());
    if (!buf.length || buf.length > MAX_POSTER) return "";
    const ext = kind(buf);
    if (!ext) return "";
    await fsp.writeFile(tmp, buf, { flag: "wx", mode: 0o644 });
    const target = "poster." + ext;
    try { await fsp.rename(tmp, path.join(dir, target)); }
    catch (error) { await fsp.rm(tmp, { force: true }).catch(() => {}); if (await existingPoster(dir)) return await existingPoster(dir); throw error; }
    return target;
  } catch {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (response && typeof response.discard === "function") { try { response.discard(); } catch {} }
    return "";
  }
}
