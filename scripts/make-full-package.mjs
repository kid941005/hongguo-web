#!/usr/bin/env node
// 生成每个正式版本都可长期重建的「完整出厂包」：全部 git 跟踪的源码、配置、测试与文档，
// 加上按本次发布版本生成的 release.json 与 compose.release.yaml。
// 与 make-update-manifest.mjs 的轻量 OTA 补丁不同：完整包不是热更新输入，而是可归档、可审计、
// 可在任意时间构建出同版本镜像的完整来源；构建时把 APP_VERSION 注入镜像与 /app/.factory 出厂基线。
//
// 用法（仓库内，有 git）：node scripts/make-full-package.mjs --version 0.28.0 --repository owner/repo --out dist
// CI（固定 Node 容器内无 git）：额外传 --commit <40位SHA> --source-date-epoch <提交时间> --files-from <NUL分隔的 git ls-files 输出>
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const REPOSITORY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const GENERATED_FILES = ["compose.release.yaml", "release.json"];

function fail(message) {
  throw new Error("完整包生成失败：" + message);
}

function arg(argv, name, fallback = "") {
  const i = argv.indexOf("--" + name);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  return v !== undefined && !v.startsWith("--") ? v : fallback;
}

function validateRelativePath(rel) {
  if (typeof rel !== "string" || !rel) fail("文件路径为空");
  if (rel.includes("\0")) fail("文件路径包含 NUL");
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) fail("文件路径必须是仓库内相对路径：" + rel);
  const parts = rel.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) fail("文件路径包含空段、. 或 ..：" + rel);
  if (rel.includes("\\")) fail("文件路径必须使用 / 分隔：" + rel);
}

// 只写普通文件（typeflag 0）的确定性 ustar：固定 mode 0644、uid/gid 0、root 属主、提交时间。
function buildTar(entries, mtime) {
  const blocks = [];
  for (const entry of entries) {
    const name = entry.path;
    const data = entry.data;
    let prefix = "";
    let short = name;
    if (Buffer.byteLength(name, "utf8") > 100) {
      const idx = name.lastIndexOf("/");
      if (idx <= 0) fail("归档路径过长：" + name);
      prefix = name.slice(0, idx);
      short = name.slice(idx + 1);
      if (Buffer.byteLength(short, "utf8") > 100 || Buffer.byteLength(prefix, "utf8") > 155) fail("归档路径过长：" + name);
    }
    const header = Buffer.alloc(512, 0);
    header.write(short, 0, 100, "utf8");
    header.write((0o644).toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write(mtime.toString(8).padStart(11, "0") + "\0", 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.write("root", 265, 32, "ascii");
    header.write("root", 297, 32, "ascii");
    header.write(prefix, 345, 155, "utf8");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(header);
    if (data.length) blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

export function buildFullPackage({ appRoot = APP_ROOT, version, repository, commit, sourceDateEpoch, files }) {
  const rawVersion = String(version ?? "");
  const ver = rawVersion.startsWith("v") ? rawVersion.slice(1) : rawVersion;
  if (!VERSION_RE.test(ver)) fail("版本号必须是纯 x.y.z：" + String(version));
  const repo = String(repository ?? "");
  if (!REPOSITORY_RE.test(repo)) fail("仓库必须是 owner/repo（仅字母数字与 _ . -）：" + String(repository));
  const sha = String(commit ?? "").toLowerCase();
  if (!COMMIT_RE.test(sha)) fail("提交必须是 40 位小写十六进制 SHA：" + String(commit));
  const epochText = String(sourceDateEpoch ?? "");
  if (!/^\d{1,12}$/.test(epochText)) fail("source-date-epoch 必须是非负整数秒：" + epochText);
  const epoch = Number(epochText);
  if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch > 0o77777777777) fail("source-date-epoch 超出范围：" + epochText);
  if (!Array.isArray(files) || !files.length) fail("没有可打包的 git 跟踪文件");
  const rootDir = "hongguo-web-" + ver;
  const archiveName = "hongguo-web-full-" + ver + ".tar.gz";
  const release = {
    schema: 1,
    app: "hongguo-web",
    package: "full",
    version: ver,
    tag: "v" + ver,
    repository: repo,
    commit: sha,
    sourceDateEpoch: epoch,
    sourceDate: new Date(epoch * 1000).toISOString(),
    archive: archiveName,
  };
  const compose = [
    "# 由 scripts/make-full-package.mjs 按发布版本生成；请勿手改。",
    "# 本文件是叠加在 compose.yaml / compose.host.yaml 之上的本地构建配置（先按基础文件说明设置 TOKEN）：",
    "#   docker compose -f compose.yaml -f compose.release.yaml up -d --build",
    "#   docker compose -f compose.host.yaml -f compose.release.yaml up -d --build",
    "# 需要核显硬编时在末尾再追加 -f compose.gpu.yaml。",
    "services:",
    "  hongguo-web:",
    "    # 本地构建的同版本出厂镜像；APP_VERSION 同时写入镜像元数据与 /app/.factory 出厂基线。",
    "    image: hongguo-web:" + ver,
    "    pull_policy: never",
    "    build:",
    "      context: .",
    "      dockerfile: Dockerfile",
    "      args:",
    "        APP_VERSION: \"" + ver + "\"",
    "        UPDATE_REPO: \"" + repo + "\"",
    "  # 本地源码构建默认不启动镜像自动跟随服务；profiles 只隐藏/不启动本项目的服务，不会停止此前默认部署遗留的运行中容器。",
    "  # 从默认官方部署切换过来前，先执行 docker rm -f hongguo-web-updater（自定义容器名时用实际名称）移除旧更新器，",
    "  # 启动后运行 docker ps 确认没有更新器残留；否则旧更新器会继续拉取 GHCR latest 并覆盖本地构建的镜像。",
    "  # 官方镜像部署（compose.yaml 默认）仍启用该服务；本地构建不要额外启用下面这个 profile。",
    "  docker-updater:",
    "    profiles: [\"local-build-disables-docker-auto-update\"]",
    "",
  ].join("\n");
  const entries = [];
  const seen = new Set();
  for (const raw of files) {
    const rel = typeof raw === "string" ? raw.replace(/\\/g, "/") : raw;
    validateRelativePath(rel);
    if (seen.has(rel)) fail("重复的文件路径：" + rel);
    seen.add(rel);
    if (GENERATED_FILES.includes(rel)) fail("仓库跟踪文件与生成文件重名：" + rel);
    const abs = path.join(appRoot, ...rel.split("/"));
    let st;
    try { st = fs.lstatSync(abs); } catch { fail("找不到跟踪文件：" + rel); }
    if (st.isSymbolicLink() || !st.isFile()) fail("只接受普通文件（拒绝符号链接/目录/设备）：" + rel);
    entries.push({ path: rootDir + "/" + rel, data: fs.readFileSync(abs) });
  }
  entries.push({ path: rootDir + "/compose.release.yaml", data: Buffer.from(compose, "utf8") });
  entries.push({ path: rootDir + "/release.json", data: Buffer.from(JSON.stringify(release, null, 2) + "\n", "utf8") });
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
  const archive = zlib.gzipSync(buildTar(entries, epoch), { level: 9 });
  return { archive, archiveName, release, compose, fileCount: entries.length, sourceFiles: files.length };
}

function git(args) {
  const r = spawnSync("git", args, { cwd: APP_ROOT, maxBuffer: 32 * 1024 * 1024 });
  if (r.error) fail("需要 git 或显式传入 --commit/--source-date-epoch/--files-from：" + r.error.message);
  if (r.status !== 0) fail("git " + args.join(" ") + " 失败：" + String(r.stderr || "").trim());
  return r.stdout;
}

function main() {
  const argv = process.argv.slice(2);
  const version = arg(argv, "version", "");
  const repository = arg(argv, "repository", process.env.GITHUB_REPOSITORY || "");
  let commit = arg(argv, "commit", "");
  let epoch = arg(argv, "source-date-epoch", "");
  const filesFrom = arg(argv, "files-from", "");
  if (!filesFrom) {
    // 默认模式直接读取当前工作树并自动取 HEAD：必须干净且 commit 就是 HEAD，
    // 否则 release.json 记录的提交与实际打包的字节可能不一致（CI 用 --files-from 走干净检出）。
    const dirty = git(["status", "--porcelain", "--untracked-files=all"]).toString("utf8").trim();
    if (dirty) fail("工作树有未提交改动，不能作为发布快照（请先提交，或仅在受控构建中显式传 --files-from）：\n" + dirty);
    const head = git(["rev-parse", "HEAD"]).toString("utf8").trim();
    if (commit && commit.trim().toLowerCase() !== head.toLowerCase()) {
      fail("--commit 与当前 HEAD 不一致：" + commit + " ≠ " + head);
    }
    if (!commit) commit = head;
  }
  if (!commit) commit = git(["rev-parse", "HEAD"]).toString("utf8").trim();
  if (!epoch) epoch = git(["show", "-s", "--format=%ct", commit]).toString("utf8").trim();
  let files;
  if (filesFrom) {
    const raw = fs.readFileSync(path.resolve(APP_ROOT, filesFrom)).toString("utf8");
    files = raw.split("\0");
    if (files.length && files[files.length - 1] === "") files.pop();
  } else {
    files = git(["ls-files", "-z"]).toString("utf8").split("\0").filter(Boolean);
  }
  const outDir = path.resolve(APP_ROOT, arg(argv, "out", "dist"));
  const built = buildFullPackage({ appRoot: APP_ROOT, version, repository, commit, sourceDateEpoch: epoch, files });
  fs.mkdirSync(outDir, { recursive: true });
  const archivePath = path.join(outDir, built.archiveName);
  fs.writeFileSync(archivePath, built.archive);
  console.log(JSON.stringify({
    event: "full_package_created",
    version: built.release.version,
    tag: built.release.tag,
    repository: built.release.repository,
    commit: built.release.commit,
    files: built.fileCount,
    bytes: built.archive.length,
    sha256: crypto.createHash("sha256").update(built.archive).digest("hex"),
    archive: archivePath,
  }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(String(error && error.message || error)); process.exit(1); }
}

export { APP_ROOT };
