import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const modulePath = process.argv[2] || new URL("../device.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const { createDeviceStore } = await import(pathToFileURL(path.resolve(modulePath)).href);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hg-p3-device-"));
let failures = 0;
function check(condition, message) { if (!condition) { failures += 1; console.log("FAIL " + message); } }
let nextId = 100000000000001;
const logs = [];
const logger = (line) => logs.push(line);
const id = (n) => String(n).repeat(12).slice(0, 12);

// 1) 原子写入并保留上一次有效身份为备份。
{
  const file = path.join(root, "atomic", "device.json");
  const a = id(1), b = id(2);
  const store = createDeviceStore({ file, register: async () => ({ device_id: a, iid: id(3) }), logger });
  await store.get();
  fs.writeFileSync(file, JSON.stringify({ device_id: a, iid: id(3), time: 1 }));
  const s2 = createDeviceStore({ file, register: async () => ({ device_id: b, iid: id(4) }), logger, rotateIntervalMs: 0 });
  const r = await s2.rotate("test");
  check(r.rotated === true, "successful rotation returns rotated");
  const main = JSON.parse(fs.readFileSync(file, "utf8"));
  check(main.device_id === b, "atomic primary contains new identity");
  check(fs.existsSync(file + ".bak"), "backup created before replacement");
  if (fs.existsSync(file + ".bak")) check(JSON.parse(fs.readFileSync(file + ".bak", "utf8")).device_id === a, "backup holds previous identity");
  check(fs.readdirSync(path.dirname(file)).every((name) => !name.endsWith(".tmp")), "no temporary file left behind");
}

// 2) 替换阶段被中断时旧主文件不变，临时文件清掉，下一次可重试。
{
  const file = path.join(root, "interrupted", "device.json");
  const a = id(5), b = id(6), c = id(7);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ device_id: a, iid: id(8), time: 1 }));
  let failOnce = true;
  const ops = new Proxy(fs, { get(target, prop) {
    if (prop === "renameSync") return (from, to) => {
      if (failOnce && to === file) { failOnce = false; const error = new Error("injected rename EIO"); error.code = "EIO"; throw error; }
      return target.renameSync(from, to);
    };
    const value = target[prop];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  let registered = 0;
  const store = createDeviceStore({ file, fileOps: ops, register: async () => { registered += 1; return { device_id: registered === 1 ? b : c, iid: id(9) }; }, logger, rotateIntervalMs: 0 });
  const r = await store.rotate("interrupted");
  check(r.rotated === false && r.reason === "error", "rename failure is reported as failed rotation");
  check(JSON.parse(fs.readFileSync(file, "utf8")).device_id === a, "old primary survives interrupted replacement");
  check(fs.readdirSync(path.dirname(file)).every((name) => !name.endsWith(".tmp")), "interrupted write cleans temporary file");
  const retry = await store.rotate("retry");
  check(retry.rotated === true && retry.identity.device_id === c, "rotation can retry immediately after write failure");
  check(JSON.parse(fs.readFileSync(file, "utf8")).device_id === c, "retry atomically installs new identity");
}

// 3) 主文件损坏回退备份，不悄悄注册新设备；两份都坏则显式报错。
{
  const file = path.join(root, "recover", "device.json");
  const a = id(10), b = id(11);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ device_id: a, iid: id(12), time: 1 }));
  const first = createDeviceStore({ file, register: async () => ({ device_id: b, iid: id(13) }), logger, rotateIntervalMs: 0 });
  check((await first.rotate("make backup")).rotated === true, "rotation prepares valid backup");
  fs.writeFileSync(file, "{truncated");
  let registers = 0;
  const recovered = createDeviceStore({ file, register: async () => { registers += 1; return { device_id: b, iid: id(13) }; }, logger });
  const got = await recovered.get();
  check(got.device_id === a && registers === 0, "corrupt primary falls back to backup without registering");
  check(logs.some((line) => line.includes("device_file_recovered")), "backup recovery is logged");
  fs.writeFileSync(file + ".bak", "not json");
  const broken = createDeviceStore({ file, register: async () => { registers += 1; return { device_id: b, iid: id(13) }; }, logger });
  let rejected = "";
  try { await broken.get(); } catch (error) { rejected = error.code || String(error); }
  check(rejected === "DEVICE_IDENTITY_CORRUPT" && registers === 0, "both copies invalid fails explicitly without registering");
}

// 4) 注册失败不提交节流时间戳，立即可重试；并发轮换只允许一个。
{
  const file = path.join(root, "rotate", "device.json");
  let call = 0; let rejectNext = false;
  const store = createDeviceStore({ file, register: async () => { call += 1; if (rejectNext) throw new Error("register down"); return { device_id: String(200000000000000 + call), iid: id(20 + call) }; }, logger, rotateIntervalMs: 60000 });
  await store.get();
  rejectNext = true;
  const failed = await store.rotate("risk");
  check(failed.rotated === false, "registration failure reports failed rotation");
  check(store.stats().lastRotateAt === 0, "failed rotation does not commit throttle timestamp");
  rejectNext = false;
  const good = await store.rotate("risk");
  check(good.rotated === true && store.stats().lastRotateAt > 0, "immediate retry succeeds and commits timestamp");
  const [p1, p2] = await Promise.all([store.rotate("a"), store.rotate("b")]);
  check(p1.rotated === false && p2.rotated === false, "successful rotation still throttles concurrent/rapid retries");
  check(call === 3, "registration ran for get, failed rotate, and one successful retry only");
}

fs.rmSync(root, { recursive: true, force: true });
console.log((failures ? "FAIL" : "PASS") + " p3-device failures=" + failures);
process.exitCode = failures ? 1 : 0;