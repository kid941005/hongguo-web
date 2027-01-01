// HGhubX v1 宿主 Cookie 契约回归：本机 HTTPS mock 验证 Cookie 收发、重定向、清除、上限与发布域隔离。
// 运行：node --test server/tests/hghubx-cookie.test.mjs
import assert from "node:assert/strict";
import https from "node:https";
// 开关在 net.mjs 加载时求值，必须先设环境变量再动态 import。
process.env.ALLOW_PRIVATE_FETCH = "1";
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
// 本用例在极短时间内连发四十余次 mock 请求，只放宽测试调用的突发配额，不改变生产默认值。
process.env.SOURCE_FETCH_CALL_BURST = "100";
process.env.SOURCE_FETCH_CALL_RATE = "1000";
process.env.SOURCE_FETCH_CALL_MAX_REQUESTS = "200";
const { SourceRuntime } = await import("../sources/runtime.mjs");

// 仅测试用自签证书（127.0.0.1 / localhost，2027 起 10 年），不进任何生产路径。
const TEST_CERT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIDJTCCAg2gAwIBAgIUZO3suFiELFiI0FvaguJiJEiiJKYwDQYJKoZIhvcNAQEL",
  "BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI3MDEwMTE2MTMzOVoXDTM2MTIy",
  "OTE2MTMzOVowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF",
  "AAOCAQ8AMIIBCgKCAQEAnHVlrSZFhinXBFYFnEHFUbltkFNaM/+/Vlp3PEzXl3ut",
  "oycytjV2aqKj0BKdHgRg2++q3MHJEiu82C1fVMs+EpQQ3fGZoZJ7K5MJbBNpbnPd",
  "473PzTFo+H4ZoTj61k7f0hpTNvYdT8Dyr0xXuVdjzwuTN4QrBz816gI/yH2c3Y8L",
  "XMsFaTKVrJkREH6AyURFCR0JnMNxaaQeoAY4OMK4Pp/nCBZl54PHIFO2cdBtELaI",
  "jTLh4FGmqGp3RcJVjExbCcj+htEYniq6Gvv5g3Nm1/MoAQ7KJkZOTrs0ttHkc/0b",
  "+VJXEMZERfW4d480GltMN5PhZJbBl/ZcM8TKkTqP5QIDAQABo28wbTAdBgNVHQ4E",
  "FgQUty1qH0O1Rc9cMOvIJbKsH971dnkwHwYDVR0jBBgwFoAUty1qH0O1Rc9cMOvI",
  "JbKsH971dnkwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARhwR/AAABgglsb2Nh",
  "bGhvc3QwDQYJKoZIhvcNAQELBQADggEBACtLoZC/or1DxBpsTjg26lV5A/9VnND+",
  "tCLV1RXZEl45o29dshYOry4AxmJDoG8eeFuTEro4thqNuwdD95Sop99uMNocBDAw",
  "kx/s4j0msqBKQm5WwAhoTlQC6knfTv4odMLdY6KbcVcwB9xO9qnZWJ96ol5Hzgwy",
  "R3GsNcC//uUg6OYR++YwS88hT3BMfqWMfZMRLe0TRTdO9mN7vpNUuzkKh46R26Q5",
  "5KzF3Eko5OZk59XgZJfKSjw9m4YKPVsJ8K61lnPDXCi8JwTWrZFlPLZupakZwTt4",
  "Hs38dzvm8VSLaR/7i32Q8KTLUZUtizpO0wcmqLiM9DG9u568uDX3/4U=",
  "-----END CERTIFICATE-----",
].join("\n") + "\n";
const TEST_KEY = [
  "-----BEGIN PRIVATE KEY-----",
  "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCcdWWtJkWGKdcE",
  "VgWcQcVRuW2QU1oz/79WWnc8TNeXe62jJzK2NXZqoqPQEp0eBGDb76rcwckSK7zY",
  "LV9Uyz4SlBDd8ZmhknsrkwlsE2luc93jvc/NMWj4fhmhOPrWTt/SGlM29h1PwPKv",
  "TFe5V2PPC5M3hCsHPzXqAj/IfZzdjwtcywVpMpWsmREQfoDJREUJHQmcw3FppB6g",
  "Bjg4wrg+n+cIFmXng8cgU7Zx0G0QtoiNMuHgUaaoandFwlWMTFsJyP6G0RieKroa",
  "+/mDc2bX8ygBDsomRk5OuzS20eRz/Rv5UlcQxkRF9bh3jzQaW0w3k+FklsGX9lwz",
  "xMqROo/lAgMBAAECggEAJQE9QaU+J1vI/70KyajirxAg4lRcjtTr39Q4xFnWWf1G",
  "FcMlIuRlNBZwkTt9zsYxVIOMkXcCBBq1KRoeJJOHhGRh0uScNhNLr4Qw4895jca4",
  "0e8ocXtAvRkyHag456wzEuHoEaVHTIAxxhVT4EHTmPo/YQ+RD787FLRgep5/FgWq",
  "oxXNDD4dLb/9bFZBf5Z8sXNCf+f2jExSgSGl0IGSil8s6w6gfHqJeQso0hoBNFiF",
  "c+7w5YWCLqFYU39D8rFK1yqJ69nfo0xwovxgF2sVlB83RSZVuni6PUpQkm8Qk1rL",
  "VFxj2E4JXAUnM52VzJUm4/crncMn4ggauOBi+Ra4IQKBgQDZ1EJPRKMIAj1yYDO5",
  "t1uWTBp5wd7YIY8EWZsp4SfZvbg70c/RIHK9mD4GcSTrQccjck6JO6MzqX29Pl/I",
  "GQQdV3lIqcieZGWQ62FyZsBvqDS46Hvhm3M2AYxe/HIIgtnMTGy9w4dQI7eQTnG6",
  "t0Jb1BnUFigRSyRotaZjWLcRVQKBgQC34BNy1TFAKPayzrgY2XmxcI1E3P22I2Uq",
  "TeF3KgYWbzzq4lFj0LxtuvmwA8tV+FxcI0idgXSKyuAXzHsHkTzNrAM94z8R5u04",
  "dLJIwKvY702s7r8StbVDp5ajPnbEILaYIo8BEOZemcH48kMZHWs+tB8VLVr7sNBi",
  "38gtgeXEUQKBgFamfvI1ZX0MFxFmf20DKWWyRF3m5xSm1NNwKa8RJ98P/zeckMSp",
  "2brd0t6RJ5SGCAdrsx4YISWt6JzdMRDSErbxUwe6sll/qn9pgswVX7uK994ObSkj",
  "w0LaftJSLbKBCs6gICmknDEe5Ch9a/RQbg9FYjjhz3KBp6wXhmbCpaA5AoGBAK5l",
  "0ix1NnxDHhFj7cpr4ndAaEzrSZwKIDaqnXFXo2R95wpk04tXfJCa6Z1fS+ljYb5m",
  "HMZ+9Vl6qGcKI5p+z2vHfV+ifLxvCYolbL+CNrvP5R1jaEjHnX/ooQB+C0lkOas8",
  "A+Sf8c/CB+8lYCye8YwMbPq6BPR5tHxDAerfrFyxAoGBAMNLBtbO8obriSmmb5j8",
  "s7wJyHemzQG9gzyP0IuJpjiuHtciFIA1noJ2I6C7CmkKoNxhDqTQN4KWnxy0UHYZ",
  "AGV1/1yiNoAzfpgNq3HccXyNM6n7gw6papBOx/wqU41x0ZL6+9IRkVZp38NevNcL",
  "vHa72qxGV5nZgF/YmhL9N6mb",
  "-----END PRIVATE KEY-----",
].join("\n") + "\n";

function startMock(tag, logs) {
  return new Promise((resolve, reject) => {
    const server = https.createServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => {
      const path = req.url || "/";
      logs.push({ tag, path, method: req.method, cookie: req.headers.cookie || "", headers: req.headers });
      const send = (status, extraHeaders, body) => { res.writeHead(status, extraHeaders || {}); res.end(body || ""); };
      const here = server.address().port;
      if (path === "/set") return send(200, { "set-cookie": ["sid=abc; Path=/; HttpOnly", "exp=1; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/", 'theme="d,a"; Path=/', "old=gone; Max-Age=0; Path=/"] }, "set");
      if (path === "/head") return send(200, {}, "");
      if (path === "/r1") return send(302, { location: "/r2", "set-cookie": ["hop=one; Path=/", "old=revived; Max-Age=3600; Path=/"] }, "");
      if (path === "/r2") return send(200, { "set-cookie": ["hop=two; Path=/", "sid=rotated; Path=/"] }, "r2");
      if (path === "/c1") return send(302, { location: "/c2", "set-cookie": ["sid=gone; Max-Age=0", "hop=; Path=/"] }, "");
      if (path === "/c2") return send(200, {}, "c2");
      if (path === "/expire") return send(200, { "set-cookie": ["e1=v; Expires=Thu, 01 Jan 1970 00:00:00 GMT", "e2=; Path=/"] }, "expire");
      if (path === "/many") {
        const cookies = [];
        for (let i = 0; i < 40; i += 1) cookies.push("s" + i + "=" + i + "; Path=/");
        cookies.push("big=" + "y".repeat(5000) + "; Path=/");
        cookies.push("bad name=1; Path=/");
        return send(200, { "set-cookie": cookies }, "many");
      }
      if (path === "/many-hop-a") {
        const cookies = [];
        for (let i = 0; i < 40; i += 1) cookies.push("h" + i + "=" + i + "; Path=/");
        return send(302, { location: "/many-hop-b", "set-cookie": cookies }, "");
      }
      if (path === "/many-hop-b") {
        const cookies = [];
        for (let i = 0; i < 40; i += 1) cookies.push("t" + i + "=" + i + "; Path=/");
        return send(200, { "set-cookie": cookies }, "many-hop-b");
      }
      if (path === "/x1") return send(302, { location: "https://127.0.0.1:" + PUB_PORT + "/x2", "set-cookie": ["leak=1; Path=/", "sid=crossA; Path=/"] }, "");
      if (path === "/x2") return send(200, { "set-cookie": ["fromB=1; Path=/"] }, "x2");
      if (path === "/pub" || path === "/pub2") return send(200, { "set-cookie": ["pub=1; Path=/"] }, "pub");
      if (path === "/leave-pub") return send(302, { location: PUB + "/pubhop1", "set-cookie": ["leaving=1; Path=/"] }, "");
      if (path === "/pubhop1") return send(302, { location: "/pubhop2", "set-cookie": ["publeak=1; Path=/"] }, "");
      if (path === "/pubhop2") return send(200, { "set-cookie": ["pubsecond=1; Path=/"] }, "pubsecond");
      if (path === "/leave-b") return send(302, { location: B + "/bhop1", "set-cookie": ["ab=1; Path=/"] }, "");
      if (path === "/bhop1") return send(302, { location: "/bhop2", "set-cookie": ["bbleak=1; Path=/"] }, "");
      if (path === "/bhop2") return send(200, { "set-cookie": ["bbsecond=1; Path=/"] }, "bbsecond");
      if (path === "/go-b") return send(302, { location: B + "/back-a", "set-cookie": ["ga=1; Path=/"] }, "");
      if (path === "/back-a") return send(302, { location: A + "/back2", "set-cookie": ["gb=1; Path=/"] }, "");
      if (path === "/back2") return send(200, { "set-cookie": ["back3=1; Path=/"] }, "back2");
      if (path === "/b-to-pub") return send(302, { location: PUB + "/pubhop1", "set-cookie": ["bp=1; Path=/"] }, "");
      return send(200, {}, "echo");
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

let PUB_PORT = 0;
const logs = [];
const serverA = await startMock("A", logs);
const serverB = await startMock("B", logs);
const serverPub = await startMock("PUB", logs);
PUB_PORT = serverPub.address().port;
const A = "https://127.0.0.1:" + serverA.address().port;
const B = "https://127.0.0.1:" + serverB.address().port;
const PUB = "https://127.0.0.1:" + serverPub.address().port;

const pluginCode = `
function call(req) { try { const r = host.fetch(req); return { ok: r.ok, status: r.status, cookies: r.cookies, cookieHeader: r.cookieHeader, hasSetCookie: Object.keys(r.headers || {}).some((k) => k.toLowerCase() === "set-cookie") }; } catch (e) { return { error: e.code || e.message }; } }
async function home() {
  const A = "${A}", B = "${B}", PUB = "${PUB}";
  const out = {};
  out.s1 = call({ url: A + "/set", method: "POST", body: "x=1", headers: { Cookie: "h=1; hdr=2", "X-Test": "1", Host: "evil.example", "Proxy-Authorization": "Bearer test-value" }, cookies: { sid: "param", extra: "2" } });
  out.s2 = call({ url: A + "/echo" });
  out.s3 = call({ url: A + "/head", method: "HEAD", cookies: { head: "yes" } });
  out.s4 = call({ url: A + "/r1", cookies: { explicit: "x" } });
  out.s5 = call({ url: A + "/echo" });
  out.s6 = call({ url: A + "/c1" });
  out.s7 = call({ url: A + "/echo" });
  out.s8 = call({ url: A + "/expire" });
  out.s9 = call({ url: A + "/many" });
  out.s10 = call({ url: A + "/echo" });
  out.s11 = call({ url: A + "/x1" });
  out.s12 = call({ url: B + "/echo" });
  out.s13 = call({ url: PUB + "/pub", headers: { Cookie: "p=1" }, cookies: { pp: "2" } });
  out.s14 = call({ url: PUB + "/pub2" });
  const big = {};
  for (let i = 0; i < 40; i += 1) big["c" + i] = String(i);
  big.huge = "x".repeat(5000);
  big["bad name"] = "1";
  out.s15 = call({ url: A + "/echo", cookies: big });
  const wide = {};
  for (let i = 0; i < 10; i += 1) wide["w" + i] = "y".repeat(2000);
  out.s16 = call({ url: A + "/echo", headers: { Cookie: "FromHeader=1" }, cookies: wide });
  out.s17 = call({ url: A + "/leave-pub", headers: { Cookie: "initialA=1" }, cookies: { paramA: "2" } });
  out.s18 = call({ url: A + "/echo" });
  out.s19 = call({ url: A + "/leave-b", cookies: { startB: "3" } });
  out.s20 = call({ url: B + "/echo" });
  out.s21 = call({ url: A + "/go-b", cookies: { returnA: "4" } });
  out.s22 = call({ url: A + "/echo" });
  out.s23 = call({ url: B + "/b-to-pub", headers: { Cookie: "secretHdr=6" }, cookies: { secretParam: "7" } });
  out.s24 = call({ url: B + "/echo" });
  out.s25 = call({ url: A + "/many-hop-a" });
  out.s26 = call({ url: A + "/echo" });
  return { items: [{ id: 1, title: JSON.stringify(out) }] };
}
module.exports = { home };`;

const runtime = new SourceRuntime({
  code: pluginCode, file: "hg-cookie-test.js",
  meta: { id: "hg-cookie-test", type: "hghubx", manifest: { id: "hg-cookie-test", name: "HG Cookie 测试源", version: "1.0.0", catalog: { channels: [] }, network: { origins: [A, B], publishOrigins: [PUB], mediaOrigins: [] } } },
});
const requestsFor = (path) => logs.filter((entry) => entry.path === path);
try {
  const home = await runtime.call("home", [{}, false], 40000);
  const out = JSON.parse(home.list[0].vod_name);

  // 1) 请求 Cookie：headers.Cookie 与 cookies 合并，cookies 参数优先；传输头静默丢弃。
  const postA = requestsFor("/set")[0];
  assert.equal(out.s1.ok, true);
  // Set-Cookie 只回传给宿主 worker 供解析，绝不出现在插件可见的 res.headers。
  assert.equal(out.s1.hasSetCookie, false);
  assert.equal(postA.cookie, "h=1; hdr=2; sid=param; extra=2");
  assert.equal(postA.headers["x-test"], "1");
  assert.notEqual(postA.headers.host, "evil.example");
  assert.equal(postA.headers["proxy-authorization"], undefined);
  // 2) 响应 Set-Cookie：合并串拆分（含 Expires 逗号、引号内逗号）、清除型记 "" 不进 cookieHeader。
  assert.deepEqual(out.s1.cookies, { sid: "abc", exp: "1", theme: '"d,a"', old: "" });
  assert.equal(out.s1.cookieHeader, 'sid=abc; exp=1; theme="d,a"');
  // 3) Jar 跨调用续带；清除型不发送。
  assert.equal(requestsFor("/echo")[0].cookie, 'sid=abc; exp=1; theme="d,a"');
  assert.deepEqual(out.s2.cookies, {});
  assert.equal(out.s2.cookieHeader, "");
  // 4) HEAD 也带 Cookie。
  assert.equal(out.s3.ok, true);
  assert.equal(requestsFor("/head")[0].cookie, 'sid=abc; exp=1; theme="d,a"; head=yes');
  // 5) 同源重定向：Hop1 的 Set-Cookie 参与 Hop2 请求；显式 Cookie 延续；末跳结果合并返回。
  assert.equal(requestsFor("/r1")[0].cookie, 'sid=abc; exp=1; theme="d,a"; explicit=x');
  assert.equal(requestsFor("/r2")[0].cookie, 'sid=abc; exp=1; theme="d,a"; hop=one; old=revived; explicit=x');
  assert.deepEqual(out.s4.cookies, { old: "revived", hop: "two", sid: "rotated" });
  assert.equal(out.s4.cookieHeader, "old=revived; hop=two; sid=rotated");
  assert.equal(requestsFor("/echo")[1].cookie, 'exp=1; theme="d,a"; old=revived; hop=two; sid=rotated');
  // 6) 重定向中途清除：下一跳不再携带，res.cookies 记 ""，cookieHeader 不含。
  assert.equal(requestsFor("/c2")[0].cookie, 'exp=1; theme="d,a"; old=revived');
  assert.deepEqual(out.s6.cookies, { sid: "", hop: "" });
  assert.equal(out.s6.cookieHeader, "");
  assert.equal(requestsFor("/echo")[2].cookie, 'exp=1; theme="d,a"; old=revived');
  // 7) 过期 Expires 与空值按清除处理。
  assert.deepEqual(out.s8.cookies, { e1: "", e2: "" });
  assert.equal(out.s8.cookieHeader, "");
  // 8) 响应 Cookie 限额：单值 >4096、非法名字被忽略；jar 只保留最近 32 个。
  assert.equal(out.s9.cookies.s39, "39");
  assert.equal(out.s9.cookies.s0, "0");
  assert.equal(Object.prototype.hasOwnProperty.call(out.s9.cookies, "big"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(out.s9.cookies, "bad name"), false);
  const afterMany = requestsFor("/echo")[3].cookie;
  const manyPairs = afterMany ? afterMany.split("; ") : [];
  assert.equal(manyPairs.length, 32);
  assert.equal(manyPairs[0], "s8=8");
  assert.equal(manyPairs[31], "s39=39");
  // 响应回传的 cookieHeader 只应包含本次仍在 Jar 中生效的 32 项（被淘汰的 s0..s7 不得再声称生效），
  // 且必须与下一次请求实际发送的 Cookie 完全一致；res.cookies 仍按既有契约保留本次所有 touched。
  const s9Header = out.s9.cookieHeader || "";
  const s9HeaderPairs = s9Header ? s9Header.split("; ") : [];
  assert.notEqual(s9Header, "");
  assert.equal(s9HeaderPairs.length, 32);
  assert.equal(s9HeaderPairs[0], "s8=8");
  assert.equal(s9HeaderPairs[31], "s39=39");
  assert.equal(s9HeaderPairs.includes("s0=0"), false);
  assert.equal(/s[0-7]=/.test(s9Header), false);
  assert.equal(s9Header, afterMany, "many 响应 cookieHeader 必须与下一请求 /echo 实际收到的 Cookie 相等");
  assert.equal(Object.prototype.hasOwnProperty.call(out.s9.cookies, "s8"), true, "res.cookies 仍保留本次所有 touched");
  // 9) 跨 origin 重定向：目标域不带 Cookie；目标域 Set-Cookie 不采集；Jar 按 origin 隔离。
  assert.equal(requestsFor("/x1")[0].cookie, manyPairs.join("; "));
  assert.equal(requestsFor("/x2")[0].cookie, "");
  assert.deepEqual(out.s11.cookies, { leak: "1", sid: "crossA" });
  assert.equal(out.s11.cookieHeader, "leak=1; sid=crossA");
  assert.equal(requestsFor("/echo")[4].cookie, "");
  // 10) publishOrigins：不发送显式 Cookie，也不采集 Set-Cookie 或写入 Jar。
  assert.equal(out.s13.ok, true);
  assert.equal(requestsFor("/pub")[0].cookie, "");
  assert.deepEqual(out.s13.cookies, {});
  assert.equal(out.s13.cookieHeader, "");
  assert.equal(requestsFor("/pub2")[0].cookie, "");
  // 11) 显式 Cookie 限额：最多 32 个、非法名/超长值忽略、总头不超过 8KiB。
  const limited = requestsFor("/echo")[5].cookie.split("; ");
  assert.equal(limited.length, 32);
  assert.equal(limited[0], "c8=8");
  assert.equal(limited[31], "c39=39");
  const capped = requestsFor("/echo")[6].headers.cookie || "";
  assert.ok(Buffer.byteLength(capped, "utf8") <= 8192);
  assert.ok(Buffer.byteLength(capped, "utf8") > 6000);
  assert.ok(capped.includes("FromHeader=1"));
  assert.ok(capped.includes("w0="));
  assert.ok(capped.includes("w2="));
  assert.ok(!capped.includes("w3="));
  // 12) 离开初始 origin 后，后续同域跳转或返回初始 origin 都不再发送/采集 Cookie。
  assert.equal(out.s17.ok, true);
  assert.notEqual(requestsFor("/leave-pub")[0].cookie, "");
  assert.equal(out.s17.cookies.leaving, "1");
  assert.equal(Object.prototype.hasOwnProperty.call(out.s17.cookies, "publeak"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(out.s17.cookies, "pubsecond"), false);
  assert.equal(requestsFor("/pubhop1")[0].cookie, "");
  assert.equal(requestsFor("/pubhop2")[0].cookie, "");
  assert.notEqual(requestsFor("/echo")[7].cookie, "");
  assert.match(requestsFor("/echo")[7].cookie, /(?:^|; )leaving=1(?:;|$)/);
  assert.equal(/publeak=|pubsecond=/.test(requestsFor("/echo")[7].cookie), false);
  // A→B→B：B 首跳不带显式 Cookie，B 内第二跳也不得重新注入。
  assert.notEqual(requestsFor("/leave-b")[0].cookie, "");
  assert.equal(requestsFor("/bhop1")[0].cookie, "");
  assert.equal(requestsFor("/bhop2")[0].cookie, "");
  assert.equal(out.s19.cookieHeader, "ab=1");
  assert.equal(/bbleak=|bbsecond=|secretB=/.test(requestsFor("/echo")[8].cookie), false);
  // A→B→A：回到 A 后不再带返回后的 Cookie，也不再采集 A 的 Set-Cookie。
  assert.notEqual(requestsFor("/go-b")[0].cookie, "");
  assert.equal(requestsFor("/back-a")[0].cookie, "");
  assert.equal(requestsFor("/back2")[0].cookie, "");
  assert.equal(out.s21.cookieHeader, "ga=1");
  assert.equal(Object.prototype.hasOwnProperty.call(out.s21.cookies, "back3"), false);
  assert.equal(/gb=|back3=|returnA=/.test(requestsFor("/echo")[9].cookie), false);
  assert.match(requestsFor("/echo")[9].cookie, /(?:^|; )ga=1(?:;|$)/);
  assert.notEqual(requestsFor("/echo")[9].cookie, "");
  // B→PUB→PUB：显式 headers.Cookie / cookies 参数都不得在发布域的第二跳被重新注入。
  assert.equal(out.s23.cookies.bp, "1");
  assert.equal(Object.prototype.hasOwnProperty.call(out.s23.cookies, "publeak"), false);
  const pubHops = requestsFor("/pubhop1");
  const pubSecond = requestsFor("/pubhop2");
  assert.equal(pubHops[pubHops.length - 1].cookie, "");
  assert.equal(pubSecond[pubSecond.length - 1].cookie, "");
  assert.match(requestsFor("/echo")[10].cookie, /(?:^|; )bp=1(?:;|$)/);
  assert.equal(/publeak=|pubsecond=|secretHdr=|secretParam=/.test(requestsFor("/echo")[10].cookie), false);
  // 13) 同源多跳各自 40 个 Set-Cookie：响应 cookieHeader 只包含末跳最新 32 个，旧跳及被淘汰项不再声称生效，
  // 并与下一请求实际 Cookie 一致。
  const hopHeader = out.s25.cookieHeader || "";
  const hopPairs = hopHeader ? hopHeader.split("; ") : [];
  assert.equal(hopPairs.length, 32);
  assert.equal(hopPairs[0], "t8=8");
  assert.equal(hopPairs[31], "t39=39");
  assert.equal(/h\d+=|t[0-7]=/.test(hopHeader), false, "被淘汰或上一跳的 Cookie 不得出现在 cookieHeader 中");
  assert.equal(requestsFor("/many-hop-b")[0].cookie, (() => { const p = []; for (let i = 8; i < 40; i += 1) p.push("h" + i + "=" + i); return p.join("; "); })());
  assert.equal(requestsFor("/echo")[11].cookie, hopHeader, "多跳响应 cookieHeader 必须与下一请求实际收到的 Cookie 相等");
  console.log("HGHUBX_COOKIE_OK");
} finally {
  runtime.dispose();
  await Promise.all([serverA, serverB, serverPub].map((server) => new Promise((done) => { try { server.closeAllConnections?.(); } catch {} server.close(() => done()); })));
}
