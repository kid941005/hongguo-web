#!/usr/bin/env node
// 生成轻量热更新补丁：把 web/、server/ 与 sources/builtin/ 的运行文件打成 tar.gz，并写出 update-manifest.json。
// 发布流程（GitHub Actions 里自动执行）：
//   node scripts/make-update-manifest.mjs --version 0.14.42 --out dist
// 产物：
//   dist/hongguo-web-patch-0.14.42.tar.gz
//   dist/update-manifest.json   ← 作为 Release 资产上传，客户端据此校验与下载
//
// 只打包「允许热更」的文件（见 server/updater.mjs 的 isAllowedPath）：
//   web/**（静态资源）、server/**（运行代码及 vendor/sign/sources/scripts）、sources/builtin/**/*.js
// 永不打包 bootstrap 文件（server/updater.mjs、server/start.mjs），否则失败时无法回滚。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildTarGz, listPayloadFiles, validateManifest, verifyManifestSignature, signManifest, UPDATE_SIGNING_KEY_ID } from "../server/updater.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");

function arg(name, fallback = "") {
  const i = process.argv.indexOf("--" + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith("--") ? v : fallback;
}

const version = String(arg("version", "")).replace(/^v/, "").trim();
const epochArg = arg("source-date-epoch", "");
if (!version) {
  console.error("用法：ota-signing-key 经环境变量 OTA_SIGNING_KEY 提供；node scripts/make-update-manifest.mjs --version <x.y.z> [--out dist] [--notes 文本] [--source-date-epoch 秒]");
  process.exit(1);
}
// 显式固定 tar mtime 与清单 releasedAt，保证同一提交重跑得到相同字节；签名是确定性的 Ed25519。
// 省略时仍取当前时间（本地临时构建）；正式发布必须由 CI 传 --source-date-epoch <提交时间>。
const epoch = epochArg === "" ? Math.floor(Date.now() / 1000) : Number(epochArg);
if (epochArg !== "" && (!/^[1-9][0-9]*$/.test(epochArg) || !Number.isSafeInteger(epoch) || epoch <= 0 || !Number.isFinite(new Date(epoch * 1000).getTime()))) {
  console.error("不合法的时间戳（--source-date-epoch 必须是正整数秒）：" + epochArg);
  process.exit(1);
}
if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(version)) {
  console.error("版本号不合法：" + version);
  process.exit(1);
}
const outDir = path.resolve(APP_ROOT, arg("out", "dist"));
const notes = arg("notes", "");

const files = listPayloadFiles(APP_ROOT);
if (!files.length) {
  console.error("没有找到可打包的运行文件（web/、server/ 与 sources/builtin/）");
  process.exit(1);
}

const entries = files.map((rel) => ({
  path: rel,
  data: fs.readFileSync(path.join(APP_ROOT, rel.split("/").join(path.sep))),
}));
const archive = buildTarGz(entries, { mtime: epoch });
const archiveName = "hongguo-web-patch-" + version + ".tar.gz";
let manifest = {
  schema: 1,
  app: "hongguo-web",
  version,
  releasedAt: new Date(epoch * 1000).toISOString(),
  notes,
  archive: {
    name: archiveName,
    sha256: crypto.createHash("sha256").update(archive).digest("hex"),
    size: archive.length,
  },
  files: entries.map((entry) => ({
    path: entry.path,
    sha256: crypto.createHash("sha256").update(entry.data).digest("hex"),
    size: entry.data.length,
  })),
};
// 发布清单必须由发布者私钥签名；CI 缺失密钥直接失败，禁止静默发出未签名补丁。
const signingKey = String(process.env.OTA_SIGNING_KEY || "").replace(/\\n/g, "\n");
if (signingKey) {
  manifest = signManifest(manifest, signingKey);
  verifyManifestSignature(manifest);
} else if (process.argv.includes("--unsigned") && !process.env.GITHUB_ACTIONS) {
  console.warn("仅本地开发：生成未签名清单，禁止用于正式发布");
} else {
  console.error("缺少 OTA_SIGNING_KEY：无法签名更新清单，已拒绝生成正式发布资产");
  process.exit(1);
}
validateManifest(manifest);
if (signingKey) verifyManifestSignature(manifest);

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, archiveName), archive);
fs.writeFileSync(path.join(outDir, "update-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

console.log(JSON.stringify({
  event: "update_manifest_created",
  version,
  signed: Boolean(signingKey),
  keyId: signingKey ? UPDATE_SIGNING_KEY_ID : "",
  files: manifest.files.length,
  bytes: archive.length,
  archive: path.join(outDir, archiveName),
  manifest: path.join(outDir, "update-manifest.json"),
}));
