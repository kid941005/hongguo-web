// OTA 启动引导：必须在 import index.mjs 之前执行 preflight 与运行层准备。
//
// 两个职责：
//  1) 运行层（runtime overlay）：官方 compose 用 read_only 根文件系统，镜像内的
//     /app/web、/app/server 不可写。所以补丁不写镜像层，而是写 DATA_DIR/runtime/
//     这一份可写副本；本文件启动时从只读出厂基线（/app/.factory）物化运行层，
//     再从运行层加载 index.mjs。镜像升级后基线指纹变化，会自动重建运行层并丢掉旧补丁。
//  2) 启动失败回滚：补丁进程必须在下次重启前留下"已监听成功"标记；只有还没来得及监听
//     就崩溃退出的那次启动才算失败，下次启动先还原备份再加载（preflight）。
//
// 本文件与 updater.mjs 不参与热更新（BOOTSTRAP_FILES）：坏了就没有恢复手段。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initUpdater } from "./updater.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data"));
const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const baseVersion = process.env.APP_VERSION && process.env.APP_VERSION !== "dev"
  ? String(process.env.APP_VERSION)
  : String(pkg.version || "0.0.0");

function log(event, extra) {
  console.log(JSON.stringify({ event, ...(extra || {}) }));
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
    removeQuiet(runtimeDir);
    for (const rel of walkFiles(factoryDir)) {
      if (rel === "factory-meta.json") continue;
      copyFileInto(factoryDir, runtimeDir, rel);
    }
    linkNodeModules(path.join(runtimeDir, "server"));
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.writeFileSync(markerFile, JSON.stringify({ fingerprint, baseVersion, createdAt: new Date().toISOString() }, null, 2) + "\n");
    // 镜像基线变了：旧补丁针对的是旧镜像，全部丢弃；保留用户设置（线路/策略）。
    if (hadRuntime) {
      const updatesDir = path.join(DATA_DIR, "updates");
      for (const name of ["state.json", "pending.json", "staging", "backup"]) removeQuiet(path.join(updatesDir, name));
      log("ota_runtime_rebuilt", { baseVersion });
    } else {
      log("ota_runtime_created", { baseVersion });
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

// 运行层只有 web/ 与 server/，内置源仍在镜像的 /app/sources；显式指回去，
// 否则 index 会按运行层根目录找 sources/builtin 而得到空源列表。
if (appRoot !== ROOT && !process.env.SOURCES_DIR) {
  process.env.SOURCES_DIR = path.join(ROOT, "sources", "builtin");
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
