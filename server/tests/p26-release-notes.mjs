#!/usr/bin/env node
// P26：正式发布说明校验与 Release 流水线接线。纯离线，不调用 GitHub API、不启动 Docker。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(APP_ROOT, "scripts", "release-notes.mjs");
const GENERATOR = path.join(APP_ROOT, "scripts", "make-update-manifest.mjs");
const mod = await import(pathToFileURL(SCRIPT).href);
const { validateReleaseNotes, readReleaseNotes, normalizeVersion, releaseNotesRelativePath, MIN_NOTES_BYTES, MAX_NOTES_BYTES, REQUIRED_SECTIONS } = mod;
const { signManifest, verifyManifestSignature } = await import(pathToFileURL(path.join(APP_ROOT, "server", "updater.mjs")).href);
const { readFileSync, readdirSync, mkdtempSync, mkdirSync, rmSync } = fs;
let passed = 0; const failures = []; let assertions = 0;
async function test(name, fn) { try { await fn(); passed += 1; console.log("PASS " + name); } catch (error) { failures.push({ name, error }); console.error("FAIL " + name + " :: " + String(error && error.stack || error)); } }
function ok(value, message) { assert.ok(value, message); assertions += 1; }
function eq(actual, expected, message) { assert.deepStrictEqual(actual, expected, message); assertions += 1; }
const VERSION = JSON.parse(readFileSync(path.join(APP_ROOT, "server", "package.json"), "utf8")).version;
const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
function fixture(version = VERSION) {
  return [
    "# hongguo-web v" + version,
    "",
    "本版是离线校验用的发布说明样例，只测试结构与规则，不代表任何真实版本。",
    "",
    "## 更新内容",
    "",
    "- 第一条：新增可核对的发布说明校验入口，让标题、版本号与正文结构在发布前得到检查。",
    "- 第二条：发布流水线读取版本库中的 Markdown 文件，并把同一份正文交给 GitHub Release 使用。",
    "- 第三条：校验失败时停止后续签名与发布步骤，保留已有资产不可覆盖的约束。",
    "",
    "## 升级说明",
    "",
    "维护者新增或修改版本时需要同步提交对应的说明文件；普通升级用户无需手工执行脚本。运行行为与配置没有因这份测试样例改变。",
    "",
    "## 验证情况",
    "",
    "这里只执行离线单元测试和静态规则检查，不访问真实 GitHub API，也不运行容器。发布前仍需以实际命令输出、流水线结果与下载校验为准。",
    ""
  ].join("\n");
}
function hasProblem(report, pattern, message) { ok(report.ok === false && report.problems.some((p) => pattern.test(p)), message || ("应包含问题 " + pattern)); }
function assertValid(input, version = VERSION) { const report = validateReleaseNotes(version, input); eq(report.problems, [], "应为合法发布说明"); ok(report.ok === true); return report; }

await test("正例：包含标题、三条更新、升级说明和验证情况，返回字节数、SHA-256 与条目数", () => {
  const text = fixture(); ok(Buffer.byteLength(text, "utf8") >= MIN_NOTES_BYTES);
  const report = assertValid(text); eq(report.version, VERSION); eq(report.bytes, Buffer.byteLength(text, "utf8")); eq(report.sha256, sha256(text)); eq(report.changeItems, 3); eq(REQUIRED_SECTIONS, ["更新内容", "升级说明", "验证情况"]);
  eq(validateReleaseNotes("v" + VERSION, text).ok, true, "CLI 允许 v 前缀");
  eq(validateReleaseNotes("v" + VERSION, text.replace(/\n/g, "\r\n")).sha256, report.sha256, "CRLF 归一为 LF 后计算摘要");
});

await test("版本：只接受纯 x.y.z 或 v 前缀，相对路径固定且拒绝路径穿越字符", () => {
  eq(normalizeVersion("v" + VERSION), VERSION); eq(normalizeVersion(VERSION), VERSION);
  eq(releaseNotesRelativePath("v" + VERSION), "release-notes/v" + VERSION + ".md");
  for (const bad of ["", "v", "1.2", "1.2.3.4", "1.2.3-rc.1", "1.2.3+meta", " 1.2.3", "1.2.3 ", "1.2.3\n", "../1.2.3"]) {
    assert.throws(() => normalizeVersion(bad), /版本号必须是纯 x\.y\.z/, "非法版本: " + JSON.stringify(bad)); assertions += 1;
    const report = validateReleaseNotes(bad, fixture()); ok(report.ok === false && report.problems.length === 1, "非法版本不解引用文件，直接报错");
  }
});

await test("标题与章节：拒绝版本错配、额外一级标题、缺失/重复/过短的必需章节", () => {
  hasProblem(validateReleaseNotes(VERSION, fixture("1.0.0")), /第一行必须是/, "版本错配");
  hasProblem(validateReleaseNotes(VERSION, "# 额外标题\n" + fixture()), /有且只有一个一级标题/);
  hasProblem(validateReleaseNotes(VERSION, fixture().replace(/^## 验证情况$/m, "")), /必须包含且仅包含一个二级标题：## 验证情况/);
  hasProblem(validateReleaseNotes(VERSION, fixture() + "\n## 升级说明\n\n重复节有足够长的一段说明文字用于检查重复标题是否被规则拒绝，并保证超过四十个非空白字符。\n"), /必须包含且仅包含一个二级标题：## 升级说明/);
  hasProblem(validateReleaseNotes(VERSION, fixture().replace(/这里只执行离线单元测试[\s\S]*?为准。/, "太短。")), /验证情况 内容不足 40 个非空白字符/);
});

await test("内容：至少三条列表项，拒绝 TODO/TBD/FIXME、待补充/待完善、HTML 注释与 Full Changelog 顶替", () => {
  const noBullets = fixture().replace(/^- /gm, ""); const report = validateReleaseNotes(VERSION, noBullets); hasProblem(report, /至少需要 3 条/, "无列表项"); eq(report.changeItems, 0);
  const twoBullets = fixture().replace(/^- 第三条：/m, "第三条："); hasProblem(validateReleaseNotes(VERSION, twoBullets), /至少需要 3 条/);
  for (const marker of ["TODO", "TBD", "FIXME", "待补充", "待完善", "占位内容", "<!-- hidden -->", "\nFull Changelog: https://example.invalid/compare\n"]) { hasProblem(validateReleaseNotes(VERSION, fixture() + "\n" + marker + "\n"), /不能含模板占位|不能再用自动生成/, "占位标记: " + marker); }
  eq(validateReleaseNotes(VERSION, fixture() + "\n正文可以补充更多人工说明；这里仅检查格式，不替代人工事实核对。\n").ok, true);
});

await test("长度边界：小于 500 或大于 60000 UTF-8 字节均拒绝，中文按实际字节计算", () => {
  hasProblem(validateReleaseNotes(VERSION, "# hongguo-web v" + VERSION + "\n" + "短".repeat(120)), /过于简略/);
  hasProblem(validateReleaseNotes(VERSION, fixture() + "长".repeat(20001)), /超过 60000 字节上限/);
  const minimal = "# hongguo-web v" + VERSION + "\n";
  hasProblem(validateReleaseNotes(VERSION, null), /必须是 UTF-8 文本/); hasProblem(validateReleaseNotes(VERSION, "   "), /第一行必须是/);
});

await test("Markdown 围栏：忽略示例中的标题/注释/占位词，但围栏不得藏住真正的必需章节", () => {
  const withExamples = fixture() + "\n```bash\n# 重启服务\ndocker compose restart\n## 升级说明\n<!-- 示例注释 -->\nTODO TBD FIXME\n```\n\n~~~markdown\n# 示例标题\n升级说明\n---\n~~~\n";
  const report = assertValid(withExamples); eq(report.changeItems, 3, "围栏外三条改动仍然有效");
  // CommonMark：较短或不同字符的围栏行不能闭合示例；后面章节仍被正确视为示例而报缺失。
  const unclosedExample = fixture().replace("## 更新内容", "~~~~ text\n# 示例\n~~~ still fence\n## 更新内容");
  hasProblem(validateReleaseNotes(VERSION, unclosedExample), /仅包含一个二级标题：## 更新内容/, "四波浪线只能由至少四条波浪线闭合");
  const allHidden = "# hongguo-web v" + VERSION + "\n\n```markdown\n" + fixture().split("\n").slice(2).join("\n") + "\n```\n";
  ok(Buffer.byteLength(allHidden) >= MIN_NOTES_BYTES);
  const hiddenReport = validateReleaseNotes(VERSION, allHidden); eq(hiddenReport.changeItems, 0); eq(hiddenReport.ok, false);
  for (const name of REQUIRED_SECTIONS) hasProblem(hiddenReport, new RegExp("必须包含且仅包含一个二级标题：## " + name), "围栏内的章节不算正文: " + name);
});

await test("Markdown 标题变体：空白/闭合井号归一，重复 Setext 必需章节和额外一级标题被拒，补充二级小节允许", () => {
  const report = assertValid(fixture().replace("## 更新内容", "##   更新内容 ##").replace("## 升级说明", "## 升级说明   ").replace("## 验证情况", "##\t验证情况\t##"));
  eq(report.changeItems, 3);
  hasProblem(validateReleaseNotes(VERSION, fixture() + "\n升级说明\n--------\n\n重复的二级标题，用来检查 Setext 语法也不能绕过重复章节约束。\n"), /仅包含一个二级标题：## 升级说明/);
  hasProblem(validateReleaseNotes(VERSION, fixture() + "\n额外标题\n========\n\n多余一级标题。\n"), /有且只有一个一级标题/);
  eq(validateReleaseNotes(VERSION, fixture() + "\n## 补充说明\n\n" + "这是允许的补充说明小节，不属于三个必需章节，不改变要求。").ok, true, "允许额外的补充二级小节");
  hasProblem(validateReleaseNotes(VERSION, fixture() + "\n## Full Changelog\n\n自动生成的提交列表。\n"), /不能再用自动生成|有且只有一个一级标题|不能含模板占位/);
  for (const marker of ["TODO", "TODOs:", "FIXMES", "TBDs"]) hasProblem(validateReleaseNotes(VERSION, fixture() + "\n" + marker + "\n"), /不能含模板占位/, "复数或标记: " + marker);
});

await test("UTF-8：合法 BOM 与 CRLF 规范化为同一文本，非法字节在文件入口拒绝", () => {
  const plain = fixture(); const report = assertValid(plain);
  eq(validateReleaseNotes(VERSION, "\uFEFF" + plain).sha256, report.sha256, "BOM 不算正文");
  eq(validateReleaseNotes(VERSION, "\uFEFF" + plain).bytes, report.bytes);
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hg-release-utf8-"));
  try {
    mkdirSync(path.join(tmp, "release-notes")); const file = path.join(tmp, "release-notes", "v1.2.3.md");
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(fixture("1.2.3"), "utf8") ]));
    const bomFile = readReleaseNotes("1.2.3", tmp); eq(bomFile.problems, []); ok(bomFile.ok);
    fs.writeFileSync(file, Buffer.concat([Buffer.from("# hongguo-web v1.2.3\n", "utf8"), Buffer.from([0xff, 0xfe]) ]));
    const invalid = readReleaseNotes("1.2.3", tmp); eq(invalid.ok, false); hasProblem(invalid, /必须是合法 UTF-8 文本/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

await test("仓库文件：所有已发布说明与 package.json 当前版本均可校验，文件名与版本一致", () => {
  const dir = path.join(APP_ROOT, "release-notes"); const names = readdirSync(dir).filter((n) => n.endsWith(".md")).sort(); ok(names.length >= 3);
  for (const name of names) { const version = name.slice(1, -3); ok(/^v[0-9]+\.[0-9]+\.[0-9]+\.md$/.test(name), "命名: " + name); const report = readReleaseNotes(version); eq(report.problems, [], "发布说明校验: " + name); eq(report.file, "release-notes/" + name); }
  const current = JSON.parse(readFileSync(path.join(APP_ROOT, "server", "package.json"), "utf8")).version; const report = readReleaseNotes(current); ok(report.ok === true, "当前版本缺少或写错发布说明: " + current); ok(names.includes("v" + current + ".md"));
  for (const version of ["0.29.0", "0.30.0"]) { const text = readFileSync(path.join(dir, "v" + version + ".md"), "utf8"); ok(!/DOWNLOADS_DIR/.test(text)); ok(/版本对比/.test(text)); }
});

await test("读取与 CLI：缺失文件返回结构化错误，成功输出 JSON，失败退出 1，缺参数退出 2", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hg-release-notes-"));
  try {
    const missing = readReleaseNotes("1.2.3", tmp); eq(missing.ok, false); ok(missing.problems[0].includes("缺少本版发布说明"));
    mkdirSync(path.join(tmp, "release-notes")); fs.writeFileSync(path.join(tmp, "release-notes", "v1.2.3.md"), fixture("1.2.3"));
    const found = readReleaseNotes("1.2.3", tmp); ok(found.ok); eq(found.version, "1.2.3");
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  const okRun = spawnSync(process.execPath, [SCRIPT, "--version", VERSION], { encoding: "utf8", timeout: 10000 }); eq(okRun.status, 0, okRun.stderr); const out = JSON.parse(okRun.stdout.trim()); eq(out.event, "release_notes_validated"); eq(out.version, VERSION); eq(out.file, "release-notes/v" + VERSION + ".md"); ok(out.bytes >= 500 && out.changeItems >= 3);
  const badRun = spawnSync(process.execPath, [SCRIPT, "--version", "0.0.0"], { encoding: "utf8", timeout: 10000 }); eq(badRun.status, 1); ok(badRun.stderr.includes("缺少本版发布说明"));
  const badVersion = spawnSync(process.execPath, [SCRIPT, "--version", "../0.31.0"], { encoding: "utf8", timeout: 10000 }); eq(badVersion.status, 1); ok(badVersion.stderr.includes("必须是纯 x.y.z"));
  const noArgs = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", timeout: 10000 }); eq(noArgs.status, 2); ok(noArgs.stderr.includes("用法"));
  const goodTag = spawnSync(process.execPath, [SCRIPT, "--tag", "v" + VERSION], { encoding: "utf8", timeout: 10000 }); eq(goodTag.status, 0, goodTag.stderr); const tagged = JSON.parse(goodTag.stdout.trim()); eq(tagged.event, "release_tag_verified"); eq(tagged.tag, "v" + VERSION); eq(tagged.version, VERSION); eq(tagged.packageVersion, VERSION); eq(tagged.file, "release-notes/v" + VERSION + ".md"); ok(tagged.bytes >= 500 && tagged.changeItems >= 3);
  const badTagFormat = spawnSync(process.execPath, [SCRIPT, "--tag", VERSION], { encoding: "utf8", timeout: 10000 }); eq(badTagFormat.status, 2); ok(badTagFormat.stderr.includes("必须是 v<主>.<次>.<修>"));
  const badTagVersion = spawnSync(process.execPath, [SCRIPT, "--tag", "v9.8.7"], { encoding: "utf8", timeout: 10000 }); eq(badTagVersion.status, 1); ok(badTagVersion.stderr.includes("不一致"));
});

await test("工作流：验证在签名前，发布用 notes-file 新建或刷新正文，不再 generate-notes", () => {
  const wf = readFileSync(path.join(APP_ROOT, ".github", "workflows", "docker.yml"), "utf8");
  const verifyPart = wf.slice(wf.indexOf("  verify:\n"), wf.indexOf("\n  image:\n")); const checkout = verifyPart.indexOf("- uses: actions/checkout@"); const gate = verifyPart.indexOf("- name: Verify tag matches package version and release notes"); const selftest = verifyPart.indexOf("- name: Selftest and specialized regressions");
  ok(checkout >= 0 && checkout < gate && gate < selftest, "tag/package/说明早门禁应位于 checkout 之后、离线回归之前");
  const gateStep = verifyPart.slice(gate, selftest); ok(gateStep.includes("if: github.ref_type == 'tag'"), "早门禁只在 tag 推送启用，main 仍可构建");
  ok(gateStep.includes("node scripts/release-notes.mjs --tag \"${REF_NAME}\""), "早门禁按 tag 名运行说明校验 CLI"); ok(gateStep.includes("-v \"$GITHUB_WORKSPACE:/w:ro\""), "早门禁只读挂载工作区"); ok(!gateStep.includes("OTA_SIGNING_KEY"), "早门禁不得接触签名密钥");
  const imagePart = wf.slice(wf.indexOf("\n  image:\n"), wf.indexOf("\n  release:\n")); ok(/\n    needs: verify\n/.test(imagePart), "镜像构建必须依赖 verify 的早门禁");
  const rel = wf.slice(wf.indexOf("\n  release:\n")); ok(rel.length > 1000);
  const ancestor = rel.indexOf("- name: Verify tag commit is an ancestor of origin/main"); const validate = rel.indexOf("- name: Validate release notes"); const patch = rel.indexOf("- name: Build update patch"); const full = rel.indexOf("- name: Build full release package"); const publish = rel.indexOf("- name: Publish update assets to release");
  ok(ancestor >= 0 && ancestor < validate && validate < patch && patch < full && full < publish, "发布步骤顺序错误");
  const validation = rel.slice(validate, patch); ok(validation.includes("NODE_IMAGE: node:22.22.2-trixie-slim@sha256:")); ok(validation.includes("version=\"${REF_NAME#v}\"")); ok(validation.includes("node scripts/release-notes.mjs --version \"${version}\"")); ok(validation.includes("docker run --rm")); ok(!validation.includes("OTA_SIGNING_KEY"), "校验步骤不得持有签名密钥");
  const buildPatch = rel.slice(patch, full); ok(buildPatch.includes("epoch=\"$(git show -s --format=%ct \"${GITHUB_SHA}\")\""), "补丁时间固定为 tag 提交时间"); ok(buildPatch.includes("node scripts/make-update-manifest.mjs --version \"${version}\" --out dist --source-date-epoch \"${epoch}\""), "生成补丁传入固定 epoch");
  eq((rel.match(/secrets\.OTA_SIGNING_KEY/g) || []).length, 1, "OTASigning only once"); ok(rel.indexOf("secrets.OTA_SIGNING_KEY") > validate, "验证后才到签名步骤");
  const notesVar = rel.indexOf("notes=\"release-notes/v${VERSION}.md\""); const existCheck = rel.indexOf("if [ ! -f \"${notes}\" ]"); const assetLoop = rel.indexOf("for f in \"${patch}\" \"${manifest}\" \"${full}\"; do"); ok(notesVar > publish && existCheck > notesVar && assetLoop > existCheck);
  ok(rel.includes("gh release edit \"${tag}\" --notes-file \"${notes}\"")); ok(rel.includes("--title \"v${VERSION}\" --notes-file \"${notes}\"")); ok(rel.includes("gh release create \"${tag}\" \"${patch}\" \"${manifest}\" \"${full}\""));
  const code = wf.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n"); ok(!rel.includes("--generate-notes"), "不得再用自动生成正文"); ok(!/gh release[^\n]*--clobber/.test(code), "不得覆盖已发布资产");
  ok(rel.includes("gh release download \"${tag}\" --pattern \"${name}\"")); ok(rel.includes("sha256sum \"${existing_dir}/${name}\"")); ok(rel.includes("拒绝覆盖：已发布资产"));
  const existing = rel.slice(rel.indexOf("if gh release view")); ok(existing.indexOf("sha256sum") < existing.indexOf("gh release upload") && existing.indexOf("gh release upload") < existing.indexOf("gh release edit"), "资产校验、补传、刷新正文顺序错误");
  ok(existing.includes("gh release upload"), "仍允许只补传缺失资产"); ok(existing.includes("gh release edit"), "已有 Release 应刷新详细正文");
});

await test("发布资产可重现：显式提交时间驱动 tar mtime 与清单 releasedAt，同参间隔构建字节一致", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hg-patch-repro-"));
  try {
    const pair = crypto.generateKeyPairSync("ed25519");
    const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" });
    const publicKey = pair.publicKey.export({ type: "spki", format: "pem" });
    const epoch = "1798861562";
    function build(label) {
      const out = path.join(tmp, label);
      const run = spawnSync(process.execPath, [GENERATOR, "--version", VERSION, "--out", out, "--source-date-epoch", epoch, "--notes", "离线确定性检查", "--unsigned"], { cwd: APP_ROOT, encoding: "utf8", env: { ...process.env, OTA_SIGNING_KEY: "", GITHUB_ACTIONS: "" }, timeout: 30000 });
      eq(run.status, 0, run.stderr);
      return { out, patch: fs.readFileSync(path.join(out, "hongguo-web-patch-" + VERSION + ".tar.gz")), manifest: fs.readFileSync(path.join(out, "update-manifest.json")), log: JSON.parse(run.stdout.trim()) };
    }
    const first = build("first");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100); // 若仍取当前秒，下面会暴露出不同 mtime。
    const second = build("second");
    ok(first.patch.length > 1000 && first.patch.equals(second.patch), "两次补丁 tar.gz 字节应相同");
    ok(first.manifest.equals(second.manifest), "两次签名清单 JSON 字节应相同");
    eq(sha256(first.manifest.toString("utf8")), sha256(second.manifest.toString("utf8")));
    const parsed = JSON.parse(first.manifest.toString("utf8")); eq(parsed.releasedAt, new Date(Number(epoch) * 1000).toISOString()); eq(parsed.archive.sha256, crypto.createHash("sha256").update(first.patch).digest("hex")); eq(parsed.archive.size, first.patch.length); eq(first.log.signed, false); eq(parsed.version, VERSION); ok(parsed.signature === undefined);
    // 测试不持有生产私钥：用临时 Ed25519 密钥对同一未签名清单签名两次，验证签名与最终写入的 JSON 字节确定（Ed25519 无随机 nonce）。
    const signedFirst = signManifest(JSON.parse(first.manifest.toString("utf8")), privateKey); const signedSecond = signManifest(JSON.parse(second.manifest.toString("utf8")), privateKey);
    ok(verifyManifestSignature(signedFirst, publicKey)); eq(JSON.stringify(signedFirst, null, 2) + "\n", JSON.stringify(signedSecond, null, 2) + "\n", "相同清单与密钥的签名输出应逐字节相同"); ok(typeof signedFirst.signature.value === "string" && signedFirst.signature.value.length >= 80);
    for (const bad of ["0", "-1", "1.5", "abc", "1e3", "9007199254740990", "8640000000001", "01", "0001798861562"]) {
      const out = path.join(tmp, "bad-" + bad); const run = spawnSync(process.execPath, [GENERATOR, "--version", VERSION, "--out", out, "--source-date-epoch", bad, "--unsigned"], { cwd: APP_ROOT, encoding: "utf8", timeout: 30000 });
      eq(run.status, 1, "非法 epoch 应拒绝: " + bad); ok(run.stderr.includes("不合法的时间戳"), run.stderr); ok(!fs.existsSync(out), "拒绝时不应创建输出目录");
    }
    const boundary = path.join(tmp, "epoch-boundary"); const boundaryRun = spawnSync(process.execPath, [GENERATOR, "--version", VERSION, "--out", boundary, "--source-date-epoch", "8640000000000", "--unsigned"], { cwd: APP_ROOT, encoding: "utf8", timeout: 30000 }); eq(boundaryRun.status, 0, boundaryRun.stderr); eq(JSON.parse(fs.readFileSync(path.join(boundary, "update-manifest.json"), "utf8")).releasedAt, "+275760-09-13T00:00:00.000Z");
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

await test("README 与发布说明：记录发布正文规则并避免已纠正的过时/错误说法回流", () => {
  const readme = readFileSync(path.join(APP_ROOT, "README.md"), "utf8");
  for (const needle of ["从 v0.31.0 起", "release-notes/vX.Y.Z.md", "scripts/release-notes.mjs --version X.Y.Z", "更新内容", "升级说明", "验证情况", "不放入签名 OTA 清单", "不再只靠 GitHub 自动生成提交列表", "docker_updater_stop_before_switch", "宽限期**不包含完整拉取耗时**", "boot_observation_incomplete", "竞态", "更新器当前只匿名拉取公开镜像，不支持私有镜像认证"]) ok(readme.includes(needle), "README 缺少: " + needle);
  for (const stale of ["360P H.264、中间档 VVC、1080P HEVC", "当前设备解不了这一档附近画面", "电台探针", "旧版本中观察窗内再次重启", "内置黄果/新增二进制", "启用/停用、设置自动更新", "DOWNLOADS_DIR"]) ok(!readme.includes(stale), "README 出现过时或错误说法: " + stale);
  ok(readme.includes("当前设备解不了这一档画面（常见于 HEVC 有声音无画面），请切到 360P 兼容线路或换源。"));
  ok(readme.includes("当前实现中，观察窗内再次重启会直接失败回滚"));
  ok(readme.includes("需要站点口令的请求必须携带 `Authorization` 头")); ok(readme.includes("口令门同样覆盖 `/api/auth/register`、`/api/auth/login` 等账号入口"));
  ok(readme.includes("**自动应用**只在安全闸门")); ok(readme.includes("**手动** `POST /api/update/apply` 不检查这个闸门"));
  ok(readme.includes("当前工作流**没有 `pull_request` 触发器**")); ok(readme.includes("空串回退默认镜像"));
  ok(readme.includes("空串回退默认名（仍会尝试自升级）")); ok(readme.includes("空串回退默认名（仍会尝试自升级）；纯空白得到空名并禁用自升级"));
  ok(readme.includes("(sources/builtin/niuniu.js)") && readme.includes("(sources/builtin/qimao.js)") && readme.includes("(sources/builtin/xifan.js)") && readme.includes("(sources/builtin/xingya.js)")); ok(!readme.includes("server/sources/builtin/"));
  ok(readme.includes("只折叠清理已被规范合集实际覆盖的原始分集")); ok(readme.includes("同一目录可能同时存在 `movie.nfo` 与剧集侧车")); ok(readme.includes("其他补充二级小节允许存在"));
  ok(readme.includes("顶层（不嵌套于引用或列表）的反引号/波浪线代码围栏") && readme.includes("不是完整的 CommonMark 解析器")); ok(readme.includes("要修订已发布 tag 的正文，需在新提交中更新说明后手工执行"));
  for (const stale of ["注册、登录等匿名账号入口不要求站点口令", "满足安全闸门 `streams===0 && transcodes===0 && downloadsActive===0`（没有播放流、转码任务与下载中任务）后才应用", "日常 push main 与 PR 触发", "空/空白禁用自升级", "仅没有有效合集才保留分集"]) ok(!readme.includes(stale), "README 出现过时或错误说法: " + stale);
  ok(readme.includes("`POST /api/me/subscriptions/read` 标记新季已读")); ok(readme.includes("失败时可能仍派生一次性自升级 helper") || readme.includes("也可能仍派生一次性自升级 helper") || readme.includes("也可能已派生自升级 helper"));
  ok(!readme.includes("SIGKILL") || readme.includes("没有事务日志可自动恢复"));
});

console.log("p26-release-notes: " + passed + " passed, " + failures.length + " failed, " + assertions + " assertions");
if (failures.length) process.exit(1);
