#!/usr/bin/env node
// P7 审计 F11 专项：net.mjs isPrivateHost 的 IPv6 加固纯函数向量回归。
// 仅使用 Node 内置模块；不联网、不解析真实 DNS。用法：node server/tests/p7-audit-net.mjs
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..", "..");
const { isPrivateHost } = await import(pathToFileURL(path.join(APP_ROOT, "server", "net.mjs")).href);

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

// 报告 F11 示例：原先漏判为公网（false）的地址，修复后必须全部拒绝（true）。
const reportVectors = [
  "64:ff9b::7f00:1",
  "64:ff9b::a9fe:a9fe",
  "2002:7f00:1::",
  "::7f00:1",
  "::ffff:0:7f00:1",
  "fec0::1",
];
for (const host of reportVectors) {
  await test("F11 报告向量（应拒绝）: " + host, () => assert.equal(isPrivateHost(host), true));
}

const privateVectors = [
  // 未指定 / 回环 / IPv4-compatible
  "::", "::1", "0:0:0:0:0:0:0:0", "0:0:0:0:0:0:0:1",
  "::7f00:1", "::127.0.0.1", "::8.8.8.8", "::ffff:0:0",
  // ULA fc00::/7（含边界）
  "fc00::", "fc00::1", "fd12:3456:789a::1", "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  // link-local fe80::/10（含边界与 zone id）
  "fe80::", "fe80::1", "fe80::1%eth0", "fe80::1%25eth0", "[fe80::1]", "[fe80::1%25eth0]",
  "fe9f::1", "fea0::1", "febf:ffff::1",
  // 已废弃 site-local fec0::/10 与 multicast ff00::/8
  "fec0::", "fec0::1", "feff::1", "ff00::", "ff00::1", "ff02::1", "ff02::1%eth0", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  // IPv4-mapped ::ffff:0:0/96（点分与十六进制两种写法一律拒绝，不依赖内嵌 IPv4 是否公网）
  "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:192.168.1.1", "::ffff:10.0.0.1",
  "::ffff:8.8.8.8", "::ffff:808:808", "::ffff:0.0.0.0", "::ffff:ffff:ffff",
  // IPv4-translated ::ffff:0:0:0/96
  "::ffff:0:7f00:1", "::ffff:0:127.0.0.1", "::ffff:0:808:808",
  // NAT64 well-known 64:ff9b::/96 与 local-use 64:ff9b:1::/48
  "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b::8.8.8.8", "64:ff9b::808:808",
  "64:ff9b::", "64:ff9b::1", "64:ff9b:1::", "64:ff9b:1::1", "64:ff9b:1:ffff::1",
  // discard-only 100::/64、SRv6 5f00::/16
  "100::", "100::1", "100::ffff:ffff:ffff:ffff", "5f00::", "5f00::1", "5f00:ffff::1",
  // 2001::/23（含 Teredo 2001::/32、benchmarking 2001:2::/48、ORCHID 2001:10::/28、ORCHIDv2 2001:20::/28）
  "2001::", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:2::1", "2001:2:0:ffff::1",
  "2001:10::1", "2001:1f:ffff::1", "2001:20::1", "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
  // 2001:db8::/32 documentation
  "2001:db8::1", "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff",
  // 2002::/16 6to4（即使内嵌公网 IPv4 也整体拒绝）
  "2002::", "2002::1", "2002:7f00:1::", "2002:c0a8:101::1", "2002:808:808::1",
  // 3fff::/20 documentation（含上边界）
  "3fff::", "3fff::1", "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff", "3fff:0fff::1",
  // 2000::/3 之外的其他非全局单播
  "0100::1", "1fff:ffff::1", "4000::1", "6000::1", "8000::1", "c000::1", "e000::1", "f000::1", "fe00::1",
];
for (const host of privateVectors) {
  await test("应拒绝: " + host, () => assert.equal(isPrivateHost(host), true));
}

const publicVectors = [
  // 报告/任务点名的公网地址
  "2400:cb00::1", "2400:cb00:2048:1::c629:d7a2", "2606:4700::1", "2606:4700:4700::1111",
  "2001:4860:4860::8888", "2001:4860:4860::8844",
  // 其他常见全球单播（含 2000::/3 边界、2001::/23 与 3fff::/20 紧邻公网侧）
  "2000::1", "2003::1", "2001:200::1", "2001:201::1", "2001:3ff:ffff::1",
  "2001:470::1", "2001:470:1f0b::1", "2001:db9::1", "2a00:1450:4001:80b::200e", "2c0f:fb50:4002:803::200e", "2620:fe::fe",
  "3fff:1000::1", "3fff:ffff::1", "2404:6800:4003::1", "2606:2800:220:1:248:1893:25c8:1946",
];
for (const host of publicVectors) {
  await test("应放行: " + host, () => assert.equal(isPrivateHost(host), false));
}

// 带括号 / zone 的 URL.hostname 形态（WHATWG URL 会把 ::ffff:127.0.0.1 规范化成十六进制）。
const urlVectors = [
  { url: "http://[fe80::1]:8080/x", expect: true },
  { url: "http://[::1]:8080/x", expect: true },
  { url: "http://[::ffff:127.0.0.1]:8080/x", expect: true },
  { url: "http://[64:ff9b::7f00:1]:8080/x", expect: true },
  { url: "http://[2002:7f00:1::]:8080/x", expect: true },
  { url: "http://[fec0::1]:8080/x", expect: true },
  { url: "http://[2400:cb00::1]:8080/x", expect: false },
  { url: "http://[2606:4700:4700::1111]:8080/x", expect: false },
  { url: "http://[2001:4860:4860::8888]:8080/x", expect: false },
];
for (const c of urlVectors) {
  await test("URL.hostname 带括号/zone: " + c.url, () => {
    const parsed = new URL(c.url);
    assert.equal(isPrivateHost(parsed.hostname), c.expect);
  });
}

// IPv4 与主机名基线（确保 F11 改造未回归既有策略）。
const baselineVectors = [
  ["127.0.0.1", true], ["10.0.0.1", true], ["172.16.0.1", true], ["172.31.255.255", true],
  ["192.168.1.1", true], ["169.254.169.254", true], ["100.64.0.1", true], ["0.0.0.0", true],
  ["224.0.0.1", true], ["255.255.255.255", true], ["192.0.2.1", true], ["198.51.100.1", true], ["203.0.113.1", true],
  ["8.8.8.8", false], ["1.1.1.1", false], ["93.184.216.34", false], ["172.32.0.1", false], ["172.15.255.255", false],
  ["localhost", true], ["foo.localhost", true], ["foo.local", true], ["foo.internal", true], ["localhost.", true],
  ["", true], ["example.com", false], ["2400:cb00.example.com", false],
];
for (const [host, expect] of baselineVectors) {
  await test("基线: " + JSON.stringify(host), () => assert.equal(isPrivateHost(host), expect));
}

console.log("p7-audit-net: " + passed + " passed, " + failures.length + " failed");
if (failures.length) process.exit(1);
