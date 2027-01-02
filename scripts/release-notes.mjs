#!/usr/bin/env node
// 校验随 tag 提交的正式发布说明。GitHub Release 正文只取这份人工撰写的 Markdown，
// 不再用 --generate-notes 以自动生成的 Full Changelog 代替。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(HERE, "..");
export const RELEASE_NOTES_DIR = path.join(APP_ROOT, "release-notes");
export const MIN_NOTES_BYTES = 500;
export const MAX_NOTES_BYTES = 60000;
export const REQUIRED_SECTIONS = ["更新内容", "升级说明", "验证情况"];

export function normalizeVersion(value) {
  const version = String(value || "").replace(/^v/, "");
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) throw new Error("版本号必须是纯 x.y.z：" + value);
  return version;
}

export function releaseNotesRelativePath(version) {
  return "release-notes/v" + normalizeVersion(version) + ".md";
}

// 轻量 Markdown 结构扫描：忽略围栏代码块中的示例标题/占位文字；识别 ATX 与 Setext 标题。
// 发布说明不是安全边界，这里只负责稳定的结构与禁用模板校验，不替代人工事实核对。
function scanMarkdown(lines) {
  const visible = lines.map(() => true);
  const headings = [];
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      visible[i] = false;
      const close = new RegExp("^ {0,3}" + (fence.char === "`" ? "`" : "~") + "{" + fence.len + ",}[ \t]*$");
      if (close.test(line)) fence = null;
      continue;
    }
    const open = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
    if (open && !(open[2][0] === "`" && open[3].includes("`"))) {
      fence = { char: open[2][0], len: open[2].length };
      visible[i] = false;
      continue;
    }
    const atx = line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*?)|[ \t]*)$/);
    if (atx) {
      // 折叠标题内空白并去掉可选的闭合 # 序列，再按语义文本匹配。
      const text = String(atx[2] || "").trim().replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim();
      headings.push({ index: i, level: atx[1].length, text });
      continue;
    }
    if (i + 1 < lines.length && line.trim() && !/^ {0,3}(?:>|[-*+][ \t]|[0-9]+[.)][ \t]|`{3,}|~{3,})/.test(line)) {
      const underline = lines[i + 1].match(/^ {0,3}(=+|-+)[ \t]*$/);
      if (underline) {
        headings.push({ index: i, level: underline[1][0] === "=" ? 1 : 2, text: line.trim() });
        visible[i + 1] = false;
        i += 1;
      }
    }
  }
  return { headings, visible };
}

export function validateReleaseNotes(version, input) {
  const problems = [];
  let normalized;
  try { normalized = normalizeVersion(version); } catch (e) { return { ok: false, problems: [e.message] }; }
  if (typeof input !== "string") return { ok: false, problems: ["发布说明必须是 UTF-8 文本"] };
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const bytes = Buffer.byteLength(text, "utf8");
  const lines = text.split("\n");
  const first = lines.find((line) => line.trim().length > 0) || "";
  const title = "# hongguo-web v" + normalized;
  if (first.trim() !== title) problems.push("第一行必须是：" + title);
  if (bytes < MIN_NOTES_BYTES) problems.push("发布说明过于简略（至少 " + MIN_NOTES_BYTES + " 字节，当前 " + bytes + "）");
  if (bytes > MAX_NOTES_BYTES) problems.push("发布说明超过 " + MAX_NOTES_BYTES + " 字节上限（当前 " + bytes + "）");
  const { headings, visible } = scanMarkdown(lines);
  const prose = lines.filter((_, index) => visible[index]).join("\n");
  if (/<!--|\b(?:TODO|TBD|FIXME)S?\b|待补充|待完善|占位内容/i.test(prose)) problems.push("发布说明正文不能含模板占位、HTML 注释或 TODO/TBD/FIXME（代码围栏中的示例不计入正文）");
  if (/^\s*(?:\*\*)?Full Changelog(?::|\*\*:?)/im.test(prose) || headings.some((h) => /^Full Changelog(?:\*\*)?(?::|$)/i.test(h.text))) problems.push("不能再用自动生成的 Full Changelog 代替人工更新说明");
  if (headings.filter((x) => x.level === 1).length !== 1) problems.push("必须有且只有一个一级标题：" + title);
  const sections = {};
  for (const name of REQUIRED_SECTIONS) {
    const found = headings.filter((x) => x.level === 2 && x.text === name);
    if (found.length !== 1) { problems.push("必须包含且仅包含一个二级标题：## " + name); sections[name] = ""; continue; }
    const start = found[0].index + 1;
    const next = headings.find((x) => x.index > found[0].index && x.level <= 2);
    const end = next ? next.index : lines.length;
    const body = lines.slice(start, end).map((line, offset) => visible[start + offset] ? line : "").join("\n").trim();
    sections[name] = body;
    if (body.replace(/\s/g, "").length < 40) problems.push("## " + name + " 内容不足 40 个非空白字符，无法说明本版改动");
  }
  const changeItems = (sections["更新内容"].match(/^\s*(?:[-*]|[0-9]+\.)\s+\S/gm) || []).length;
  if (changeItems < 3) problems.push("## 更新内容 至少需要 3 条可核对的改动");
  return { ok: problems.length === 0, problems, version: normalized, bytes, sha256: crypto.createHash("sha256").update(text, "utf8").digest("hex"), changeItems };
}

export function readReleaseNotes(version, root = APP_ROOT) {
  const rel = releaseNotesRelativePath(version);
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) return { ok: false, problems: ["缺少本版发布说明：" + rel], file: rel };
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file)); }
  catch (e) { return { ok: false, problems: ["发布说明必须是合法 UTF-8 文本：" + rel], file: rel }; }
  return Object.assign(validateReleaseNotes(version, text), { file: rel });
}

function main() {
  const args = process.argv.slice(2);
  const usage = "用法：node scripts/release-notes.mjs --version <x.y.z> | --tag <vx.y.z>";
  const tagIndex = args.indexOf("--tag");
  if (tagIndex >= 0) {
    const tag = args[tagIndex + 1] || "";
    if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag)) { console.error("发布 tag 必须是 v<主>.<次>.<修>：" + tag); process.exit(2); }
    const version = tag.slice(1);
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, "server", "package.json"), "utf8"));
    if (pkg.version !== version) { console.error("发布 tag v" + version + " 与 server/package.json 版本 " + pkg.version + " 不一致，拒绝构建镜像与发布资产"); process.exit(1); }
    const report = readReleaseNotes(version);
    if (!report.ok) { for (const p of report.problems) console.error("发布说明校验失败：" + p); process.exit(1); }
    console.log(JSON.stringify({ event: "release_tag_verified", tag, version: report.version, packageVersion: pkg.version, file: report.file, bytes: report.bytes, sha256: report.sha256, changeItems: report.changeItems }));
    return;
  }
  const i = args.indexOf("--version");
  if (i < 0 || !args[i + 1]) { console.error(usage); process.exit(2); }
  const report = readReleaseNotes(args[i + 1]);
  if (!report.ok) { for (const p of report.problems) console.error("发布说明校验失败：" + p); process.exit(1); }
  console.log(JSON.stringify({ event: "release_notes_validated", version: report.version, file: report.file, bytes: report.bytes, sha256: report.sha256, changeItems: report.changeItems }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
