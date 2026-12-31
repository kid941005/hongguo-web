// OTA 启动引导：必须在 import index.mjs 之前执行 preflight 与运行层准备。
//
// 两个职责：
//  1) 运行层（runtime overlay）：官方 compose 用 read_only 根文件系统，镜像内的
//     /app/web、/app/server 不可写。所以补丁不写镜像层，而是写 DATA_DIR/runtime/
//     这一份可写副本；本文件启动时从只读出厂基线（/app/.factory）物化运行层，
//     再从运行层加载 index.mjs。镜像升级后基线指纹变化，会自动重建运行层并丢掉旧补丁。
//  2) 启动失败回滚：补丁首次监听成功后只记录 readyAt 并开始观察窗口，期间持续探测本机 /health；
//     未监听就退出、探测失败或观察窗口未完成前再次重启，下次启动都会先还原备份再加载（preflight），
//     只有完整通过整个观察窗口才提交生效。
//
// 本文件与 updater.mjs 不参与热更新（BOOTSTRAP_FILES）：坏了就没有恢复手段。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initUpdater, resolveBuiltinSourcesDir } from "./updater.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data"));
const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const baseVersion = process.env.APP_VERSION && process.env.APP_VERSION !== "dev"
  ? String(process.env.APP_VERSION)
  : String(pkg.version || "0.0.0");

function log(event, extra) {
  console.log(JSON.stringify({ event, ...(extra || {}) }));
}


// 占位口令拒绝：compose/README 示例统一使用 CHANGE_ME_ACCESS_TOKEN。任何角色（backend/read/cluster）
// 启动前都必须先校验，绝不允许把示例占位符当成真实访问口令运行；空 TOKEN 仍走受限只读模式。
const TOKEN_PLACEHOLDER_PATTERN = /^(?:CHANGE_ME|REPLACE_ME)(?:_[A-Z0-9]+)*$/i;
const configuredToken = String(process.env.TOKEN || "").trim();
if (TOKEN_PLACEHOLDER_PATTERN.test(configuredToken)) {
  console.error(JSON.stringify({
    event: "token_placeholder_rejected",
    message: "TOKEN 仍是示例占位符（CHANGE_ME_ACCESS_TOKEN），请改为随机长口令后再启动；仅本机只读调试可显式留空 TOKEN",
  }));
  process.exit(1);
}
function walkFiles(dir, prefix = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? prefix + "/" + entry.name : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}
function fingerprintFactory(factoryDir) {
  const hash = crypto.createHash("sha256");
  for (const rel of walkFiles(factoryDir).sort()) {
    hash.update(rel + "\0");
    hash.update(fs.readFileSync(path.join(factoryDir, rel.split("/").join(path.sep))));
    hash.update("\0");
  }
  return hash.digest("hex");
}
function removeQuiet(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best effort */ }
}
function copyFileInto(srcRoot, destRoot, rel) {
  const src = path.join(srcRoot, rel.split("/").join(path.sep));
  const dest = path.join(destRoot, rel.split("/").join(path.sep));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}
function linkNodeModules(runtimeServer) {
  const source = path.join(ROOT, "server", "node_modules");
  if (!fs.existsSync(source)) return;
  const link = path.join(runtimeServer, "node_modules");
  removeQuiet(link);
  try {
    fs.symlinkSync(source, link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    log("ota_runtime_node_modules_failed", { message: String(error.message || error) });
  }
}

// 把只读出厂基线物化成 DATA_DIR/runtime。返回实际运行根目录。
// 运行层重建走“旁路构建 → 换入”而不是先删旧目录再复制：构建失败时旧运行层仍完整，
// 且换入前先使旧 marker 失效并清空全部 OTA 状态，任何时刻崩溃下次启动都会重新物化出厂基线。
function prepareRuntime(factoryDir) {
  const runtimeDir = path.resolve(process.env.UPDATE_RUNTIME_DIR || path.join(DATA_DIR, "runtime"));
  const markerFile = path.join(runtimeDir, ".runtime.json");
  if (!fs.existsSync(path.join(factoryDir, "factory-meta.json"))) return ROOT;

  const fingerprint = fingerprintFactory(factoryDir);
  let marker = null;
  try { marker = JSON.parse(fs.readFileSync(markerFile, "utf8")); } catch { marker = null; }
  const ready = marker && marker.fingerprint === fingerprint && fs.existsSync(path.join(runtimeDir, "server", "index.mjs"));

  if (!ready) {
    const hadRuntime = Boolean(marker);
    const updatesDir = path.join(DATA_DIR, "updates");
    const suffix = process.pid + "-" + crypto.randomBytes(6).toString("hex");
    const buildDir = runtimeDir + ".build-" + suffix;
    const oldDir = runtimeDir + ".old-" + suffix;
    try {
      removeQuiet(buildDir);
      fs.mkdirSync(buildDir, { recursive: true });
      for (const rel of walkFiles(factoryDir)) {
        if (rel === "factory-meta.json") continue;
        copyFileInto(factoryDir, buildDir, rel);
      }
      linkNodeModules(path.join(buildDir, "server"));
      fs.writeFileSync(path.join(buildDir, ".runtime.json"), JSON.stringify({ fingerprint, baseVersion, createdAt: new Date().toISOString() }, null, 2) + "\n");
      // 镜像基线变了（或旧 marker 丢失/损坏）：旧补丁针对的是旧镜像，全部丢弃；保留用户设置（线路/策略）。
      // 先移除旧 marker，确保清理状态后、换入前崩溃也不会把旧运行层误判为 ready。
      removeQuiet(markerFile);
      for (const name of ["state.json", "pending.json", "boot-ready.json", "rollback.json", "staging", "backup"]) removeQuiet(path.join(updatesDir, name));
      let movedOld = false;
      if (fs.existsSync(runtimeDir)) { fs.renameSync(runtimeDir, oldDir); movedOld = true; }
      try {
        fs.renameSync(buildDir, runtimeDir);
      } catch (error) {
        // 换入失败：旧运行层的 marker 已被移除，下次启动会从出厂基线重建，不会继续使用旧补丁。
        if (movedOld) {
          try { fs.renameSync(oldDir, runtimeDir); } catch { removeQuiet(oldDir); }
        }
        throw error;
      }
      removeQuiet(oldDir);
      log(hadRuntime ? "ota_runtime_rebuilt" : "ota_runtime_created", { baseVersion });
    } catch (error) {
      removeQuiet(buildDir);
      throw error;
    }
  }
  // 引导层不在补丁包里，但运行层必须能 import 到它。这里不复制 updater.mjs，而是写一个
  // 转发模块指向镜像里的同一份文件：ESM 以解析后的绝对路径做模块标识，只有指向同一文件，
  // start.mjs 里 initUpdater 的单例才会被运行层里的 index.mjs 看到（否则会二次 preflight 误回滚）。
  fs.mkdirSync(path.join(runtimeDir, "server"), { recursive: true });
  fs.writeFileSync(
    path.join(runtimeDir, "server", "updater.mjs"),
    "// 由 server/start.mjs 在启动时生成，转发到镜像内不可变的引导层。\n" +
      "export * from " + JSON.stringify(pathToFileURL(path.join(ROOT, "server", "updater.mjs")).href) + ";\n",
  );
  return runtimeDir;
}

const clusterRole = String(process.env.HG_ROLE || "").trim();
const webConcurrency = Math.max(1, Math.floor(Number(process.env.WEB_CONCURRENCY || 1) || 1));
if (clusterRole === "read") {
  // 只读副本由主进程直接以运行层路径启动；不做运行层物化/OTA preflight，也不碰数据库与写状态。
  const readRoot = process.env.HG_APP_ROOT ? path.resolve(process.env.HG_APP_ROOT) : ROOT;
  await import(pathToFileURL(path.join(readRoot, "server", "read-worker.mjs")).href);
} else if (!clusterRole && webConcurrency > 1) {
  // 可选多进程：仅目录读副本横向扩展；单实例语义、并发上限与 OTA 闸门不变。
  try {
    const { runCluster } = await import("./cluster.mjs");
    await runCluster({ root: ROOT, dataDir: DATA_DIR, concurrency: webConcurrency });
  } catch (error) {
    console.error(JSON.stringify({ event: "cluster_start_failed", message: String((error && error.message) || error) }));
    process.exit(1);
  }
} else {
let appRoot = ROOT;
const factoryDir = String(process.env.UPDATE_FACTORY_DIR || "").trim();
try {
  if (factoryDir) appRoot = prepareRuntime(path.resolve(factoryDir));
} catch (error) {
  console.error(JSON.stringify({ event: "ota_runtime_failed", message: String((error && error.message) || error) }));
  process.exit(1);
}

// 内置源与运行层一起热更新；镜像默认 SOURCES_DIR 在物化后的运行层里自动改指向 appRoot。
// 仅显式覆盖为其他自定义目录时才继续读取外部路径。
if (appRoot !== ROOT) {
  process.env.SOURCES_DIR = resolveBuiltinSourcesDir({ root: ROOT, appRoot, configured: process.env.SOURCES_DIR });
}

const updater = initUpdater({ appRoot, dataDir: DATA_DIR, baseVersion });
try {
  const result = await updater.preflight();
  if (result.rolledBack) {
    console.warn(JSON.stringify({ event: "ota_boot_rolled_back", version: result.version || "" }));
  } else if (result.pending) {
    console.warn(JSON.stringify({ event: "ota_boot_pending", version: result.version || "" }));
  }
  await import(pathToFileURL(path.join(appRoot, "server", "index.mjs")).href);
} catch (error) {
  console.error(JSON.stringify({
    event: "start_failed",
    message: String((error && error.message) || error),
    stack: String((error && error.stack) || "").slice(0, 2000),
  }));
  process.exit(1);
}
}
