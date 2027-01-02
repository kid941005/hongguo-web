#!/usr/bin/env node
// P15：每个正式版本发布的完整出厂包。
// 纯离线验证：确定性归档/元数据/本地构建配置、校验与路径防护、CLI 契约；不启动 Docker、不联网。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(APP_ROOT, "scripts", "make-full-package.mjs");
const { buildFullPackage } = await import(pathToFileURL(SCRIPT).href);
const NODE = process.execPath;
const TAR = process.platform === "win32" ? "C:/Program Files/Git/usr/bin/tar.exe" : "tar";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "hg-full-package-"));
const FIXTURE = path.join(TMP, "fixture");
let assertions = 0;
function ok(value, message) { assert.ok(value, message); assertions += 1; }
function eq(actual, expected, message) { assert.deepStrictEqual(actual, expected, message); assertions += 1; }
function rejects(fn, pattern, message) { assert.throws(fn, pattern, message); assertions += 1; }
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// 解析自己生成的 POSIX ustar（只含普通文件），同时验证头校验和。
function parseTar(tar) {
  const entries = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const h = tar.subarray(offset, offset + 512);
    if (h.every((b) => b === 0)) break;
    eq(h.toString("ascii", 257, 263), "ustar\0", "ustar magic");
    eq(h.toString("ascii", 263, 265), "00", "ustar version");
    eq(h.toString("ascii", 156, 157), "0", "普通文件 typeflag");
    eq(h.toString("ascii", 100, 108), "0000644\0", "固定文件模式");
    eq(h.toString("ascii", 108, 116), "0000000\0", "固定 uid");
    eq(h.toString("ascii", 116, 124), "0000000\0", "固定 gid");
    eq(h.toString("ascii", 265, 269), "root", "属主 root");
    const stored = parseInt(h.toString("ascii", 148, 156).replace(/\0.*$/s, "").trim(), 8);
    const copy = Buffer.from(h);
    copy.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of copy) sum += b;
    eq(stored, sum, "tar header checksum");
    const trim = (buf) => { const i = buf.indexOf(0); return buf.subarray(0, i < 0 ? buf.length : i).toString("utf8"); };
    const name = trim(h.subarray(0, 100));
    const prefix = trim(h.subarray(345, 500));
    const size = parseInt(h.toString("ascii", 124, 136).replace(/\0.*$/s, "").trim(), 8);
    const mtime = parseInt(h.toString("ascii", 136, 148).replace(/\0.*$/s, "").trim(), 8);
    offset += 512;
    const data = Buffer.from(tar.subarray(offset, offset + size));
    entries.push({ path: prefix ? prefix + "/" + name : name, size, mtime, data });
    offset += Math.ceil(size / 512) * 512;
  }
  eq(tar.subarray(offset).every((b) => b === 0), true, "归档尾部只有零填充");
  return entries;
}

const VERSION = "0.28.0";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const EPOCH = "1798761600";
const LONG_PATH = "docs/" + "很长的目录".repeat(5) + "/" + "x".repeat(80) + ".txt";
const BINARY = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const SOURCE = {
  "README.md": Buffer.from("# 演示仓库\n", "utf8"),
  "docs/发布说明 中文.md": Buffer.from("# 完整出厂包\n中文与空格路径必须原样还原。\n", "utf8"),
  [LONG_PATH]: Buffer.from("长路径内容\n", "utf8"),
  "src/nested/app.js": BINARY,
  "server/package.json": Buffer.from("{\"name\":\"demo\"}\n", "utf8"),
};
const FILES = Object.keys(SOURCE);
for (const rel of FILES) {
  const abs = path.join(FIXTURE, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, SOURCE[rel]);
}
fs.mkdirSync(path.join(FIXTURE, "empty-dir"));
const BASE = { appRoot: FIXTURE, version: VERSION, repository: "kid941005/hongguo-web", commit: COMMIT, sourceDateEpoch: EPOCH, files: FILES };

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log("PASS " + name); }
  catch (error) { failures.push({ name, error }); console.log("FAIL " + name + " :: " + String(error && error.message || error)); }
}

let built;
await test("确定性归档：相同输入字节一致，版本/提交/时间变化会改变归档与元数据", () => {
  built = buildFullPackage(BASE);
  const again = buildFullPackage(BASE);
  eq(built.archiveName, "hongguo-web-full-0.28.0.tar.gz");
  eq(sha256(built.archive), sha256(again.archive), "相同输入必须得到完全相同的字节");
  eq(built.fileCount, FILES.length + 2);
  eq(built.sourceFiles, FILES.length);
  const prefixed = buildFullPackage({ ...BASE, version: "v0.28.0" });
  eq(sha256(prefixed.archive), sha256(built.archive), "v 前缀归一后应一致");
  eq(prefixed.release.version, VERSION);
  const otherVersion = buildFullPackage({ ...BASE, version: "0.28.1" });
  ok(sha256(otherVersion.archive) !== sha256(built.archive), "版本变化必须改变归档");
  ok(otherVersion.release.tag === "v0.28.1" && otherVersion.release.archive === "hongguo-web-full-0.28.1.tar.gz");
  const otherEpoch = buildFullPackage({ ...BASE, sourceDateEpoch: String(Number(EPOCH) + 1) });
  ok(sha256(otherEpoch.archive) !== sha256(built.archive), "提交时间变化必须改变归档");
  eq(otherEpoch.release.sourceDate, new Date((Number(EPOCH) + 1) * 1000).toISOString());
  const otherCommit = buildFullPackage({ ...BASE, commit: "f".repeat(40) });
  eq(otherCommit.release.commit, "f".repeat(40));
  ok(sha256(otherCommit.archive) !== sha256(built.archive));
  const upper = buildFullPackage({ ...BASE, commit: COMMIT.toUpperCase() });
  eq(upper.release.commit, COMMIT, "提交 SHA 归一为小写");
});

await test("归档内容：只含 root 前缀下的跟踪文件 + 两份生成文件，按 UTF-8 路径排序，mtime 固定为提交时间", () => {
  const tar = zlib.gunzipSync(built.archive);
  const entries = parseTar(tar);
  eq(entries.length, FILES.length + 2);
  eq(tar.length % 512, 0);
  const root = "hongguo-web-" + VERSION + "/";
  ok(entries.every((e) => e.path.startsWith(root)), "所有条目位于同一版本根目录");
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
  eq(entries.map((e) => e.path), sorted.map((e) => e.path), "归档顺序必须确定");
  const byRel = new Map(entries.map((e) => [e.path.slice(root.length), e]));
  eq(byRel.size, FILES.length + 2, "不能有重复条目");
  for (const rel of FILES) {
    const e = byRel.get(rel);
    ok(e, "缺少源文件 " + rel);
    eq(e.data, SOURCE[rel], "文件内容必须逐字节一致：" + rel);
    eq(e.size, SOURCE[rel].length);
    eq(e.mtime, Number(EPOCH), "mtime 取提交时间");
  }
  ok(!entries.some((e) => e.path.includes("empty-dir")), "未跟踪目录不打包");
  ok(entries.some((e) => e.path.includes("很长的目录")), "超长 UTF-8 路径应通过 ustar prefix 拆分保留");
  eq(byRel.get("release.json").data, Buffer.from(JSON.stringify(built.release, null, 2) + "\n"), "release.json 原样写入");
  eq(byRel.get("compose.release.yaml").data, Buffer.from(built.compose), "compose.release.yaml 原样写入");
});

await test("release.json：版本、tag、仓库、提交、时间、归档名均为发布元数据", () => {
  const parsed = JSON.parse(JSON.stringify(built.release));
  eq(parsed, {
    schema: 1, app: "hongguo-web", package: "full", version: VERSION, tag: "v" + VERSION,
    repository: "kid941005/hongguo-web", commit: COMMIT, sourceDateEpoch: Number(EPOCH),
    sourceDate: new Date(Number(EPOCH) * 1000).toISOString(), archive: "hongguo-web-full-" + VERSION + ".tar.gz",
  });
});

await test("compose.release.yaml：本地同版本镜像、禁用拉取、注入 APP_VERSION/UPDATE_REPO，不携带口令", () => {
  const c = built.compose;
  ok(c.includes("image: hongguo-web:" + VERSION));
  ok(c.includes("pull_policy: never"));
  ok(c.includes("dockerfile: Dockerfile"));
  ok(c.includes("APP_VERSION: \"" + VERSION + "\""));
  ok(c.includes("UPDATE_REPO: \"kid941005/hongguo-web\""));
  ok(!/^\s*(?:TOKEN|PASSWORD|SECRET)\s*:/mi.test(c) && !c.includes("environment:"), "生成配置不得写入口令配置");
  ok(c.includes("-f compose.yaml -f compose.release.yaml up -d --build"));
  ok(c.includes("-f compose.host.yaml -f compose.release.yaml up -d --build"));
  ok(c.includes("-f compose.gpu.yaml"));
  ok(c.includes("  docker-updater:\n    profiles: [\"local-build-disables-docker-auto-update\"]"), "完整包本地构建默认停用镜像自动跟随，且不写环境变量/口令");
  ok(c.includes("docker rm -f hongguo-web-updater"), "生成配置必须提醒先移除默认部署遗留的旧更新器");
  ok(c.includes("不会停止此前默认部署遗留的运行中容器") && c.includes("docker ps"), "生成配置必须说明 profile 不会停止旧容器，并要求确认无残留");
  ok(c.includes("继续拉取 GHCR latest 并覆盖本地构建"), "生成配置必须说明旧更新器残留会覆盖本地构建");
});

await test("归档可完整解包并逐字节还原（含中文/空格/超长路径/二进制）", () => {
  // CI 的固定 node:22 镜像没有 tar，因此用纯 Node 解出归档并逐字节校验；有系统 tar 时再做一次交叉验证。
  const rootName = "hongguo-web-" + VERSION;
  const verifyTree = (root) => {
    for (const rel of FILES) eq(fs.readFileSync(path.join(root, ...rel.split("/"))), SOURCE[rel], "解包内容：" + rel);
    eq(JSON.parse(fs.readFileSync(path.join(root, "release.json"), "utf8")), JSON.parse(JSON.stringify(built.release)));
    eq(fs.readFileSync(path.join(root, "compose.release.yaml"), "utf8"), built.compose);
    const names = [];
    const walk = (dir, rel) => { for (const d of fs.readdirSync(dir, { withFileTypes: true })) { const p = rel ? rel + "/" + d.name : d.name; if (d.isDirectory()) walk(path.join(dir, d.name), p); else names.push(p); } };
    walk(root, "");
    eq(names.sort(), [...FILES, "compose.release.yaml", "release.json"].sort());
  };
  const entries = parseTar(zlib.gunzipSync(built.archive));
  const nodeOut = path.join(TMP, "extract-node");
  for (const e of entries) {
    ok(e.path.startsWith(rootName + "/"), "条目必须位于版本根目录");
    const parts = e.path.split("/");
    ok(parts.every((part) => part !== "" && part !== "." && part !== ".."), "拒绝越界条目路径");
    const abs = path.join(nodeOut, ...parts);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, e.data);
  }
  verifyTree(path.join(nodeOut, rootName));
  const probe = spawnSync(TAR, ["--version"], { encoding: "utf8" });
  if (!probe.error && probe.status === 0) {
    fs.writeFileSync(path.join(TMP, "package.tar.gz"), built.archive);
    fs.mkdirSync(path.join(TMP, "extract-tar"), { recursive: true });
    const r = spawnSync(TAR, ["-xzf", "package.tar.gz", "-C", "extract-tar"], { cwd: TMP, encoding: "utf8" });
    eq(r.status, 0, "tar 解包失败：" + r.stderr);
    verifyTree(path.join(TMP, "extract-tar", rootName));
  }
});

await test("参数与路径防护：版本/仓库/提交/时间/文件清单与生成文件冲突全部拒绝", () => {
  rejects(() => buildFullPackage({ ...BASE, version: "" }), /版本号必须是纯 x\.y\.z/);
  rejects(() => buildFullPackage({ ...BASE, version: "1.2" }), /版本号必须是纯 x\.y\.z/);
  rejects(() => buildFullPackage({ ...BASE, version: "1.2.3-rc.1" }), /版本号必须是纯 x\.y\.z/);
  rejects(() => buildFullPackage({ ...BASE, version: "1.2.3\n" }), /版本号必须是纯 x\.y\.z/);
  rejects(() => buildFullPackage({ ...BASE, version: "v1.2.3/../../x" }), /版本号必须是纯 x\.y\.z/);
  rejects(() => buildFullPackage({ ...BASE, repository: "" }), /仓库必须是 owner\/repo/);
  rejects(() => buildFullPackage({ ...BASE, repository: "onlyowner" }), /仓库必须是 owner\/repo/);
  rejects(() => buildFullPackage({ ...BASE, repository: "a/b/c" }), /仓库必须是 owner\/repo/);
  rejects(() => buildFullPackage({ ...BASE, repository: "a b/c" }), /仓库必须是 owner\/repo/);
  rejects(() => buildFullPackage({ ...BASE, repository: "../x" }), /仓库必须是 owner\/repo/);
  rejects(() => buildFullPackage({ ...BASE, commit: "abc123" }), /提交必须是 40 位/);
  rejects(() => buildFullPackage({ ...BASE, commit: "g".repeat(40) }), /提交必须是 40 位/);
  rejects(() => buildFullPackage({ ...BASE, sourceDateEpoch: "" }), /source-date-epoch 必须是非负整数秒/);
  rejects(() => buildFullPackage({ ...BASE, sourceDateEpoch: "-1" }), /source-date-epoch 必须是非负整数秒/);
  rejects(() => buildFullPackage({ ...BASE, sourceDateEpoch: "1.5" }), /source-date-epoch 必须是非负整数秒/);
  rejects(() => buildFullPackage({ ...BASE, sourceDateEpoch: "8589934592" }), /source-date-epoch 超出范围/);
  rejects(() => buildFullPackage({ ...BASE, sourceDateEpoch: "999999999999999999999" }), /source-date-epoch 必须是非负整数秒/);
  rejects(() => buildFullPackage({ ...BASE, files: [] }), /没有可打包/);
  rejects(() => buildFullPackage({ ...BASE, files: undefined }), /没有可打包/);
  rejects(() => buildFullPackage({ ...BASE, files: ["/etc/passwd"] }), /必须是仓库内相对路径/);
  rejects(() => buildFullPackage({ ...BASE, files: ["C:/Windows/win.ini"] }), /必须是仓库内相对路径/);
  rejects(() => buildFullPackage({ ...BASE, files: ["a//b"] }), /空段、\. 或 \.\./);
  rejects(() => buildFullPackage({ ...BASE, files: ["./README.md"] }), /空段、\. 或 \.\./);
  rejects(() => buildFullPackage({ ...BASE, files: ["docs/../README.md"] }), /空段、\. 或 \.\./);
  rejects(() => buildFullPackage({ ...BASE, files: ["README.md", "README.md"] }), /重复的文件路径/);
  rejects(() => buildFullPackage({ ...BASE, files: ["README.md", "docs/../README.md"] }), /空段、\. 或 \.\./);
  rejects(() => buildFullPackage({ ...BASE, files: ["not-there.txt"] }), /找不到跟踪文件/);
  rejects(() => buildFullPackage({ ...BASE, files: ["empty-dir"] }), /只接受普通文件/);
  rejects(() => buildFullPackage({ ...BASE, files: ["release.json"] }), /与生成文件重名/);
  rejects(() => buildFullPackage({ ...BASE, files: ["compose.release.yaml"] }), /与生成文件重名/);
  rejects(() => buildFullPackage({ ...BASE, files: ["a\0b"] }), /NUL/);
  rejects(() => buildFullPackage({ ...BASE, files: [42] }), /文件路径为空/);
  // Windows 风格分隔符会先归一为 /，但真实文件仍须存在。
  const normalized = buildFullPackage({ ...BASE, files: ["docs\\发布说明 中文.md"] });
  eq(normalized.sourceFiles, 1);
  eq(normalized.fileCount, 3);
});

await test("CLI：真实仓库文件、显式提交参数、NUL 清单与绝对输出目录；日志 SHA-256 与产物一致", () => {
  // 显式提供提交与时间：CI 固定容器没有 git 二进制，--files-from 模式也不得依赖 git。
  const commit = COMMIT;
  ok(/^[0-9a-f]{40}$/.test(commit));
  const list = path.join(TMP, "files.nul");
  const repoFiles = ["README.md", "compose.yaml", "compose.host.yaml", "server/package.json", ".github/workflows/docker.yml", "scripts/make-full-package.mjs"];
  fs.writeFileSync(list, repoFiles.join("\0") + "\0");
  const out = path.join(TMP, "cli-out");
  const r = spawnSync(NODE, [SCRIPT, "--version", VERSION, "--repository", "kid941005/hongguo-web", "--commit", commit, "--source-date-epoch", EPOCH, "--files-from", list, "--out", out], { cwd: TMP, encoding: "utf8" });
  eq(r.status, 0, "CLI 失败：" + r.stderr);
  const event = JSON.parse(r.stdout.trim());
  eq(event.event, "full_package_created");
  eq(event.version, VERSION);
  eq(event.tag, "v" + VERSION);
  eq(event.repository, "kid941005/hongguo-web");
  eq(event.commit, commit);
  eq(event.files, repoFiles.length + 2);
  const archive = fs.readFileSync(path.join(out, "hongguo-web-full-" + VERSION + ".tar.gz"));
  eq(event.bytes, archive.length);
  eq(event.sha256, sha256(archive));
  const entries = parseTar(zlib.gunzipSync(archive));
  ok(entries.some((e) => e.path.endsWith("/scripts/make-full-package.mjs")), "生成器自身随完整包发布");
  const release = JSON.parse(entries.find((e) => e.path.endsWith("/release.json")).data.toString("utf8"));
  eq(release.commit, commit);
  eq(release.sourceDateEpoch, Number(EPOCH));
  const badOut = path.join(TMP, "bad-out");
  const bad = spawnSync(NODE, [SCRIPT, "--version", "0.28", "--repository", "kid941005/hongguo-web", "--commit", commit, "--source-date-epoch", EPOCH, "--files-from", list, "--out", badOut], { cwd: TMP, encoding: "utf8" });
  eq(bad.status, 1, "非法版本必须非零退出");
  ok(/版本号必须是纯 x\.y\.z/.test(bad.stderr));
  eq(fs.existsSync(badOut), false, "失败不得留下输出目录");
});

await test("工作流与文档：tag 发布同时生成完整包并作为第三个不可变资产", () => {
  const wf = fs.readFileSync(path.join(APP_ROOT, ".github", "workflows", "docker.yml"), "utf8");
  const release = wf.slice(wf.indexOf("  release:"));
  ok(release.includes("name: Publish full package and OTA patch (tag only)"));
  ok(release.includes("node scripts/make-full-package.mjs"));
  // 补丁步骤的 root 容器会创建 root 拥有的 dist；文件清单必须写在工作区根目录，不能再写 dist（否则 runner 重定向报 Permission denied）。
  ok(release.includes("--files-from full-package-files.nul"));
  ok(release.includes("git ls-files -z > full-package-files.nul"));
  ok(!release.includes("> dist/full-package-files.nul") && !release.includes("--files-from dist/full-package-files.nul"));
  ok(release.includes("gh release create \"${tag}\" \"${patch}\" \"${manifest}\" \"${full}\""));
  ok(release.indexOf("Build update patch") < release.indexOf("Build full release package") && release.indexOf("Build full release package") < release.indexOf("Publish update assets to release"));
  const readme = fs.readFileSync(path.join(APP_ROOT, "README.md"), "utf8");
  ok(readme.includes("hongguo-web-full-<版本>.tar.gz"));
  ok(readme.includes("compose.release.yaml"));
  ok(readme.includes("release.json"));
  ok(readme.includes("docker rm -f hongguo-web-updater"), "README 完整包命令必须包含移除旧更新器的步骤");
  ok(readme.includes("只阻止这次 compose 启动更新器") && readme.includes("--remove-orphans"), "README 必须如实说明 profile 不清理旧容器");
  ok(readme.includes("确认只有本地构建的主应用，没有旧的 hongguo-web-updater"), "README 必须要求确认没有旧更新器残留");
  ok(readme.includes("宽限期**不包含完整拉取耗时**") && readme.includes("docker_updater_stop_before_switch"), "README 必须准确描述 SIGTERM 宽限期与拉取时间边界");
  ok(readme.includes("更新器当前只匿名拉取公开镜像，不支持私有镜像认证"), "README 必须如实说明不支持私有镜像认证");
});


fs.rmSync(TMP, { recursive: true, force: true });
console.log("p15-full-package: " + passed + " passed, " + failures.length + " failed, " + assertions + " assertions");
if (failures.length) { for (const f of failures) console.error("FAILED " + f.name + " :: " + String(f.error && f.error.stack || f.error)); process.exitCode = 1; }
