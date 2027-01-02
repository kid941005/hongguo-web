#!/usr/bin/env node
// P25：Docker 镜像自动更新器回归（纯离线）。
// 覆盖：配置解析/校验、镜像引用拆分、重建规格、Docker Engine API（Unix socket HTTP mock）、
// 拉取/更新/重建/回滚/健康等待、自更新 helper、runDockerUpdater 启动延迟与停止、两份 compose 的独立更新器安全约束。
// 运行：node server/tests/p25-docker-updater.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..", "..");
const updater = await import(pathToFileURL(path.resolve(HERE, "../docker-updater.mjs")).href);
const { readDockerUpdaterConfig, splitImageRef, buildRecreateSpec, hasStaticNetworkAddress, DockerEngine, waitHealthy, recreateContainer, updateManagedContainer, scheduleSelfReplace, runUpdateOnce, runDockerUpdater } = updater;

const OLD_ID = "sha256:" + "a".repeat(64);
const NEW_ID = "sha256:" + "b".repeat(64);
const OTHER_ID = "sha256:" + "c".repeat(64);
const IMAGE = "ghcr.io/kid941005/hongguo-web:latest";
const SOCKET = "/var/run/docker.sock";

let passed = 0;
let checks = 0;
const failures = [];
function ok(value, message) { assert.ok(value, message); checks += 1; }
function eq(actual, expected, message) { assert.deepStrictEqual(actual, expected, message); checks += 1; }
function throws(fn, pattern, message) { assert.throws(fn, pattern, message); checks += 1; }
async function test(name, fn) {
  try { await fn(); passed += 1; console.log("PASS " + name); }
  catch (error) { failures.push({ name, error }); console.log("FAIL " + name + " :: " + String(error && error.stack || error)); }
}
const clone = (value) => JSON.parse(JSON.stringify(value));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) { if (predicate()) return true; await sleep(10); }
  return predicate();
}

function baseInspect(overrides = {}) {
  return {
    Id: OLD_ID,
    Name: "/hongguo-web",
    Image: OLD_ID,
    State: { Running: true, Status: "running", Health: { Status: "healthy" } },
    Config: {
      Hostname: OLD_ID.slice(0, 12), // Docker 自动生成的默认 hostname = 容器 ID 前 12 位
      Image: OLD_ID,
      Env: ["TOKEN=CHANGE_ME_ACCESS_TOKEN", "PORT=8787", "TZ=Asia/Shanghai"],
      Cmd: ["node", "server/start.mjs"],
      Entrypoint: null,
      WorkingDir: "/app",
      User: "",
      Labels: { "com.docker.compose.service": "hongguo-web", "com.docker.compose.project": "hongguo" },
      ExposedPorts: { "8787/tcp": {} },
      Volumes: { "/app/data": {} },
      Tty: false,
      OpenStdin: false,
    },
    HostConfig: {
      NetworkMode: "hongguo-net",
      Binds: ["./hongguo-data:/app/data"],
      PortBindings: { "8787/tcp": [{ HostIp: "127.0.0.1", HostPort: "8787" }] },
      RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 },
      Devices: [],
      CapDrop: ["ALL"],
      CapAdd: null,
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
      Tmpfs: { "/tmp": "" },
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    },
    NetworkSettings: {
      Networks: {
        "hongguo-net": {
          Aliases: ["hongguo-web", "web"],
          IPAMConfig: { IPv4Address: "172.18.0.5" },
          Links: ["redis:alias"],
          DriverOpts: { "com.docker.network.endpoint.sysctls": "net.ipv4.conf.eth0.arp_notify=1" },
          MacAddress: "02:42:ac:12:00:05",
          GwPriority: 10,
          IPAddress: "172.18.0.5",
          Gateway: "172.18.0.1",
          NetworkID: "network-1",
        },
        "second-net": { Aliases: ["app"], IPAddress: "10.0.0.2" },
        "empty-net": { IPAddress: "10.0.0.3" },
      },
    },
    Mounts: [{ Type: "bind", Source: SOCKET, Destination: SOCKET }],
    ...overrides,
  };
}

// 常规更新/自更新夹具：去掉 IPAMConfig，模拟未配置固定 IP 的普通容器。
function dynamicNetworkInspect() {
  const inspect = baseInspect();
  for (const endpoint of Object.values(inspect.NetworkSettings.Networks)) {
    if (endpoint && endpoint.IPAMConfig) delete endpoint.IPAMConfig;
  }
  return inspect;
}

// 两代镜像的默认配置：用于验证容器与旧镜像默认相同则继承新默认、不同则是用户覆盖。
function imageDefaultsFixture() {
  const oldConfig = {
    Env: ["APP_VERSION=0.29", "PATH=/usr/local/sbin:/usr/local/bin", "TOKEN=old-image-default", "DATA_DIR=/app/data", "TZ=UTC"],
    Labels: { "org.opencontainers.image.version": "0.29", "org.opencontainers.image.title": "hongguo-web", "maintainer": "old-default@example.com", "user.override.label": "old-default" },
    Cmd: ["node", "server/start.mjs", "--old-default"],
    Entrypoint: ["/entrypoint-old.sh"],
    User: "1000",
    WorkingDir: "/app",
    StopSignal: "SIGTERM",
    StopTimeout: 10,
    Healthcheck: { Test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:8787/health-old || exit 1"], Interval: 30000000000, Timeout: 5000000000, Retries: 3, StartPeriod: 10000000000 },
    Shell: ["/bin/sh", "-c"],
    ExposedPorts: { "8787/tcp": {}, "9000/tcp": {} },
    Volumes: { "/app/data": {}, "/old-data": {} },
  };
  const newConfig = {
    Env: ["APP_VERSION=0.30", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin", "TOKEN=new-image-default", "DATA_DIR=/data", "TZ=UTC", "NEW_ONLY=new-default"],
    Labels: { "org.opencontainers.image.version": "0.30", "org.opencontainers.image.title": "hongguo-web", "org.opencontainers.image.revision": "new-default", "user.override.label": "new-default" },
    Cmd: ["node", "server/start.mjs", "--new-default"],
    Entrypoint: ["/entrypoint-new.sh"],
    User: "10001",
    WorkingDir: "/srv/app",
    StopSignal: "SIGWINCH",
    StopTimeout: 20,
    Healthcheck: { Test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:8787/health || exit 1"], Interval: 30000000000, Timeout: 5000000000, Retries: 3, StartPeriod: 5000000000 },
    Shell: ["/bin/bash", "-c"],
    ExposedPorts: { "8787/tcp": {}, "8080/tcp": {} },
    Volumes: { "/app/data": {}, "/new-data": {} },
  };
  return { oldConfig, newConfig };
}

function makeEngine(overrides = {}) {
  const calls = [];
  const engine = {
    calls,
    async inspectContainer(name) { calls.push(["inspectContainer", name]); return overrides.inspectContainer ? overrides.inspectContainer(name) : null; },
    async pullImage(image) { calls.push(["pullImage", image]); if (overrides.pullImage) return overrides.pullImage(image); throw new Error("unexpected pullImage"); },
    async createContainer(name, spec, options) { calls.push(["createContainer", name, spec, options]); if (overrides.createContainer) return overrides.createContainer(name, spec, options); return "new-container-id"; },
    async renameContainer(id, name) { calls.push(["renameContainer", id, name]); if (overrides.renameContainer) return overrides.renameContainer(id, name); },
    async startContainer(id) { calls.push(["startContainer", id]); if (overrides.startContainer) return overrides.startContainer(id); },
    async stopContainer(id, seconds) { calls.push(["stopContainer", id, seconds]); if (overrides.stopContainer) return overrides.stopContainer(id, seconds); },
    async removeContainer(id) { calls.push(["removeContainer", id]); if (overrides.removeContainer) return overrides.removeContainer(id); },
  };
  return engine;
}

// 有状态假 Docker：维护容器表，便于断言成功/回滚后的真实终态与调用顺序。
class FakeDocker extends Object {
  constructor(options = {}) {
    super();
    this.calls = [];
    this.containers = new Map();
    this.fail = options.fail || {};
    this.health = options.health || "healthy";
    this.pulledId = options.pulledId || NEW_ID;
    this.nextId = 1;
    this.addContainer(options.original || baseInspect());
  }
  addContainer(container) {
    const copy = clone(container);
    if (copy.Name && !copy.Name.startsWith("/")) copy.Name = "/" + copy.Name;
    this.containers.set(copy.Id, copy);
    return copy;
  }
  find(nameOrId) {
    if (this.containers.has(nameOrId)) return this.containers.get(nameOrId);
    const wanted = String(nameOrId || "").replace(/^\/+/, "");
    for (const container of this.containers.values()) if (String(container.Name || "").replace(/^\/+/, "") === wanted) return container;
    return null;
  }
  record(op, ...args) {
    this.calls.push([op, ...args]);
    const rule = this.fail[op];
    if (typeof rule === "function") {
      const outcome = rule(...args);
      if (outcome instanceof Error) throw outcome;
      if (outcome) throw new Error(op + " failed");
    } else if (rule) throw new Error(op + " failed");
  }
  async pullImage(image) { this.record("pullImage", image); return { image, imageId: this.pulledId, repoDigests: [] }; }
  async inspectContainer(name) {
    this.calls.push(["inspectContainer", name]);
    const rule = this.fail.inspectContainer;
    if (rule) {
      const outcome = typeof rule === "function" ? rule(name) : true;
      if (outcome instanceof Error) throw outcome;
      if (outcome) throw new Error("inspectContainer failed");
    }
    const found = this.find(name);
    return found ? clone(found) : null;
  }
  async createContainer(name, spec, options) {
    this.record("createContainer", name, spec, options);
    const id = "new-" + (this.nextId++);
    const container = {
      Id: id, Name: "/" + name, Image: spec.config.Image,
      Config: clone(spec.config), HostConfig: clone(spec.hostConfig),
      State: { Running: false, Status: "created" },
      NetworkSettings: spec.networkingConfig ? { Networks: clone(spec.networkingConfig.EndpointsConfig) } : {},
      Mounts: [],
    };
    this.containers.set(id, container);
    return id;
  }
  async stopContainer(id, seconds) {
    this.record("stopContainer", id, seconds);
    const container = this.containers.get(id);
    if (!container) throw new Error("no such container " + id);
    container.State = { Running: false, Status: "exited", ExitCode: 0 };
  }
  async renameContainer(id, name) {
    this.record("renameContainer", id, name);
    const container = this.containers.get(id);
    if (!container) throw new Error("no such container " + id);
    container.Name = "/" + name;
  }
  async startContainer(id) {
    this.record("startContainer", id);
    const container = this.containers.get(id);
    if (!container) throw new Error("no such container " + id);
    const health = this.health || "healthy";
    container.State = health === "none" ? { Running: true, Status: "running" } : { Running: true, Status: "running", Health: { Status: health } };
  }
  async removeContainer(id) {
    this.record("removeContainer", id);
    this.containers.delete(id);
  }
}
// 支持镜像 inspect 的有状态假 Docker；仅新增 inspectImage，原有不带镜像配置的测试仍走兼容路径。
class ImageAwareDocker extends FakeDocker {
  constructor(options = {}) {
    super(options);
    this.images = clone(options.images || {});
  }
  async inspectImage(image) {
    this.calls.push(["inspectImage", image]);
    const rule = this.fail.inspectImage;
    if (typeof rule === "function") {
      const outcome = rule(image);
      if (outcome instanceof Error) throw outcome;
      if (outcome) throw new Error("inspectImage failed");
    } else if (rule) throw new Error("inspectImage failed");
    return this.images[image] ? clone(this.images[image]) : null;
  }
}
const opsOf = (calls) => calls.map((call) => call[0]);

// ---------- 配置解析/校验 ----------
await test("readDockerUpdaterConfig：默认值、去空白、禁用开关与数值夹取", () => {
  const defaults = readDockerUpdaterConfig({});
  eq(defaults, {
    socketPath: SOCKET, image: IMAGE, container: "hongguo-web", updaterContainer: "hongguo-web-updater",
    disabled: false, intervalMinutes: 30, startDelaySeconds: 30, healthTimeoutSeconds: 180,
    noHealthGraceSeconds: 3, stopTimeoutSeconds: 15, requestTimeoutMs: 15000, pollMs: 1500,
  });
  const custom = readDockerUpdaterConfig({
    DOCKER_SOCKET: " /run/custom.sock ",
    DOCKER_UPDATE_IMAGE: " registry.example:5000/team/app:v2 ",
    DOCKER_UPDATE_CONTAINER: " app-main ",
    DOCKER_UPDATER_CONTAINER: " app-updater ",
    DOCKER_UPDATE_DISABLED: " 1 ",
    DOCKER_UPDATE_CHECK_INTERVAL_MINUTES: "45",
    DOCKER_UPDATE_START_DELAY_SECONDS: "5",
    DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS: "60",
    DOCKER_UPDATE_NO_HEALTH_GRACE_SECONDS: "7",
    DOCKER_UPDATE_STOP_TIMEOUT_SECONDS: "9",
    DOCKER_UPDATE_REQUEST_TIMEOUT_MS: "2500",
    DOCKER_UPDATE_POLL_MS: "250",
  });
  eq(custom.socketPath, "/run/custom.sock");
  eq(custom.image, "registry.example:5000/team/app:v2");
  eq(custom.container, "app-main");
  eq(custom.updaterContainer, "app-updater");
  eq(custom.disabled, true);
  eq([custom.intervalMinutes, custom.startDelaySeconds, custom.healthTimeoutSeconds, custom.noHealthGraceSeconds, custom.stopTimeoutSeconds, custom.requestTimeoutMs, custom.pollMs], [45, 5, 60, 7, 9, 2500, 250]);
  eq(readDockerUpdaterConfig({ DOCKER_UPDATE_DISABLED: "true" }).disabled, false);
  eq(readDockerUpdaterConfig({ DOCKER_UPDATE_DISABLED: "0" }).disabled, false);
  eq(readDockerUpdaterConfig({ DOCKER_SOCKET: "  " }).socketPath, SOCKET);
  eq(readDockerUpdaterConfig({ DOCKER_UPDATE_CONTAINER: "" }).container, "hongguo-web");
  eq(readDockerUpdaterConfig({ DOCKER_UPDATER_CONTAINER: "  " }).updaterContainer, "");
  eq(readDockerUpdaterConfig({ DOCKER_UPDATE_IMAGE: "" }).image, IMAGE);
  throws(() => readDockerUpdaterConfig({ DOCKER_UPDATE_IMAGE: "  " }), /镜像引用为空或包含空白/);
  throws(() => readDockerUpdaterConfig({ DOCKER_UPDATE_CONTAINER: "  " }), /DOCKER_UPDATE_CONTAINER 不能为空/);
  const clamped = readDockerUpdaterConfig({
    DOCKER_UPDATE_CHECK_INTERVAL_MINUTES: "999999", DOCKER_UPDATE_START_DELAY_SECONDS: "-3",
    DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS: "1", DOCKER_UPDATE_NO_HEALTH_GRACE_SECONDS: "999",
    DOCKER_UPDATE_STOP_TIMEOUT_SECONDS: "0", DOCKER_UPDATE_REQUEST_TIMEOUT_MS: "10", DOCKER_UPDATE_POLL_MS: "999999",
  });
  eq([clamped.intervalMinutes, clamped.startDelaySeconds, clamped.healthTimeoutSeconds, clamped.noHealthGraceSeconds, clamped.stopTimeoutSeconds, clamped.requestTimeoutMs, clamped.pollMs], [10080, 0, 5, 60, 1, 1000, 60000]);
  const clampedLow = readDockerUpdaterConfig({
    DOCKER_UPDATE_CHECK_INTERVAL_MINUTES: "0", DOCKER_UPDATE_START_DELAY_SECONDS: "999999", DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS: "999999",
    DOCKER_UPDATE_NO_HEALTH_GRACE_SECONDS: "0", DOCKER_UPDATE_STOP_TIMEOUT_SECONDS: "999", DOCKER_UPDATE_REQUEST_TIMEOUT_MS: "999999", DOCKER_UPDATE_POLL_MS: "1",
  });
  eq([clampedLow.intervalMinutes, clampedLow.startDelaySeconds, clampedLow.healthTimeoutSeconds, clampedLow.noHealthGraceSeconds, clampedLow.stopTimeoutSeconds, clampedLow.requestTimeoutMs, clampedLow.pollMs], [1, 3600, 1800, 1, 120, 300000, 10]);
  const invalid = readDockerUpdaterConfig({
    DOCKER_UPDATE_CHECK_INTERVAL_MINUTES: "abc", DOCKER_UPDATE_START_DELAY_SECONDS: "1.5", DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS: "",
    DOCKER_UPDATE_NO_HEALTH_GRACE_SECONDS: "  ", DOCKER_UPDATE_STOP_TIMEOUT_SECONDS: "1e3", DOCKER_UPDATE_REQUEST_TIMEOUT_MS: "NaN", DOCKER_UPDATE_POLL_MS: "0x10",
  });
  eq([invalid.intervalMinutes, invalid.startDelaySeconds, invalid.healthTimeoutSeconds, invalid.noHealthGraceSeconds, invalid.stopTimeoutSeconds, invalid.requestTimeoutMs, invalid.pollMs], [30, 30, 180, 3, 15, 15000, 1500]);
});

await test("readDockerUpdaterConfig：拒绝相对 socket 与无效镜像引用", () => {
  throws(() => readDockerUpdaterConfig({ DOCKER_SOCKET: "var/run/docker.sock" }), /DOCKER_SOCKET 必须是绝对路径/);
  throws(() => readDockerUpdaterConfig({ DOCKER_SOCKET: "./docker.sock" }), /DOCKER_SOCKET 必须是绝对路径/);
  throws(() => readDockerUpdaterConfig({ DOCKER_UPDATE_IMAGE: "ghcr.io/kid941005/hongguo-web@sha256:" + "a".repeat(64) }), /不支持 digest 固定值/);
  throws(() => readDockerUpdaterConfig({ DOCKER_UPDATE_IMAGE: "nginx :latest" }), /镜像引用为空或包含空白/);
});

await test("splitImageRef：仓库路径、端口、默认标签与非法输入", () => {
  eq(splitImageRef(IMAGE), { name: "ghcr.io/kid941005/hongguo-web", tag: "latest" });
  eq(splitImageRef("nginx"), { name: "nginx", tag: "latest" });
  eq(splitImageRef("  redis:7  "), { name: "redis", tag: "7" });
  eq(splitImageRef("localhost:5000/app"), { name: "localhost:5000/app", tag: "latest" });
  eq(splitImageRef("localhost:5000/app:v2"), { name: "localhost:5000/app", tag: "v2" });
  eq(splitImageRef("registry.example:5000/team/app:1.2.3"), { name: "registry.example:5000/team/app", tag: "1.2.3" });
  throws(() => splitImageRef(""), /镜像引用为空或包含空白/);
  throws(() => splitImageRef("   "), /镜像引用为空或包含空白/);
  throws(() => splitImageRef("repo/app:"), /镜像引用缺少仓库名或标签/);
  throws(() => splitImageRef(":latest"), /镜像引用缺少仓库名或标签/);
  throws(() => splitImageRef("ghcr.io/kid941005/hongguo-web@sha256:" + "a".repeat(64)), /不支持 digest 固定值/);
  throws(() => splitImageRef("repo /app:latest"), /镜像引用为空或包含空白/);
});

// ---------- 重建规格 ----------
await test("buildRecreateSpec：保留环境/挂载/端口/网络别名，仅替换镜像并去掉旧 hostname，深拷贝隔离", () => {
  const original = baseInspect();
  const spec = buildRecreateSpec(original, NEW_ID);
  eq(spec.name, "hongguo-web");
  eq(spec.config.Image, NEW_ID);
  ok(!("Hostname" in spec.config), "必须删除旧容器自动生成的 hostname");
  eq(spec.config.Env, original.Config.Env);
  eq(spec.config.Cmd, ["node", "server/start.mjs"]);
  eq(spec.config.Labels, original.Config.Labels);
  eq(spec.config.ExposedPorts, { "8787/tcp": {} });
  eq(spec.config.Volumes, { "/app/data": {} });
  eq(spec.hostConfig, original.HostConfig);
  const endpoints = spec.networkingConfig.EndpointsConfig;
  eq(endpoints["hongguo-net"], {
    Aliases: ["hongguo-web", "web"],
    IPAMConfig: { IPv4Address: "172.18.0.5" },
    Links: ["redis:alias"],
    DriverOpts: { "com.docker.network.endpoint.sysctls": "net.ipv4.conf.eth0.arp_notify=1" },
    MacAddress: "02:42:ac:12:00:05",
    GwPriority: 10,
  });
  eq(endpoints["second-net"], { Aliases: ["app"] });
  ok(!("IPAddress" in endpoints["second-net"]), "不得复制上一容器的 IPAddress");
  ok(endpoints["empty-net"] && !("IPAddress" in endpoints["empty-net"]), "不得复制空端点的 IPAddress");
  ok(!("Gateway" in endpoints["hongguo-net"]) && !("NetworkID" in endpoints["hongguo-net"]));

  spec.config.Env.push("EVIL=1");
  spec.config.Labels.injected = "1";
  spec.hostConfig.Binds.push("evil:/evil");
  spec.hostConfig.PortBindings["9999/tcp"] = [{ HostPort: "9999" }];
  endpoints["hongguo-net"].Aliases.push("evil");
  endpoints["hongguo-net"].IPAMConfig.IPv4Address = "10.9.9.9";
  eq(original.Config.Env, ["TOKEN=CHANGE_ME_ACCESS_TOKEN", "PORT=8787", "TZ=Asia/Shanghai"], "不得修改旧 inspect 的 Env");
  ok(!("injected" in original.Config.Labels), "不得修改旧 inspect 的 Labels");
  eq(original.HostConfig.Binds, ["./hongguo-data:/app/data"]);
  ok(!("9999/tcp" in original.HostConfig.PortBindings));
  eq(original.NetworkSettings.Networks["hongguo-net"].Aliases, ["hongguo-web", "web"]);
  eq(original.NetworkSettings.Networks["hongguo-net"].IPAMConfig.IPv4Address, "172.18.0.5");
});

await test("buildRecreateSpec：host/none/container 网络模式不附带 networkingConfig，空端点字段省略，非法输入报错", () => {
  for (const mode of ["host", "none", "container:abc123"]) {
    const inspect = baseInspect();
    inspect.HostConfig.NetworkMode = mode;
    const spec = buildRecreateSpec(inspect, NEW_ID);
    ok(!("networkingConfig" in spec), "网络模式 " + mode + " 不应带 networkingConfig");
  }
  const noNetworkSettings = baseInspect();
  delete noNetworkSettings.NetworkSettings;
  ok(!("networkingConfig" in buildRecreateSpec(noNetworkSettings, NEW_ID)));
  const edge = baseInspect();
  edge.NetworkSettings.Networks = {
    odd: {
      Aliases: "not-array",
      IPAMConfig: {},
      Links: "bad",
      DriverOpts: {},
      MacAddress: "",
      GwPriority: 0,
      IPAddress: "1.2.3.4",
    },
    skipped: null,
    notObject: "ignored",
  };
  const edgeSpec = buildRecreateSpec(edge, NEW_ID);
  eq(edgeSpec.networkingConfig.EndpointsConfig.odd, { GwPriority: 0 });
  ok(!("skipped" in edgeSpec.networkingConfig.EndpointsConfig));
  ok(!("notObject" in edgeSpec.networkingConfig.EndpointsConfig));

  throws(() => buildRecreateSpec(null, NEW_ID), /旧容器 inspect 结果不完整/);
  throws(() => buildRecreateSpec({}, NEW_ID), /旧容器 inspect 结果不完整/);
  throws(() => buildRecreateSpec({ Config: {} }, NEW_ID), /旧容器 inspect 结果不完整/);
  throws(() => buildRecreateSpec(baseInspect(), "sha256:not-valid"), /目标镜像 ID 非 sha256 摘要/);
  throws(() => buildRecreateSpec(baseInspect(), ""), /目标镜像 ID 非 sha256 摘要/);
  throws(() => buildRecreateSpec(baseInspect(), NEW_ID.toUpperCase()), /目标镜像 ID 非 sha256 摘要/);
  const noName = baseInspect();
  noName.Name = "/";
  throws(() => buildRecreateSpec(noName, NEW_ID), /旧容器缺少名称/);
  const missingName = baseInspect();
  delete missingName.Name;
  throws(() => buildRecreateSpec(missingName, NEW_ID), /旧容器缺少名称/);
});

await test("buildRecreateSpec：旧镜像默认字段继承新镜像默认，移除旧 hostname，不修改输入", () => {
  const { oldConfig, newConfig } = imageDefaultsFixture();
  const original = baseInspect();
  original.Config = {
    ...original.Config,
    Hostname: "keep-custom-host",
    Env: clone(oldConfig.Env),
    Labels: clone(oldConfig.Labels),
    Cmd: clone(oldConfig.Cmd),
    Entrypoint: clone(oldConfig.Entrypoint),
    User: oldConfig.User,
    WorkingDir: oldConfig.WorkingDir,
    StopSignal: oldConfig.StopSignal,
    StopTimeout: oldConfig.StopTimeout,
    Healthcheck: clone(oldConfig.Healthcheck),
    Shell: clone(oldConfig.Shell),
    ExposedPorts: clone(oldConfig.ExposedPorts),
    Volumes: clone(oldConfig.Volumes),
  };
  const options = { oldImageConfig: oldConfig, newImageConfig: newConfig };
  const spec = buildRecreateSpec(original, NEW_ID, options);
  eq(spec.config.Image, NEW_ID);
  eq(spec.config.Env, clone(newConfig.Env), "等于旧镜像默认的 Env 必须丢弃，以新镜像默认起始");
  eq(spec.config.Labels, clone(newConfig.Labels), "旧镜像默认 Labels 丢弃，新默认重新继承");
  eq(spec.config.ExposedPorts, clone(newConfig.ExposedPorts), "旧默认 ExposedPorts 丢弃，仅继承新默认");
  eq(spec.config.Volumes, clone(newConfig.Volumes), "旧默认 Volumes 丢弃，仅继承新默认");
  for (const field of ["Cmd", "Entrypoint", "User", "WorkingDir", "StopSignal", "StopTimeout", "Healthcheck", "Shell"]) {
    ok(!(field in spec.config), field + " 等于旧镜像默认时必须删除并继承新镜像默认");
  }
  // 模拟 Docker 创建时用新镜像默认值补齐未显式传入的字段。
  const effective = { ...newConfig, ...spec.config };
  eq(effective.Cmd, newConfig.Cmd, "0.30 新容器必须使用新镜像的 Cmd 而非旧 0.29 默认");
  eq(effective.Entrypoint, newConfig.Entrypoint);
  eq(effective.User, "10001", "0.30 新容器必须使用新镜像的非 root User 而非旧默认 1000");
  eq(effective.WorkingDir, newConfig.WorkingDir);
  eq(effective.StopSignal, newConfig.StopSignal);
  eq(effective.StopTimeout, newConfig.StopTimeout);
  eq(effective.Healthcheck, newConfig.Healthcheck, "0.30 新容器必须使用新镜像的健康检查而非旧默认");
  eq(effective.Shell, newConfig.Shell);
  eq(spec.config.Env[0], "APP_VERSION=0.30", "APP_VERSION 必须换成新镜像默认 0.30");
  ok(!spec.config.Env.some((entry) => entry.includes("0.29")), "不得残留旧镜像 APP_VERSION=0.29");
  eq(spec.config.Hostname, "keep-custom-host", "非容器短 ID 的自定义 Hostname 必须保留");
  const autoHost = clone(original);
  autoHost.Config.Hostname = OLD_ID.slice(0, 12);
  ok(!("Hostname" in buildRecreateSpec(autoHost, NEW_ID, options).config), "Hostname 等于旧容器短 ID 时必须删除");
  eq(original.Config.Cmd, clone(oldConfig.Cmd), "不得修改原 inspect 的 Cmd");
  eq(original.Config.Healthcheck, clone(oldConfig.Healthcheck), "不得修改原 inspect 的 Healthcheck");
  eq(oldConfig.Env, imageDefaultsFixture().oldConfig.Env, "不得修改旧镜像 Config");
  eq(newConfig.Cmd, imageDefaultsFixture().newConfig.Cmd, "不得修改新镜像 Config");
});

await test("buildRecreateSpec：与旧镜像默认不同的用户 Env/Labels/CMD/Entrypoint/User/健康检查/Hostname 全部保留", () => {
  const { oldConfig, newConfig } = imageDefaultsFixture();
  const customHealthcheck = { Test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:8787/health || exit 1"], Interval: 15000000000, Timeout: 3000000000, Retries: 5, StartPeriod: 2000000000 };
  const original = baseInspect();
  original.Config = {
    ...original.Config,
    Hostname: "my-custom-host",
    Env: ["APP_VERSION=0.29-pinned", "TOKEN=user-token", "DATA_DIR=/srv/custom-data", "PATH=/usr/local/sbin:/usr/local/bin", "TZ=Asia/Shanghai", "OLD_ONLY=user-only", "EXTRA_FLAG=1"],
    Labels: { "org.opencontainers.image.version": "0.29", "org.opencontainers.image.title": "hongguo-web", "maintainer": "old-default@example.com", "user.override.label": "custom-label", "com.docker.compose.service": "hongguo-web", "user.label": "keep" },
    Cmd: ["node", "server/custom-start.mjs", "--inspect"],
    Entrypoint: ["/bin/custom-entry.sh", "--flag"],
    User: "1234:5678",
    WorkingDir: "/workspace/app",
    StopSignal: "SIGQUIT",
    StopTimeout: 45,
    Healthcheck: clone(customHealthcheck),
    Shell: ["/bin/bash", "-c"],
    ExposedPorts: { "8787/tcp": {}, "9000/tcp": {}, "9999/tcp": {} },
    Volumes: { "/app/data": {}, "/old-data": {}, "/user-data": {} },
  };
  const spec = buildRecreateSpec(original, NEW_ID, { oldImageConfig: oldConfig, newImageConfig: newConfig });
  eq(spec.config.Env, [
    "APP_VERSION=0.29-pinned",
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin",
    "TOKEN=user-token",
    "DATA_DIR=/srv/custom-data",
    "TZ=Asia/Shanghai",
    "NEW_ONLY=new-default",
    "OLD_ONLY=user-only",
    "EXTRA_FLAG=1",
  ], "用户 APP_VERSION/TOKEN/DATA_DIR/TZ 覆盖必须保留，旧默认 PATH 交给新默认，新默认项与用户新增项并存");
  eq(spec.config.Labels, {
    "org.opencontainers.image.version": "0.30",
    "org.opencontainers.image.title": "hongguo-web",
    "org.opencontainers.image.revision": "new-default",
    "user.override.label": "custom-label",
    "com.docker.compose.service": "hongguo-web",
    "user.label": "keep",
  }, "旧默认 label 换成新默认，用户覆盖与新增 label 保留，新镜像移除的旧默认 label 不得残留");
  eq(spec.config.ExposedPorts, { "8787/tcp": {}, "8080/tcp": {}, "9999/tcp": {} }, "ExposedPorts = 新默认 + 用户新增，旧默认移除项不残留");
  eq(spec.config.Volumes, { "/app/data": {}, "/new-data": {}, "/user-data": {} }, "Volumes = 新默认 + 用户新增，旧默认移除项不残留");
  eq(spec.config.Cmd, ["node", "server/custom-start.mjs", "--inspect"]);
  eq(spec.config.Entrypoint, ["/bin/custom-entry.sh", "--flag"]);
  eq(spec.config.User, "1234:5678", "旧容器的自定义 User 必须保留");
  eq(spec.config.WorkingDir, "/workspace/app");
  eq(spec.config.StopSignal, "SIGQUIT");
  eq(spec.config.StopTimeout, 45);
  eq(spec.config.Healthcheck, customHealthcheck);
  eq(spec.config.Shell, ["/bin/bash", "-c"]);
  eq(spec.config.Hostname, "my-custom-host");
  const rootDefault = clone(oldConfig);
  rootDefault.User = "0";
  const customUser = baseInspect();
  customUser.Config.User = "1000:1000";
  eq(buildRecreateSpec(customUser, NEW_ID, { oldImageConfig: rootDefault, newImageConfig: newConfig }).config.User, "1000:1000", "旧镜像默认 root 时容器的自定义非 root User 必须保留");
});

await test("buildRecreateSpec：保留旧容器匿名/命名卷，实测卷名钉住 Binds/Mounts 源并保持只读、原始输入不变", () => {
  const original = baseInspect();
  original.HostConfig.Binds = ["./data:/app/data:ro", "named-log:/app/logs:ro"];
  original.HostConfig.Mounts = [
    { Type: "volume", Source: "explicit-cache", Target: "/app/cache", ReadOnly: false },
    { Type: "tmpfs", Target: "/app/tmp" },
  ];
  original.Mounts = [
    { Type: "bind", Source: "/host/data", Destination: "/app/data", RW: true },
    { Type: "volume", Name: "actual-logs", Source: "/var/lib/docker/volumes/actual-logs/_data", Destination: "/app/logs", RW: false },
    { Type: "volume", Name: "anon-secret", Source: "/var/lib/docker/volumes/anon-secret/_data", Destination: "/app/secret", RW: false },
    { Type: "volume", Name: "named-uploads", Source: "/var/lib/docker/volumes/named-uploads/_data", Destination: "/app/uploads", RW: true },
    { Type: "volume", Name: "explicit-cache-vol", Source: "/var/lib/docker/volumes/explicit-cache-vol/_data", Destination: "/app/cache", RW: true },
    { Type: "bind", Source: "/host/other", Destination: "/app/other", RW: false },
    { Type: "tmpfs", Destination: "/run", RW: true },
  ];
  const originalMountsBefore = clone(original.Mounts);
  const spec = buildRecreateSpec(original, NEW_ID);
  eq(spec.hostConfig.Binds, ["./data:/app/data:ro", "actual-logs:/app/logs:ro"], "host bind 保持原路径，命名卷改钉到旧容器实际卷名并保留只读模式");
  eq(spec.hostConfig.Mounts, [
    { Type: "volume", Source: "explicit-cache-vol", Target: "/app/cache", ReadOnly: false },
    { Type: "tmpfs", Target: "/app/tmp" },
    { Type: "volume", Source: "anon-secret", Target: "/app/secret", ReadOnly: true },
    { Type: "volume", Source: "named-uploads", Target: "/app/uploads", ReadOnly: false },
  ], "显式 long syntax 改写旧实际卷名，未出现的匿名/命名卷补入，RW=false 映射 ReadOnly=true");
  ok(!spec.hostConfig.Mounts.some((m) => m.Source === "explicit-cache"), "不能保留旧 HostConfig 中错误/过期的 Source");
  ok(!spec.hostConfig.Mounts.some((m) => m.Type === "bind" || m.Target === "/host/other" || m.Target === "/run"), "顶层 bind/tmpfs Mounts 不得被复制为卷");
  eq(original.HostConfig.Mounts, [
    { Type: "volume", Source: "explicit-cache", Target: "/app/cache", ReadOnly: false },
    { Type: "tmpfs", Target: "/app/tmp" },
  ], "不得修改原 HostConfig.Mounts");
  eq(original.HostConfig.Binds, ["./data:/app/data:ro", "named-log:/app/logs:ro"], "不得修改原 HostConfig.Binds");
  eq(original.Mounts, originalMountsBefore, "不得修改旧容器顶层 Mounts");
});

await test("buildRecreateSpec：Binds 中无源短语法与 Mounts 中无 source 的显式匿名卷都恢复旧卷真实名称", () => {
  const short = baseInspect();
  short.HostConfig.Binds = ["/app/data", ":/app/logs:ro"];
  short.HostConfig.Mounts = undefined;
  short.Mounts = [
    { Type: "volume", Name: "anon-data", Source: "/var/lib/docker/volumes/anon-data/_data", Destination: "/app/data", RW: true },
    { Type: "volume", Name: "anon-logs", Source: "/var/lib/docker/volumes/anon-logs/_data", Destination: "/app/logs", RW: false },
  ];
  const shortSpec = buildRecreateSpec(short, NEW_ID);
  eq(shortSpec.hostConfig.Binds, ["anon-data:/app/data", "anon-logs:/app/logs:ro"], "纯 /path 与前导冒号空源都改为旧卷名，保留 :ro，无未解析的空源");
  eq(shortSpec.hostConfig.Mounts, undefined, "只用了 Binds 时不要额外创建重复 Mounts");
  eq(short.HostConfig.Binds, ["/app/data", ":/app/logs:ro"], "原 Binds 不变");

  const long = baseInspect();
  long.HostConfig.Binds = null;
  long.HostConfig.Mounts = [
    { Type: "volume", Target: "/app/data", ReadOnly: false },
    { Type: "volume", Target: "/app/logs", Source: "", ReadOnly: true },
    { Type: "volume", Source: "stale-name", Target: "/app/cache", ReadOnly: true },
  ];
  long.Mounts = [
    { Type: "volume", Name: "anon-data", Destination: "/app/data", RW: true },
    { Type: "volume", Name: "anon-logs", Destination: "/app/logs", RW: false },
    { Type: "volume", Name: "actual-cache", Destination: "/app/cache", RW: false },
  ];
  const beforeMounts = clone(long.HostConfig.Mounts);
  const longSpec = buildRecreateSpec(long, NEW_ID);
  eq(longSpec.hostConfig.Mounts, [
    { Type: "volume", Target: "/app/data", Source: "anon-data", ReadOnly: false },
    { Type: "volume", Target: "/app/logs", Source: "anon-logs", ReadOnly: true },
    { Type: "volume", Source: "actual-cache", Target: "/app/cache", ReadOnly: true },
  ], "long syntax 无 source、空 source、过期 source 都统一改为旧容器 Mounts.Name，其余选项不变");
  eq(long.HostConfig.Mounts, beforeMounts, "不得原地改写原 HostConfig.Mounts");
  eq(longSpec.hostConfig.Mounts.filter((m) => m.Target === "/app/data").length, 1, "同一目标只恢复为一个卷挂载，不重复追加");
});

await test("buildRecreateSpec / recreateContainer：待保留的旧卷缺少 Name 时在创建新容器前报错且不触碰旧容器", async () => {
  const original = baseInspect();
  original.HostConfig.Binds = ["./data:/app/data"];
  original.Mounts = [
    { Type: "bind", Source: "/host/data", Destination: "/app/data", RW: true },
    { Type: "volume", Source: "/var/lib/docker/volumes/legacy/_data", Destination: "/app/anonymous", RW: true },
  ];
  throws(() => buildRecreateSpec(original, NEW_ID), /旧容器卷挂载缺少名称，无法安全保留：\/app\/anonymous/);
  const docker = new FakeDocker({ original });
  const error = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 }).then(() => null, (caught) => caught);
  ok(error && /旧容器卷挂载缺少名称，无法安全保留：\/app\/anonymous/.test(error.message), error && error.message);
  eq(opsOf(docker.calls), ["inspectContainer"], "缺 Name 必须在 create/stop/rename/start 之前报错");
  eq(docker.find("hongguo-web").Id, OLD_ID);
  eq(docker.find("hongguo-web").State.Running, true);
  ok(!docker.containers.has("new-1"));
});

await test("buildRecreateSpec：宿主 bind 路径含 /extra 不被误判为容器目标，真实宿主机挂载保持原样", () => {
  const original = baseInspect();
  original.HostConfig.Binds = ["/extra:/app/data"];
  original.Mounts = [
    { Type: "bind", Source: "/extra", Destination: "/app/data", RW: true },
    { Type: "volume", Name: "legacy-extra", Source: "/var/lib/docker/volumes/legacy-extra/_data", Destination: "/extra", RW: true },
  ];
  const spec = buildRecreateSpec(original, NEW_ID);
  eq(spec.hostConfig.Mounts, [{ Type: "volume", Source: "legacy-extra", Target: "/extra", ReadOnly: false }], "宿主 source /extra 不得被当作 target，/extra 的实际卷仍需保留");
  eq(spec.hostConfig.Binds, ["/extra:/app/data"], "真实 bind 的目标数据卷配置不变");

  const withMode = baseInspect();
  withMode.HostConfig.Binds = ["/extra:/app/logs:ro"];
  withMode.Mounts = [
    { Type: "volume", Name: "legacy-extra", Destination: "/extra", RW: false },
    { Type: "bind", Source: "/extra", Destination: "/app/logs", RW: false },
  ];
  const withModeSpec = buildRecreateSpec(withMode, NEW_ID);
  eq(withModeSpec.hostConfig.Mounts, [{ Type: "volume", Source: "legacy-extra", Target: "/extra", ReadOnly: true }], ":ro 模式段不得被当作目标，/extra 仍是未覆盖的旧只读卷");
  eq(withModeSpec.hostConfig.Binds, ["/extra:/app/logs:ro"], "带 :ro 的真实 host bind 不被错误改写成卷");
});

await test("buildRecreateSpec / recreateContainer / replaceTarget：disableHealthcheck 显式禁用健康检查，默认保留旧配置", async () => {
  const httpHealthcheck = { Test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:8787/health || exit 1"], Interval: 30000000000, Timeout: 5000000000, Retries: 3, StartPeriod: 10000000000 };
  const withHealth = baseInspect();
  withHealth.Config.Healthcheck = clone(httpHealthcheck);
  withHealth.Config.Env = ["A=B"];
  const kept = buildRecreateSpec(withHealth, NEW_ID);
  eq(kept.config.Healthcheck, httpHealthcheck, "未要求禁用时必须原样保留旧健康检查");
  const keptFalse = buildRecreateSpec(withHealth, NEW_ID, { disableHealthcheck: false });
  eq(keptFalse.config.Healthcheck, httpHealthcheck);
  const disabledSpec = buildRecreateSpec(withHealth, NEW_ID, { disableHealthcheck: true });
  eq(disabledSpec.config.Healthcheck, { Test: ["NONE"] }, "禁用健康检查必须覆盖成 Test: [NONE]");
  eq(disabledSpec.config.Env, ["A=B"], "禁用健康检查不应影响其他配置");
  eq(withHealth.Config.Healthcheck, httpHealthcheck, "不得修改原 inspect 的 Healthcheck");
  const withoutHealth = baseInspect();
  eq(buildRecreateSpec(withoutHealth, NEW_ID, { disableHealthcheck: true }).config.Healthcheck, { Test: ["NONE"] });

  const keepDocker = new FakeDocker();
  keepDocker.containers.clear();
  keepDocker.addContainer(withHealth);
  await recreateContainer(keepDocker, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 });
  eq(keepDocker.calls[1][2].config.Healthcheck, httpHealthcheck, "主容器重建默认保留原健康检查");

  const selfDocker = new FakeDocker();
  selfDocker.containers.clear();
  selfDocker.addContainer({
    Id: "updater-id", Name: "/hongguo-web-updater", Image: OLD_ID,
    Config: { Image: OLD_ID, Env: ["TZ=Asia/Shanghai"], Healthcheck: clone(httpHealthcheck) },
    HostConfig: { NetworkMode: "none" },
    NetworkSettings: {},
    State: { Running: true, Status: "running", Health: { Status: "unhealthy" } },
    Mounts: [{ Type: "bind", Source: SOCKET, Destination: SOCKET }],
  });
  await runDockerUpdater({
    config: { image: IMAGE, container: "hongguo-web", updaterContainer: "hongguo-web-updater", socketPath: SOCKET, disabled: false, healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 15, pollMs: 10 },
    engine: selfDocker,
    replaceTarget: { name: "hongguo-web-updater", imageId: NEW_ID },
    log: () => {},
  });
  const selfCreated = selfDocker.calls.find((call) => call[0] === "createContainer");
  eq(selfCreated[2].config.Healthcheck, { Test: ["NONE"] }, "更新器自替换（helper replace 模式）必须禁止继承 HTTP 健康检查");
  eq(selfCreated[2].config.Env, ["TZ=Asia/Shanghai"]);
  eq(selfCreated[2].hostConfig.NetworkMode, "none");
  const liveUpdater = selfDocker.find("hongguo-web-updater");
  eq(liveUpdater.Id, "new-1");
  eq(liveUpdater.Image, NEW_ID);
  eq(liveUpdater.Config.Healthcheck, { Test: ["NONE"] });
});

// ---------- DockerEngine HTTP mock（真实 Unix socket / Windows 命名管道） ----------
await test("DockerEngine：通过本地 socket 完成 pullImage 成功/错误、inspectContainer、createContainer 与 startContainer（204/304）契约", async () => {
  const socketPath = process.platform === "win32"
    ? "\\\\.\\pipe\\hg-p25-docker-" + process.pid + "-" + randomBytes(4).toString("hex")
    : path.join(os.tmpdir(), "hg-p25-docker-" + process.pid + "-" + randomBytes(4).toString("hex") + ".sock");
  const state = { requests: [], pullStatus: 200, pullBody: "", imageStatus: 200, imageBody: { Id: NEW_ID }, containerStatus: 404, containerBody: { message: "no such container" }, createStatus: 201, createBody: { Id: "cid-123" }, startStatus: 204, lastCreateBody: null };
  const send = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    state.requests.push({ method: req.method, url: req.url, headers: req.headers, body: text });
    const url = new URL(req.url, "http://docker");
    if (req.method === "POST" && url.pathname === "/v1.41/images/create") { send(res, state.pullStatus, state.pullBody); return; }
    if (req.method === "GET" && /^\/v1\.41\/images\/.+\/json$/.test(url.pathname)) { send(res, state.imageStatus, state.imageBody); return; }
    if (req.method === "GET" && /^\/v1\.41\/containers\/.+\/json$/.test(url.pathname)) { send(res, state.containerStatus, state.containerBody); return; }
    if (req.method === "POST" && url.pathname === "/v1.41/containers/create") {
      state.lastCreateBody = text ? JSON.parse(text) : null;
      send(res, state.createStatus, state.createBody); return;
    }
    if (req.method === "POST" && /^\/v1\.41\/containers\/[^/]+\/start$/.test(url.pathname)) {
      send(res, state.startStatus, state.startStatus === 204 || state.startStatus === 304 ? "" : { message: "start failed" }); return;
    }
    send(res, 404, { message: "unexpected mock route " + req.method + " " + url.pathname });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  try {
    const engine = new DockerEngine({ socketPath, timeoutMs: 5000 });
    state.pullBody = JSON.stringify({ status: "Pulling from kid941005/hongguo-web" }) + "\n" + JSON.stringify({ status: "Digest: sha256:deadbeef" }) + "\n";
    state.imageBody = { Id: NEW_ID, RepoDigests: ["ghcr.io/kid941005/hongguo-web@sha256:" + "d".repeat(64)] };
    const pulled = await engine.pullImage(IMAGE);
    eq(pulled, { image: IMAGE, imageId: NEW_ID, repoDigests: ["ghcr.io/kid941005/hongguo-web@sha256:" + "d".repeat(64)] });
    eq(state.requests.length, 2, "pullImage 只应发拉取与镜像 inspect 两个请求");
    eq(state.requests[0].method, "POST");
    eq(state.requests[0].url, "/v1.41/images/create?fromImage=ghcr.io%2Fkid941005%2Fhongguo-web&tag=latest");
    eq(state.requests[0].headers.host, "docker");
    eq(state.requests[0].headers.accept, "application/json");
    eq(state.requests[1].method, "GET");
    eq(state.requests[1].url, "/v1.41/images/ghcr.io%2Fkid941005%2Fhongguo-web%3Alatest/json");

    state.requests.length = 0;
    state.pullBody = "not-json\n" + JSON.stringify({ status: "ok" }) + "\r\n\n";
    state.imageBody = { Id: OTHER_ID, RepoDigests: [] };
    const defaultTag = await engine.pullImage("redis");
    eq(defaultTag, { image: "redis", imageId: OTHER_ID, repoDigests: [] });
    eq(state.requests[0].url, "/v1.41/images/create?fromImage=redis&tag=latest");
    eq(state.requests[1].url, "/v1.41/images/redis/json");

    state.requests.length = 0;
    state.pullStatus = 500; state.pullBody = JSON.stringify({ message: "registry down" });
    await assert.rejects(engine.pullImage(IMAGE), (error) => {
      ok(error.status === 500, "错误应带 status=500");
      ok(/Docker Engine API POST \/images\/create 返回 HTTP 500：registry down/.test(error.message), error.message);
      return true;
    });
    checks += 1;
    eq(state.requests.length, 1, "HTTP 错误后不应再请求镜像 inspect");

    for (const [pullBody, pattern] of [
      [JSON.stringify({ status: "x" }) + "\n" + JSON.stringify({ error: "manifest unknown" }) + "\n", /拉取镜像失败：manifest unknown/],
      [JSON.stringify({ errorDetail: { message: "unauthorized" } }) + "\n", /拉取镜像失败：unauthorized/],
    ]) {
      state.requests.length = 0; state.pullStatus = 200; state.pullBody = pullBody;
      await assert.rejects(engine.pullImage(IMAGE), pattern);
      checks += 1;
      eq(state.requests.length, 1, "拉取流报错后不应请求镜像 inspect");
    }

    state.requests.length = 0; state.pullStatus = 200; state.pullBody = JSON.stringify({ status: "ok" }) + "\n";
    state.imageStatus = 200; state.imageBody = { Id: "bad" };
    await assert.rejects(engine.pullImage(IMAGE), /拉取后未取得有效镜像 ID/); checks += 1;
    state.imageBody = "not-json";
    await assert.rejects(engine.pullImage(IMAGE), /解析镜像 inspect 响应失败/); checks += 1;
    state.imageBody = { Id: OTHER_ID };

    const imageConfig = { Id: OLD_ID, Config: { Env: ["APP_VERSION=0.29"], Cmd: ["node", "server/start.mjs"], User: "1000" } };
    state.requests.length = 0; state.imageStatus = 200; state.imageBody = imageConfig;
    eq(await engine.inspectImage(IMAGE), imageConfig, "inspectImage 必须返回解析后的镜像 JSON（含 Config）");
    eq(state.requests.length, 1);
    eq(state.requests[0].method, "GET");
    eq(state.requests[0].url, "/v1.41/images/ghcr.io%2Fkid941005%2Fhongguo-web%3Alatest/json");
    eq(state.requests[0].headers.host, "docker");
    eq(state.requests[0].headers.accept, "application/json");

    state.requests.length = 0; state.imageStatus = 404; state.imageBody = { message: "No such image: " + OLD_ID };
    await assert.rejects(engine.inspectImage(OLD_ID), (error) => {
      ok(error.status === 404, "inspectImage 错误应带 status=404");
      ok(/Docker Engine API GET \/images\/sha256%3A[a-f0-9]+\/json 返回 HTTP 404：No such image/.test(error.message), error.message);
      return true;
    });
    checks += 1;
    eq(state.requests.length, 1, "inspectImage 遇到 HTTP 404 只发一次 GET，不重试");

    state.requests.length = 0; state.imageStatus = 200; state.imageBody = "not-json";
    await assert.rejects(engine.inspectImage(IMAGE), /解析镜像 inspect 响应失败/); checks += 1;
    eq(state.requests.length, 1);
    state.imageBody = { Id: OTHER_ID };

    state.requests.length = 0;
    await assert.rejects(engine.pullImage("ghcr.io/kid941005/hongguo-web@sha256:" + "a".repeat(64)), /不支持 digest 固定值/); checks += 1;
    eq(state.requests.length, 0, "digest 引用必须在发请求前被拒绝");

    state.containerStatus = 404; state.containerBody = { message: "No such container: nope" };
    eq(await engine.inspectContainer("nope"), null);
    state.containerStatus = 500; state.containerBody = { message: "daemon error" };
    await assert.rejects(engine.inspectContainer("hongguo-web"), /GET \/containers\/hongguo-web\/json 返回 HTTP 500：daemon error/); checks += 1;
    state.containerStatus = 200; state.containerBody = "not-json";
    await assert.rejects(engine.inspectContainer("hongguo-web"), /解析容器 inspect 响应失败/); checks += 1;

    state.requests.length = 0;
    state.createStatus = 201; state.createBody = { Id: "cid-123" }; state.lastCreateBody = null;
    const spec = { config: { Image: NEW_ID, Env: ["A=B"], Cmd: ["node", "server/start.mjs"], Labels: { a: "b" } }, hostConfig: { Binds: ["/data:/app/data"], NetworkMode: "bridge" }, networkingConfig: { EndpointsConfig: { net: { Aliases: ["web"] } } } };
    const cid = await engine.createContainer("hongguo-web-next-x", spec, { entrypoint: ["node", "/app/server/docker-updater.mjs"], cmd: ["replace", "x"], user: "0:0", hostConfig: { ReadonlyRootfs: true } });
    eq(cid, "cid-123");
    eq(state.requests.length, 1);
    eq(state.requests[0].url, "/v1.41/containers/create?name=hongguo-web-next-x");
    eq(state.requests[0].headers["content-type"], "application/json");
    eq(state.lastCreateBody.Image, NEW_ID);
    eq(state.lastCreateBody.Env, ["A=B"]);
    eq(state.lastCreateBody.Cmd, ["replace", "x"]);
    eq(state.lastCreateBody.Entrypoint, ["node", "/app/server/docker-updater.mjs"]);
    eq(state.lastCreateBody.User, "0:0");
    eq(state.lastCreateBody.HostConfig, { Binds: ["/data:/app/data"], NetworkMode: "bridge", ReadonlyRootfs: true });
    eq(state.lastCreateBody.NetworkingConfig, { EndpointsConfig: { net: { Aliases: ["web"] } } });

    state.createStatus = 409; state.createBody = { message: "Conflict" };
    await assert.rejects(engine.createContainer("dup", spec), /POST \/containers\/create 返回 HTTP 409：Conflict/); checks += 1;

    state.requests.length = 0; state.startStatus = 304;
    await engine.startContainer("cid-123"); checks += 1;
    eq(state.requests.length, 1);
    eq(state.requests[0].method, "POST");
    eq(state.requests[0].url, "/v1.41/containers/cid-123/start");
    state.requests.length = 0; state.startStatus = 204;
    await engine.startContainer("cid-123"); checks += 1;
    eq(state.requests[0].url, "/v1.41/containers/cid-123/start");
    state.startStatus = 500;
    await assert.rejects(engine.startContainer("cid-123"), /POST \/containers\/cid-123\/start 返回 HTTP 500：start failed/); checks += 1;
    eq(state.requests.length, 2, "start 失败不得重试");
  } finally {
    await new Promise((resolve) => { server.close(() => resolve()); if (server.closeAllConnections) server.closeAllConnections(); });
    if (process.platform !== "win32") { try { fs.unlinkSync(socketPath); } catch {} }
  }
});

// ---------- 健康等待 ----------
await test("waitHealthy：healthy 立即通过、starting→healthy、unhealthy 与 exited/dead/created/restarting 立即失败", async () => {
  const healthy = { State: { Running: true, Status: "running", Health: { Status: "healthy" } } };
  let engine = makeEngine({ inspectContainer: async () => healthy });
  eq(await waitHealthy(engine, NEW_ID), { ok: true, status: "running", health: "healthy" });
  eq(engine.calls.length, 1);

  const clock = { t: 1000, sleeps: [] };
  const sequence = [{ State: { Running: true, Status: "running", Health: { Status: "starting" } } }, healthy];
  let index = 0;
  engine = makeEngine({ inspectContainer: async () => sequence[Math.min(index++, sequence.length - 1)] });
  const verdict = await waitHealthy(engine, NEW_ID, { timeoutMs: 5000, pollMs: 1000, noHealthGraceMs: 3000, now: () => clock.t, sleep: async (ms) => { clock.sleeps.push(ms); clock.t += ms; } });
  eq(verdict, { ok: true, status: "running", health: "healthy" });
  eq(clock.sleeps, [1000]);
  eq(engine.calls.length, 2);

  engine = makeEngine({ inspectContainer: async () => ({ State: { Running: true, Status: "running", Health: { Status: "unhealthy" } } }) });
  eq(await waitHealthy(engine, NEW_ID, { timeoutMs: 5000, pollMs: 1000, now: () => 0, sleep: async () => { throw new Error("unhealthy 不应 sleep"); } }), { ok: false, reason: "Docker 健康检查为 unhealthy" });
  for (const [status, restarting] of [["exited", false], ["dead", false], ["created", false], ["", true]]) {
    engine = makeEngine({ inspectContainer: async () => ({ State: { Running: false, Status: status, Restarting: restarting } }) });
    const result = await waitHealthy(engine, NEW_ID, { timeoutMs: 5000, pollMs: 1000, now: () => 0, sleep: async () => { throw new Error("应立即返回"); } });
    eq(result, { ok: false, reason: "容器状态为 " + (status || "not-running") });
  }
});

await test("waitHealthy：timeout 轮询与 sleep 封顶、无 healthcheck 的 running 观察窗 grace、paused 超时", async () => {
  const timeoutClock = { t: 1000, sleeps: [] };
  let engine = makeEngine({ inspectContainer: async () => ({ State: { Running: true, Status: "running", Health: { Status: "starting" } } }) });
  let result = await waitHealthy(engine, NEW_ID, { timeoutMs: 2500, pollMs: 1000, now: () => timeoutClock.t, sleep: async (ms) => { timeoutClock.sleeps.push(ms); timeoutClock.t += ms; } });
  eq(result, { ok: false, reason: "等待健康确认超时（3 秒）" });
  eq(timeoutClock.sleeps, [1000, 1000, 500], "最后一次 sleep 不得越过 timeout 边界");
  eq(engine.calls.length, 4);

  const graceClock = { t: 1000, sleeps: [] };
  engine = makeEngine({ inspectContainer: async () => ({ State: { Running: true, Status: "running" } }) });
  result = await waitHealthy(engine, NEW_ID, { timeoutMs: 10000, pollMs: 1000, noHealthGraceMs: 3000, now: () => graceClock.t, sleep: async (ms) => { graceClock.sleeps.push(ms); graceClock.t += ms; } });
  eq(result, { ok: true, status: "running", health: "none" });
  eq(graceClock.sleeps, [1000, 1000, 1000], "无 healthcheck 必须持续 running 满观察窗");
  eq(engine.calls.length, 4);

  const shortGraceClock = { t: 1000, sleeps: [] };
  engine = makeEngine({ inspectContainer: async () => ({ State: { Running: true, Status: "running" } }) });
  result = await waitHealthy(engine, NEW_ID, { timeoutMs: 10000, pollMs: 1000, noHealthGraceMs: 500, now: () => shortGraceClock.t, sleep: async (ms) => { shortGraceClock.sleeps.push(ms); shortGraceClock.t += ms; } });
  eq(result, { ok: true, status: "running", health: "none" });
  eq(shortGraceClock.sleeps, [1000], "grace 小于轮询周期时下一次巡检即通过");
  eq(engine.calls.length, 2);

  const pausedClock = { t: 1000, sleeps: [] };
  engine = makeEngine({ inspectContainer: async () => ({ State: { Running: false, Status: "paused" } }) });
  result = await waitHealthy(engine, NEW_ID, { timeoutMs: 2000, pollMs: 1000, now: () => pausedClock.t, sleep: async (ms) => { pausedClock.sleeps.push(ms); pausedClock.t += ms; } });
  eq(result, { ok: false, reason: "等待健康确认超时（2 秒）" });
  eq(pausedClock.sleeps, [1000, 1000]);
  eq(engine.calls.length, 3);
});

await test("waitHealthy：inspect 抛错/null 在超时前重试、超时后带错误信息失败", async () => {
  const clock = { t: 1000, sleeps: [] };
  const now = () => clock.t;
  const sleepFn = async (ms) => { clock.sleeps.push(ms); clock.t += ms; };
  let count = 0;
  let engine = makeEngine({ inspectContainer: async () => { count += 1; if (count === 1) throw new Error("ECONNRESET"); return { State: { Running: true, Status: "running", Health: { Status: "healthy" } } }; } });
  eq(await waitHealthy(engine, NEW_ID, { timeoutMs: 5000, pollMs: 1000, now, sleep: sleepFn }), { ok: true, status: "running", health: "healthy" });
  eq(clock.sleeps, [1000]);
  eq(engine.calls.length, 2);

  const failClock = { t: 1000, sleeps: [] };
  engine = makeEngine({ inspectContainer: async () => { throw new Error("连接失败"); } });
  eq(await waitHealthy(engine, NEW_ID, { timeoutMs: 500, pollMs: 1000, now: () => failClock.t, sleep: async (ms) => { failClock.sleeps.push(ms); failClock.t += ms; } }), { ok: false, reason: "连接失败" });
  eq(failClock.sleeps, [500]);
  eq(engine.calls.length, 2);

  const nullClock = { t: 1000, sleeps: [] };
  engine = makeEngine({ inspectContainer: async () => null });
  eq(await waitHealthy(engine, NEW_ID, { timeoutMs: 1000, pollMs: 500, now: () => nullClock.t, sleep: async (ms) => { nullClock.sleeps.push(ms); nullClock.t += ms; } }), { ok: false, reason: "等待健康确认超时（1 秒）" });
  eq(nullClock.sleeps, [500, 500]);
  eq(engine.calls.length, 3);
});

// ---------- 重建 / 回滚 ----------
await test("recreateContainer：成功路径按序重建并保留配置，删除旧容器；同镜像与缺失容器短路/报错", async () => {
  const docker = new FakeDocker();
  const logs = [];
  const result = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15, log: (event, extra) => logs.push([event, extra]) });
  eq(result, { changed: true, id: "new-1", previousId: OLD_ID, primaryId: "new-1", imageId: NEW_ID });
  eq(opsOf(docker.calls), ["inspectContainer", "createContainer", "stopContainer", "renameContainer", "renameContainer", "startContainer", "inspectContainer", "removeContainer"]);
  const created = docker.calls[1];
  ok(/^hongguo-web-next-/.test(created[1]), "新容器应使用临时名：" + created[1]);
  eq(created[2].config.Image, NEW_ID);
  ok(!("Hostname" in created[2].config));
  eq(created[2].config.Env, baseInspect().Config.Env);
  eq(created[2].networkingConfig.EndpointsConfig["hongguo-net"].Aliases, ["hongguo-web", "web"]);
  eq(docker.calls[2], ["stopContainer", OLD_ID, 15]);
  ok(/^hongguo-web-previous-/.test(docker.calls[3][2]));
  eq(docker.calls[4], ["renameContainer", "new-1", "hongguo-web"]);
  eq(docker.calls[5], ["startContainer", "new-1"]);
  eq(docker.calls[7], ["removeContainer", OLD_ID]);
  const live = docker.find("hongguo-web");
  eq(live.Id, "new-1");
  eq(live.Image, NEW_ID);
  eq(live.State.Running, true);
  eq(live.State.Health.Status, "healthy");
  ok(!docker.containers.has(OLD_ID), "旧容器应被删除");
  eq(logs.map(([event]) => event), ["replace_start", "replace_ok"]);

  const same = new FakeDocker({ original: baseInspect({ Image: NEW_ID }) });
  eq(await recreateContainer(same, { name: "hongguo-web", imageId: NEW_ID }), { changed: false, id: OLD_ID, imageId: NEW_ID });
  eq(opsOf(same.calls), ["inspectContainer"]);

  const missing = new FakeDocker();
  missing.containers.clear();
  await assert.rejects(recreateContainer(missing, { name: "hongguo-web", imageId: NEW_ID }), /找不到待更新容器：hongguo-web/); checks += 1;
  eq(opsOf(missing.calls), ["inspectContainer"]);
});

await test("recreateContainer：健康检查失败回滚——停止/移除新容器，恢复旧容器名称并重新启动", async () => {
  const docker = new FakeDocker({ health: "unhealthy" });
  const logs = [];
  const error = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15, log: (event) => logs.push(event) }).then(() => null, (caught) => caught);
  ok(error instanceof Error, "应抛出错误");
  ok(/新容器未通过健康确认：Docker 健康检查为 unhealthy/.test(error.message), error.message);
  ok(/已恢复旧容器/.test(error.message), error.message);
  eq(error.rollbackWarnings, []);
  const ops = opsOf(docker.calls);
  eq(ops.slice(0, 7), ["inspectContainer", "createContainer", "stopContainer", "renameContainer", "renameContainer", "startContainer", "inspectContainer"]);
  eq(ops.slice(7), ["stopContainer", "removeContainer", "renameContainer", "startContainer"], "回滚顺序：停新→删新→旧改回原名→启动旧");
  eq(docker.calls[7], ["stopContainer", "new-1", 10], "回滚停新容器使用 min(10, stopTimeout)");
  eq(docker.calls[8], ["removeContainer", "new-1"]);
  eq(docker.calls[9], ["renameContainer", OLD_ID, "hongguo-web"]);
  eq(docker.calls[10], ["startContainer", OLD_ID]);
  const old = docker.find("hongguo-web");
  eq(old.Id, OLD_ID);
  eq(old.Image, OLD_ID);
  eq(old.State.Running, true);
  ok(!docker.containers.has("new-1"), "失败的新容器应被移除");
  ok(logs.includes("replace_failed"));
  eq(docker.calls.filter((call) => call[0] === "removeContainer").length, 1, "不得移除旧容器");
});

await test("recreateContainer：start 新容器失败回滚；stop 旧容器失败只清理新容器；rename 旧容器失败恢复启动", async () => {
  const docker = new FakeDocker({ fail: { startContainer: (id) => id !== OLD_ID } });
  let error = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 }).then(() => null, (caught) => caught);
  ok(error && /startContainer failed/.test(error.message) && /已恢复旧容器/.test(error.message), error && error.message);
  eq(error.rollbackWarnings, []);
  eq(opsOf(docker.calls).slice(0, 7), ["inspectContainer", "createContainer", "stopContainer", "renameContainer", "renameContainer", "startContainer", "stopContainer"]);
  eq(opsOf(docker.calls).slice(7), ["removeContainer", "renameContainer", "startContainer"]);
  eq(docker.calls[8], ["renameContainer", OLD_ID, "hongguo-web"]);
  eq(docker.calls[9], ["startContainer", OLD_ID]);
  eq(docker.find("hongguo-web").Id, OLD_ID);
  eq(docker.find("hongguo-web").State.Running, true);
  ok(!docker.containers.has("new-1"));

  const stopFail = new FakeDocker({ fail: { stopContainer: (id) => id === OLD_ID } });
  error = await recreateContainer(stopFail, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 }).then(() => null, (caught) => caught);
  ok(error && /自动更新失败，已恢复旧容器：stopContainer failed/.test(error.message), error && error.message);
  eq(error.rollbackWarnings, []);
  eq(opsOf(stopFail.calls), ["inspectContainer", "createContainer", "stopContainer", "stopContainer", "removeContainer", "startContainer"], "stop 失败后仍无条件 start 旧容器（旧容器仍在运行时 304 幂等成功）");
  eq(stopFail.calls[3], ["stopContainer", "new-1", 10]);
  eq(stopFail.calls[4], ["removeContainer", "new-1"]);
  eq(stopFail.calls[5], ["startContainer", OLD_ID]);
  eq(stopFail.find("hongguo-web").Id, OLD_ID);
  eq(stopFail.find("hongguo-web").State.Running, true);
  ok(!stopFail.containers.has("new-1"));

  const renameFail = new FakeDocker({ fail: { renameContainer: (id, name) => id === OLD_ID && String(name).includes("-previous-") } });
  error = await recreateContainer(renameFail, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 }).then(() => null, (caught) => caught);
  ok(error && /renameContainer failed/.test(error.message) && /已恢复旧容器/.test(error.message), error && error.message);
  eq(error.rollbackWarnings, []);
  eq(opsOf(renameFail.calls), ["inspectContainer", "createContainer", "stopContainer", "renameContainer", "stopContainer", "removeContainer", "startContainer"]);
  eq(renameFail.calls[6], ["startContainer", OLD_ID]);
  eq(renameFail.find("hongguo-web").Id, OLD_ID);
  eq(renameFail.find("hongguo-web").State.Running, true);
  ok(!renameFail.containers.has("new-1"));
});

await test("recreateContainer：create 失败不停止/改名旧容器但仍尝试启动旧容器；remove 旧容器失败仍算成功并记录告警；回滚不完整时汇总告警", async () => {
  const createFail = new FakeDocker({ fail: { createContainer: () => new Error("create boom") } });
  let error = await recreateContainer(createFail, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 }).then(() => null, (caught) => caught);
  ok(error && /自动更新失败，旧容器未切换：create boom/.test(error.message), error && error.message);
  eq(error.rollbackWarnings, []);
  eq(opsOf(createFail.calls), ["inspectContainer", "createContainer", "startContainer"], "创建失败不得停止/改名旧容器，但仍无条件尝试启动旧容器（304 幂等）");
  eq(createFail.calls[2], ["startContainer", OLD_ID]);
  eq(createFail.find("hongguo-web").Id, OLD_ID);
  eq(createFail.find("hongguo-web").State.Running, true);
  ok(!opsOf(createFail.calls).some((op) => ["stopContainer", "renameContainer", "removeContainer"].includes(op)), "创建失败不得停止、改名或移除任何容器");

  const removeOld = new FakeDocker({ fail: { removeContainer: (id) => id === OLD_ID } });
  const logs = [];
  const okResult = await recreateContainer(removeOld, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15, log: (event, extra) => logs.push([event, extra]) });
  eq(okResult.changed, true);
  eq(okResult.id, "new-1");
  eq(logs.map(([event]) => event), ["replace_start", "old_container_remove_failed", "replace_ok"]);
  ok(removeOld.containers.has(OLD_ID), "旧容器删除失败时保留（记录告警）");
  eq(removeOld.find("hongguo-web").Id, "new-1");
  eq(removeOld.find("hongguo-web").State.Running, true);

  const broken = new FakeDocker({ health: "unhealthy", fail: {
    stopContainer: (id) => id === "new-1",
    removeContainer: (id) => id === "new-1",
    startContainer: (id) => id === OLD_ID,
  } });
  error = await recreateContainer(broken, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 }).then(() => null, (caught) => caught);
  ok(error && /回滚不完整，请立即检查 Docker/.test(error.message), error && error.message);
  ok(error.rollbackWarnings.length === 3, "应汇总三条回滚告警：" + JSON.stringify(error.rollbackWarnings));
  ok(error.rollbackWarnings.some((w) => /停止新容器失败/.test(w)));
  ok(error.rollbackWarnings.some((w) => /移除新容器失败/.test(w)));
  ok(error.rollbackWarnings.some((w) => /重新启动旧容器失败/.test(w)));
  eq(broken.find("hongguo-web").Id, OLD_ID, "旧容器名称应已恢复");
  eq(broken.find("hongguo-web").State.Running, false);
});

await test("recreateContainer：stop 响应丢失但旧容器已被 daemon 停止——清理新容器并重启旧容器恢复", async () => {
  let docker = null;
  docker = new FakeDocker({ fail: { stopContainer: (id) => {
    if (id !== OLD_ID) return false;
    docker.containers.get(OLD_ID).State = { Running: false, Status: "exited", ExitCode: 0 };
    return new Error("stop response lost");
  } } });
  const logs = [];
  const error = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15, log: (event, extra) => logs.push([event, extra]) }).then(() => null, (caught) => caught);
  ok(error && /自动更新失败，已恢复旧容器：stop response lost/.test(error.message), error && error.message);
  eq(error.rollbackWarnings, []);
  eq(opsOf(docker.calls), ["inspectContainer", "createContainer", "stopContainer", "stopContainer", "removeContainer", "startContainer"], "stop 抛错后：清理新容器→无条件启动旧容器");
  eq(docker.calls[2], ["stopContainer", OLD_ID, 15]);
  eq(docker.calls[3], ["stopContainer", "new-1", 10]);
  eq(docker.calls[4], ["removeContainer", "new-1"]);
  eq(docker.calls[5], ["startContainer", OLD_ID], "旧容器 stop 响应丢失时必须在 catch 中 restart");
  const old = docker.find("hongguo-web");
  eq(old.Id, OLD_ID, "旧容器未改名，保持原名");
  eq(old.Image, OLD_ID);
  eq(old.State.Running, true, "旧容器必须恢复运行");
  ok(!docker.containers.has("new-1"));
  eq(logs.find(([event]) => event === "replace_failed")[1].rollingBack, true, "发出 stop 前即标记 oldStopped，日志应显示正在回滚");
});

await test("recreateContainer：stop 响应丢失且重启旧容器也失败——回滚不完整错误文案与告警", async () => {
  let docker = null;
  docker = new FakeDocker({ fail: {
    stopContainer: (id) => {
      if (id !== OLD_ID) return false;
      docker.containers.get(OLD_ID).State = { Running: false, Status: "exited", ExitCode: 0 };
      return new Error("stop response lost");
    },
    startContainer: (id) => id === OLD_ID ? new Error("restart old failed") : false,
  } });
  const error = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 }).then(() => null, (caught) => caught);
  ok(error && /自动更新失败（回滚不完整，请立即检查 Docker）：stop response lost；回滚告警：重新启动旧容器失败：restart old failed/.test(error.message), error && error.message);
  eq(error.rollbackWarnings, ["重新启动旧容器失败：restart old failed"]);
  eq(opsOf(docker.calls), ["inspectContainer", "createContainer", "stopContainer", "stopContainer", "removeContainer", "startContainer"]);
  eq(docker.calls[5], ["startContainer", OLD_ID]);
  const old = docker.find("hongguo-web");
  eq(old.Id, OLD_ID);
  eq(old.State.Running, false, "旧容器重启失败后仍处于停止状态");
  ok(!docker.containers.has("new-1"));
});

await test("recreateContainer：先 inspectImage 旧/新镜像再按合并规则创建，用户覆盖与自定义 hostname 进入新容器", async () => {
  const { oldConfig, newConfig } = imageDefaultsFixture();
  const original = baseInspect();
  original.Config = {
    ...original.Config,
    Hostname: "custom-host",
    Env: ["APP_VERSION=0.29-pinned", "TOKEN=user-token", "DATA_DIR=/srv/custom-data", "PATH=/usr/local/sbin:/usr/local/bin", "TZ=Asia/Shanghai", "OLD_ONLY=user-only"],
    Labels: { ...clone(oldConfig.Labels), "com.docker.compose.service": "hongguo-web", "user.label": "keep" },
    Cmd: clone(oldConfig.Cmd),
    Entrypoint: clone(oldConfig.Entrypoint),
    User: "0:0",
    WorkingDir: oldConfig.WorkingDir,
    StopSignal: oldConfig.StopSignal,
    StopTimeout: oldConfig.StopTimeout,
    Healthcheck: clone(oldConfig.Healthcheck),
    Shell: clone(oldConfig.Shell),
    ExposedPorts: clone(oldConfig.ExposedPorts),
    Volumes: clone(oldConfig.Volumes),
  };
  const docker = new ImageAwareDocker({
    original,
    images: { [OLD_ID]: { Id: OLD_ID, Config: oldConfig }, [NEW_ID]: { Id: NEW_ID, Config: newConfig } },
  });
  const result = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 });
  eq(result, { changed: true, id: "new-1", previousId: OLD_ID, primaryId: "new-1", imageId: NEW_ID });
  eq(opsOf(docker.calls), ["inspectContainer", "inspectImage", "inspectImage", "createContainer", "stopContainer", "renameContainer", "renameContainer", "startContainer", "inspectContainer", "removeContainer"]);
  eq(docker.calls[0], ["inspectContainer", "hongguo-web"]);
  eq(docker.calls[1], ["inspectImage", OLD_ID], "第二个动作必须读取旧镜像 Config");
  eq(docker.calls[2], ["inspectImage", NEW_ID], "第三个动作必须读取新镜像 Config");
  const createdSpec = docker.calls[3][2];
  eq(createdSpec.config.Image, NEW_ID);
  eq(createdSpec.config.Env, [
    "APP_VERSION=0.29-pinned",
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin",
    "TOKEN=user-token",
    "DATA_DIR=/srv/custom-data",
    "TZ=Asia/Shanghai",
    "NEW_ONLY=new-default",
    "OLD_ONLY=user-only",
  ], "createContainer 必须收到按镜像默认合并后的 Env");
  eq(createdSpec.config.Labels, {
    "org.opencontainers.image.version": "0.30",
    "org.opencontainers.image.title": "hongguo-web",
    "org.opencontainers.image.revision": "new-default",
    "user.override.label": "new-default",
    "com.docker.compose.service": "hongguo-web",
    "user.label": "keep",
  }, "createContainer 必须收到按镜像默认合并后的 Labels");
  eq(createdSpec.config.ExposedPorts, clone(newConfig.ExposedPorts));
  eq(createdSpec.config.Volumes, clone(newConfig.Volumes));
  for (const field of ["Cmd", "Entrypoint", "WorkingDir", "StopSignal", "StopTimeout", "Healthcheck", "Shell"]) {
    ok(!(field in createdSpec.config), "等于旧镜像默认的 " + field + " 不得被 createContainer 显式固化");
  }
  eq(createdSpec.config.User, "0:0", "与旧镜像默认 1000 不同的自定义 User 必须传给 createContainer");
  eq(createdSpec.config.Hostname, "custom-host", "自定义 Hostname 必须传给 createContainer");
  const live = docker.find("hongguo-web");
  eq(live.Id, "new-1");
  eq(live.Image, NEW_ID);
  eq(live.Config.Env, createdSpec.config.Env);
  eq(live.Config.Labels, createdSpec.config.Labels);
  eq(live.Config.User, "0:0");
  eq(live.Config.Hostname, "custom-host");
  ok(!("Cmd" in live.Config), "新容器 Config 不传 Cmd，交由新镜像默认提供");
  eq(live.State.Running, true);
  ok(!docker.containers.has(OLD_ID), "旧容器应被删除");
  eq(oldConfig.Cmd, imageDefaultsFixture().oldConfig.Cmd, "旧镜像默认配置不得被修改");
  eq(newConfig.Env, imageDefaultsFixture().newConfig.Env, "新镜像默认配置不得被修改");
});

await test("recreateContainer：engine 缺少 inspectImage 时兼容旧行为，原样保留容器配置重建", async () => {
  const docker = new FakeDocker();
  ok(typeof docker.inspectImage !== "function", "前提：该假引擎不提供 inspectImage");
  const original = docker.find("hongguo-web");
  const originalEnv = clone(original.Config.Env);
  const originalCmd = clone(original.Config.Cmd);
  const originalHealth = { Test: ["CMD-SHELL", "true"] };
  original.Config.Healthcheck = clone(originalHealth);
  const result = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, stopTimeoutSeconds: 15 });
  eq(result.changed, true);
  eq(opsOf(docker.calls), ["inspectContainer", "createContainer", "stopContainer", "renameContainer", "renameContainer", "startContainer", "inspectContainer", "removeContainer"]);
  const createdSpec = docker.calls[1][2];
  eq(createdSpec.config.Image, NEW_ID);
  eq(createdSpec.config.Env, originalEnv, "无 inspectImage 时无法区分默认与覆盖，Env 必须原样沿用");
  eq(createdSpec.config.Cmd, originalCmd, "无 inspectImage 时 Cmd 必须原样沿用");
  eq(createdSpec.config.Healthcheck, originalHealth, "无 inspectImage 时健康检查必须原样沿用");
  eq(docker.find("hongguo-web").Image, NEW_ID);
  eq(docker.find("hongguo-web").State.Running, true);
  ok(!docker.containers.has(OLD_ID));
});

await test("recreateContainer：inspectImage 抛错或缺少 Config 时在 create 前中止，旧容器保持运行", async () => {
  const { oldConfig, newConfig } = imageDefaultsFixture();
  const original = baseInspect();
  original.Config = { ...original.Config, Cmd: clone(oldConfig.Cmd), Env: clone(oldConfig.Env), Healthcheck: clone(oldConfig.Healthcheck) };
  const images = { [OLD_ID]: { Id: OLD_ID, Config: oldConfig }, [NEW_ID]: { Id: NEW_ID, Config: newConfig } };
  const assertUntouched = (docker, label) => {
    const old = docker.find("hongguo-web");
    ok(old && old.Id === OLD_ID, label + "：旧容器必须保持原名");
    eq(old.State.Running, true, label + "：旧容器必须保持运行");
    eq(docker.calls.filter((call) => call[0] === "createContainer").length, 0, label + "：不得创建新容器");
    ok(!opsOf(docker.calls).some((op) => ["stopContainer", "renameContainer", "startContainer", "removeContainer"].includes(op)), label + "：不得停止、改名、启动或移除任何容器");
  };

  const oldFail = new ImageAwareDocker({ original, images, fail: { inspectImage: (image) => (image === OLD_ID ? new Error("old image inspect boom") : false) } });
  let error = await recreateContainer(oldFail, { name: "hongguo-web", imageId: NEW_ID }).then(() => null, (caught) => caught);
  ok(error && /old image inspect boom/.test(error.message), error && error.message);
  eq(opsOf(oldFail.calls), ["inspectContainer", "inspectImage"], "读取旧镜像失败后不得再读新镜像或 create");
  eq(oldFail.calls[1], ["inspectImage", OLD_ID]);
  assertUntouched(oldFail, "旧镜像 inspect 抛错");

  const newFail = new ImageAwareDocker({ original, images, fail: { inspectImage: (image) => (image === NEW_ID ? new Error("new image inspect boom") : false) } });
  error = await recreateContainer(newFail, { name: "hongguo-web", imageId: NEW_ID }).then(() => null, (caught) => caught);
  ok(error && /new image inspect boom/.test(error.message), error && error.message);
  eq(opsOf(newFail.calls), ["inspectContainer", "inspectImage", "inspectImage"], "读取新镜像失败后不得 create");
  eq(newFail.calls[1], ["inspectImage", OLD_ID]);
  eq(newFail.calls[2], ["inspectImage", NEW_ID]);
  assertUntouched(newFail, "新镜像 inspect 抛错");

  for (const [label, badImages, expectedOps] of [
    ["旧镜像缺失", { [NEW_ID]: images[NEW_ID] }, ["inspectContainer", "inspectImage", "inspectImage"]],
    ["新镜像缺失", { [OLD_ID]: images[OLD_ID] }, ["inspectContainer", "inspectImage", "inspectImage"]],
    ["新镜像缺少 Config", { [OLD_ID]: images[OLD_ID], [NEW_ID]: { Id: NEW_ID } }, ["inspectContainer", "inspectImage", "inspectImage"]],
    ["旧镜像 Config 非对象", { [OLD_ID]: { Id: OLD_ID, Config: null }, [NEW_ID]: images[NEW_ID] }, ["inspectContainer", "inspectImage", "inspectImage"]],
  ]) {
    const docker = new ImageAwareDocker({ original, images: badImages });
    error = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID }).then(() => null, (caught) => caught);
    ok(error && /无法读取旧镜像或新镜像的默认配置/.test(error.message), label + "：" + (error && error.message));
    eq(opsOf(docker.calls), expectedOps, label + " 必须在 create 前中止");
    eq(docker.calls[1], ["inspectImage", OLD_ID], label + " 必须先读取旧镜像 Config");
    eq(docker.calls[2], ["inspectImage", NEW_ID], label + " 必须再读取新镜像 Config，展示后才统一校验");
    assertUntouched(docker, label);
  }
});

// ---------- updateManagedContainer ----------
await test("hasStaticNetworkAddress：识别 IPv4/IPv6/LinkLocalIPs 固定地址，空 IPAMConfig 与仅动态 IP 不算", () => {
  const container = (networks) => ({ NetworkSettings: { Networks: networks } });
  ok(hasStaticNetworkAddress(container({ net: { IPAMConfig: { IPv4Address: "172.18.0.5" } } })), "IPv4Address 非空算静态 IP");
  ok(hasStaticNetworkAddress(container({ net: { IPAMConfig: { IPv6Address: "fd00::5" } } })), "IPv6Address 非空算静态 IP");
  ok(hasStaticNetworkAddress(container({ net: { IPAMConfig: { IPv4Address: "", IPv6Address: "fd00::5" } } })), "任一地址字段非空算静态 IP");
  ok(hasStaticNetworkAddress(container({ net: { IPAMConfig: { LinkLocalIPs: ["169.254.1.1"] } } })), "LinkLocalIPs 非空数组算静态 IP");
  ok(hasStaticNetworkAddress(container({
    "dynamic-net": { IPAMConfig: { IPv4Address: "  ", LinkLocalIPs: [] }, IPAddress: "10.0.0.2" },
    "static-net": { IPAMConfig: { LinkLocalIPs: ["fe80::1"] } },
  })), "多网络时任一网络配置静态地址即算");
  eq(hasStaticNetworkAddress(container({ net: { IPAMConfig: { IPv4Address: "", IPv6Address: "  ", LinkLocalIPs: [] } } })), false, "仅空白字符串/空数组不算静态 IP");
  eq(hasStaticNetworkAddress(container({ net: { IPAMConfig: {}, IPAddress: "172.18.0.8", Gateway: "172.18.0.1" } })), false, "空 IPAMConfig 与动态分配的 IPAddress 不算静态 IP");
  eq(hasStaticNetworkAddress(container({ net: { Aliases: ["web"], IPAddress: "172.18.0.8" } })), false, "缺少 IPAMConfig 不算静态 IP");
  eq(hasStaticNetworkAddress(container({ net: null, other: "x" })), false);
  eq(hasStaticNetworkAddress({ NetworkSettings: { Networks: null } }), false);
  eq(hasStaticNetworkAddress({ NetworkSettings: {} }), false);
  eq(hasStaticNetworkAddress(null), false);
  eq(hasStaticNetworkAddress(undefined), false);
  eq(hasStaticNetworkAddress({}), false);
});

await test("updateManagedContainer：up_to_date 不重建，changed 走完整重建并透传配置", async () => {
  const upToDate = makeEngine({ pullImage: async (image) => ({ image, imageId: NEW_ID, repoDigests: [] }), inspectContainer: async () => ({ Id: OLD_ID, Image: NEW_ID }) });
  const upLogs = [];
  const config = { image: IMAGE, container: "hongguo-web", healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 7, pollMs: 10 };
  const same = await updateManagedContainer(upToDate, config, { log: (event) => upLogs.push(event) });
  eq(same, { changed: false, imageId: NEW_ID, version: NEW_ID });
  eq(opsOf(upToDate.calls), ["pullImage", "inspectContainer"]);
  eq(upToDate.calls[0], ["pullImage", IMAGE]);
  eq(upToDate.calls[1], ["inspectContainer", "hongguo-web"]);
  eq(upLogs, ["up_to_date"]);

  const dynamicInspect = dynamicNetworkInspect();
  ok(!hasStaticNetworkAddress(dynamicInspect), "无 IPAMConfig 的常规容器不应被判定为静态 IP");
  const docker = new FakeDocker({ original: dynamicInspect });
  const logs = [];
  const changed = await updateManagedContainer(docker, config, { log: (event, extra) => logs.push([event, extra]) });
  eq(changed, { changed: true, id: "new-1", previousId: OLD_ID, primaryId: "new-1", imageId: NEW_ID, version: NEW_ID });
  eq(docker.calls[0], ["pullImage", IMAGE]);
  eq(docker.calls[1], ["inspectContainer", "hongguo-web"]);
  eq(docker.calls[2][0], "inspectContainer");
  eq(docker.calls.find((call) => call[0] === "stopContainer")[2], 7);
  eq(logs.map(([event]) => event), ["update_available", "replace_start", "replace_ok"]);
  eq(docker.find("hongguo-web").Image, NEW_ID);
});

await test("updateManagedContainer：拉取先于 inspect，失败/容器缺失时传播错误且不重建", async () => {
  const pullFail = makeEngine({ pullImage: async () => { throw new Error("pull boom"); }, inspectContainer: async () => { throw new Error("不应 inspect"); } });
  await assert.rejects(updateManagedContainer(pullFail, { image: IMAGE, container: "hongguo-web" }), /pull boom/); checks += 1;
  eq(opsOf(pullFail.calls), ["pullImage"]);

  const missing = makeEngine({ pullImage: async (image) => ({ image, imageId: NEW_ID, repoDigests: [] }), inspectContainer: async () => null });
  await assert.rejects(updateManagedContainer(missing, { image: IMAGE, container: "hongguo-web" }), /找不到待更新容器：hongguo-web/); checks += 1;
  eq(opsOf(missing.calls), ["pullImage", "inspectContainer"]);
});

await test("updateManagedContainer：镜像有变化且配置静态 IP 时跳过重建并记录 skip_static_ip，无 stop/create；up_to_date 仍正常", async () => {
  const config = { image: IMAGE, container: "hongguo-web", healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 7, pollMs: 10 };
  for (const [label, ipam] of [
    ["IPv4", { IPv4Address: "172.18.0.5" }],
    ["IPv6", { IPv6Address: "fd00::5" }],
    ["LinkLocalIPs", { LinkLocalIPs: ["169.254.1.1"] }],
  ]) {
    const original = baseInspect();
    original.NetworkSettings.Networks["hongguo-net"].IPAMConfig = ipam;
    const docker = new FakeDocker({ original });
    const logs = [];
    const before = clone(docker.find("hongguo-web"));
    const result = await updateManagedContainer(docker, config, { log: (event, extra) => logs.push([event, extra]) });
    eq(result, { changed: false, skipped: true, reason: "STATIC_NETWORK", container: "hongguo-web" }, label + " 应返回 skipped/STATIC_NETWORK");
    eq(logs, [["skip_static_ip", {
      container: "hongguo-web", fromImage: OLD_ID, toImage: NEW_ID,
      message: "容器配置了固定 IP，已跳过自动替换以避免 IP 冲突；请按 README 手动处理",
    }]], label + " 应记录且仅记录 skip_static_ip");
    eq(opsOf(docker.calls), ["pullImage", "inspectContainer"], label + " 不得调用 stop/create/rename/remove 等重建操作");
    eq(docker.find("hongguo-web"), before, label + " 旧容器必须保持原样");
    ok(!docker.containers.has("new-1"));
  }

  const latest = new FakeDocker({ original: baseInspect(), pulledId: OLD_ID });
  const latestLogs = [];
  const same = await updateManagedContainer(latest, config, { log: (event, extra) => latestLogs.push([event, extra]) });
  eq(same, { changed: false, imageId: OLD_ID, version: OLD_ID }, "静态 IP 容器镜像本来已是最新时仍走 up_to_date");
  eq(latestLogs.map(([event]) => event), ["up_to_date"], "up_to_date 不得记录 skip_static_ip");
  eq(opsOf(latest.calls), ["pullImage", "inspectContainer"]);
});

// ---------- 自更新 ----------
await test("scheduleSelfReplace：配置一次性 helper——仅 socket bind、none 网络、只读根、正确 Entrypoint/Cmd/Labels", async () => {
  const self = { Id: "updater-id", Name: "/hongguo-web-updater", Image: OLD_ID, Mounts: [
    { Type: "volume", Source: "vol", Destination: "/app/data" },
    { Type: "bind", Source: "/host/docker.sock", Destination: SOCKET, Mode: "" },
  ] };
  const engine = makeEngine({ inspectContainer: (name) => { eq(name, "hongguo-web-updater"); return self; } });
  const logs = [];
  const config = { socketPath: SOCKET, updaterContainer: "hongguo-web-updater" };
  const result = await scheduleSelfReplace(engine, config, { imageId: NEW_ID, now: () => 1000, log: (event, extra) => logs.push([event, extra]) });
  eq(result, { scheduled: true, jobId: "new-container-id" });
  eq(opsOf(engine.calls), ["inspectContainer", "createContainer", "startContainer"]);
  const created = engine.calls[1];
  ok(/^hongguo-web-updater-job-[a-z0-9]+-[a-f0-9]{6}$/.test(created[1]), "helper 名称格式：" + created[1]);
  const spec = created[2];
  eq(spec.config.Image, NEW_ID);
  eq(spec.config.Entrypoint, ["node", "/app/server/docker-updater.mjs"]);
  eq(spec.config.Cmd, ["replace", "hongguo-web-updater", NEW_ID, SOCKET]);
  eq(spec.config.User, "0:0");
  eq(spec.config.AttachStdout, false);
  eq(spec.config.AttachStderr, false);
  eq(spec.config.Tty, false);
  eq(spec.config.Labels, { "hongguo.web/updater-job": "1" });
  eq(spec.config.Healthcheck, { Test: ["NONE"] }, "helper 必须通过容器 Config.Healthcheck 禁用健康检查（daemon 会忽略 hostConfig.Healthcheck）");
  eq(spec.hostConfig, {
    AutoRemove: true, NetworkMode: "none", ReadonlyRootfs: true,
    Binds: ["/host/docker.sock:" + SOCKET],
    CapDrop: ["ALL"], CapAdd: ["DAC_OVERRIDE"],
    SecurityOpt: ["no-new-privileges:true"],
    Tmpfs: { "/tmp": "" },
  });
  ok(!("Healthcheck" in spec.hostConfig), "helper hostConfig 不得再包含会被 daemon 忽略的 Healthcheck");
  ok(spec.hostConfig.Binds.length === 1 && !spec.hostConfig.Binds.some((bind) => bind.includes("/app/data")), "helper 只能挂载 socket，不能挂数据卷");
  eq(engine.calls[2], ["startContainer", "new-container-id"]);
  eq(logs.map(([event]) => event), ["self_replace_scheduled"]);
});

await test("scheduleSelfReplace：镜像已最新/自身缺失/无 socket bind 挂载时跳过，缺少 imageId 或启动失败时报错", async () => {
  const latestEngine = makeEngine({ inspectContainer: () => ({ Id: "u", Image: NEW_ID, Mounts: [{ Type: "bind", Source: "/host/docker.sock", Destination: SOCKET }] }) });
  eq(await scheduleSelfReplace(latestEngine, { socketPath: SOCKET, updaterContainer: "hongguo-web-updater" }, { imageId: NEW_ID }), { scheduled: false, reason: "已是最新镜像" });
  eq(opsOf(latestEngine.calls), ["inspectContainer"]);

  const noEngine = makeEngine({ inspectContainer: () => null });
  eq(await scheduleSelfReplace(noEngine, { socketPath: SOCKET, updaterContainer: "hongguo-web-updater" }, { imageId: NEW_ID }), { scheduled: false, reason: "未找到更新器自身容器，按其独立运行处理" });

  for (const mounts of [
    [],
    undefined,
    [{ Type: "volume", Source: "/host/docker.sock", Destination: SOCKET }],
    [{ Type: "bind", Destination: SOCKET }],
    [{ Type: "bind", Source: "/host/docker.sock", Destination: "/run/docker.sock" }],
    [{ Type: "bind", Source: "/host/docker.sock", Destination: SOCKET + "/" }],
  ]) {
    const engine = makeEngine({ inspectContainer: () => ({ Id: "u", Image: OLD_ID, Mounts: mounts }) });
    const result = await scheduleSelfReplace(engine, { socketPath: SOCKET, updaterContainer: "hongguo-web-updater" }, { imageId: NEW_ID });
    eq(result, { scheduled: false, reason: "未找到更新器的 socket bind mount，跳过自更新" });
    eq(opsOf(engine.calls), ["inspectContainer"], "跳过自更新不得创建 helper");
  }

  const badImage = makeEngine({ inspectContainer: () => ({ Id: "u", Image: OLD_ID, Mounts: [{ Type: "bind", Source: "/host/docker.sock", Destination: SOCKET }] }) });
  await assert.rejects(scheduleSelfReplace(badImage, { socketPath: SOCKET, updaterContainer: "hongguo-web-updater" }, { imageId: "sha256:bad" }), /自更新缺少有效镜像 ID/); checks += 1;
  eq(opsOf(badImage.calls), ["inspectContainer"]);

  const startFail = makeEngine({
    inspectContainer: () => ({ Id: "u", Image: OLD_ID, Mounts: [{ Type: "bind", Source: "/host/docker.sock", Destination: SOCKET }] }),
    startContainer: () => { throw new Error("helper start failed"); },
  });
  await assert.rejects(scheduleSelfReplace(startFail, { socketPath: SOCKET, updaterContainer: "hongguo-web-updater" }, { imageId: NEW_ID }), /helper start failed/); checks += 1;
  eq(opsOf(startFail.calls), ["inspectContainer", "createContainer", "startContainer", "removeContainer"], "helper 启动失败必须清理一次性容器");

  const createFail = makeEngine({
    inspectContainer: () => ({ Id: "u", Image: OLD_ID, Mounts: [{ Type: "bind", Source: "/host/docker.sock", Destination: SOCKET }] }),
    createContainer: () => { throw new Error("helper create failed"); },
  });
  await assert.rejects(scheduleSelfReplace(createFail, { socketPath: SOCKET, updaterContainer: "hongguo-web-updater" }, { imageId: NEW_ID }), /helper create failed/); checks += 1;
  eq(opsOf(createFail.calls), ["inspectContainer", "createContainer"]);
});

await test("runUpdateOnce：主容器更新成功后调度自更新；disabled/空 updater/自更新失败均不影响主更新结果", async () => {
  const makeConfig = (overrides = {}) => ({ image: IMAGE, container: "hongguo-web", updaterContainer: "hongguo-web-updater", socketPath: SOCKET, disabled: false, healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 15, pollMs: 10, ...overrides });
  const updaterContainer = { Id: "updater-id", Name: "/hongguo-web-updater", Image: OLD_ID, Config: { Image: OLD_ID }, HostConfig: {}, State: { Running: true, Status: "running", Health: { Status: "healthy" } }, Mounts: [{ Type: "bind", Source: SOCKET, Destination: SOCKET }] };

  const dynamicDocker = () => new FakeDocker({ original: dynamicNetworkInspect() });
  const docker = dynamicDocker();
  docker.addContainer(updaterContainer);
  const logs = [];
  const result = await runUpdateOnce(docker, makeConfig(), { log: (event) => logs.push(event) });
  eq(result.changed, true);
  eq(result.imageId, NEW_ID);
  eq(result.self, { scheduled: true, jobId: "new-2" });
  ok(logs.includes("self_replace_scheduled"));
  const helper = docker.containers.get("new-2");
  ok(helper && /^\/hongguo-web-updater-job-/.test(helper.Name));
  eq(helper.Image, NEW_ID);

  const disabledDocker = dynamicDocker();
  disabledDocker.addContainer(updaterContainer);
  const disabledResult = await runUpdateOnce(disabledDocker, makeConfig({ disabled: true }), { log: () => {} });
  eq(disabledResult.changed, true);
  eq(disabledResult.self, null);
  eq(disabledDocker.calls.filter((call) => call[0] === "inspectContainer" && call[1] === "hongguo-web-updater").length, 0, "disabled 时不得检查更新器自身");

  const emptyDocker = dynamicDocker();
  emptyDocker.addContainer(updaterContainer);
  const emptyResult = await runUpdateOnce(emptyDocker, makeConfig({ updaterContainer: "" }), { log: () => {} });
  eq(emptyResult.changed, true);
  eq(emptyResult.self, null);
  eq(emptyDocker.calls.filter((call) => call[0] === "inspectContainer" && call[1] === "hongguo-web-updater").length, 0);

  const failDocker = dynamicDocker();
  failDocker.addContainer(updaterContainer);
  failDocker.fail.inspectContainer = (name) => name === "hongguo-web-updater" ? new Error("inspect updater boom") : false;
  const failLogs = [];
  const failResult = await runUpdateOnce(failDocker, makeConfig(), { log: (event) => failLogs.push(event) });
  eq(failResult.changed, true);
  eq(failResult.self, null);
  ok(failLogs.includes("self_replace_schedule_failed"));
});

await test("runUpdateOnce：静态 IP 跳过主容器更新时返回 skipped/self:null，不调度自更新、不触碰任何容器", async () => {
  const makeConfig = (overrides = {}) => ({ image: IMAGE, container: "hongguo-web", updaterContainer: "hongguo-web-updater", socketPath: SOCKET, disabled: false, healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 15, pollMs: 10, ...overrides });
  const updaterContainer = { Id: "updater-id", Name: "/hongguo-web-updater", Image: OLD_ID, Config: { Image: OLD_ID }, HostConfig: {}, State: { Running: true, Status: "running", Health: { Status: "healthy" } }, Mounts: [{ Type: "bind", Source: SOCKET, Destination: SOCKET }] };
  const docker = new FakeDocker();
  docker.addContainer(updaterContainer);
  const logs = [];
  const beforeMain = clone(docker.find("hongguo-web"));
  const beforeUpdater = clone(docker.find("hongguo-web-updater"));
  const result = await runUpdateOnce(docker, makeConfig(), { log: (event, extra) => logs.push([event, extra]) });
  eq(result, { changed: false, skipped: true, reason: "STATIC_NETWORK", container: "hongguo-web", self: null });
  eq(logs, [["skip_static_ip", {
    container: "hongguo-web", fromImage: OLD_ID, toImage: NEW_ID,
    message: "容器配置了固定 IP，已跳过自动替换以避免 IP 冲突；请按 README 手动处理",
  }]], "只应记录 skip_static_ip，不得调度自更新");
  eq(opsOf(docker.calls), ["pullImage", "inspectContainer"], "不得 stop/create 主容器，也不得 inspect/create 更新器 helper");
  eq(docker.calls[1], ["inspectContainer", "hongguo-web"]);
  eq(docker.find("hongguo-web"), beforeMain);
  eq(docker.find("hongguo-web-updater"), beforeUpdater);
  ok(!docker.containers.has("new-1") && !docker.containers.has("new-2"));
});

// ---------- runDockerUpdater ----------
await test("runDockerUpdater：启动延迟生效，首次更新后进入长间隔等待，SIGTERM 立即停止并清理信号监听", async () => {
  const docker = new FakeDocker({ pulledId: OLD_ID });
  const config = { image: IMAGE, container: "hongguo-web", updaterContainer: "", socketPath: SOCKET, disabled: false, startDelaySeconds: 0.08, intervalMinutes: 10, healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 15, pollMs: 10 };
  const logLines = [];
  const listenerBefore = { term: process.listenerCount("SIGTERM"), int: process.listenerCount("SIGINT") };
  const startedAt = Date.now();
  let tickAt = 0;
  let ticks = 0;
  const running = runDockerUpdater({ config, engine: docker, beforeTick: () => { ticks += 1; tickAt = Date.now(); }, log: (line) => logLines.push(JSON.parse(line)) });
  ok(await waitFor(() => logLines.some((entry) => entry.event === "docker_updater_up_to_date"), 3000), "延迟后应执行一次检查");
  ok(tickAt - startedAt >= 60, "启动延迟应至少约 80ms，实际 " + (tickAt - startedAt) + "ms");
  eq(logLines[0].event, "docker_updater_started");
  eq(logLines[0].startDelaySeconds, 0.08);
  eq(logLines[0].container, "hongguo-web");
  eq(logLines[0].socket, SOCKET);
  eq(docker.calls.filter((call) => call[0] === "pullImage").length, 1);
  ok(logLines.some((entry) => entry.event === "docker_updater_up_to_date"));
  ok(!logLines.some((entry) => entry.event === "docker_updater_updated"), "镜像未变化不应记录 updated");
  ok(process.listenerCount("SIGTERM") === listenerBefore.term + 1, "运行中应注册 SIGTERM 监听");
  const emitAt = Date.now();
  ok(process.emit("SIGTERM"), "SIGTERM 监听应已注册");
  await running;
  ok(Date.now() - emitAt < 1000, "SIGTERM 应立刻唤醒 interval 等待");
  eq(ticks, 1, "停止后不得再执行下一轮");
  eq(process.listenerCount("SIGTERM"), listenerBefore.term, "退出后清理 SIGTERM 监听");
  eq(process.listenerCount("SIGINT"), listenerBefore.int, "退出后清理 SIGINT 监听");
  eq(logLines.filter((entry) => entry.event === "docker_updater_check_failed").length, 0);
});

await test("runDockerUpdater：更新异常只记录 check_failed 并继续循环；SIGINT 可停止；disabled 直接返回", async () => {
  const docker = new FakeDocker();
  docker.fail.pullImage = () => new Error("registry unreachable");
  const config = { image: IMAGE, container: "hongguo-web", updaterContainer: "", socketPath: SOCKET, disabled: false, startDelaySeconds: 0, intervalMinutes: 10, healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 15, pollMs: 10 };
  const logLines = [];
  const listenerBefore = { term: process.listenerCount("SIGTERM"), int: process.listenerCount("SIGINT") };
  const running = runDockerUpdater({ config, engine: docker, log: (line) => logLines.push(JSON.parse(line)) });
  ok(await waitFor(() => logLines.some((entry) => entry.event === "docker_updater_check_failed"), 2000), "拉取失败应记录 check_failed");
  const failed = logLines.find((entry) => entry.event === "docker_updater_check_failed");
  ok(/registry unreachable/.test(failed.message), failed.message);
  const emitAt = Date.now();
  ok(process.emit("SIGINT"), "SIGINT 监听应已注册");
  await running;
  ok(Date.now() - emitAt < 1000, "SIGINT 应立刻唤醒 interval 等待");
  eq(logLines.filter((entry) => entry.event === "docker_updater_check_failed").length, 1);
  eq(process.listenerCount("SIGTERM"), listenerBefore.term);
  eq(process.listenerCount("SIGINT"), listenerBefore.int);

  const disabledEngine = makeEngine({});
  const disabledBefore = { term: process.listenerCount("SIGTERM"), int: process.listenerCount("SIGINT") };
  const disabledLogs = [];
  const returned = await runDockerUpdater({ config: { ...config, disabled: true }, engine: disabledEngine, log: (line) => disabledLogs.push(JSON.parse(line)) });
  eq(returned, undefined);
  eq(disabledEngine.calls, [], "disabled 不得调用 Docker");
  eq(disabledLogs.length, 1);
  eq(disabledLogs[0].event, "docker_updater_disabled");
  ok(typeof disabledLogs[0].time === "string" && !Number.isNaN(Date.parse(disabledLogs[0].time)), "disabled 日志应带 ISO 时间");
  eq(process.listenerCount("SIGTERM"), disabledBefore.term, "注入 engine 时 disabled 应直接返回且不注册信号监听");
  eq(process.listenerCount("SIGINT"), disabledBefore.int);

  const noSignalLogs = [];
  const noSignalReturned = await runDockerUpdater({ config: { ...config, disabled: true }, noSignals: true, log: (line) => noSignalLogs.push(JSON.parse(line)) });
  eq(noSignalReturned, undefined);
  eq(noSignalLogs[0].event, "docker_updater_disabled");
  eq(process.listenerCount("SIGTERM"), disabledBefore.term, "noSignals:true 时 disabled 应直接返回");
  eq(process.listenerCount("SIGINT"), disabledBefore.int);

  const idleLogs = [];
  let settled = false;
  const idle = runDockerUpdater({ config: { ...config, disabled: true }, log: (line) => idleLogs.push(JSON.parse(line)) });
  idle.then(() => { settled = true; });
  ok(await waitFor(() => idleLogs.some((entry) => entry.event === "docker_updater_disabled"), 1000), "默认 disabled 应输出日志");
  await sleep(30);
  eq(settled, false, "未注入 engine 且未传 noSignals 时 disabled 应保持进程空闲");
  ok(process.listenerCount("SIGTERM") === disabledBefore.term + 1, "空闲等待应注册 SIGTERM 监听");
  ok(process.listenerCount("SIGINT") === disabledBefore.int + 1, "空闲等待应注册 SIGINT 监听");
  ok(process.emit("SIGTERM"), "SIGTERM 监听应已注册");
  await idle;
  eq(process.listenerCount("SIGTERM"), disabledBefore.term, "收到 SIGTERM 后清理监听");
  eq(process.listenerCount("SIGINT"), disabledBefore.int, "收到 SIGTERM 后同时清理 SIGINT 监听");
});

await test("runDockerUpdater：启动延迟期间收到 SIGTERM 立即唤醒并清理定时器，不执行检查", async () => {
  const docker = new FakeDocker();
  const config = { image: IMAGE, container: "hongguo-web", updaterContainer: "", socketPath: SOCKET, disabled: false, startDelaySeconds: 30, intervalMinutes: 10, healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 15, pollMs: 10 };
  const logs = [];
  let ticks = 0;
  const before = { term: process.listenerCount("SIGTERM"), int: process.listenerCount("SIGINT") };
  const startedAt = Date.now();
  const running = runDockerUpdater({ config, engine: docker, beforeTick: () => { ticks += 1; }, log: (line) => logs.push(JSON.parse(line)) });
  ok(await waitFor(() => logs.some((entry) => entry.event === "docker_updater_started"), 1000), "应输出 started 日志");
  ok(process.emit("SIGTERM"), "延迟期间应已注册 SIGTERM");
  await running;
  ok(Date.now() - startedAt < 1000, "SIGTERM 应立刻结束 30 秒启动延迟，实际 " + (Date.now() - startedAt) + "ms");
  eq(ticks, 0, "启动延迟内停止不得执行检查");
  eq(docker.calls, []);
  eq(process.listenerCount("SIGTERM"), before.term);
  eq(process.listenerCount("SIGINT"), before.int);
});

await test("runDockerUpdater：helper replaceTarget 模式按指定名称/镜像重建，非法镜像 ID 在创建引擎前拒绝", async () => {
  const docker = new FakeDocker();
  const config = { image: IMAGE, container: "hongguo-web", updaterContainer: "hongguo-web-updater", socketPath: SOCKET, disabled: false, healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 15, pollMs: 10 };
  const listenerBefore = process.listenerCount("SIGTERM");
  await runDockerUpdater({ config, engine: docker, replaceTarget: { name: "hongguo-web", imageId: NEW_ID, socketPath: "/run/helper.sock" }, log: () => {} });
  eq(opsOf(docker.calls), ["inspectContainer", "createContainer", "stopContainer", "renameContainer", "renameContainer", "startContainer", "inspectContainer", "removeContainer"]);
  eq(docker.find("hongguo-web").Id, "new-1");
  eq(docker.find("hongguo-web").Image, NEW_ID);
  eq(config.socketPath, "/run/helper.sock", "helper 可覆盖本次 socket 路径");
  eq(process.listenerCount("SIGTERM"), listenerBefore, "replaceTarget 模式不注册常驻信号监听");

  const untouched = makeEngine({});
  await assert.rejects(runDockerUpdater({ config, engine: untouched, replaceTarget: { name: "hongguo-web", imageId: "not-a-digest" } }), /helper 缺少有效目标镜像 ID/); checks += 1;
  eq(untouched.calls, []);

  const disabledDocker = new FakeDocker();
  const disabledLogs = [];
  await runDockerUpdater({ config: { ...config, socketPath: SOCKET, disabled: true }, engine: disabledDocker, replaceTarget: { name: "hongguo-web", imageId: NEW_ID }, log: (line) => disabledLogs.push(line) });
  eq(disabledDocker.find("hongguo-web").Image, NEW_ID, "replaceTarget 模式优先于 disabled，仍应完成重建");
  ok(!disabledLogs.some((line) => String(line).includes("docker_updater_disabled")), "replaceTarget 模式不应输出 disabled 日志");
  await assert.rejects(runDockerUpdater({ config: { ...config, socketPath: SOCKET, disabled: true }, engine: makeEngine({}), replaceTarget: { name: "hongguo-web", imageId: "bad" } }), /helper 缺少有效目标镜像 ID/); checks += 1;
});

// ---------- compose.yaml / compose.host.yaml ----------
function stripYamlComment(value) {
  let quote = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === "\\" && quote === '"') { i += 1; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i);
  }
  return value;
}
function splitFlowArray(inner) {
  const items = [];
  let quote = null;
  let current = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"') { current += inner[i + 1] || ""; i += 1; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") { quote = ch; current += ch; }
    else if (ch === ",") { items.push(current); current = ""; }
    else current += ch;
  }
  if (current.trim()) items.push(current);
  return items.map((item) => parseYamlScalar(item)).filter((item) => item !== "");
}
function parseYamlScalar(raw) {
  const s = stripYamlComment(String(raw || "")).trim();
  if (!s) return "";
  if (s.startsWith('"')) { try { return JSON.parse(s); } catch { return s.replace(/^"|"$/g, ""); } }
  if (s.startsWith("'")) return s.replace(/^'|'$/g, "");
  if (s.startsWith("[") && s.endsWith("]")) return splitFlowArray(s.slice(1, -1));
  return s;
}
function composeService(text, serviceName) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let inServices = false;
  let collecting = false;
  const body = [];
  for (const line of lines) {
    if (/^services:\s*$/.test(line)) { inServices = true; continue; }
    if (!inServices) continue;
    if (/^\S/.test(line) && !line.startsWith("#")) { inServices = false; if (collecting) break; continue; }
    const header = /^  ([A-Za-z0-9_.-]+):\s*(?:#.*)?$/.exec(line);
    if (header) {
      if (collecting) break;
      if (header[1] === serviceName) collecting = true;
      continue;
    }
    if (collecting) body.push(line);
  }
  return collecting ? body : null;
}
function serviceEntry(block, key) {
  const re = new RegExp("^    " + key + ":\\s*(.*)$");
  const index = block.findIndex((line) => re.test(line));
  if (index < 0) return null;
  const head = parseYamlScalar(re.exec(block[index])[1]);
  const children = [];
  for (let i = index + 1; i < block.length; i += 1) {
    const line = block[i];
    if (/^\s*$/.test(line)) continue;
    if (/^    \S/.test(line) || /^    #/.test(line) || /^  \S/.test(line)) break;
    children.push(line);
  }
  return { head, children };
}
function serviceKeys(block) {
  return block.map((line) => /^    ([A-Za-z0-9_.-]+):/.exec(line)).filter(Boolean).map((match) => match[1]);
}
function serviceScalar(block, key) {
  const entry = serviceEntry(block, key);
  if (!entry) return null;
  ok(entry.head === "" || typeof entry.head === "string", key + " 应为标量");
  return entry.head;
}
function serviceList(block, key) {
  const entry = serviceEntry(block, key);
  if (!entry) return null;
  if (Array.isArray(entry.head)) return entry.head;
  const items = [];
  for (const line of entry.children) {
    const match = /^\s+-\s+(.*)$/.exec(line);
    if (match) items.push(parseYamlScalar(match[1]));
  }
  return items;
}
function serviceMap(block, key) {
  const entry = serviceEntry(block, key);
  if (!entry) return null;
  const map = {};
  for (const line of entry.children) {
    const match = /^      ([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (!match) continue;
    map[match[1]] = parseYamlScalar(match[2]);
  }
  return map;
}
const COMPOSE_FILES = ["compose.yaml", "compose.host.yaml"];
for (const fileName of COMPOSE_FILES) {
  await test(fileName + "：独立 docker-updater 服务、精确 socket 挂载、主服务无 socket 且不 root、无插值/无 .env、源码构建警告", () => {
    const text = fs.readFileSync(path.join(APP_ROOT, fileName), "utf8");
    const main = composeService(text, "hongguo-web");
    const updaterBlock = composeService(text, "docker-updater");
    ok(main && main.length, "缺少 hongguo-web 服务");
    ok(updaterBlock && updaterBlock.length, "缺少独立 docker-updater 服务");
    const mainKeys = serviceKeys(main);
    const updaterKeys = serviceKeys(updaterBlock);
    ok(updaterKeys.includes("image") && updaterKeys.includes("entrypoint") && updaterKeys.includes("volumes"), "docker-updater 必须是完整独立服务");
    ok(!mainKeys.includes("docker-updater"), "主服务不应嵌套更新器");
    for (const forbidden of ["env_file", "privileged", "pid"]) {
      ok(!mainKeys.includes(forbidden), fileName + " 主服务不应包含 " + forbidden);
      ok(!updaterKeys.includes(forbidden), fileName + " 更新器不应包含 " + forbidden);
    }
    ok(!updaterKeys.includes("ports"), "更新器不得监听端口");
    ok(!updaterKeys.includes("build"), "更新器不应从源码构建");

    // 主服务：非 root、无 socket、最小能力、数据卷
    const mainUser = serviceScalar(main, "user");
    ok(mainUser == null || !/^(?:0|root)(?::0)?$/.test(String(mainUser)), "主服务不得以 root 运行：" + mainUser);
    const mainPrivileged = serviceScalar(main, "privileged");
    ok(mainPrivileged == null || mainPrivileged === "false", "主服务不得 privileged");
    ok(!main.some((line) => !/^\s*#/.test(line) && /docker\.sock/.test(line)), fileName + " 主服务不得挂载/引用 Docker socket");
    eq(serviceList(main, "volumes"), ["./hongguo-data:/app/data"], "主服务只挂数据卷");
    eq(serviceScalar(main, "read_only"), "true");
    ok(serviceList(main, "cap_drop").includes("ALL"));
    ok(serviceList(main, "security_opt").includes("no-new-privileges:true"));
    const dockerfile = fs.readFileSync(path.join(APP_ROOT, "Dockerfile"), "utf8");
    ok(/^USER\s+node\s*$/m.test(dockerfile), "镜像默认用户应为 node（非 root）");
    eq(serviceScalar(main, "image"), IMAGE);
    eq(serviceScalar(main, "pull_policy"), "always");
    eq(serviceScalar(main, "container_name"), "hongguo-web");
    const healthcheck = serviceEntry(main, "healthcheck");
    ok(healthcheck && healthcheck.children.length > 0, "主服务应保留 Docker 健康检查");
    ok(healthcheck.children.some((line) => /^\s+test\s*:/.test(line)), fileName + " 主服务健康检查应保留 test");
    ok(!healthcheck.children.some((line) => /^\s+disable\s*:\s*true\s*$/.test(line)), fileName + " 主服务不得禁用健康检查");
    if (fileName === "compose.host.yaml") eq(serviceScalar(main, "network_mode"), "host");
    else {
      eq(serviceScalar(main, "network_mode"), null, "bridge 模式文件不应设置 network_mode");
      eq(serviceList(main, "ports"), ["127.0.0.1:8787:8787"]);
    }

    // 更新器：独立最小权限服务
    eq(serviceScalar(updaterBlock, "image"), IMAGE);
    eq(serviceScalar(updaterBlock, "pull_policy"), "always");
    eq(serviceScalar(updaterBlock, "container_name"), "hongguo-web-updater");
    eq(serviceList(updaterBlock, "entrypoint"), ["node", "/app/server/docker-updater.mjs"]);
    eq(serviceScalar(updaterBlock, "user"), "0:0");
    eq(serviceScalar(updaterBlock, "network_mode"), "none");
    eq(serviceScalar(updaterBlock, "read_only"), "true");
    ok(serviceList(updaterBlock, "tmpfs").includes("/tmp"));
    ok(serviceList(updaterBlock, "security_opt").includes("no-new-privileges:true"));
    ok(serviceList(updaterBlock, "cap_drop").includes("ALL"));
    eq(serviceList(updaterBlock, "cap_add"), ["DAC_OVERRIDE"], "更新器只保留打开 socket 所需的最小能力");
    eq(serviceScalar(updaterBlock, "restart"), "unless-stopped");
    const updaterHealthcheck = serviceEntry(updaterBlock, "healthcheck");
    ok(updaterHealthcheck, fileName + " 更新器必须显式配置 healthcheck");
    ok(updaterHealthcheck.children.some((line) => /^\s+disable\s*:\s*true\s*$/.test(line)), fileName + " 更新器 healthcheck 必须 disable: true，避免继承主应用 HTTP 健康检查");
    ok(!updaterHealthcheck.children.some((line) => /^\s+test\s*:/.test(line)), fileName + " 更新器不应配置 HTTP 健康检查 test");
    eq(serviceList(updaterBlock, "volumes"), [SOCKET + ":" + SOCKET], "更新器只能精确挂载 socket 本身（源与目标一致）");
    ok(!updaterBlock.some((line) => !/^\s*#/.test(line) && /hongguo-data|\/app\/data/.test(line)), "更新器不得挂载应用数据卷");
    ok(serviceEntry(updaterBlock, "logging"), "更新器应配置日志轮转");

    // 环境变量：全部直接写死，无插值/无 .env
    ok(!/\$\{/.test(text), fileName + " 不得包含美元花括号插值");
    ok(!/\$[A-Za-z_]/.test(text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n")), fileName + " 非注释行不得包含美元变量插值");
    ok(!/^\s*env_file\s*:/m.test(text), fileName + " 不得使用 env_file");
    ok(!text.split("\n").some((line) => !/^\s*#/.test(line) && /(?:^|[\s"'])\.env\b/.test(line)), fileName + " 不得引用 .env 文件");
    const env = serviceMap(updaterBlock, "environment");
    ok(env && typeof env === "object", "更新器缺少 environment");
    const expectedEnv = {
      TZ: "Asia/Shanghai",
      DOCKER_SOCKET: SOCKET,
      DOCKER_UPDATE_CONTAINER: "hongguo-web",
      DOCKER_UPDATER_CONTAINER: "hongguo-web-updater",
      DOCKER_UPDATE_IMAGE: IMAGE,
      DOCKER_UPDATE_CHECK_INTERVAL_MINUTES: "30",
      DOCKER_UPDATE_START_DELAY_SECONDS: "30",
      DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS: "180",
      DOCKER_UPDATE_STOP_TIMEOUT_SECONDS: "15",
    };
    for (const [key, value] of Object.entries(expectedEnv)) eq(env[key], value, fileName + " 更新器环境变量 " + key);
    for (const [key, value] of Object.entries(env)) {
      ok(key === "TZ" || key.startsWith("DOCKER_"), "未知更新器环境变量 " + key);
      ok(typeof value === "string" && value.length > 0, "环境变量必须为显式非空字符串：" + key);
      ok(!/\$/.test(value) && !/:-/.test(value), "环境变量不得插值：" + key);
    }
    const parsed = readDockerUpdaterConfig(Object.fromEntries(Object.entries(env).filter(([key]) => key !== "TZ")));
    eq(parsed.socketPath, SOCKET);
    eq(parsed.image, IMAGE);
    eq(parsed.container, "hongguo-web");
    eq(parsed.updaterContainer, "hongguo-web-updater");
    eq(parsed.disabled, false);
    eq([parsed.intervalMinutes, parsed.startDelaySeconds, parsed.healthTimeoutSeconds, parsed.stopTimeoutSeconds], [30, 30, 180, 15]);

    // 源码构建警告：注释必须说明本地构建/源码构建要停用更新器与 pull_policy
    const comments = text.split("\n").filter((line) => /^\s*#/.test(line)).join("\n");
    ok(comments.includes("从源码构建"), fileName + " 注释应包含源码构建警告");
    ok(/docker-updater/.test(comments), fileName + " 注释应点名 docker-updater 服务");
    ok(/删除或注释/.test(comments), fileName + " 注释应说明删除或注释更新器服务");
    ok(/GHCR|本地构建/.test(comments), fileName + " 注释应说明本地构建会被镜像替换的风险");
    ok(!/^\s*pull_policy:\s*never/m.test(text), fileName + " 默认部署应保持 pull_policy: always");
    ok(/^\s*#\s*build:\s*\.\s*$/m.test(text), fileName + " 源码构建说明应保留注释掉的 build: .");
  });
}

// ---------- SIGTERM 与交接边界：停止过程中不开始或继续主容器切换 ----------
await test("stop-safe：SIGTERM 在 pull 期间到达，拉取完成后立即返回，不 inspect/create/stop/rename/start 主容器也不调度更新器", async () => {
  const docker = new FakeDocker({ original: dynamicNetworkInspect(), pulledId: NEW_ID });
  const before = clone([...docker.containers.values()]);
  const originalPull = docker.pullImage.bind(docker);
  docker.pullImage = async (image) => {
    const result = await originalPull(image);
    // 实际由 Docker stop 信号触发；这里精确在拉取返回前发出，模拟长拉取结束与交接之间的竞态。
    process.emit("SIGTERM");
    return result;
  };
  const config = { image: IMAGE, container: "hongguo-web", updaterContainer: "hongguo-web-updater", socketPath: SOCKET, disabled: false, startDelaySeconds: 0, intervalMinutes: 10, healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 15, pollMs: 10 };
  const logs = [];
  const listenerBefore = { term: process.listenerCount("SIGTERM"), int: process.listenerCount("SIGINT") };
  await runDockerUpdater({ config, engine: docker, log: (line) => logs.push(JSON.parse(line)) });
  eq(opsOf(docker.calls), ["pullImage"], "pull 后收到 SIGTERM 只能返回，旧容器保持原样，没有任何写请求");
  const stopLog = logs.find((entry) => entry.event === "docker_updater_stop_before_switch");
  ok(stopLog, "应记录 stop_before_switch");
  eq(stopLog.stage, "after_pull");
  eq(stopLog.container, "hongguo-web");
  ok(!logs.some((entry) => entry.event === "docker_updater_replace_start" || entry.event === "docker_updater_replace_ok" || entry.event === "docker_updater_updated"), "不得开始替换或报告更新成功");
  ok(!logs.some((entry) => entry.event === "docker_updater_check_failed"), "收到停止信号不是更新错误");
  eq([...docker.containers.values()], before, "旧容器与容器表完全未变，无临时容器或 helper");
  eq(process.listenerCount("SIGTERM"), listenerBefore.term);
  eq(process.listenerCount("SIGINT"), listenerBefore.int);
});

await test("stop-safe：recreateContainer 在 create 前收到停止请求，不创建新容器也不触碰旧容器", async () => {
  const docker = new FakeDocker({ original: dynamicNetworkInspect() });
  let shouldStop = false;
  const originalInspect = docker.inspectContainer.bind(docker);
  docker.inspectContainer = async (name) => { const result = await originalInspect(name); shouldStop = true; return result; };
  const before = clone(docker.find("hongguo-web"));
  const logs = [];
  const result = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, shouldStop: () => shouldStop, log: (event, extra) => logs.push([event, extra]) });
  eq(result, { changed: false, stopped: true, id: OLD_ID, imageId: NEW_ID });
  eq(opsOf(docker.calls), ["inspectContainer"]);
  eq(docker.find("hongguo-web"), before);
  eq(docker.containers.size, 1);
  eq(logs.map((entry) => [entry[0], entry[1].stage]), [["stop_before_switch", "before_create"]]);
});

await test("stop-safe：临时容器创建完成后收到停止请求，只清理未启动的新容器，旧容器从未 stop/rename/start", async () => {
  const docker = new FakeDocker({ original: dynamicNetworkInspect() });
  let shouldStop = false;
  const originalCreate = docker.createContainer.bind(docker);
  docker.createContainer = async (...args) => { const id = await originalCreate(...args); shouldStop = true; return id; };
  const oldBefore = clone(docker.find("hongguo-web"));
  const logs = [];
  const result = await recreateContainer(docker, { name: "hongguo-web", imageId: NEW_ID, shouldStop: () => shouldStop, log: (event, extra) => logs.push([event, extra]) });
  eq(result, { changed: false, stopped: true, id: OLD_ID, imageId: NEW_ID });
  eq(opsOf(docker.calls), ["inspectContainer", "createContainer", "removeContainer"], "仅创建并清理临时容器，不执行 stop/rename/start，也不回滚重启旧容器");
  ok(!docker.calls.some((call) => call[0] === "removeContainer" && call[1] === OLD_ID));
  eq(docker.find("hongguo-web"), oldBefore, "旧容器从未被改动");
  eq(docker.find("hongguo-web").State.Running, true);
  eq(docker.containers.size, 1, "临时容器已清理");
  eq(logs.map((entry) => [entry[0], entry[1].stage]), [["stop_before_switch", "after_create"]]);
});

await test("stop-safe：主容器已更新但随后收到 SIGTERM，runUpdateOnce 不调度自更新 helper", async () => {
  const docker = new FakeDocker({ original: dynamicNetworkInspect() });
  docker.addContainer({ ...dynamicNetworkInspect(), Id: OTHER_ID, Name: "/hongguo-web-updater", Image: OLD_ID, Mounts: [{ Type: "bind", Source: SOCKET, Destination: SOCKET, RW: true }] });
  let stopping = false;
  const originalStart = docker.startContainer.bind(docker);
  docker.startContainer = async (id) => { await originalStart(id); if (String(id).startsWith("new-")) stopping = true; };
  const config = { image: IMAGE, container: "hongguo-web", updaterContainer: "hongguo-web-updater", socketPath: SOCKET, disabled: false, healthTimeoutSeconds: 5, noHealthGraceSeconds: 1, stopTimeoutSeconds: 15, pollMs: 10 };
  const logs = [];
  const result = await runUpdateOnce(docker, config, { shouldStop: () => stopping, log: (event, extra) => logs.push([event, extra]) });
  eq(result.changed, true);
  eq(result.stopped, true);
  eq(result.self, null);
  ok(!docker.calls.some((call) => call[0] === "inspectContainer" && call[1] === "hongguo-web-updater"), "不得检查或调度自更新 helper");
  ok(!docker.calls.some((call) => call[0] === "createContainer" && /updater-job/.test(call[1])), "不得创建更新器 helper 容器");
  ok(!logs.some((entry) => entry[0] === "self_replace_scheduled"), "不得报告已调度自更新");
  ok(docker.find("hongguo-web").Id.startsWith("new-"), "已完成的主容器替换保持不变");
});

if (failures.length) {
  for (const failure of failures) console.error("FAILED " + failure.name + " :: " + String(failure.error && failure.error.stack || failure.error));
}
console.log("p25-docker-updater: " + passed + " passed, " + failures.length + " failed, " + checks + " assertions");
if (failures.length) process.exitCode = 1;
