#!/usr/bin/env node
// P13：内置源随 OTA 发布、运行层解析、回滚与恢复出厂保持一致。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildTarGz, createUpdater, isAllowedPath, listFactoryFiles, listPayloadFiles,
  resolveBuiltinSourcesDir, signManifest, verifyManifestSignature,
} from "../updater.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let assertions = 0;
function ok(value, message) { assert.ok(value, message); assertions += 1; }
function eq(actual, expected, message) { assert.deepStrictEqual(actual, expected, message); assertions += 1; }
function write(root, rel, content) {
  const file = path.join(root, rel.split("/").join(path.sep));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}
function read(root, rel) { return fs.readFileSync(path.join(root, rel.split("/").join(path.sep)), "utf8"); }
const exists = (root, rel) => fs.existsSync(path.join(root, rel.split("/").join(path.sep)));
const BUILTINS = ["niuniu", "qimao", "xifan", "xingya"].map((id) => "sources/builtin/" + id + ".js");

// 1. 白名单只多出 sources/builtin 的直接 JS 源，文档、配置、嵌套目录和用户源不进补丁。
for (const rel of [...BUILTINS, "sources/builtin/new-source.js"]) ok(isAllowedPath(rel), "应允许内置源：" + rel);
for (const rel of [
  "sources/builtin/README.md", "sources/builtin/niuniu.json", "sources/builtin/.env", "sources/builtin/nested/a.js",
  "sources/builtin/node_modules/pkg/a.js", "sources/builtin/node_modules/a.js", "sources/builtin/../user.js",
  "sources/user.js", "sources/niuniu.js", "sources/builtin", "sources/builtin/", "./sources/builtin/a.js",
]) ok(!isAllowedPath(rel), "不应允许打包：" + rel);
ok(isAllowedPath("sources\\builtin\\niuniu.js"), "反斜杠清单路径按既定规则归一化后进入同一白名单");
ok(!isAllowedPath("sources\\builtin\\..\\user.js"), "反斜杠路径穿越仍被拒绝");
ok(!isAllowedPath("server/updater.mjs") && !isAllowedPath("server/start.mjs"), "引导文件仍然禁止热更新");

// 2. 真实仓库payload及出厂清单都含四个内置源；派生同步均由同一文件清单驱动。
const payload = listPayloadFiles(ROOT);
const payloadSources = payload.filter((rel) => rel.startsWith("sources/"));
eq(payloadSources, BUILTINS, "真实 OTA 清单应恰好包含四个内置源");
ok(payloadSources.every((rel) => isAllowedPath(rel)), "清单中的内置源全部通过白名单校验");
const factoryFiles = listFactoryFiles(ROOT);
ok(payload.every((rel) => factoryFiles.includes(rel)), "出厂清单应包含全部 OTA 运行文件");
for (const rel of BUILTINS) ok(factoryFiles.includes(rel), "出厂清单缺少：" + rel);

// 3. 运行层定位：未配置或沿用镜像默认 SOURCES_DIR 时自动读取 appRoot 下的新副本；自定义外部目录保留。
const imageRoot = path.join(os.tmpdir(), "hg-p13-image", "app");
const runtimeRoot = path.join(os.tmpdir(), "hg-p13-data", "runtime");
const imageDefault = path.join(imageRoot, "sources", "builtin");
const runtimeDefault = path.join(runtimeRoot, "sources", "builtin");
const custom = path.resolve(os.tmpdir(), "hg-p13-custom-sources");
eq(resolveBuiltinSourcesDir({ root: imageRoot, appRoot: runtimeRoot }), runtimeDefault, "未配置时定位运行层副本");
eq(resolveBuiltinSourcesDir({ root: imageRoot, appRoot: runtimeRoot, configured: "" }), runtimeDefault, "空配置定位运行层副本");
eq(resolveBuiltinSourcesDir({ root: imageRoot, appRoot: runtimeRoot, configured: imageDefault }), runtimeDefault, "镜像默认 SOURCES_DIR 自动改指运行层副本");
eq(resolveBuiltinSourcesDir({ root: imageRoot, appRoot: runtimeRoot, configured: imageDefault + path.sep }), runtimeDefault, "带尾斜杠的镜像默认路径也自动重定向");
eq(resolveBuiltinSourcesDir({ root: imageRoot, appRoot: runtimeRoot, configured: custom }), custom, "显式自定义外部源目录保持不变");
eq(resolveBuiltinSourcesDir({ root: imageRoot, appRoot: runtimeRoot, configured: custom + path.sep }), custom + path.sep, "自定义配置原样返回");
eq(resolveBuiltinSourcesDir({ root: imageRoot }), path.join(imageRoot, "sources", "builtin"), "镜像直跑未物化时使用镜像内置源");
eq(resolveBuiltinSourcesDir({ root: imageRoot, configured: undefined }), path.join(imageRoot, "sources", "builtin"), "镜像直跑未配置时使用镜像内置源");
eq(resolveBuiltinSourcesDir({ root: imageRoot, appRoot: runtimeRoot, configured: imageRoot + "2/sources/builtin" }), imageRoot + "2/sources/builtin", "仅相同目录才重定向，不误伤相似前缀");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p13-"));
const updaters = [];
const makeUpdater = (appRoot, dataDir, factoryDir, publicPem) => {
  const updater = createUpdater({
    appRoot, dataDir, baseVersion: "0.25.0", logger: () => {}, restart: () => {}, publicKey: publicPem,
    fetchImpl: async () => { throw new Error("本测试只验证离线手动上传，不应联网"); },
    env: { UPDATE_REPO: "", UPDATE_MANIFEST_URL: "", UPDATE_RESTART: "0", UPDATE_ALLOW_UNSIGNED: "0", UPDATE_FACTORY_DIR: factoryDir },
  });
  updaters.push(updater);
  return updater;
};

try {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const publicPem = publicKey.export({ type: "spki", format: "pem" });

  // 4. 真实 make-update-manifest 脚本生成离线补丁应含四个源；测试用临时密钥签名（不接触生产私钥），真实 make-factory 脚本打包模板的出厂基线。
  const dist = path.join(tmp, "dist");
  const built = spawnSync(process.execPath, [path.join(ROOT, "scripts", "make-update-manifest.mjs"), "--version", "0.25.1", "--out", dist, "--unsigned"], {
    cwd: ROOT, encoding: "utf8", timeout: 60000, windowsHide: true,
    env: { ...process.env, OTA_SIGNING_KEY: "", GITHUB_ACTIONS: "", APP_VERSION: "0.25.1" },
  });
  assert.equal(built.status, 0, "生成离线打包补丁失败：" + (built.stderr || built.error)); assertions += 1;
  const builtInfo = JSON.parse(built.stdout.trim().split(/\r?\n/).pop());
  ok(builtInfo.signed === false && builtInfo.keyId === "", "离线开发模式生成未签名清单，不冒用发布者身份");
  eq(builtInfo.files, payload.length, "CLI 打包文件数与共享白名单清单一致");
  const manifestRaw = JSON.parse(fs.readFileSync(path.join(dist, "update-manifest.json"), "utf8"));
  const archive = fs.readFileSync(path.join(dist, manifestRaw.archive.name));
  ok(manifestRaw.signature === undefined, "离线清单不自带签名");
  const manifest = signManifest(manifestRaw, privatePem);
  ok(verifyManifestSignature(manifest, publicPem), "测试临时密钥签名后可由对应测试公钥验证");
  for (const rel of BUILTINS) ok(manifest.files.some((item) => item.path === rel), "真实补丁清单缺少内置源：" + rel);
  eq(manifest.files.filter((item) => item.path.startsWith("sources/")).map((item) => item.path), BUILTINS, "真实补丁只含四个内置源 JS，不含其他 sources 文件");

  const appRoot = path.join(tmp, "app");
  const dataDir = path.join(tmp, "data");
  const factoryDir = path.join(tmp, "factory");
  const OLD_WEB = "console.log('web-old-baseline');\n";
  const OLD_INDEX = "<!doctype html><title>factory baseline</title>\n";
  const OLD_NIUNIU = "var spider = { id: 'niuniu', name: '牛牛旧版', version: '1.0.0' };\n";
  write(appRoot, "web/app.js", OLD_WEB);
  write(appRoot, "web/index.html", OLD_INDEX);
  write(appRoot, "web/keep.txt", "user data must survive");
  write(appRoot, "sources/builtin/niuniu.js", OLD_NIUNIU);
  // make-factory.mjs 从传入的 appRoot 导入 updater；仅补齐它需要的代码，出厂清单仍由白名单决定。
  write(appRoot, "server/updater.mjs", fs.readFileSync(path.join(ROOT, "server", "updater.mjs")));
  write(appRoot, "server/update-limits.mjs", fs.readFileSync(path.join(ROOT, "server", "update-limits.mjs")));
  write(appRoot, "sources/builtin/notes.md", "not a source");
  write(appRoot, "sources/builtin/debug.json", "{}");
  write(appRoot, "sources/builtin/nested/a.js", "var x = 1;");
  write(appRoot, "sources/builtin/node_modules/pkg/a.js", "var x = 1;");
  write(appRoot, "sources/other.js", "var x = 1;");
  const made = spawnSync(process.execPath, [path.join(ROOT, "scripts", "make-factory.mjs"), appRoot, factoryDir], {
    encoding: "utf8", timeout: 30000, windowsHide: true, env: { ...process.env, APP_VERSION: "0.25.0", UPDATE_REPO: "kid941005/hongguo-web" },
  });
  assert.equal(made.status, 0, "生成出厂基线失败：" + (made.stderr || made.error)); assertions += 1;
  eq(read(factoryDir, "sources/builtin/niuniu.js"), OLD_NIUNIU, "镜像出厂基线应保存旧版内置源");
  eq(read(factoryDir, "web/app.js"), OLD_WEB, "镜像出厂基线应保存旧版 Web");
  ok(exists(factoryDir, "server/update-limits.mjs"), "出厂基线仍包含普通 server 运行文件");
  for (const rel of ["sources/builtin/notes.md", "sources/builtin/debug.json", "sources/builtin/nested/a.js", "sources/builtin/node_modules/pkg/a.js", "sources/other.js", "server/updater.mjs"]) {
    ok(!exists(factoryDir, rel), "出厂基线不应包含：" + rel);
  }
  const meta = JSON.parse(read(factoryDir, "factory-meta.json"));
  eq(meta.version, "0.25.0", "出厂基线记录镜像构建版本");
  eq(meta.files, listFactoryFiles(appRoot).length, "出厂基线文件数与清单一致");

  // 5. 拒绝未签名/被改动的清单，且不触碰运行层任何文件。
  const up0 = makeUpdater(appRoot, dataDir, factoryDir, publicPem);
  assert.throws(() => up0.startUploadedApply({ manifest: { ...manifest, version: "9.9.9" }, archive }), (error) => error && error.code === "UPDATE_BAD_MANIFEST" && /签名校验失败/.test(error.message)); assertions += 1;
  ok(!exists(appRoot, "sources/builtin/qimao.js"), "验签失败的请求不写入内置源");
  eq(read(appRoot, "sources/builtin/niuniu.js"), OLD_NIUNIU, "验签失败后旧内置源保持不变");
  eq(up0.status().pending, null, "验签失败不产生 pending");

  // 6. 手动上传路径（与在线发布共用验签/解包/哈希/语法检查/备份事务）把真实补丁的四个内置源写入运行层。
  const up1 = makeUpdater(appRoot, dataDir, factoryDir, publicPem);
  const started = up1.startUploadedApply({ manifest, archive });
  ok(started.ok && started.started && started.version === "0.25.1", "真实签署补丁开始应用");
  eq(up1.status().job.phase, "restart_required", "补丁写入完成后等待重启生效");
  eq(up1.status().job.error, "", "应用过程无错误");
  await new Promise((resolve) => setImmediate(resolve));
  eq(up1.status().job.error, "", "异步应用任务正常结束");
  eq(up1.status().pending && up1.status().pending.version, "0.25.1", "写入后 pending 记录目标版本");
  for (const rel of BUILTINS) eq(read(appRoot, rel), read(ROOT, rel), "运行层内置源应更新为补丁内容：" + rel);
  eq(read(appRoot, "web/app.js"), read(ROOT, "web/app.js"), "运行层 Web 同步更新");
  eq(read(appRoot, "web/keep.txt"), "user data must survive", "用户文件不受热更新影响");
  eq(read(appRoot, "sources/builtin/notes.md"), "not a source", "补丁不覆盖运行层现有非白名单文档");
  eq(read(appRoot, "sources/other.js"), "var x = 1;", "补丁不覆盖用户或非内置源文件");
  up1.stopScheduler();

  // 7. 重启后确认健康（标记生效），随后手动回滚：旧 niuniu 必须回来，补丁新增的其他内置源必须删除。
  const up2 = makeUpdater(appRoot, dataDir, factoryDir, publicPem);
  const booted = await up2.preflight();
  ok(booted.pending === true && booted.version === "0.25.1", "重启后 preflight 识别补丁待确认");
  up2.markHealthy();
  eq(up2.status().version, "0.25.1", "健康确认后生效版本为补丁版本");
  eq(up2.status().applied.length, 1, "健康确认后记录一次生效补丁");
  await up2.rollback();
  eq(read(appRoot, "sources/builtin/niuniu.js"), OLD_NIUNIU, "回滚应备份恢复旧版 niuniu");
  for (const rel of ["sources/builtin/qimao.js", "sources/builtin/xifan.js", "sources/builtin/xingya.js"]) ok(!exists(appRoot, rel), "回滚应删除补丁新增文件：" + rel);
  eq(read(appRoot, "web/app.js"), OLD_WEB, "回滚同时恢复 Web 旧版");
  eq(read(appRoot, "web/index.html"), OLD_INDEX, "回滚恢复 Web 首页旧版");
  ok(!exists(appRoot, "server/index.mjs") && !exists(appRoot, "server/cluster.mjs"), "回滚删除补丁新增的普通 server 文件");
  ok(exists(appRoot, "server/update-limits.mjs"), "运行层既有 server 文件仍保留");
  eq(read(appRoot, "web/keep.txt"), "user data must survive", "回滚不改用户文件");
  eq(up2.status().applied.length, 0, "回滚后无已应用补丁");
  up2.stopScheduler();

  // 8. 再次热更新并健康确认，然后恢复出厂：运行层内置源和 Web 都应回到镜像构建时的 factory 基线。
  const up3 = makeUpdater(appRoot, dataDir, factoryDir, publicPem);
  const startedAgain = up3.startUploadedApply({ manifest, archive });
  ok(startedAgain.started, "回滚后仍可再次热更新");
  eq(up3.status().job.phase, "restart_required", "第二次热更新同步完成");
  eq(read(appRoot, "sources/builtin/niuniu.js"), read(ROOT, "sources/builtin/niuniu.js"), "第二次热更新后 niuniu 为新版");
  up3.stopScheduler();
  const up4 = makeUpdater(appRoot, dataDir, factoryDir, publicPem);
  const bootedAgain = await up4.preflight();
  ok(bootedAgain.pending === true, "第二次热更新重启待确认");
  up4.markHealthy();
  eq(up4.status().applied.length, 1, "第二次生效记录存在");
  await up4.restoreFactory("FACTORY_RESET");
  eq(read(appRoot, "sources/builtin/niuniu.js"), OLD_NIUNIU, "恢复出厂应从 factory 还原旧版内置源");
  for (const rel of ["sources/builtin/qimao.js", "sources/builtin/xifan.js", "sources/builtin/xingya.js"]) ok(!exists(appRoot, rel), "恢复出厂应删除补丁新增的内置源：" + rel);
  eq(read(appRoot, "web/app.js"), OLD_WEB, "恢复出厂还原旧版 Web");
  eq(read(appRoot, "web/index.html"), OLD_INDEX, "恢复出厂还原旧版首页");
  eq(up4.status().version, "0.25.0", "恢复出厂后版本回到底层基线");
  eq(up4.status().applied.length, 0, "恢复出厂后清空已应用补丁列表");
  eq(read(factoryDir, "sources/builtin/niuniu.js"), OLD_NIUNIU, "恢复出厂不破坏只读出厂快照本身");
  up4.stopScheduler();

  // 9. 独立归档边界：仅内置源 JS 的补丁可以过 manifest 校验；夹带文档/嵌套目录会被拒绝。
  const srcBytes = Buffer.from("var spider = { id: 'niuniu', name: '新版', version: '1.2.0' };\n");
  const miniArchive = buildTarGz([{ path: "sources/builtin/niuniu.js", data: srcBytes }], { mtime: 1700000000 });
  ok(miniArchive.length > 0, "可生成只含内置源的补丁归档");
  for (const bad of ["sources/builtin/README.md", "sources/builtin/nested/a.js", "sources/user.js", "sources/builtin/niuniu.json"]) ok(!isAllowedPath(bad), "边界文件保持拒绝：" + bad);
} finally {
  for (const updater of updaters) { try { updater.stopScheduler(); } catch { /* 清理不掩盖失败原因 */ } }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows 短暂句柄占用不掩盖测试结果 */ }
}
console.log("PASS p13-ota-builtin-sources: " + assertions + " assertions");
