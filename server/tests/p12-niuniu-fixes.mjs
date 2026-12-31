// 牛牛源 CSJ 离线回归 + 健康检查 + 空态文案专项（离线、自包含、可重复运行）。
// 用法：node server/tests/p12-niuniu-fixes.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createCatalog } from "../catalog.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(TEST_DIR, "..", "..");
const NIUNIU_PATH = path.join(APP_ROOT, "sources", "builtin", "niuniu.js");
const CSJ_HOST = "https://csj-sp.csjdeveloper.com";
const CSJ_SITEID = "5627189";
const CSJ_PATHS = {
  login: "/csj_sp/api/v1/user/login",
  list: "/csj_sp/api/v1/shortplay/list",
  search: "/csj_sp/api/v1/shortplay/search",
  detail: "/csj_sp/api/v1/shortplay/detail",
};
let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("[PASS] " + name);
  } catch (error) {
    failures.push(name + ": " + ((error && error.stack) || error));
    console.log("[FAIL] " + name);
  }
}
async function rejected(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
}

// 从源文件动态读取 CSJ 密钥；测试代码、断言信息与输出都不包含密钥值。
function loadNiuniuKeys() {
  const source = fs.readFileSync(NIUNIU_PATH, "utf8");
  const start = source.indexOf("const CSJ_KEYS");
  assert.ok(start >= 0, "niuniu.js 应定义 CSJ_KEYS");
  const end = source.indexOf("};", start);
  assert.ok(end > start, "niuniu.js 的 CSJ_KEYS 应可解析");
  const block = source.slice(start, end + 2);
  const pick = (name) => {
    const match = new RegExp("\\b" + name + ":\\s*\"([^\"]*)\"").exec(block);
    assert.ok(match, "niuniu.js 的 CSJ_KEYS 缺少 " + name);
    return match[1];
  };
  const keys = { login: pick("login"), detail: pick("detail"), sign: pick("sign") };
  assert.equal(Buffer.byteLength(keys.login, "utf8"), 16, "CSJ_KEYS.login 应为 16 字节 AES-128 密钥");
  assert.equal(Buffer.byteLength(keys.detail, "utf8"), 16, "CSJ_KEYS.detail 应为 16 字节 AES-128 密钥");
  assert.ok(Buffer.byteLength(keys.sign, "utf8") > 0, "CSJ_KEYS.sign 不应为空");
  return keys;
}
const KEYS = loadNiuniuKeys();

function aesEncryptBase64(plain, key) {
  const cipher = crypto.createCipheriv("aes-128-ecb", Buffer.from(key, "utf8"), null);
  return Buffer.concat([cipher.update(Buffer.from(String(plain), "utf8")), cipher.final()]).toString("base64");
}
function aesDecryptBase64(cipherText, key) {
  const decipher = crypto.createDecipheriv("aes-128-ecb", Buffer.from(key, "utf8"), null);
  return Buffer.concat([decipher.update(Buffer.from(String(cipherText), "base64")), decipher.final()]).toString("utf8");
}
function encryptedJson(body, key, status = 200) {
  return new Response(aesEncryptBase64(JSON.stringify(body), key), { status });
}

// 把源发出的请求拆开：校验 AES 请求体明文、路由与请求头；任何密钥都不写入日志。
function readRequest(call, keys) {
  const url = new URL(call.url);
  const headers = {};
  for (const [name, value] of Object.entries((call.options && call.options.headers) || {})) {
    headers[name.toLowerCase()] = String(value);
  }
  const pathName = url.pathname;
  let kind = "";
  let key = "";
  if (pathName === CSJ_PATHS.login) {
    kind = "login";
    key = keys.login;
  } else if (pathName === CSJ_PATHS.list) {
    kind = "list";
    key = keys.detail;
  } else if (pathName === CSJ_PATHS.search) {
    kind = "search";
    key = keys.detail;
  } else if (pathName === CSJ_PATHS.detail) {
    kind = "detail";
    key = keys.detail;
  } else {
    throw new Error("意外的请求路径: " + pathName);
  }
  const body = String((call.options && call.options.body) || "");
  const plain = aesDecryptBase64(body, key);
  return {
    kind,
    url,
    headers,
    body,
    plain,
    method: String((call.options && call.options.method) || "GET").toUpperCase(),
    params: new URLSearchParams(plain),
  };
}

function assertCsjRequest(call, keys, kind, options = {}) {
  const req = readRequest(call, keys);
  assert.equal(req.kind, kind, "请求路由应为 " + kind);
  assert.equal(req.method, "POST", kind + " 应使用 POST");
  assert.equal(req.url.origin, CSJ_HOST, "请求必须发往 CSJ 官方域名");
  assert.equal(req.url.searchParams.get("siteid"), CSJ_SITEID, "URL 必须携带 siteid=5627189");
  assert.equal(req.headers["content-type"], "application/x-www-form-urlencoded");
  assert.ok(req.body.length > 0, "请求体应为加密后的非空密文");
  for (const name of ["x-signature", "x-nonce", "x-salt", "x-timestamp"]) {
    assert.ok(req.headers[name], kind + " 缺少请求头 " + name);
  }
  const expectedSignature = crypto.createHmac("sha256", keys.sign)
    .update(req.headers["x-timestamp"] + req.headers["x-nonce"] + req.plain)
    .digest("hex");
  assert.equal(req.headers["x-signature"], expectedSignature, "HMAC 签名应覆盖 timestamp + nonce + 明文 body");
  if (kind === "login") {
    assert.equal(req.headers["x-access-token"], undefined, "登录请求不应携带 X-Access-Token");
  } else {
    assert.ok(req.headers["x-access-token"], kind + " 应携带 X-Access-Token");
    if (options.token !== undefined) {
      assert.equal(req.headers["x-access-token"], options.token, kind + " 应使用当前 access token");
    }
  }
  return req;
}

// 在隔离 VM 里执行真实 niuniu.js，仅替换 fetch 以模拟 CSJ 上游；不提供 Node Buffer/crypto。
function loadNiuniu(fetchImpl) {
  const source = fs.readFileSync(NIUNIU_PATH, "utf8");
  const calls = [];
  const context = vm.createContext({
    fetch(url, options) {
      const call = { url: String(url), options: options || {} };
      calls.push(call);
      return Promise.resolve(fetchImpl(call, calls.length, calls));
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
  });
  new vm.Script(source, { filename: "niuniu.js" }).runInContext(context);
  assert.ok(context.spider && typeof context.spider.home === "function", "niuniu.js 应暴露 public spider API");
  assert.equal(vm.runInContext("typeof Buffer", context), "undefined", "源 VM 不应获得 Node Buffer");
  assert.equal(vm.runInContext("typeof crypto", context), "undefined", "源 VM 不应获得 Node crypto");
  return { spider: context.spider, calls, context };
}

function makeCsjRouter(handlers = {}) {
  const tokens = [];
  let loginCount = 0;
  const loginDefault = () => {
    loginCount += 1;
    const token = "csj-test-token-" + loginCount;
    tokens.push(token);
    return encryptedJson({ ret: 0, data: { access_token: token } }, KEYS.login);
  };
  const table = {
    [CSJ_PATHS.login]: handlers.login || loginDefault,
    [CSJ_PATHS.list]: handlers.list,
    [CSJ_PATHS.search]: handlers.search,
    [CSJ_PATHS.detail]: handlers.detail,
  };
  return {
    tokens,
    route(call, index, calls) {
      const pathName = new URL(call.url).pathname;
      const handler = table[pathName];
      if (!handler) throw new Error("测试未提供该路径的 mock: " + pathName);
      return handler(call, index, calls);
    },
  };
}
function setupNiuniu(handlers = {}) {
  const router = makeCsjRouter(handlers);
  const loaded = loadNiuniu((call, index, calls) => router.route(call, index, calls));
  return { ...loaded, router };
}

function makeListRow(n, overrides = {}) {
  const row = {
    shortplay_id: "short-" + String(10000 + n),
    title: "测试短剧 " + String(n),
    cover_image: "https://img.example/cover/" + String(n) + ".jpg",
    total: 60 + (n % 10),
    category_name: n % 2 === 0 ? "古言" : "现言",
  };
  return { ...row, ...overrides };
}
function makeListRows(count, start = 1) {
  const rows = [];
  for (let i = 0; i < count; i += 1) rows.push(makeListRow(start + i));
  return rows;
}
function mappedRow(row) {
  return {
    vod_id: String(row.shortplay_id),
    vod_name: row.title,
    vod_pic: row.cover_image,
    vod_remarks: row.total + "集 · " + row.category_name,
  };
}
// VM 内建对象与宿主的原型不同，deepEqual 前先转成宿主 realm 的普通 JSON 值。
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}
function makePlayDetailBody(url, options = {}) {
  const id = options.id || "7001";
  return {
    ret: 0,
    data: {
      list: [{
        shortplay_id: id,
        title: "测试短剧",
        cover_image: "https://img.example/cover.jpg",
        desc: "简介",
        total: 3,
        category_name: "现言",
        video_model: {
          video_list: {
            video_1: { main_url: Buffer.from(String(url), "utf8").toString("base64") },
          },
        },
      }],
    },
    episode_right_list: [],
  };
}
// 仅移除整行注释，用于确认已下线域名/旧实现只出现在注释里。
function stripWholeLineComments(source) {
  const kept = [];
  let inBlock = false;
  for (const line of source.split(/\r?\n/)) {
    let current = line;
    if (inBlock) {
      const end = current.indexOf("*/");
      if (end < 0) continue;
      current = current.slice(end + 2);
      inBlock = false;
    }
    if (/^\s*\/\*/.test(current)) {
      const end = current.indexOf("*/");
      if (end < 0) {
        inBlock = true;
        continue;
      }
      current = current.slice(end + 2);
    }
    if (/^\s*\/\//.test(current)) continue;
    if (/^\s*\*/.test(current)) continue;
    kept.push(current);
  }
  return kept.join("\n");
}

await test("牛牛源静态检查：实现仅使用 CSJ 域名，不残留已下线域名与旧实现", async () => {
  const source = fs.readFileSync(NIUNIU_PATH, "utf8");
  const code = stripWholeLineComments(source);
  assert.equal(/new\.tianjinzhitongdaohe\.com/i.test(code), false, "非注释代码不应再引用已下线域名");
  assert.equal(/\brequestJson\b/.test(code), false, "不应残留旧 requestJson 实现");
  assert.equal(/\benrichCovers\b/.test(code), false, "不应残留旧 enrichCovers 实现");
  assert.ok(code.includes('const CSJ_HOST = "https://csj-sp.csjdeveloper.com"'), "请求常量应指向官方 CSJ 域名");
  const targets = [];
  const fetchRe = /fetch\s*\(\s*([^,\n]+)/g;
  let match;
  while ((match = fetchRe.exec(code))) targets.push(match[1].trim());
  assert.ok(targets.length >= 3, "源码应有 login/detail/query 三处 fetch 调用");
  for (const target of targets) {
    assert.ok(target.startsWith("CSJ_HOST"), "fetch 目标只能使用 CSJ_HOST: " + target);
  }
});

await test("牛牛 home：login + list 走 CSJ，签名/加密请求体可解开并返回 10 分类 + 24 条映射", async () => {
  const rows = makeListRows(24);
  const { spider, calls, router } = setupNiuniu({
    list(call) {
      const req = readRequest(call, KEYS);
      assert.equal(req.params.get("category"), "现言");
      assert.equal(req.params.get("num"), "24");
      assert.equal(req.params.get("page"), "1");
      assert.equal(req.params.get("type"), "2");
      assert.equal(req.params.get("siteid"), CSJ_SITEID);
      return encryptedJson({ ret: 0, data: { list: rows, total: 96, has_more: true } }, KEYS.detail);
    },
  });
  const result = await spider.home({});
  assert.equal(calls.length, 2, "home 应先 login 再 list");
  const loginReq = assertCsjRequest(calls[0], KEYS, "login");
  assert.ok(loginReq.params.get("timestamp"), "login 明文应包含 timestamp");
  assertCsjRequest(calls[1], KEYS, "list", { token: router.tokens[0] });
  assert.deepEqual(plain(result.class.map((item) => item.type_name)), ["现言", "古言", "历史", "都市", "亲情", "玄幻", "热血", "喜剧", "悬疑", "其他剧情"]);
  assert.ok(result.class.every((item) => item.type_id === item.type_name && item.type_name), "分类应有 type_id/type_name");
  assert.deepEqual(plain(result.filters), {});
  assert.equal(result.list.length, 24);
  assert.deepEqual(plain(result.list[0]), mappedRow(rows[0]));
  assert.deepEqual(plain(result.list[23]), mappedRow(rows[23]));
});

await test("牛牛 home：login 或 list 请求层失败显式抛 REQUEST_FAILED，不返回静态假分类", async () => {
  {
    const { spider, calls } = setupNiuniu({
      login() {
        throw new TypeError("fetch failed: connect ECONNREFUSED");
      },
    });
    const error = await rejected(spider.home({}));
    assert.ok(error, "login 请求层失败时 home 必须失败");
    assert.equal(error.code, "REQUEST_FAILED");
    assert.equal(calls.length, 1);
  }
  {
    const { spider, calls } = setupNiuniu({
      list() {
        throw new TypeError("fetch failed: socket hang up");
      },
    });
    const error = await rejected(spider.home({}));
    assert.ok(error, "list 请求层失败时 home 必须失败");
    assert.equal(error.code, "REQUEST_FAILED");
    assert.equal(calls.length, 2, "list 失败发生一次请求，不吞错也不返回假分类");
    assertCsjRequest(calls[0], KEYS, "login");
  }
});

await test("牛牛 home：HTTP 非 2xx 抛 HTTP_502 且不重试", async () => {
  {
    const { spider, calls } = setupNiuniu({
      login() {
        return new Response("bad gateway", { status: 502 });
      },
    });
    const error = await rejected(spider.home({}));
    assert.ok(error);
    assert.equal(error.code, "HTTP_502");
    assert.ok(error.message.includes("502"));
    assert.equal(calls.length, 1);
  }
  {
    const { spider, calls } = setupNiuniu({
      list() {
        return new Response("bad gateway", { status: 502 });
      },
    });
    const error = await rejected(spider.home({}));
    assert.ok(error);
    assert.equal(error.code, "HTTP_502");
    assert.ok(error.message.includes("502"));
    assert.equal(calls.length, 2, "HTTP 错误不应触发 token 刷新重试");
  }
});

await test("牛牛 home：login 响应无法解密直接抛 INVALID_RESPONSE，不重试", async () => {
  const { spider, calls } = setupNiuniu({
    login() {
      return new Response("<html>维护中</html>", { status: 200 });
    },
  });
  const error = await rejected(spider.home({}));
  assert.ok(error);
  assert.equal(error.code, "INVALID_RESPONSE");
  assert.equal(calls.length, 1);
});

await test("牛牛 home：list 响应无法解密时刷新 token 重试一次；仍失败抛 INVALID_RESPONSE", async () => {
  const { spider, calls, router } = setupNiuniu({
    list() {
      return new Response("<html>维护中</html>", { status: 200 });
    },
  });
  const error = await rejected(spider.home({}));
  assert.ok(error);
  assert.equal(error.code, "INVALID_RESPONSE");
  assert.equal(calls.length, 4, "应 login + list + 刷新 login + list 共 4 次，不能无限重试");
  assertCsjRequest(calls[0], KEYS, "login");
  assertCsjRequest(calls[1], KEYS, "list", { token: router.tokens[0] });
  assertCsjRequest(calls[2], KEYS, "login");
  assertCsjRequest(calls[3], KEYS, "list", { token: router.tokens[1] });
  assert.notEqual(router.tokens[0], router.tokens[1], "重试前应刷新 access token");
});

await test("牛牛 home：list 首次响应不可解密、刷新登录后第二次成功时恢复", async () => {
  let listNo = 0;
  const rows = makeListRows(24);
  const { spider, calls, router } = setupNiuniu({
    list() {
      listNo += 1;
      if (listNo === 1) return new Response("<html>维护中</html>", { status: 200 });
      return encryptedJson({ ret: 0, data: { list: rows, total: 96, has_more: true } }, KEYS.detail);
    },
  });
  const result = await spider.home({});
  assert.equal(listNo, 2);
  assert.equal(calls.length, 4);
  assert.equal(result.list.length, 24);
  assert.equal(result.class.length, 10);
  assertCsjRequest(calls[1], KEYS, "list", { token: router.tokens[0] });
  assertCsjRequest(calls[3], KEYS, "list", { token: router.tokens[1] });
});

await test("牛牛 home：CSJ ret!=0 刷新 token 重试一次；第二次仍拒绝抛 REJECTED 并带上 msg", async () => {
  const messages = ["token expired", "业务拒绝：系统繁忙"];
  let listNo = 0;
  const { spider, calls, router } = setupNiuniu({
    list() {
      const msg = messages[Math.min(listNo, messages.length - 1)];
      listNo += 1;
      return encryptedJson({ ret: 1, msg }, KEYS.detail);
    },
  });
  const error = await rejected(spider.home({}));
  assert.ok(error);
  assert.equal(error.code, "REJECTED");
  assert.equal(error.message, messages[1]);
  assert.equal(listNo, 2, "业务拒绝最多重试一次");
  assert.equal(calls.length, 4, "刷新 token 后只重试一次，不无限重试");
  assertCsjRequest(calls[1], KEYS, "list", { token: router.tokens[0] });
  assertCsjRequest(calls[3], KEYS, "list", { token: router.tokens[1] });
});

await test("牛牛 home：CSJ 首次 ret!=0 刷新 token 后第二次成功即返回，仅重试一次", async () => {
  let listNo = 0;
  const rows = makeListRows(24);
  const { spider, calls, router } = setupNiuniu({
    list() {
      listNo += 1;
      if (listNo === 1) return encryptedJson({ ret: 1001, msg: "token失效" }, KEYS.detail);
      return encryptedJson({ ret: 0, data: { list: rows, total: 96, has_more: true } }, KEYS.detail);
    },
  });
  const result = await spider.home({});
  assert.equal(listNo, 2);
  assert.equal(calls.length, 4);
  assert.equal(result.list.length, 24);
  assertCsjRequest(calls[1], KEYS, "list", { token: router.tokens[0] });
  assertCsjRequest(calls[3], KEYS, "list", { token: router.tokens[1] });
});

await test("牛牛 category：分页映射 pagecount、缓存命中不重复请求", async () => {
  const pageRows = (page) => makeListRows(page === 1 ? 2 : 3, page === 1 ? 1 : 21);
  const seenPages = [];
  const { spider, calls, router } = setupNiuniu({
    list(call) {
      const req = readRequest(call, KEYS);
      const page = req.params.get("page");
      seenPages.push(page);
      assert.equal(req.params.get("num"), "24");
      assert.equal(req.params.get("type"), "2");
      assert.equal(req.params.get("category"), "现言");
      return encryptedJson({ ret: 0, data: { list: pageRows(Number(page)), total: 60, has_more: true } }, KEYS.detail);
    },
  });
  const page1 = await spider.category("现言", 1, {}, {});
  assert.equal(page1.page, 1);
  assert.equal(page1.pagecount, 3, "total=60 应按 24 条/页换算 pagecount=3");
  assert.equal(page1.hasMore, true);
  assert.equal(page1.list.length, 2);
  assert.deepEqual(plain(page1.list[0]), mappedRow(pageRows(1)[0]));
  assert.equal(calls.length, 2);
  const page2 = await spider.category("现言", 2, {}, {});
  assert.equal(page2.page, 2);
  assert.equal(page2.pagecount, 3);
  assert.equal(page2.hasMore, true);
  assert.equal(page2.list.length, 3);
  assert.equal(calls.length, 3);
  assert.deepEqual(seenPages, ["1", "2"]);
  const cached = await spider.category("现言", 1, {}, {});
  assert.deepEqual(plain(cached), plain(page1));
  assert.equal(calls.length, 3, "同分类同页应命中缓存，不再请求上游");
  assertCsjRequest(calls[0], KEYS, "login");
  assertCsjRequest(calls[1], KEYS, "list", { token: router.tokens[0] });
  assertCsjRequest(calls[2], KEYS, "list", { token: router.tokens[0] });
});

await test("牛牛 category：第 2 页上游错误降级为空页 hasMore=false，不抛错", async () => {
  const { spider, calls } = setupNiuniu({
    list(call) {
      const req = readRequest(call, KEYS);
      if (req.params.get("page") === "2") throw new TypeError("fetch failed: socket timeout");
      return encryptedJson({ ret: 0, data: { list: makeListRows(2), total: 60, has_more: true } }, KEYS.detail);
    },
  });
  const page1 = await spider.category("现言", 1);
  assert.equal(page1.list.length, 2);
  const page2 = await spider.category("现言", 2);
  assert.equal(page2.page, 2);
  assert.equal(page2.pagecount, 2);
  assert.equal(page2.hasMore, false);
  assert.deepEqual(plain(page2.list), []);
  assert.equal(calls.length, 3);
});

await test("牛牛 category：第 1 页上游错误向上抛出，不降级为空列表", async () => {
  {
    const { spider, calls } = setupNiuniu({
      list() {
        throw new TypeError("fetch failed: ECONNRESET");
      },
    });
    const error = await rejected(spider.category("现言", 1));
    assert.ok(error, "第 1 页失败不能降级成空列表");
    assert.equal(error.code, "REQUEST_FAILED");
    assert.equal(calls.length, 2);
  }
  {
    const { spider, calls } = setupNiuniu({
      list() {
        return new Response("bad gateway", { status: 502 });
      },
    });
    const error = await rejected(spider.category("现言", 1));
    assert.ok(error);
    assert.equal(error.code, "HTTP_502");
    assert.equal(calls.length, 2);
  }
});

await test("牛牛 search：关键词传给 CSJ search，total=0 时 hasMore 取真实 has_more 并映射结果", async () => {
  const rows = makeListRows(3, 31);
  let searchReq = null;
  const { spider, calls, router } = setupNiuniu({
    search(call) {
      searchReq = readRequest(call, KEYS);
      const hasMore = searchReq.params.get("query") !== "没有更多";
      return encryptedJson({ ret: 0, data: { list: rows, total: 0, has_more: hasMore } }, KEYS.detail);
    },
  });
  const result = await spider.search("商战 逆袭", "", 1);
  assert.ok(searchReq, "应请求 CSJ search");
  assert.equal(searchReq.kind, "search");
  assert.equal(searchReq.params.get("query"), "商战 逆袭");
  assert.equal(searchReq.params.get("num"), "30");
  assert.equal(searchReq.params.get("page"), "1");
  assert.equal(searchReq.params.get("type"), "1");
  assert.equal(searchReq.params.get("is_fuzzy"), "1");
  assert.equal(result.page, 1);
  assert.equal(result.pagecount, 0, "CSJ 搜索 total=0 不伪造总页数");
  assert.equal(result.hasMore, true, "has_more 应取上游真实值");
  assert.equal(result.list.length, 3);
  assert.deepEqual(plain(result.list[0]), mappedRow(rows[0]));
  assert.equal(calls.length, 2);
  assertCsjRequest(calls[0], KEYS, "login");
  assertCsjRequest(calls[1], KEYS, "search", { token: router.tokens[0] });
  const noMore = await spider.search("没有更多", "", 1);
  assert.equal(noMore.pagecount, 0);
  assert.equal(noMore.hasMore, false, "has_more=false 也应按真实值处理");
  assert.equal(noMore.list.length, 3);
  assert.equal(calls.length, 3);
  assertCsjRequest(calls[2], KEYS, "search", { token: router.tokens[0] });
});

await test("牛牛 search：空关键词直接返回空，不请求上游", async () => {
  const { spider, calls } = setupNiuniu({});
  for (const keyword of ["", "   ", "<b> </b>"]) {
    const result = await spider.search(keyword, "", 1);
    assert.equal(result.page, 1);
    assert.equal(result.pagecount, 1);
    assert.equal(result.hasMore, false);
    assert.deepEqual(plain(result.list), []);
  }
  assert.equal(calls.length, 0, "空关键词不应触发任何 CSJ 请求");
});

await test("牛牛 detail：从 list[0] 与 episode_right_list 映射播放地址、总集数、备注与分类", async () => {
  const detailBody = {
    ret: 0,
    data: {
      list: [{
        shortplay_id: "7001",
        title: "测试短剧",
        cover_image: "https://img.example/detail-7001.jpg",
        desc: "<p>剧情 <b>简介</b></p>",
        total: 3,
        category_name: "现言",
        index: 1,
        lock_type: "free",
      }],
      episode_right_list: [
        { index: 1, lock_type: "free" },
        { index: 2, lock_type: "biz" },
        { index: 3, lock_type: "biz" },
      ],
    },
  };
  let detailReq = null;
  const { spider, calls, router } = setupNiuniu({
    detail(call) {
      detailReq = readRequest(call, KEYS);
      return encryptedJson(detailBody, KEYS.detail);
    },
  });
  const result = await spider.detail("7001");
  assert.ok(detailReq);
  assert.equal(detailReq.kind, "detail");
  assert.equal(detailReq.params.get("shortplay_id"), "7001");
  assert.equal(detailReq.params.get("index"), "1");
  assert.equal(detailReq.params.get("count"), "1");
  assert.equal(detailReq.params.get("type"), "1");
  assert.equal(detailReq.params.get("lock_free"), "1");
  assert.equal(detailReq.params.get("siteid"), CSJ_SITEID);
  assert.equal(result.list.length, 1);
  assert.deepEqual(plain(result.list[0]), {
    vod_id: "7001",
    vod_name: "测试短剧",
    vod_pic: "https://img.example/detail-7001.jpg",
    vod_content: "剧情 简介",
    vod_remarks: "共3集 · 现言",
    vod_play_from: "牛牛短剧",
    vod_play_url: "第1集$1+free+7001#第2集$2+biz+7001#第3集$3+biz+7001",
  });
  assert.equal(calls.length, 2);
  assertCsjRequest(calls[0], KEYS, "login");
  assertCsjRequest(calls[1], KEYS, "detail", { token: router.tokens[0] });
  const prefixed = await spider.detail("niuniu:7001");
  assert.equal(detailReq.params.get("shortplay_id"), "7001");
  assert.equal(prefixed.list[0].vod_id, "7001");
  assert.equal(calls.length, 3);
});

await test("牛牛 detail：episode_right_list 为空时按 info.index 回退生成单集", async () => {
  let detailReq = null;
  const { spider, calls } = setupNiuniu({
    detail(call) {
      detailReq = readRequest(call, KEYS);
      return encryptedJson({
        ret: 0,
        data: {
          list: [{
            shortplay_id: "8001",
            title: "回退短剧",
            cover_image: "https://img.example/detail-8001.jpg",
            desc: "简介",
            total: 5,
            category_name: "悬疑",
            index: 2,
          }],
          episode_right_list: [],
        },
      }, KEYS.detail);
    },
  });
  const result = await spider.detail("8001");
  assert.equal(detailReq.params.get("shortplay_id"), "8001");
  assert.equal(result.list[0].vod_play_url, "第2集$2+free+8001");
  assert.equal(result.list[0].vod_remarks, "共5集 · 悬疑");
  assert.equal(calls.length, 2);
});

await test("牛牛 detail：上游失败显式抛出，不返回暂无播放地址", async () => {
  const { spider, calls } = setupNiuniu({
    detail() {
      return new Response("bad gateway", { status: 502 });
    },
  });
  const error = await rejected(spider.detail("7001"));
  assert.ok(error);
  assert.equal(error.code, "HTTP_502");
  assert.equal(calls.length, 2);
});

await test("牛牛 play：free 集调用 CSJ detail 并将 base64 main_url 解码为直链，parse=0", async () => {
  const directUrl = "https://video.example/play/7001-1.mp4";
  let detailReq = null;
  const { spider, calls, router } = setupNiuniu({
    detail(call) {
      detailReq = readRequest(call, KEYS);
      return encryptedJson(makePlayDetailBody(directUrl), KEYS.detail);
    },
  });
  const result = await spider.play("flag", "第1集$1+free+7001", []);
  assert.ok(detailReq);
  assert.equal(detailReq.params.get("shortplay_id"), "7001");
  assert.equal(detailReq.params.get("index"), "1");
  assert.deepEqual(plain(result), { parse: 0, url: directUrl, header: { "User-Agent": "okhttp/4.12.0" } });
  assert.equal(calls.length, 2);
  assertCsjRequest(calls[0], KEYS, "login");
  assertCsjRequest(calls[1], KEYS, "detail", { token: router.tokens[0] });
});

await test("牛牛 play：3 段格式解析 index/lock/id；biz 集不调用 fetch 且返回 MISSING_EPISODE", async () => {
  {
    const { spider, calls } = setupNiuniu({
      detail(call) {
        const req = readRequest(call, KEYS);
        assert.equal(req.params.get("index"), "3");
        assert.equal(req.params.get("shortplay_id"), "7001");
        return encryptedJson(makePlayDetailBody("https://video.example/play/7001-3.mp4"), KEYS.detail);
      },
    });
    const result = await spider.play("flag", "第3集$3+free+7001", []);
    assert.equal(result.parse, 0);
    assert.equal(result.url, "https://video.example/play/7001-3.mp4");
    assert.equal(calls.length, 2);
  }
  {
    const { spider, calls } = setupNiuniu({});
    const result = await spider.play("flag", "第2集$2+biz+7001", []);
    assert.equal(calls.length, 0, "biz 集不应请求上游");
    assert.deepEqual(plain(result), { parse: 0, url: "", header: {}, error: "MISSING_EPISODE" });
  }
  {
    const { spider, calls } = setupNiuniu({});
    const result = await spider.play("flag", "2+vip+7001", []);
    assert.equal(calls.length, 0);
    assert.equal(result.error, "MISSING_EPISODE");
  }
});

await test("牛牛 play：free 集请求层/HTTP/解密故障返回 UPSTREAM_FAILED，供 catalog 映射 502", async () => {
  {
    const { spider, calls } = setupNiuniu({
      detail() {
        throw new TypeError("fetch failed: ECONNRESET");
      },
    });
    const result = await spider.play("flag", "第1集$1+free+7001", []);
    assert.equal(result.parse, 0);
    assert.equal(result.url, "");
    assert.ok(result.error && result.error.startsWith("UPSTREAM_FAILED:"), "请求层故障应标记 UPSTREAM_FAILED，实际: " + result.error);
    assert.equal(calls.length, 2);
  }
  {
    const { spider, calls } = setupNiuniu({
      detail() {
        return new Response("bad gateway", { status: 502 });
      },
    });
    const result = await spider.play("flag", "第1集$1+free+7001", []);
    assert.ok(result.error && result.error.startsWith("UPSTREAM_FAILED:"), "HTTP 502 应标记 UPSTREAM_FAILED，实际: " + result.error);
    assert.equal(calls.length, 2);
  }
  {
    const { spider, calls } = setupNiuniu({
      detail() {
        return new Response("<html>维护中</html>", { status: 200 });
      },
    });
    const result = await spider.play("flag", "第1集$1+free+7001", []);
    assert.ok(result.error && result.error.startsWith("UPSTREAM_FAILED:"), "解密失败应标记 UPSTREAM_FAILED，实际: " + result.error);
    assert.equal(calls.length, 4, "解密失败应刷新登录后重试一次");
  }
});

await test("牛牛 play：free 集业务 ret!=0 重试后仍拒绝应返回 UPSTREAM_FAILED", async () => {
  let detailNo = 0;
  const { spider, calls } = setupNiuniu({
    detail() {
      detailNo += 1;
      return encryptedJson({ ret: 1, msg: "系统繁忙" }, KEYS.detail);
    },
  });
  const result = await spider.play("flag", "第1集$1+free+7001", []);
  assert.equal(detailNo, 2, "业务拒绝最多重试一次");
  assert.equal(calls.length, 4);
  assert.equal(result.url, "");
  assert.ok(result.error && result.error.startsWith("UPSTREAM_FAILED:"), "free 集业务上游故障应标记 UPSTREAM_FAILED，实际: " + result.error);
});

await test("牛牛 play：上游故障经 catalog 映射为 UPSTREAM_ERROR（502）", async () => {
  const { spider } = setupNiuniu({
    detail() {
      return new Response("bad gateway", { status: 502 });
    },
  });
  const entries = {
    niuniu: { id: "niuniu", name: "牛牛短剧", type: "js", contentHash: "niuniu-test" },
  };
  const catalog = createCatalog({
    provider: {},
    version: "test",
    sources: {
      get(id) {
        return entries[id] || null;
      },
      runtime(id) {
        assert.equal(id, "niuniu");
        return {
          call(method, args) {
            assert.equal(method, "play");
            return spider[method](...args);
          },
        };
      },
      list() {
        return { active: "niuniu", sources: [] };
      },
    },
  });
  const error = await rejected(catalog.play("niuniu", { flag: "flag", id: "第1集$1+free+7001" }));
  assert.ok(error, "上游故障不能 200 返回空地址");
  assert.equal(error.code, "UPSTREAM_ERROR");
});

// 从真实 web/app.js 提取 setEmptyState，用最小 DOM 桩观察实际渲染结果。
function renderEmpty(text, opts) {
  const code = fs.readFileSync(path.join(APP_ROOT, "web", "app.js"), "utf8");
  const start = code.indexOf("  function setEmptyState(text, opts) {");
  const end = code.indexOf("  function clearEmptyState()", start);
  assert.ok(start > 0 && end > start, "应能在 app.js 定位 setEmptyState");
  const makeElement = (tag) => {
    const hidden = new Set(["hidden"]);
    return {
      tag, className: "", textContent: "", children: [], listeners: {},
      classList: { add(...names) { names.forEach((n) => hidden.add(n)); }, remove(...names) { names.forEach((n) => hidden.delete(n)); }, contains(n) { return hidden.has(n); } },
      appendChild(child) { this.children.push(child); return child; },
      addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); },
    };
  };
  const empty = makeElement("div");
  let retried = 0;
  const wrapped = opts && typeof opts.retry === "function"
    ? { ...opts, retry() { retried += 1; return opts.retry(); } }
    : opts;
  const context = vm.createContext({
    document: { createElement: makeElement },
    $: (id) => (id === "empty" ? empty : null),
  });
  const setEmptyState = new vm.Script("(" + code.slice(start, end) + ")").runInContext(context);
  setEmptyState(text, wrapped);
  const message = empty.children.find((c) => c.className === "emptymsg");
  const note = empty.children.find((c) => c.className === "emptynote");
  const button = empty.children.flatMap((c) => c.children || []).find((c) => c.tag === "button");
  return { empty, message, note, button, get retried() { return retried; } };
}

await test("空态文案：通用错误带重试按钮时不再出现“重试重试”", async () => {
  const view = renderEmpty("内容源暂不可用，请稍后重试", { retry() {} });
  assert.equal(view.message.textContent, "内容源暂不可用");
  assert.equal(view.button && view.button.textContent, "重试");
  assert.equal(view.empty.classList.contains("hidden"), false);
  view.button.listeners.click[0]();
  assert.equal(view.retried, 1, "重试按钮仍应调用原回调");
});

await test("空态文案：网络错误去掉重复指引并保留说明/自定义按钮", async () => {
  const view = renderEmpty("网络已断开，请检查网络后重试", { note: "请检查网络连接", retry() {}, retryText: "重新加载" });
  assert.equal(view.message.textContent, "网络已断开");
  assert.equal(view.note.textContent, "请检查网络连接");
  assert.equal(view.button.textContent, "重新加载");
});

await test("空态文案：支持句末标点并保留句中的非重试表述", async () => {
  assert.equal(renderEmpty("内容源暂不可用，请稍后重试。", { retry() {} }).message.textContent, "内容源暂不可用");
  assert.equal(renderEmpty("请求超时，请稍后重试恢复出厂版本", { retry() {} }).message.textContent, "请求超时，请稍后重试恢复出厂版本");
  assert.equal(renderEmpty("内容源暂不可用", { retry() {} }).message.textContent, "内容源暂不可用");
  assert.equal(renderEmpty("推荐暂不可用", { retry() {} }).message.textContent, "推荐暂不可用");
});

await test("空态文案：无重试按钮时（如无结果提示）原样显示", async () => {
  const view = renderEmpty("内容源暂不可用，请稍后重试", { note: "换个源试试" });
  assert.equal(view.message.textContent, "内容源暂不可用，请稍后重试");
  assert.equal(view.note.textContent, "换个源试试");
  assert.equal(view.button, undefined);
});

function mockSources(runtimeFor) {
  const entries = {
    "mock-empty": { id: "mock-empty", name: "Mock 空源", type: "js", contentHash: "hash-empty" },
    "mock-ok": { id: "mock-ok", name: "Mock 有内容源", type: "js", contentHash: "hash-ok" },
    "mock-throw": { id: "mock-throw", name: "Mock 失败源", type: "js", contentHash: "hash-throw" },
  };
  return {
    get(id) { return entries[id] || null; },
    runtime(id) { return { call: runtimeFor(id) }; },
    list() { return { active: "mock-ok", sources: [] }; },
  };
}
function makeCatalog(runtimeFor) {
  return createCatalog({ provider: {}, sources: mockSources(runtimeFor), version: "test" });
}

await test("健康检查：JS 源首页只给分类、兜底分类列表也为空时判失败而非 ok/degraded", async () => {
  const calls = [];
  const catalog = makeCatalog((id) => async (method) => {
    calls.push([id, method]);
    if (method === "home") return { class: [{ type_id: "现言", type_name: "现言" }], filters: {} };
    if (method === "category") return { list: [], page: 1, hasMore: false };
    throw new Error("unexpected call " + method);
  });
  const result = await catalog.health("mock-empty");
  assert.equal(result.ok, false);
  assert.equal(result.items, 0);
  assert.equal(result.degraded, false);
  assert.equal(result.error, "首页未返回可用内容");
  assert.equal(JSON.stringify(calls), JSON.stringify([["mock-empty", "home"], ["mock-empty", "category"]]));
});

await test("健康检查：源直接返回空数组时判失败，不能凭调用未抛错算正常", async () => {
  const calls = [];
  const catalog = makeCatalog(() => async (method) => { calls.push(method); return method === "home" ? [] : null; });
  const result = await catalog.health("mock-empty");
  assert.equal(result.ok, false);
  assert.equal(result.items, 0);
  assert.equal(result.degraded, false);
  assert.equal(result.error, "首页未返回可用内容");
  assert.equal(JSON.stringify(calls), JSON.stringify(["home"]));
});

await test("健康检查：真实返回至少一条可用内容时仍为 ok 且 items 计数正确", async () => {
  const catalog = makeCatalog(() => async (method) => {
    if (method === "home") return { class: [{ type_id: "现言", type_name: "现言" }], list: [{ vod_id: "1", vod_name: "测试短剧" }] };
    throw new Error("unexpected call " + method);
  });
  const result = await catalog.health("mock-ok");
  assert.equal(result.ok, true);
  assert.equal(result.items, 1);
  assert.equal(result.degraded, false);
  assert.equal(result.error, undefined);
});

await test("健康检查：语义失败原样传递错误并保持 ok:false（非网络错误不重试）", async () => {
  const calls = [];
  const catalog = makeCatalog(() => async (method) => {
    calls.push(method);
    throw Object.assign(new Error("牛牛请求失败"), { code: "REQUEST_FAILED" });
  });
  const result = await catalog.health("mock-throw");
  assert.equal(result.ok, false);
  assert.equal(result.items, 0);
  assert.ok(/牛牛请求失败/.test(result.error), "应保留具体失败原因: " + result.error);
  assert.equal(calls.length, 1);
});

console.log("");
if (failures.length) {
  console.log("FAIL p12-niuniu-fixes: " + passed + " passed, " + failures.length + " failed");
  for (const item of failures) console.log("  - " + item);
  process.exit(1);
}
console.log("PASS p12-niuniu-fixes: " + passed + " assertions");
