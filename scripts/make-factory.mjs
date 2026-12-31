#!/usr/bin/env node
// 构建镜像时生成「出厂基线」：把当前镜像里的 web/、server/ 与 sources/builtin/ 运行文件复制到 /app/.factory。
// 之后在线补丁只覆盖运行层里的 web/、server/、sources/builtin/；执行「恢复为镜像出厂版本」时，
// updater 从这里把原文件拷回去。因此这个目录必须随镜像一起构建，不能等首次启动再快照，
// 否则用户升级镜像后仍会恢复到旧镜像的基线。
//
// 用法：node scripts/make-factory.mjs <appRoot> <factoryDir>
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const appRoot = path.resolve(process.argv[2] || ".");
const factoryDir = path.resolve(process.argv[3] || path.join(appRoot, ".factory"));
const updaterUrl = pathToFileURL(path.join(appRoot, "server", "updater.mjs")).href;
const { listFactoryFiles } = await import(updaterUrl);

const files = listFactoryFiles(appRoot);
if (!files.length) {
  console.error("没有找到可打包的运行文件");
  process.exit(1);
}
fs.rmSync(factoryDir, { recursive: true, force: true });
for (const rel of files) {
  const src = path.join(appRoot, rel.split("/").join(path.sep));
  const dest = path.join(factoryDir, rel.split("/").join(path.sep));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  fs.chmodSync(dest, 0o644);
}
fs.writeFileSync(
  path.join(factoryDir, "factory-meta.json"),
  JSON.stringify({ version: process.env.APP_VERSION || "", createdAt: new Date().toISOString(), files: files.length }, null, 2) + "\n",
);
console.log(JSON.stringify({ event: "factory_created", files: files.length, dir: factoryDir }));
