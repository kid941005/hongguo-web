// P22 首页空结果缓存回归：第三方源首轮容错返回空列表时不得把空首页缓存成新鲜结果。
// 覆盖：空首响应不写内存/磁盘缓存、下一次重试拿到真实数据并可命中缓存、
// 已有好缓存不被后续强制空刷新覆盖（内存与磁盘均保留原结果）。
// 运行：node server/tests/p22-home-empty-cache.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCatalog } from '../catalog.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ID = 'mock-flaky';
const ENTRY = { id: SOURCE_ID, name: '模拟抖动源', type: 'js', contentHash: 'p22-hash-v1' };
const GOOD_ITEM = { vod_id: 'real-1', vod_name: '真实条目', vod_pic: 'https://example.invalid/real.jpg' };
const OTHER_GOOD_ITEM = { vod_id: 'real-2', vod_name: '已有好条目', vod_pic: 'https://example.invalid/good.jpg' };

function makeSources(runtimeFor) {
  return {
    get(id) { return id === SOURCE_ID ? ENTRY : null; },
    runtime(id) { return { call: runtimeFor(id) }; },
    list() { return { active: SOURCE_ID, sources: [] }; },
  };
}

function makeCatalog(runtimeFor, cacheDir = '') {
  return createCatalog({ provider: {}, sources: makeSources(runtimeFor), version: 'test-p22', cacheDir });
}

function runtimeReturning(queue, calls) {
  return (id) => async (method, args) => {
    calls.push({ id, method, args });
    if (method !== 'home') throw new Error('unexpected call ' + method);
    if (!queue.length) throw new Error('unexpected extra home request');
    return queue.shift();
  };
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('PASS ' + name);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log('FAIL ' + name + ': ' + String((error && error.stack) || error));
  }
}

await test('P22-1 空首响应不缓存，重试成功后可命中内存和磁盘缓存', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p22-empty-'));
  try {
    const calls = [];
    const queue = [{ list: [] }, { list: [GOOD_ITEM] }];
    const catalog = makeCatalog(runtimeReturning(queue, calls), tmp);

    const first = await catalog.home(SOURCE_ID, 1);
    assert.equal(first.items.length, 0, '首轮空响应应原样返回空列表');
    assert.equal(first.stale, false, '冷缓存空响应不应被标成 stale');
    assert.equal(calls.length, 1, '首轮应真实请求一次上游');
    let stats = catalog.cacheStats();
    assert.equal(stats.home.size, 0, '空首页不得写入内存缓存');
    assert.equal(stats.home.misses, 1);
    let flushed = await catalog.flushCache();
    assert.equal(flushed.entries, 0, '空首页不得写入磁盘缓存');
    assert.equal(stats.home.size, 0);

    const second = await catalog.home(SOURCE_ID, 1);
    assert.equal(calls.length, 2, '空首响应未缓存，下一次请求应重新打上游');
    assert.equal(second.items.length, 1, '第二次重试应拿到真实数据');
    assert.equal(second.items[0].id, 'real-1');
    assert.equal(second.items[0].title, '真实条目');
    assert.equal(second.stale, false);
    stats = catalog.cacheStats();
    assert.equal(stats.home.size, 1, '非空首页应写入内存缓存');
    assert.equal(stats.home.misses, 2, '两次冷请求应计为两次 miss');
    flushed = await catalog.flushCache();
    assert.equal(flushed.entries, 1, '非空首页应写入磁盘缓存');

    const third = await catalog.home(SOURCE_ID, 1);
    assert.equal(calls.length, 2, '第三次请求应命中缓存，不再访问上游');
    assert.equal(third.items[0].title, '真实条目');
    assert.equal(third.stale, false);
    assert.equal(catalog.cacheStats().home.hits, 1, '第三次请求应计为一次 hit');

    const freshCalls = [];
    const fresh = makeCatalog(() => async () => { freshCalls.push(1); throw new Error('重启后应从磁盘命中，不应访问上游'); }, tmp);
    const fromDisk = await fresh.home(SOURCE_ID, 1);
    assert.equal(freshCalls.length, 0, '磁盘缓存应包含非空首页');
    assert.equal(fromDisk.items.length, 1);
    assert.equal(fromDisk.items[0].title, '真实条目', '磁盘缓存应保留真实首页内容');
    assert.equal(fromDisk.stale, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('P22-2 已有好缓存不被后续失败的空刷新覆盖（内存/磁盘）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-p22-good-'));
  try {
    const calls = [];
    const queue = [{ list: [OTHER_GOOD_ITEM] }, { list: [] }];
    const catalog = makeCatalog(runtimeReturning(queue, calls), tmp);

    const first = await catalog.home(SOURCE_ID, 1);
    assert.equal(first.items[0].title, '已有好条目');
    assert.equal(calls.length, 1);
    let flushed = await catalog.flushCache();
    assert.equal(flushed.entries, 1, '好首页应已落盘');

    const forced = await catalog.home(SOURCE_ID, 1, { force: true });
    assert.equal(calls.length, 2, '强制刷新应真实访问一次上游');
    assert.equal(forced.items.length, 1, '空刷新不得把已有好首页替换为空');
    assert.equal(forced.items[0].title, '已有好条目');
    assert.equal(forced.stale, false);
    assert.equal(catalog.cacheStats().home.size, 1);
    flushed = await catalog.flushCache();
    assert.equal(flushed.entries, 1, '磁盘仍应只保留原有好缓存');

    const normal = await catalog.home(SOURCE_ID, 1);
    assert.equal(calls.length, 2, '空刷新后普通请求仍应命中已有好缓存');
    assert.equal(normal.items[0].title, '已有好条目');
    assert.equal(normal.stale, false);

    const freshCalls = [];
    const fresh = makeCatalog(() => async () => { freshCalls.push(1); throw new Error('重启后应从磁盘命中原有好缓存'); }, tmp);
    const fromDisk = await fresh.home(SOURCE_ID, 1);
    assert.equal(freshCalls.length, 0);
    assert.equal(fromDisk.items[0].title, '已有好条目', '磁盘缓存不得被空刷新覆盖');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.ok);
console.log('SUMMARY P22 total=' + results.length + ' pass=' + (results.length - failed.length) + ' fail=' + failed.length);
if (failed.length) process.exitCode = 1;
