#!/usr/bin/env node
// P7 工具链专项：发布冒烟脚本行为（mock 实例）、可信代理 XFF 解析单元验证、CI 工作流最小权限/固定依赖静态护栏、README 默认值一致性。
// 仅使用 Node 内置模块；不联网、不启动真实浏览器/ffmpeg。用法：node server/tests/p7-tooling-smoke.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..", "..");
const SMOKE = path.join(APP_ROOT, "server", "scripts", "smoke.mjs");
const WORKFLOW = path.join(APP_ROOT, ".github", "workflows", "docker.yml");
const README = path.join(APP_ROOT, "README.md");
const COMPOSE = path.join(APP_ROOT, "compose.yaml");
const COMPOSE_HOST = path.join(APP_ROOT, "compose.host.yaml");
const COMPOSE_GPU = path.join(APP_ROOT, "compose.gpu.yaml");
const RESOLVER = path.join(APP_ROOT, "scripts", "resolve-image-tags.sh");
const BASH = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
const { resolveClientIp } = await import(pathToFileURL(path.join(APP_ROOT, "server", "http.mjs")).href);

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("PASS " + name);
  } catch (error) {
    failures.push({ name, error });
    console.log("FAIL " + name + " :: " + String(error && error.message || error));
  }
}

// ---------- 1) 可信代理下 XFF 解析（纯函数，显式 options，不依赖进程环境） ----------
const proxyCases = [
  { name: "未开启 trustProxy 时忽略 XFF，直接取 socket 对端", remote: "127.0.0.1", xff: "203.0.113.9", options: { trustProxy: false, trustedProxies: "127.0.0.1" }, expect: "127.0.0.1" },
  { name: "对端是受信代理时取 XFF 中的客户端地址", remote: "127.0.0.1", xff: "203.0.113.9", options: { trustProxy: true, trustedProxies: "127.0.0.1" }, expect: "203.0.113.9" },
  { name: "对端不是受信代理时忽略整条 XFF", remote: "198.51.100.10", xff: "203.0.113.9", options: { trustProxy: true, trustedProxies: "127.0.0.1" }, expect: "198.51.100.10" },
  { name: "客户端伪造的最左段 XFF 不被采信，取最右非受信跳", remote: "10.0.0.5", xff: "1.2.3.4, 203.0.113.9", options: { trustProxy: true, trustedProxies: "10.0.0.0/8" }, expect: "203.0.113.9" },
  { name: "多跳受信代理链从右往左剥离受信跳", remote: "10.0.0.5", xff: "198.51.100.7, 203.0.113.9", options: { trustProxy: true, trustedProxies: "10.0.0.0/8,203.0.113.0/24" }, expect: "198.51.100.7" },
  { name: "整条 XFF 都是受信代理时取最左地址", remote: "10.0.0.5", xff: "10.1.2.3, 10.2.3.4", options: { trustProxy: true, trustedProxies: "10.0.0.0/8" }, expect: "10.1.2.3" },
  { name: "XFF 最右条目非法时立即停止并回退到对端", remote: "10.0.0.5", xff: "203.0.113.9, not-an-ip", options: { trustProxy: true, trustedProxies: "10.0.0.0/8" }, expect: "10.0.0.5" },
  { name: "trustProxy 开启但可信列表为空时不采信 XFF", remote: "127.0.0.1", xff: "203.0.113.9", options: { trustProxy: true, trustedProxies: "" }, expect: "127.0.0.1" },
  { name: "IPv4-mapped IPv6 对端与 IPv6 客户端地址", remote: "::ffff:127.0.0.1", xff: "2001:db8::1", options: { trustProxy: true, trustedProxies: "127.0.0.1" }, expect: "2001:db8::1" },
];
for (const c of proxyCases) {
  await test("resolveClientIp: " + c.name, () => {
    assert.equal(resolveClientIp(c.remote, c.xff, c.options), c.expect);
  });
}

// ---------- 2) smoke.mjs：静态护栏 + 对 mock 实例的行为断言 ----------
await test("smoke.mjs: 全部 HTTP 请求走统一 request()（仅一处 fetch），且带 AbortSignal 超时", () => {
  const src = fs.readFileSync(SMOKE, "utf8");
  assert.equal((src.match(/\bfetch\(/g) || []).length, 1, "fetch( 应只在 request() 中出现一次");
  assert.match(src, /AbortSignal\.timeout\(TIMEOUT_MS\)/);
  assert.match(src, /SMOKE_TIMEOUT_MS/);
});

let mode = "secure";
const sockets = new Set();
const mock = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const send = (status, body) => {
    if (res.writableEnded) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/health") return send(200, { ok: true, version: "0.0.0-test", active: "src1", sources: 1 });
  if (url.pathname === "/api/sources") return send(200, { active: "src1", sources: [{ id: "src1" }] });
  if (url.pathname === "/api/home") return send(200, { items: [{ id: 1 }] });
  if (url.pathname === "/api/for-you") {
    if (mode === "hang-foryou") return; // 故意不响应，验证 POST 请求同样受超时保护
    return send(200, { items: [{ id: 1 }], basis: { mode: "popular" } });
  }
  if (url.pathname === "/api/sources/src1/health") return send(200, { ok: true, ms: 1, playback: { ok: true, total: 16 } });
  if (url.pathname === "/api/alerts") return send(200, { enabled: true, status: "ok", checks: 1 });
  if (url.pathname === "/api/metrics") {
    if (mode === "token") return send(401, { code: "TOKEN_REQUIRED", error: "服务访问口令不正确" });
    if (mode === "open-plain") {
      // 漏洞形态：不带 XFF 直接放行管理接口，只有带 XFF 时才 403。旧版 smoke 会误判通过。
      if (!req.headers["x-forwarded-for"]) return send(200, { ok: true, metrics: {} });
      return send(403, { code: "PROTECTED", error: "forbidden" });
    }
    if (mode === "wrong-code") return send(403, { code: "UNAUTHORIZED", error: "forbidden" });
    return send(403, { code: "PROTECTED", error: "管理操作需要访问口令：请设置 TOKEN 环境变量后重试" });
  }
  send(404, { code: "NOT_FOUND", error: "not found" });
});
mock.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const baseUrl = "http://127.0.0.1:" + mock.address().port;

function runSmoke(nextMode, env = {}) {
  mode = nextMode;
  const started = Date.now();
  // 必须异步 spawn：spawnSync 会阻塞本进程事件循环，导致同进程的 mock http server 无法应答。
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SMOKE], {
      env: { ...process.env, BASE: baseUrl, SMOKE_TIMEOUT_MS: "1500", ...env },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, stdout, stderr, ms: Date.now() - started });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ status: null, error: new Error("runSmoke 外层 30s 超时") });
    }, 30000);
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (error) => finish({ status: null, error }));
    child.on("close", (code) => finish({ status: code }));
  });
}

try {
  await test("smoke.mjs: 安全实例（无 TOKEN，无/带伪造 XFF 均 403 PROTECTED）→ 7/7 通过", async () => {
    const r = await runSmoke("secure");
    assert.equal(r.status, 0, "exit=" + r.status + " stdout=" + r.stdout + " stderr=" + r.stderr);
    assert.match(r.stdout, /^PASS\s+admin-xff\b/m);
    assert.match(r.stdout, /无\/伪造 XFF 均 403 PROTECTED/);
    assert.match(r.stdout, /SMOKE OK: 7\/7/);
  });

  await test("smoke.mjs: 无 XFF 放行 200 而仅带 XFF 才 403 的开放实例必须 FAIL（旧断言漏洞回归）", async () => {
    const r = await runSmoke("open-plain");
    assert.equal(r.status, 1, "开放实例必须被冒烟判失败: " + r.stdout);
    assert.match(r.stdout, /^FAIL\s+admin-xff\b/m);
    assert.match(r.stdout, /无 X-Forwarded-For 期望 403，实际 200/);
    assert.match(r.stdout, /SMOKE FAILED: 1\/7/);
  });

  await test("smoke.mjs: 403 但业务码不是 PROTECTED 时 FAIL", async () => {
    const r = await runSmoke("wrong-code");
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /^FAIL\s+admin-xff\b/m);
    assert.match(r.stdout, /业务码不是 PROTECTED/);
  });

  await test("smoke.mjs: TOKEN 已配置（401 TOKEN_REQUIRED）时 admin-xff 明确 skip", async () => {
    const r = await runSmoke("token");
    assert.equal(r.status, 0, "exit=" + r.status + " stdout=" + r.stdout);
    assert.match(r.stdout, /^PASS\s+admin-xff\b/m);
    assert.match(r.stdout, /skip: TOKEN 已配置（无口令 401 TOKEN_REQUIRED）/);
  });

  await test("smoke.mjs: 挂起的 POST /api/for-you 在 SMOKE_TIMEOUT_MS 后超时失败而非无限等待", async () => {
    const r = await runSmoke("hang-foryou", { SMOKE_TIMEOUT_MS: "300" });
    assert.equal(r.status, 1, "超时场景应失败: " + r.stdout);
    assert.match(r.stdout, /^FAIL\s+for-you\b/m);
    assert.match(r.stdout, /POST \/api\/for-you 超时（300ms）/);
    assert.match(r.stdout, /SMOKE FAILED: 1\/7/);
    assert.ok(r.ms < 15000, "应在超时后很快结束，实际 " + r.ms + "ms");
  });
} finally {
  mock.closeAllConnections?.();
  await new Promise((resolve) => mock.close(() => resolve()));
}

// ---------- 3) CI 工作流静态护栏（不依赖 YAML 解析库） ----------
const wf = fs.readFileSync(WORKFLOW, "utf8");
const wfLines = wf.split(/\r?\n/);
const jobsIndex = wfLines.findIndex((l) => /^jobs:\s*$/.test(l));
const topLevel = jobsIndex < 0 ? "" : wfLines.slice(0, jobsIndex).join("\n");
const jobs = {};
{
  let current = null;
  for (let i = jobsIndex + 1; i < wfLines.length && jobsIndex >= 0; i += 1) {
    const line = wfLines[i];
    const m = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) { current = m[1]; jobs[current] = []; continue; }
    if (/^ {0,2}\S/.test(line)) { current = null; continue; }
    if (current) jobs[current].push(line);
  }
}
const block = (name) => (jobs[name] || []).join("\n");
// 去掉整行注释，只对可执行配置/脚本断言（注释里允许写“绝不使用 --clobber”等说明）。
function stripComments(text) {
  return text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n");
}

function runBlocks(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const rest = m[2].trim();
    if (rest && !rest.startsWith("|") && !rest.startsWith(">")) { out.push({ line: i + 1, text: rest }); continue; }
    const collected = [];
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const ln = lines[j];
      if (ln.trim() === "") { collected.push(""); continue; }
      const ind = ln.search(/\S/);
      if (ind <= indent) break;
      collected.push(ln);
    }
    out.push({ line: i + 1, text: collected.join("\n") });
    i = j - 1;
  }
  return out;
}

await test("CI: 顶层 permissions 为空，写权限只按 job 授予", () => {
  assert.match(topLevel, /^permissions:\s*\{\}\s*$/m);
  assert.doesNotMatch(topLevel, /write/);
  assert.deepEqual(Object.keys(jobs).sort(), ["image", "release", "verify"]);
});

await test("CI: verify 为只读 job，含 selftest、全部专项与 pnpm audit --prod --audit-level=high 门禁", () => {
  const b = block("verify");
  assert.match(b, /permissions:\s*\n\s+contents: read\b/);
  assert.doesNotMatch(b, /write/);
  assert.match(b, /name: Validate release tag/);
  assert.match(b, /不能包含换行/, "tag 校验必须显式拒绝多行输入（grep 按行匹配会放过第一行合法的注入串）");
  assert.ok(b.includes("grep -Eq '^v[0-9]+\\.[0-9]+\\.[0-9]+$'"), "缺少发布 tag 的 v<x>.<y>.<z> 校验");
  assert.ok(b.indexOf("Validate release tag") < b.indexOf("actions/checkout@"), "tag 校验必须在 checkout/构建之前");
  assert.match(b, /node server\/selftest\.mjs/);
  assert.match(b, /for t in server\/tests\/\*\.mjs/);
  assert.match(b, /pnpm audit --prod --audit-level=high/);
  assert.match(b, /pnpm install --prod --frozen-lockfile/);
  assert.match(b, /corepack enable/);
});

await test("CI: 无未校验 npx；所有 uses 固定 40 位 commit SHA；checkout 不持久化凭据", () => {
  assert.doesNotMatch(wf, /\bnpx\b/);
  const uses = wfLines.filter((l) => /^\s*(?:-\s+)?uses:/.test(l));
  assert.ok(uses.length >= 6, "uses 数量异常: " + uses.length);
  for (const line of uses) assert.match(line, /^\s*(?:-\s+)?uses:\s*[^@\s]+@[0-9a-f]{40}\s*(#.*)?$/, "未固定 SHA: " + line);
  const checkouts = (wf.match(/actions\/checkout@/g) || []).length;
  const persisted = (wf.match(/persist-credentials: false/g) || []).length;
  assert.ok(checkouts >= 2, "checkout 次数异常: " + checkouts);
  assert.equal(persisted, checkouts, "每个 checkout 都要 persist-credentials: false");
});

await test("CI: 顶层 concurrency 按 github.ref 分组且不取消进行中；release 有独立全局互斥 ota-release", () => {
  assert.match(topLevel, /^concurrency:\s*\n\s+group: docker-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\s*\n\s+cancel-in-progress: false\s*$/m);
  assert.match(topLevel, /github\.ref/, "顶层并发组必须包含 github.ref");
  const b = block("release");
  assert.match(b, /^\s+concurrency:\s*\n\s+group: ota-release\s*\n\s+cancel-in-progress: false\s*$/m, "release 必须有独立全局互斥组 ota-release 且 cancel-in-progress: false");
});

await test("CI: image job 仅 main 或 push 的 v* tag 运行；非 tag 仅 main→edge；持有 packages: write 不持有 contents: write", () => {
  const b = block("image");
  assert.match(b, /needs: verify\b/);
  assert.match(b, /permissions:\s*\n\s+contents: read\s*\n\s+packages: write\b/);
  assert.doesNotMatch(b, /contents: write/);
  assert.match(b, /^ {4}if: github\.ref == 'refs\/heads\/main' \|\| \(github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)\)\s*$/m, "image job 必须限制为 main 或 push 的 v* tag");
  assert.match(b, /bash scripts\/resolve-image-tags\.sh/, "镜像标签解析必须由可离线测试的发布脚本统一决定");
  assert.match(b, /GH_TOKEN: \$\{\{ github\.token \}\}/, "读取已发布 Release 使用只读 job token");
  const resolver = fs.readFileSync(RESOLVER, "utf8");
  assert.match(resolver, /if \[ "\$\{REF_TYPE\}" != "branch" \] \|\| \[ "\$\{REF_NAME\}" != "main" \]; then/, "非 tag 分支必须只接受 main");
  assert.match(resolver, /echo "拒绝为非 main 分支\/非 v\* tag 构建镜像/, "其他 ref 必须明确失败而不是产出 edge");
  assert.match(resolver, /ghcr\.io/);
  assert.match(resolver, /docker\.io/);
  assert.match(resolver, /version=edge/);
  assert.match(resolver, /\$\{ghcr\}:edge/);
  assert.match(b, /push: true/);
  assert.match(b, /type=gha/);
  assert.match(topLevel, /branches: \[main\]/);
  assert.match(topLevel, /tags: \["v\*"\]/);
  assert.match(block("verify"), /grep -Eq '\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$'/, "tag 纯 x.y.z 校验必须在 verify 中先执行");
  assert.doesNotMatch(b, /^ {4}if: startsWith\(github\.ref/m, "image job 不能只在 tag 上跑（main push 也要构建 edge）");
});

await test("CI: resolve-image-tags.sh 跟随最高已发布版本推进 latest，重跑旧 tag 不得让 latest 倒退", () => {
  const run = (env) => {
    const r = spawnSync(BASH, [RESOLVER], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "", ...env } });
    assert.equal(r.status, 0, "resolver 失败: " + r.stderr);
    return Object.fromEntries(r.stdout.trim().split(/\r?\n/).map((l) => {
      const i = l.indexOf("=");
      return [l.slice(0, i), l.slice(i + 1)];
    }));
  };
  const repo = "kid941005/hongguo-web";
  const gh = "ghcr.io/" + repo;
  const dh = "docker.io/" + repo;
  const main = run({ REF_TYPE: "branch", REF_NAME: "main", REPOSITORY: repo, DOCKERHUB_USERNAME: "kid941005", RELEASED_TAGS: "v0.24.0\n" });
  assert.equal(main.version, "edge");
  assert.equal(main.tags, gh + ":edge," + dh + ":edge");
  assert.equal(main.publish_latest, "false");

  const fresh = run({ REF_TYPE: "tag", REF_NAME: "v0.25.0", REPOSITORY: repo, DOCKERHUB_USERNAME: "kid941005", RELEASED_TAGS: "v0.24.0\nv0.23.0\n" });
  assert.equal(fresh.version, "0.25.0");
  assert.equal(fresh.tags, gh + ":0.25.0," + gh + ":latest," + dh + ":0.25.0," + dh + ":latest");
  assert.equal(fresh.publish_latest, "true");

  const same = run({ REF_TYPE: "tag", REF_NAME: "v0.24.0", REPOSITORY: repo, DOCKERHUB_USERNAME: "kid941005", RELEASED_TAGS: "v0.24.0\nv0.23.0\n" });
  assert.equal(same.publish_latest, "true", "重跑当前最高已发布版本仍应保证 latest 指向它");

  const old = run({ REF_TYPE: "tag", REF_NAME: "v0.15.0", REPOSITORY: repo, DOCKERHUB_USERNAME: "kid941005", RELEASED_TAGS: "v0.24.0\nv0.23.0\n" });
  assert.equal(old.version, "0.15.0");
  assert.equal(old.tags, gh + ":0.15.0," + dh + ":0.15.0", "旧 tag 只可推版本号标签，不能推 latest");
  assert.doesNotMatch(old.tags, /:latest(?:,|$)/);
  assert.equal(old.publish_latest, "false");

  const numeric = run({ REF_TYPE: "tag", REF_NAME: "v0.10.0", REPOSITORY: repo, RELEASED_TAGS: "v0.9.0\n" });
  assert.equal(numeric.publish_latest, "true", "版本必须按数值比较（0.10.0 新于 0.9.0），不能按字典序");
  assert.equal(numeric.tags, gh + ":0.10.0," + gh + ":latest", "未配置 Docker Hub 用户名时只推 GHCR");

  const first = run({ REF_TYPE: "tag", REF_NAME: "v0.1.0", REPOSITORY: repo, RELEASED_TAGS: "" });
  assert.equal(first.publish_latest, "true", "尚无 Release 时首个发布必须能建立 latest");
  const resolver = fs.readFileSync(RESOLVER, "utf8");
  assert.match(resolver, /gh release list --repo "\$\{REPOSITORY\}" --limit 1000 --json tagName,isDraft,isPrerelease/);
  assert.match(resolver, /select\(\.isDraft == false and \.isPrerelease == false\)/, "草稿与预发布不得参与 latest 版本判定");
});

await test("CI: image 输出不可变 digest 到 job output 与 Summary，不把可变 tag 当作验收依据", () => {
  const b = block("image");
  assert.match(b, /^ {4}outputs:\s*\n\s+digest: \$\{\{ steps\.digest\.outputs\.digest \}\}/m, "image job 必须输出 digest");
  assert.match(b, /id: digest/);
  assert.match(b, /DIGEST: \$\{\{ steps\.build\.outputs\.digest \}\}/);
  assert.match(b, /sha256:\*\) digest_hex=/);
  assert.match(b, /echo "digest=\$\{DIGEST\}"/);
  assert.match(b, /GITHUB_STEP_SUMMARY/);
  assert.match(b, /@\$\{DIGEST\}/);
  assert.match(b, /可变别名/);
});

await test("CI: release job 仅 push 的 v* tag、needs [verify, image]、environment: ota-release、只持有 contents: write", () => {
  const b = block("release");
  assert.match(b, /if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.match(b, /needs: \[verify, image\]/);
  assert.match(b, /^ {4}environment: ota-release\s*$/m, "release job 必须绑定 ota-release 环境");
  assert.match(b, /permissions:\s*\n\s+contents: write\b/);
  assert.doesNotMatch(b, /packages: write/);
  assert.match(b, /scripts\/make-update-manifest\.mjs/);
  assert.match(b, /scripts\/make-full-package\.mjs/, "release 必须生成每版完整出厂包");
  assert.match(b, /gh release upload/);
  assert.match(b, /gh release create/);
  assert.match(b, /OTA_SIGNING_KEY/);
  assert.doesNotMatch(block("verify") + block("image"), /OTA_SIGNING_KEY|secrets\.OTA_SIGNING_KEY/, "签名密钥不得暴露给 verify/image");
  assert.equal((wf.match(/secrets\.OTA_SIGNING_KEY/g) || []).length, 1, "OTA_SIGNING_KEY 只应在 release 的签名步骤引用一次");
});

await test("CI: release 在签名前 fetch origin main 并校验 GITHUB_SHA 是 origin/main 祖先，失败不接触签名密钥", () => {
  const b = block("release");
  assert.match(b, /fetch-depth: 0/);
  const idxAncestor = b.indexOf("Verify tag commit is an ancestor of origin/main");
  const idxBuild = b.indexOf("name: Build update patch");
  const idxSecret = b.indexOf("secrets.OTA_SIGNING_KEY");
  assert.ok(idxAncestor > 0 && idxBuild > idxAncestor, "祖先校验必须在 Build update patch 之前");
  assert.ok(idxSecret > idxBuild, "OTA_SIGNING_KEY 只能出现在祖先校验之后的签名步骤");
  const keyLineStart = b.lastIndexOf("\n", idxSecret);
  assert.doesNotMatch(b.slice(0, keyLineStart), /OTA_SIGNING_KEY/, "签名步骤的 env 之前不得出现 OTA_SIGNING_KEY");
  assert.match(b, /git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main/);
  assert.match(b, /git merge-base --is-ancestor "\$\{GITHUB_SHA\}" refs\/remotes\/origin\/main/);
  assert.match(b, /不是 origin\/main 的祖先/);
  assert.match(b, /exit 1/);
});

await test("CI: 已存在 Release 禁止 --clobber；下载已发布资产比对 SHA-256，一致跳过、不一致失败保留旧资产", () => {
  const b = block("release");
  const code = stripComments(b);
  assert.doesNotMatch(code, /--clobber/, "可执行脚本中不得出现 --clobber");
  assert.doesNotMatch(wf, /gh release (?:upload|create)[^\n]*--clobber/, "工作流不得用 --clobber 覆盖资产");
  assert.match(code, /gh release view "\$\{tag\}" >\/dev\/null 2>&1/);
  assert.match(code, /gh release download "\$\{tag\}" --pattern "\$\{name\}" --dir "\$\{existing_dir\}"/);
  assert.match(code, /local_sha="\$\(sha256sum "\$\{f\}" \| awk '\{print \$1\}'\)"/);
  assert.match(code, /published_sha="\$\(sha256sum "\$\{existing_dir\}\/\$\{name\}" \| awk '\{print \$1\}'\)"/);
  assert.match(code, /if \[ "\$\{local_sha\}" != "\$\{published_sha\}" \]; then/);
  assert.match(code, /拒绝覆盖：已发布资产[^\n]*\n\s+exit 1/, "摘要不一致必须非零退出并保留旧资产");
  assert.match(code, /已发布资产一致，跳过/);
  assert.ok(code.indexOf("已发布资产一致，跳过") < code.indexOf("gh release upload"), "必须先完成全部摘要校验再补传缺失资产");
  assert.match(code, /gh release upload "\$\{tag\}" \$\{missing\}/);
  assert.match(code, /gh release create "\$\{tag\}" "\$\{patch\}" "\$\{manifest\}" "\$\{full\}"/);
  assert.match(code, /full="dist\/hongguo-web-full-\$\{VERSION\}\.tar\.gz"/, "完整包资产必须进入不可变校验与发布清单");
  assert.equal((code.match(/for f in "\$\{patch\}" "\$\{manifest\}" "\$\{full\}"; do/g) || []).length, 2, "存在性检查与已发布资产校验都必须包含完整包");
});

await test("F07: 基础 compose.yaml 不映射 GPU 设备、默认 x264、TOKEN 非空占位、无环境文件/变量插值、端口只绑回环", () => {
  const c = fs.readFileSync(COMPOSE, "utf8");
  const code = stripComments(c);
  assert.doesNotMatch(c, /\/dev\/dri/, "基础 compose 不得出现 /dev/dri（含注释）");
  assert.doesNotMatch(code, /^\s*(?:devices|group_add|env_file):/m, "基础 compose 不得映射设备/加 GPU 组/读 env_file");
  assert.match(code, /^\s+TRANSCODE_ENCODER:\s*"x264"\s*$/m, "基础 compose 默认编码器必须是 x264");
  assert.match(code, /^\s+TOKEN:\s*CHANGE_ME_ACCESS_TOKEN\s*$/m, "TOKEN 必须是非空占位符 CHANGE_ME_ACCESS_TOKEN");
  assert.doesNotMatch(code, /^\s+TOKEN:\s*""\s*$/m, "基础 compose 的 TOKEN 不得为空串");
  assert.doesNotMatch(c, /\$\{/, "基础 compose 不得使用 ${} 变量插值");
  assert.doesNotMatch(c, /(?:^|\s)\.env\b|env_file|DRI_RENDER_GID/m, "基础 compose 不得依赖或引导 .env / DRI_RENDER_GID（process.env 是容器内读取环境变量，不算）");
  assert.match(code, /^\s+- "127\.0\.0\.1:8787:8787"\s*$/m, "基础 compose 端口必须直接写死并只绑回环");
  assert.match(code, /^\s+PORT:\s*"8787"\s*(?:#.*)?$/m);
  assert.match(code, /^\s+HOST:\s*"0\.0\.0\.0"\s*(?:#.*)?$/m);
  assert.match(code, /^\s+image:\s+ghcr\.io\/kid941005\/hongguo-web:latest\s*$/m, "默认镜像必须跟随 latest 别名");
  assert.match(code, /^\s+pull_policy:\s+always\s*$/m, "正式部署每次 up 都必须查询远端最新摘要");
  assert.match(c, /必须把下面的 CHANGE_ME_ACCESS_TOKEN 改成自己的长随机口令/);
  assert.match(c, /否则容器启动时直接拒绝/);
  assert.match(c, /只读白名单/);
  assert.doesNotMatch(c, /PORT=9000 docker compose/, "不得再引导 shell 变量覆盖端口");
});

await test("F07: compose.host.yaml 默认 HOST 127.0.0.1、x264、TOKEN 占位、无 GPU 设备/插值，并说明对外暴露须改 TOKEN 与监听地址", () => {
  const c = fs.readFileSync(COMPOSE_HOST, "utf8");
  const code = stripComments(c);
  assert.doesNotMatch(c, /\/dev\/dri/, "host 基础 compose 不得出现 /dev/dri（含注释）");
  assert.doesNotMatch(code, /^\s*(?:devices|group_add|env_file):/m);
  assert.match(code, /^\s+TRANSCODE_ENCODER:\s*"x264"\s*$/m);
  assert.match(code, /^\s+TOKEN:\s*CHANGE_ME_ACCESS_TOKEN\s*$/m);
  assert.doesNotMatch(code, /^\s+TOKEN:\s*""\s*$/m);
  assert.match(code, /^\s+HOST:\s*"127\.0\.0\.1"\s*(?:#.*)?$/m, "host 模式安全默认必须监听回环 127.0.0.1");
  assert.match(code, /^\s+PORT:\s*"8787"\s*(?:#.*)?$/m);
  assert.match(code, /^\s+network_mode:\s*host\s*$/m);
  assert.match(code, /^\s+image:\s+ghcr\.io\/kid941005\/hongguo-web:latest\s*$/m, "host 默认镜像必须跟随 latest 别名");
  assert.match(code, /^\s+pull_policy:\s+always\s*$/m, "host 正式部署每次 up 都必须查询远端最新摘要");
  assert.doesNotMatch(code, /^\s+ports:/m);
  assert.doesNotMatch(c, /\$\{/, "host compose 不得使用 ${} 变量插值");
  assert.doesNotMatch(c, /(?:^|\s)\.env\b|env_file|DRI_RENDER_GID/m, "host compose 不得依赖或引导 .env / DRI_RENDER_GID（process.env 是容器内读取环境变量，不算）");
  assert.match(c, /必须把 CHANGE_ME_ACCESS_TOKEN 改成自己的长随机口令/);
  assert.match(c, /否则启动直接拒绝/);
  assert.match(c, /对外暴露/);
  assert.match(c, /0\.0\.0\.0/);
  assert.doesNotMatch(c, /PORT=9000 docker compose/);
});

await test("F07: compose.gpu.yaml 是可选 override，含 /dev/dri、数值 group_add、qsv，无变量插值/环境文件", () => {
  assert.ok(fs.existsSync(COMPOSE_GPU), "缺少 compose.gpu.yaml");
  const c = fs.readFileSync(COMPOSE_GPU, "utf8");
  const code = stripComments(c);
  assert.match(code, /^ {4}devices:\s*\n\s+- \/dev\/dri:\/dev\/dri\s*$/m);
  assert.match(code, /^ {4}group_add:\s*\n\s+- "44"[^\n]*\n\s+- "107"[^\n]*$/m, "group_add 必须直接写数值 GID（video 44 / render 107）");
  assert.match(code, /^\s+TRANSCODE_ENCODER:\s*"qsv"\s*$/m);
  assert.doesNotMatch(c, /\$\{/, "GPU override 不得使用变量插值");
  assert.doesNotMatch(c, /\.env\b|env_file|DRI_RENDER_GID/, "GPU override 不得依赖或引导 .env / DRI_RENDER_GID");
  assert.match(c, /stat -c '%g' \/dev\/dri\/renderD128/, "必须说明按宿主机 render GID 修改");
  assert.match(c, /compose\.yaml -f compose\.gpu\.yaml/);
  assert.match(c, /compose\.host\.yaml -f compose\.gpu\.yaml/);
  assert.doesNotMatch(code, /^\s+(?:ports|network_mode):/m, "override 不应覆盖端口或网络模式（host 版沿用基础文件的 network_mode）");
});

await test("F07/F08/F09: README 与 compose/workflow 一致（占位拒绝、回环默认、GPU override、digest、ota-release、Rulesets）", () => {
  const readme = fs.readFileSync(README, "utf8");
  const needles = [
    "CHANGE_ME_ACCESS_TOKEN", "token_placeholder_rejected", "只读白名单", "127.0.0.1",
    "compose.gpu.yaml", "docker compose -f compose.yaml -f compose.gpu.yaml up -d",
    "docker compose -f compose.host.yaml -f compose.gpu.yaml up -d",
    "TRANSCODE_ENCODER", "x264", "qsv", "44", "107", "stat -c '%g' /dev/dri/renderD128",
    "ota-release", "Required reviewers", "Rulesets", "merge-base --is-ancestor",
    "digest", "sha256", "不可变", "离线无法确认", "Required reviewers",
    "pull_policy: always", "resolve-image-tags.sh", "OTA 永远不会升级镜像本身",
  ];
  for (const needle of needles) assert.ok(readme.includes(needle), "README 缺少: " + needle);
  assert.match(readme, /^\| TRANSCODE_ENCODER \| x264 \|/m, "README 环境变量表默认编码器必须与 compose 一致为 x264");
  assert.doesNotMatch(readme, /PORT=9000 docker compose/, "README 不得再引导 shell 变量覆盖端口");
  assert.doesNotMatch(readme, /gh release (?:upload|create)[^\n]*--clobber/, "README 不得示范 --clobber 覆盖已发布资产");
  assert.doesNotMatch(readme, /DRI_RENDER_GID/, "README 不得再引导 DRI_RENDER_GID / .env 配置");
  assert.match(readme, /默认只绑定宿主机回环/, "README 必须说明默认绑定回环");
  assert.match(readme, /对外暴露[\s\S]{0,200}长随机口令/, "README 必须说明对外暴露需长随机口令与监听地址");
});

await test("CI: 所有 run 脚本内不直接插值 ${{ }}，version 经 env 中转并在写 GITHUB_OUTPUT 前白名单校验", () => {
  const runs = runBlocks(wf);
  assert.ok(runs.length >= 5, "run 块数量异常: " + runs.length);
  for (const r of runs) assert.doesNotMatch(r.text, /\$\{\{/, "run 脚本第 " + r.line + " 行起存在表达式注入面");
  const release = block("release");
  assert.match(release, /VERSION: \$\{\{ steps\.patch\.outputs\.version \}\}/);
  assert.match(release, /REF_NAME: \$\{\{ github\.ref_name \}\}/);
  assert.match(release, /\$\{VERSION\}/);
  assert.match(release, /\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/);
  assert.match(release, /不能包含换行/, "release 的 version 校验必须显式拒绝多行输入");
  const meta = block("image");
  assert.match(meta, /bash scripts\/resolve-image-tags\.sh/, "image job 的版本解析必须调用已评审脚本");
  const resolver = fs.readFileSync(RESOLVER, "utf8");
  assert.match(resolver, /case "\$\{version\}" in/);
  assert.ok(resolver.includes("*[!0-9A-Za-z._-]*"), "缺少 tag 字符白名单校验");
});

await test("README: UPDATE_PUBLIC_MIRRORS 默认值与环境变量表一致（0）", () => {
  const readme = fs.readFileSync(README, "utf8");
  assert.match(readme, /^\| UPDATE_PUBLIC_MIRRORS \| 0 \|/m);
  assert.doesNotMatch(readme, /^\| UPDATE_PUBLIC_MIRRORS \| 1 \|/m);
});

// ---------- 4) 部署/发布配置静态护栏（F07/F08/F09）已在上面与 CI 护栏一起断言 ----------

console.log("p7-tooling-smoke: " + passed + " passed, " + failures.length + " failed");
if (failures.length) process.exit(1);
