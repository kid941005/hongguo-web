# 红果短剧 · 网页版

<p align="center">
  <a href="https://github.com/kid941005/hongguo-web/actions/workflows/docker.yml"><img alt="docker" src="https://github.com/kid941005/hongguo-web/actions/workflows/docker.yml/badge.svg"></a>
  <a href="https://github.com/kid941005/hongguo-web/releases"><img alt="release" src="https://img.shields.io/github/v/release/kid941005/hongguo-web"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-GPL--3.0--only-blue"></a>
  <a href="https://github.com/kid941005/hongguo-web/pkgs/container/hongguo-web"><img alt="ghcr" src="https://img.shields.io/badge/ghcr.io-hongguo--web-blue"></a>
</p>

<p align="center">
  <img src="docs/screenshots/home.png" alt="红果短剧网页版首页" width="90%">
</p>

**把红果短剧搬进浏览器。** 一个 Docker Compose 部署，自带账户、收藏、播放、下载和运维界面；内置红果源开箱即用，也兼容糖葫芦（THLRedGuo / CatPaw）单文件 JS 源与 HGhubX v1 单源 JSON 包。

> 仅供个人学习与自用。内容版权归各平台所有，请勿用于商业分发。第三方源的可用性取决于其上游，与本项目无隶属或担保关系。

## 目录

- [功能概览](#功能概览)
- [快速开始](#快速开始)
- [Docker socket：自动更新与重启](#docker-socket-自动更新与重启)
- [镜像、版本与完整出厂包](#镜像版本与完整出厂包)
- [配置手册](#配置手册)
- [使用指南](#使用指南)
- [数据源扩展](#数据源扩展)
- [HTTP API](#http-api)
- [架构、安全与已知限制](#架构安全与已知限制)
- [轻量热更新 OTA](#轻量热更新-ota)
- [维护、发布说明与自测](#维护发布说明与自测)

## 功能概览

| 模块 | 能力 |
| --- | --- |
| 内置红果 | 服务端签名取址（V5 主链；无模型时走上游 player 单集 GET 兜底）、CENC 分块解密、Range 转发、HLS 重写、按需转码；按可用模型提供多档清晰度（含 HEVC），取址失败时回退兼容 360P H.264；系列剧季表 |
| 第三方源 | 糖葫芦单文件 JS 源与 HGhubX v1 JSON 源；受限子进程/专用插件线程运行；导入自检、日志、删除、可选 HTTPS 自动更新；多源并发聚合搜索与播放失败换源 |
| 发现 | 首页精选、分类分页、搜索、推荐、猜你喜欢与无限滚动；推荐可按男频/女频等本地估算偏好重排 |
| 播放 | HLS 多码率/视频直连、进度续播、倍速、选集、跨季连播、定时关闭、全屏与快捷键；失败诊断、兼容 360P 与替代源 |
| 客户端超分（可选） | 支持的浏览器可按需启用 Anime4K WebGPU 实时放大（六种算法、1.5/2/3/4×）；纯本机显示增强，不补帧、不改片源码率/帧率，不写入下载文件；缺少 WebGPU 接口或非安全上下文时隐藏入口，运行失败则回落原始播放 |
| 下载到 NAS | 服务端后台下载、单集直下、内置红果 1–8 路分块多线程、每任务线程数与保存位置（DATA_DIR 内相对目录或任意已挂载并经 DOWNLOAD_ROOTS 允许的容器目录）；合并合集；本地封面与标准 NFO；任务取消/重试/直接播放 |
| 个人数据 | 账号登录、历史与续播、收藏、追剧、新一季订阅、站内提醒、倍速偏好；可选红果官方账号扫码同步历史与收藏 |
| 运维 | /health、/api/metrics、/api/alerts、缓存清理、预热、Webhook、访问日志、镜像自动升级、独立更新器 |
| 界面 | 深浅/跟随主题、响应式移动端、可安装 PWA、深链；桌面和手机共用一套功能 |

官方截图：

| 首页 | 推荐 |
| --- | --- |
| ![首页](docs/screenshots/home.png) | ![推荐](docs/screenshots/recommend.png) |

| 详情 | 播放器 |
| --- | --- |
| ![详情](docs/screenshots/detail.png) | ![播放器](docs/screenshots/fullscreen.png) |

| 手机端 | 手机菜单 |
| --- | --- |
| ![手机端](docs/screenshots/mobile.png) | ![手机菜单](docs/screenshots/mobile-menu.png) |

![系统设置](docs/screenshots/settings.png)

## 快速开始

### 前置条件

- Docker Engine 20.10+，或 Docker Desktop（需 docker compose v2）。
- 能访问 ghcr.io 或 Docker Hub；镜像公开，直接拉取无需登录。
- Compose 默认只绑定宿主机回环 127.0.0.1:8787。要供其他设备访问，必须先设置长随机口令，再调整监听地址并配置 HTTPS/防火墙。

### 推荐：默认 Compose，一条命令启动两个服务

```bash
git clone https://github.com/kid941005/hongguo-web.git
cd hongguo-web
# 编辑 compose.yaml：把 TOKEN 的 CHANGE_ME_ACCESS_TOKEN 改成自己的长随机口令
docker compose up -d
```

`TOKEN: CHANGE_ME_ACCESS_TOKEN` 是占位符，不是默认可用的密码。未修改时启动进程会输出 `token_placeholder_rejected`，以退出码 1 退出，不监听端口、不写数据。所有配置**直接写在 Compose 文件**，不使用 `.env`、`env_file` 或变量插值。

默认 [compose.yaml](compose.yaml) 使用官方 `ghcr.io/kid941005/hongguo-web:latest` 和 `pull_policy: always`，首次启动包含：

| 服务/资源 | 用途 |
| --- | --- |
| `hongguo-web` | Web 与媒体服务，默认端口 8787；非 root、只读根文件系统、丢弃全部 capability，**不挂 Docker socket** |
| `docker-updater` | 可选但默认启用的独立自动升级服务，使用同一镜像的 `node /app/server/docker-updater.mjs`；唯一挂载 `/var/run/docker.sock` 的服务 |
| `./hongguo-data` | 绑定到容器的 `/app/data`：SQLite、默认下载、导入源、缓存与运行层，整体备份即可迁移；另行挂载的下载目录需单独备份 |
| `hongguo-web-updater` | 更新器的 container_name；`docker compose ps` 中显示 running 即正常，它故意禁用了健康检查 |

打开 <http://localhost:8787>。换 bridge 端口要同时修改 `compose.yaml` 的 `ports` 宿主机端口、容器端口与 `PORT` 三处；使用 host 模式时改 [compose.host.yaml](compose.host.yaml)。

### 启动确认

```bash
docker compose ps                 # hongguo-web 显示 healthy；hongguo-web-updater 显示 running
docker compose logs -f hongguo-web
curl -s http://localhost:8787/health
```

正常响应示意：

```json
{"service":"hongguo-web","ok":true,"version":"0.33.0","active":"hongguo","sources":5,"accounts":true,"tokenRequired":true,"update":{"available":false,"version":""}}
```

`version` 是当前运行补丁版本；镜像出厂版本见设置页或更新状态。两者含义不同，见下文。可选冒烟脚本：

```bash
BASE=http://127.0.0.1:8787 node server/scripts/smoke.mjs
```

冒烟脚本默认每请求 15 秒超时（`SMOKE_TIMEOUT_MS` 可调）。脚本不携带口令；带 TOKEN 的实例会在需要鉴权的项失败，应在显式 `TOKEN: ""` 的本机只读冒烟实例上运行，或自行携带 `Authorization: Bearer` 调用 API。

### 仅本机调试：空口令的只读白名单

显式写 `TOKEN: ""` 才会进入受限的只读白名单模式：只放行静态资源、`/health` 与无状态公开浏览/播放接口；所有非 GET/HEAD 的 API、账号与“我的数据”、源管理/日志/健康检查、下载、更新、预热、缓存与 `/api/metrics` 均返回 403 `PROTECTED`。回环、私网来源或伪造的 `X-Forwarded-For` 都不能绕过。需要任何写操作、账号、源管理或对外暴露时，必须设置长随机口令。

### host 网络与可选 GPU

host 网络使用 [compose.host.yaml](compose.host.yaml)（无 ports；监听地址和端口由 `HOST`、`PORT` 决定，默认 `127.0.0.1:8787`）：

```bash
# 先编辑 compose.host.yaml：TOKEN 改成长随机口令，按需改 HOST/PORT
docker compose -f compose.host.yaml up -d
```

Docker Desktop（Windows/macOS）的 host 网络受版本和平台限制，建议用默认 bridge 模式。对外暴露（局域网/公网/NAS）时，先把 `TOKEN` 改成自己的长随机口令，再将 `HOST`/`ports` 从回环改为 `0.0.0.0`，并配置防火墙和 HTTPS 反向代理；同一端口只能由一种模式占用。

默认 encoder 为 `x264` 且不映射 GPU。Intel/AMD 核显在基础配置上叠加 [compose.gpu.yaml](compose.gpu.yaml)：

```bash
docker compose -f compose.yaml -f compose.gpu.yaml up -d
docker compose -f compose.host.yaml -f compose.gpu.yaml up -d
```

该文件配置 `/dev/dri`、数值 `group_add` 44（video）与 107（render）及 `qsv`。不同主机 GID 可能不同，直接编辑数值；用 `stat -c '%g' /dev/dri/renderD128` 查 render GID，`getent group video | cut -d: -f3` 查 video GID。无 /dev/dri 时不要叠加。AMD 或部分 Intel 可将 `TRANSCODE_ENCODER` 改为 `vaapi` 或 `auto`（nvenc→qsv→vaapi→x264）；硬件不可用会回退 x264。NVIDIA 需自行提供驱动与 GPU 运行时，本仓库的 GPU override 仅针对 /dev/dri。

### 日常启停、数据与排障

```bash
docker compose pull && docker compose up -d        # 立即拉取并重建（数据保留）
docker compose up -d --force-recreate            # 强制重建当前镜像
docker compose restart hongguo-web               # 只重启现有容器，不拉新镜像、不更换镜像
docker compose stop docker-updater               # 临时停自动更新，下次 up 会再次启动
docker compose down                              # 停并删容器及网络，./hongguo-data 保留
```

数据默认位于 Compose 文件同目录的 `./hongguo-data`。备份前建议 `docker compose stop hongguo-web`，再复制整个目录（含 `hongguo.db`、`account.key`/`hongguo.db` 连接凭据、下载与本地源）；另挂载的外部下载目录不在这个目录内，需要单独备份或由 NAS 快照保护。不要在应用运行时只拷 SQLite 主文件。**不要公开数据目录或镜像里的密钥。** 彻底重置需自行删除 `./hongguo-data` 与另行挂载的下载目录，账号、历史、源、下载和 OTA 运行层都会丢失。

旧版使用命名卷且没有绑定目录时不会自动搬数据，先 `docker compose down`，再用临时容器将旧卷复制到 `./hongguo-data` 并修正属主后启动。旧版硬链接媒体库的清理/迁移只涉及下载目录内可证明受管的文件，不等于搬迁 Compose 卷。

**当前版本或设置页仍显示旧版（例如 0.15.0）？** 先 `docker compose ps` 看实际镜像/容器启动时间，再执行 `docker compose pull && docker compose up -d --force-recreate`。`docker compose restart` 和 OTA 都不会换镜像；没有成功拉取或新镜像未通过健康检查时，旧版本继续服务是如实状态。检查 `/health` 的 `version` 与镜像 digest。

## Docker socket：自动更新与重启

这是默认 Compose 的内置能力，不是 Docker 自动发生的行为：**只有挂载 socket 并提供更新器的部署才会自动升级**。如果只复制了旧版 Compose 或手写的最小 Compose，需要按新版 [compose.yaml](compose.yaml) 的 `docker-updater` 服务配置；OTA 补丁不会修改宿主机 Compose。

### 部署清单与最小权限

`compose.yaml` 与 `compose.host.yaml` 都定义了两个服务，直接编辑对应文件并在该目录执行对应的 `docker compose ... up -d` 即可，不需要额外容器、Watchtower 或 `.env`。

| 项目 | 主应用 `hongguo-web` | 更新器 `docker-updater` |
| --- | --- | --- |
| 镜像 | 官方 `:latest`，可固定版本/digest | 同一官方镜像与标签；拉取哪一镜像由 `DOCKER_UPDATE_IMAGE` 决定 |
| 入口 | 镜像默认 `node server/start.mjs` | `node /app/server/docker-updater.mjs` |
| 用户与根文件系统 | 非 root、`read_only: true`、`/tmp` tmpfs、`no-new-privileges`、`cap_drop: ALL` | `user: "0:0"`、`read_only: true`、`/tmp` tmpfs、`no-new-privileges`、`cap_drop: ALL`，只加 `DAC_OVERRIDE` 以打开宿主 socket |
| 网络 | bridge 或 host；只映射回环端口（默认） | `network_mode: none`，不发布端口 |
| 挂载 | `./hongguo-data:/app/data` | 仅 `/var/run/docker.sock:/var/run/docker.sock`；不挂数据目录 |
| 重启与停止宽限 | `restart: unless-stopped`，Docker 探活 `/health` | `restart: unless-stopped`，`stop_grace_period: 4m`，`healthcheck.disable: true` |
| 日志 | json-file，10MB × 3 | json-file，10MB × 3 |

**风险必须明白：能操作 Docker socket 基本等价于宿主机 root**（可创建挂载宿主目录/特权容器）。所以主应用永远不挂它；更新器是最小化专用进程，但仍只应运行本仓库可信的 Compose 配置，不能暴露网络、不能让不可信用户改它的环境、Compose 或 daemon。它当前只匿名拉取公开镜像，不支持私有镜像认证：Docker Engine 的 `/images/create` 不自动使用本地 `docker login` 的凭据；私有仓库需要自行扩展认证，或改用公开镜像并手动更新。仅支持 Unix socket（不通过 `DOCKER_HOST`/TLS，API 前缀固定 `/v1.41`），默认面向常规非 rootless daemon；rootless Docker、Podman 未适配验证。

### 更新器如何升级、重启和回滚

```text
启动延迟 30 秒 → 每 30 分钟一轮：
  ├─ 无条件拉取 DOCKER_UPDATE_IMAGE (默认 ghcr.io/kid941005/hongguo-web:latest)
  ├─ 比较容器镜像 ID：相同 → up_to_date，正常服务不动
  └─ 不同 → 读取旧/新镜像默认配置，生成保留用户配置的新容器规格
       ├─ 创建原名-next-<后缀> 临时容器
       ├─ 优雅停止旧容器（默认 15 秒）→ 旧改名 -previous- → 新容器改回原名并启动
       ├─ 等待主应用 Docker 健康状态为 healthy（默认上限 180 秒）
       │    ├─ 通过：删除旧容器；必要时由新镜像一次性 helper 自升级更新器
       │    └─ 创建/启动/超时/unhealthy：清理新容器，恢复旧容器原名并重新启动
       └─ 异常与回滚告警结构化写日志；回滚不完整不会宣称成功
```

- **检查不是只读通知**：每轮会先请求 daemon 拉取目标镜像，再比较容器当前镜像 ID 与新拉取镜像 ID；不是先查 manifest 标签。相同仍会在每轮记录 `docker_updater_up_to_date`。默认轮询间隔 30 分钟，可通过环境变量调整。
- **替换是新容器，不是 restart**：成功后主容器获得新 ID、新可写层、新容器日志与新 hostname；数据卷/绑定目录保留，包括 `./hongguo-data` 里的 OTA 运行层。容器内 `/tmp`、可写层其他内容与旧容器日志不迁移。
- **保留用户配置、采用新镜像默认**：保留端口、挂载卷（含镜像 VOLUME 生成的匿名卷）、命名卷、网络别名/IPAM、设备、资源限制、重启策略与日志等；环境变量、标签、暴露端口/卷采用新镜像默认值加用户显式覆盖，不把旧镜像默认 `APP_VERSION`、CMD/Entrypoint、User、WorkDir、StopSignal/Timeout、Healthcheck 等固化给新版本。自定义 hostname 保留，默认的旧容器 ID hostname 不被继承。
- **健康门禁**：主应用默认通过容器内 `node fetch http://127.0.0.1:${PORT}/health`（每 30 秒，timeout 5 秒，三次失败 unhealthy，start period 10 秒）参与。目标没有 Docker healthcheck 时，更新器要求其持续 running 3 秒（可调）；`unhealthy` 或退出立即失败。健康检查不是 DSH 或本仓库外挂探针。
- **更新器自升级**：主容器更新阶段结束后（包括目标已是最新），若更新器自身镜像 ID 不是刚拉取的镜像，新镜像会启动一次性 helper 替换更新器；helper 无网络、只读、仅挂 socket、无健康检查、退出自动删除。只有 `DOCKER_UPDATE_IMAGE` 一个目标镜像配置，没有单独更新器镜像变量。若更新器容器被重命名、找不到 socket bind 挂载，自升级会跳过；主更新仍可工作，可手动重建更新器。
- **Docker daemon/宿主机重启**：由 `restart: unless-stopped` 拉起主应用和更新器，更新器重新等启动延迟后检查。Docker Engine 本身不被升级。
- **停止信号与切换事务**：等待与拉取阶段响应 SIGTERM/SIGINT，并在拉取后、更新前、创建临时容器前与创建后等检查点记录 `docker_updater_stop_before_switch` 后退出。正常路径下不会切换主容器、不会调度自升级；但信号与异步 Docker 请求之间存在竞态：若在最后一次检查后才到达，可能仍创建或清理尚未启动的临时容器，主容器更新后的极短窗口内也可能仍派生一次性自升级 helper。它不是可强制取消已开始事务的开关。已经进入停止旧容器后的切换事务会继续，依靠 4 分钟宽限完成；超过宽限被 `SIGKILL` 或 daemon 崩溃没有事务日志可自动恢复，可能留下 `-next-`/`-previous-` 容器，需人工处理。
- **静态 IP 跳过**：旧容器设固定 IPv4/IPv6（NetworkSettings/Networks IPAMConfig）时，为避免地址仍被旧容器占用，更新器记录 `docker_updater_skip_static_ip`，整轮不更新主容器也不自升级；动态 IP 与普通 ports 不受影响。需要在维护窗口手动重建或改回动态地址。

### 观察状态与日志

更新器不监听端口，不需要 `curl` 它；查看 Compose 日志即可：

```bash
docker compose ps
docker compose logs --tail=100 hongguo-web
docker compose logs -f docker-updater
curl -s http://localhost:8787/health
```

日志为逐行 JSON，常见 `event` 包括 `docker_updater_started`、`docker_updater_up_to_date`、`docker_updater_update_available`、`docker_updater_replace_start`、`docker_updater_replace_ok`、`docker_updater_replace_failed`、`docker_updater_check_failed`、`docker_updater_old_container_remove_failed`、`docker_updater_self_replace_scheduled`、`docker_updater_skip_static_ip`、`docker_updater_disabled`。实际字段以对应版本日志为准；需要贴日志求助时先删除 TOKEN、镜像私有凭据或其他敏感信息。

### 更新器配置（写在 `docker-updater.environment`）

以下变量只由 `docker-updater` 读取，主应用不需要 Docker socket，也不会读取它们。整数去除空白后必须为十进制整数，否则回退默认再钳制到范围。直接改 Compose 文件的值，然后 `docker compose up -d` 重建更新器。

| 变量 | 默认 | 说明与范围 |
| --- | --- | --- |
| DOCKER_SOCKET | /var/run/docker.sock | 更新器容器内 Docker Engine Unix socket 绝对 POSIX 路径，须与 volume 目标一致；非法值拒绝启动 |
| DOCKER_UPDATE_DISABLED | 0 | 去除首尾空白后等于字符串 `"1"` 时禁用：记录 disabled 后空闲等待信号，不检查/不重启循环；其他值不启用禁用 |
| DOCKER_UPDATE_CHECK_INTERVAL_MINUTES | 30 | 每轮间隔，1–10080 分钟 |
| DOCKER_UPDATE_START_DELAY_SECONDS | 30 | 启动后首次检查延迟，0–3600 秒 |
| DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS | 180 | 替换后等待 Docker healthy 的上限，5–1800 秒；超时回滚 |
| DOCKER_UPDATE_STOP_TIMEOUT_SECONDS | 15 | 旧容器优雅停止超时，1–120 秒；stop API 超时多留 15 秒缓冲 |
| DOCKER_UPDATE_IMAGE | ghcr.io/kid941005/hongguo-web:latest | 要跟随的带标签镜像引用；无标签按 :latest 处理。空串回退默认镜像；纯空白、含空白或 `@sha256:` digest 固定引用会被拒绝启动。Docker Hub 镜像也可填 `docker.io/...` |
| DOCKER_UPDATE_CONTAINER | hongguo-web | 要升级的主容器名，必须与 Compose 实际名一致；空串回退默认，纯空白拒绝 |
| DOCKER_UPDATER_CONTAINER | hongguo-web-updater | 更新器自身容器名；空串回退默认名（仍会尝试自升级）；纯空白得到空名并禁用自升级；其他值应按实际更新器容器名设置 |
| DOCKER_UPDATE_NO_HEALTH_GRACE_SECONDS | 3 | 目标无 Docker healthcheck 时连续 running 的观察秒数，1–60 |
| DOCKER_UPDATE_REQUEST_TIMEOUT_MS | 15000 | 除拉取外单次 Docker API 响应空闲超时，1000–300000 毫秒 |
| DOCKER_UPDATE_POLL_MS | 1500 | 等待健康状态的轮询间隔，10–60000 毫秒 |

示例（在 `docker-updater.environment` 中直接修改或添加）：

```yaml
    environment:
      TZ: "Asia/Shanghai"
      DOCKER_UPDATE_CHECK_INTERVAL_MINUTES: "60"  # 改为每小时一轮
      DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS: "240" # 慢 NAS 给新容器更多启动时间
```

### 如何关闭、固定版本或自建镜像

- **临时暂停**：`docker compose stop docker-updater`。下次 `docker compose up -d` 会再次启动它；不建议仅依赖 `DOCKER_UPDATE_DISABLED: "1"` 作长期隔离，它仍保留运行的 root/socket 特权容器。
- **彻底关闭**：删除或注释 Compose 中整个 `docker-updater` 服务，执行 `docker compose up -d --remove-orphans`。如果旧部署的运行中更新器没有被 Compose 关联清理，再执行 `docker rm -f hongguo-web-updater`（自定义名用实际名）并 `docker ps` 确认不存在。只执行 stop 或只移除 profile 都不会删除旧容器。
- **固定 `:0.33.0` / `@sha256:<digest>`**：镜像标签或摘要被固定后不会自动追最新；必须同时关闭更新器，否则它仍按默认 `DOCKER_UPDATE_IMAGE=:latest` 拉取并替换主容器。固定 digest 时更新器也拒绝 digest 作为更新目标，不要保留它。
- **源码构建、完整出厂包或自建镜像**：默认关闭自动跟随官方 `:latest`。完整出厂包生成的 profile 自动停用更新器定义；自行从源码构建则手动删除/注释 `docker-updater` 并清理遗留容器。若希望自建镜像也自动更新，可发布到公开带标签仓库并把 `DOCKER_UPDATE_IMAGE` 改成该引用，同时确保容器名和 socket bind 匹配；当前更新器不支持私有仓库认证。
- **完整包切换残留警告**：profile 只阻止这次 compose 启动更新器，不会停止/删除以前从默认 Compose 部署并仍在运行的旧更新器；`--remove-orphans` 也不会清理被 profile 隐藏的服务。切换前必须先移除旧更新器，见完整包章节。

### 停止信号与宽限期

- 在拉取后、更新前、创建临时容器前与创建后等检查点收到 SIGTERM/SIGINT 时，更新器会记录 `docker_updater_stop_before_switch` 并退出；检查点与异步 Docker 请求之间存在竞态，正在进行的只读检查或已创建的临时容器可能仍要收尾，主容器更新完成后在极短窗口内也可能已派生自升级 helper。Compose 的 `stop_grace_period: 4m` 是留给进程收敛的时间；宽限期**不包含完整拉取耗时**，真正进入停止旧容器的切换事务后依赖它完成切换或回滚。
- 更新器当前只匿名拉取公开镜像，不支持私有镜像认证；要跟随自建镜像，仓库和镜像都必须允许匿名拉取。拉取接口按无数据空闲超时控制，总耗时可以超过 180 秒，大镜像慢网络不要误判为卡死。


## 镜像、版本与完整出厂包

### 镜像与标签

官方镜像同时发布到 GHCR 和 Docker Hub：

| 镜像 | 说明 |
| --- | --- |
| `ghcr.io/kid941005/hongguo-web:latest` | 默认 Compose 使用，当前最高正式版本；主服务 `pull_policy: always` |
| `ghcr.io/kid941005/hongguo-web:<版本>` | 固定正式版本，如 `:0.33.0`；同名标签也在 Docker Hub `kid941005/hongguo-web` |
| `:edge` | main 分支构建的滚动预览，不等同于正式版；不要用于稳定出厂部署 |

- 正式版本由 `vX.Y.Z` tag 触发构建，`scripts/resolve-image-tags.sh` 只在发布版本为最高稳定版时推进 `latest`；重跑旧 tag 不会把 `latest` 回退。语义化版本以 GitHub Release 与标签为准，不凭本地源码版本号猜测镜像是否已推送。
- `docker compose pull && docker compose up -d` 主动升级主服务与更新器；`docker compose restart` 只重启现有容器，不换镜像。默认更新器会按 [Docker socket](#docker-socket-自动更新与重启) 的流程自动完成同一动作。**OTA 永远不会升级镜像本身。**
- 固定 `:版本` 或 `@sha256:<digest>` 前，先关闭并移除 `docker-updater`，否则它仍会拉取默认 `:latest` 并替换主容器。镜像 digest 是注册表内容摘要，发布日志与 `docker manifest inspect` 可核对多架构索引；离线无法确认线上是否已更新，以发布日志、镜像仓库结果和实际容器镜像为准。不要用 `--clobber` 覆盖已发布资产。

### 发布资产：完整出厂包、OTA 补丁与清单

每个正式 GitHub Release 同时上传并保持不可变：

| 资产 | 用途 |
| --- | --- |
| `hongguo-web-full-<版本>.tar.gz` | **完整出厂包**：该版本全部受版本控制的源码、配置、测试与文档，加 `release.json` 和 `compose.release.yaml`；不依赖旧版本或官方镜像即可本地构建同版本镜像 |
| `hongguo-web-patch-<版本>.tar.gz` | OTA 轻量补丁载荷，只用于运行层热更新，不是完整安装包 |
| `update-manifest.json` | OTA 补丁的内容/版本/签名清单，供应用校验；不是完整包的安装清单 |

完整包是可独立归档的版本快照：`release.json` 记录版本、仓库、提交 SHA、构建时间与文件；`compose.release.yaml` 把源码构建成 `hongguo-web:<版本>` 并注入 `APP_VERSION` / `UPDATE_REPO`。本地构建结果不保证与 CI 推送镜像逐字节相同，但代码、配置和运行时版本来自完整快照。完整包不是 OTA 输入，也不替代签名清单。

### 用完整出厂包部署

需要本机已有 Docker；构建阶段需要联网拉取固定基础镜像、Node 依赖与 Python wheels，运行阶段不需要旧版 hongguo-web。

```bash
# 从 GitHub Release 下载完整包，并校验发布页给出的 SHA-256
gh release download v0.33.0 --pattern 'hongguo-web-full-0.33.0.tar.gz'
sha256sum hongguo-web-full-0.33.0.tar.gz   # PowerShell: Get-FileHash -Algorithm SHA256
tar -xzf hongguo-web-full-0.33.0.tar.gz
cd hongguo-web-0.33.0

# 直接编辑基础 Compose：TOKEN 必须改；数据目录仍默认 ./hongguo-data
docker compose -f compose.yaml -f compose.release.yaml up -d --build
docker compose ps
```

- host 网络用 `-f compose.host.yaml -f compose.release.yaml`；需要核显时再追加 `-f compose.gpu.yaml`。整套命令必须同时带基础文件和 `compose.release.yaml`，只运行后者缺少网络与数据卷配置。
- **从官方镜像部署切换前必须清理旧更新器。** `compose.release.yaml` 用 profile 让本次 Compose 不启动 `docker-updater`，但这**只阻止这次 compose 启动更新器**，不会停止以前留下、仍在运行的更新器；`--remove-orphans` 也不会删除被 profile 隐藏的服务。先执行 `docker rm -f hongguo-web-updater`（若自定义了 `DOCKER_UPDATER_CONTAINER` 用实际名；容器可能在已有部署的 compose 项目名下，先 `docker ps -a` 查清），再启动本地构建，并运行 `docker ps` **确认只有本地构建的主应用，没有旧的 hongguo-web-updater**。旧更新器若仍在，会继续跟随 GHCR `latest` 覆盖本地镜像。
- 完整包部署默认不自动跟随官方镜像；要修改源码后重建，重复最后一条 `up -d --build`。基础 `compose.yaml` 的更新器定义仍保留，但被 release override 的 profile 关闭；不要手动启用跳过更新的 profile。
- 不承诺离线重建：基础镜像、依赖与 apt 包在首次构建时要能获取。完整包不代替签名 OTA 清单。

### 从源码自行构建（开发）

需要 Node.js ≥ 22.13、pnpm 9.15.9，或直接用 Docker：

```bash
git clone https://github.com/kid941005/hongguo-web.git
cd hongguo-web
# 编辑 compose.yaml 的 TOKEN 并移除/注释 docker-updater，避免本地镜像被官方 latest 替换
docker compose up -d --build
# 或本机安装依赖后直接运行（需自行提供 ffmpeg/python 等完整运行条件）
cd server && pnpm install --prod --frozen-lockfile && cd .. && APP_VERSION=dev node server/start.mjs
```

根目录没有 `package.json`；后端依赖、Node 引擎与锁文件在 [server/package.json](server/package.json)。自建镜像要自动跟随，须推送到可匿名拉取的带标签镜像仓库，并把 `docker-updater.environment` 的 `DOCKER_UPDATE_IMAGE` 与 `DOCKER_UPDATE_CONTAINER` 改成自己的值。


## 配置手册

配置直接写在 Compose 的 `environment` 中，不使用 `.env`、`env_file` 或 shell 变量插值。修改后 `docker compose up -d` 重建对应服务。下表除特别标注外为**代码默认值**；`compose.yaml` / `compose.host.yaml` 额外预置 `TZ=Asia/Shanghai`、`MAX_STREAMS=8`、`TRANSCODE_MAX_CONCURRENT=4`、`TRANSCODE_THREADS=1`、`TRANSCODE_ENCODER=x264`，不要与代码默认混淆。完整变量以源码为准，这里列出部署和排障最常用的部分。

### 基础与访问

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| TOKEN | 空（官方 Compose 要求改掉 `CHANGE_ME_ACCESS_TOKEN`） | 访问口令；保持占位符会以 `token_placeholder_rejected` 退出。显式空串仅进入受限只读白名单，不可写、不可管理 |
| PORT | 8787 | 容器内监听端口；改端口同时改 Compose 端口映射 |
| HOST | 0.0.0.0（镜像 ENV） | 监听地址；Compose 默认 ports 只绑定宿主机回环 `127.0.0.1:8787`，host 模式预置 `127.0.0.1` |
| DATA_DIR | /app/data（镜像 ENV） | 必须可写并持久化：数据库、账号密钥、源、下载、缓存、OTA 运行层都在此根下 |
| SOURCES_DIR | /app/sources/builtin | 内置源目录；启用 OTA 运行层且未显式自定义时改读运行层内置源 |
| TRUST_PROXY | 空 | 仅 `1/true/yes` 开启；还必须同时设置 `TRUSTED_PROXIES` 才采信 `X-Forwarded-For` |
| TRUSTED_PROXIES | 空 | 逗号分隔 IP/CIDR，仅供可信反向代理 |
| RATE_BUCKETS_MAX | 10000 | 按 IP 的认证/敏感操作限流桶上限 |
| WEB_CONCURRENCY | 1 | >1 启用 cluster：1 个后端 + 只读边缘 worker；高级用法，修改前先阅读架构说明 |
| HG_ACCOUNT_KEY | 空 | 可选红果官方账号同步主密钥（64 hex 或带一个 `=` 的 43/44 位 base64）；不设会生成 `DATA_DIR/account.key`（0600），备份数据目录即备份它 |
| PASSWORD_HASH_CONCURRENCY | 2 | 账户密码哈希并发数，1–8；另有 `PASSWORD_HASH_QUEUE_MAX=64`（1–1024） |

### 缓存、播放与转码

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| EPISODE_CACHE | 1 | 内置红果解密分片落盘缓存与预热；`0` 关闭。容量、TTL、目录等见 `EPISODE_CACHE_*`，其中 `EPISODE_CACHE_TTL_HOURS=24`、`MAX_BYTES=2147483648` |
| CATALOG_CACHE_DIR | `DATA_DIR/catalog-cache` | 目录公共读磁盘缓存，`0` 关闭；条目/字节预算由 `CATALOG_CACHE_MAX_*` 控制 |
| MAX_STREAMS | 6 | 内置红果解密流并发；Compose 预置 8 |
| MEDIA_IDLE_TIMEOUT_MS | 20000 | 媒体上游读取空闲超时，50–600000；下游背压不算上游停滞 |
| ALLOW_PRIVATE_MEDIA | 空 | 默认禁止媒体代理访问内网/回环；需与 `MEDIA_PRIVATE_ALLOWLIST`（精确主机逗号列表）同时配置，每跳重定向重新校验 |
| ALLOW_PRIVATE_FETCH | 空 | 允许源导入/JS 的 `fetch` 访问内网；默认禁止，非必要勿开 |
| HONGGUO_DEVICE_ID / HONGGUO_INSTALL_ID | 空 | 可选；固定红果播放通道匿名设备号（10–20 位数字）与安装 ID |
| HONGGUO_CURRENT_APP | 1 | 官方当前签名取址链：`first` 单集优先，`0` 关闭 video_tab/单集；默认先 currentApp 再继续旧链降级 |
| HONGGUO_HEVC_TRANSCODE | 1 | `0` 关闭“客户端不支持 HEVC 时”的 1080P 服务端转码；支持 HEVC 的客户端始终可原片直连 |
| HONGGUO_MODEL_CACHE_MAX | 512 | 官方播放模型缓存条数，最小 16 |
| HONGGUO_SDK_PLAYBACK | 1 | 官方 SDK v5 取址开关；另有 `HONGGUO_SDK_TIMEOUT_MS=45000`、`HONGGUO_SDK_CONCURRENCY=2`、`HONGGUO_SDK_QUEUE_MAX=8`、`HONGGUO_PRELOAD=1`（仅 0 禁用）、`HONGGUO_SDK_DEBUG`（默认未设置） |
| HONGGUO_OFFICIAL_UNSIGNED | 空 | 仅 `1` 走旧无签名取址；仅上游关闭签名校验时使用，默认不用 |
| HONGGUO_PYTHON / SDK_CACHE_DIR | python3 / `DATA_DIR/sdk-cache` | SDK 子进程解释器与素材/设备身份缓存目录 |
| TRANSCODE_ENCODER | x264 | 可取 `x264/qsv/vaapi/nvenc/auto`；GPU 需设备与组配置，不可用回退 x264 |
| TRANSCODE_MAX_INPUT_BYTES | 67108864 | 单集转码输入上限 64 MiB（1 MiB–1 GiB），不是旧文档的 96 MB；大集数需求按实际输入调 |
| TRANSCODE_MAX_CONCURRENT / QUEUE_WAIT_MS | 2 / 8000 | 并发转码任务数、排队毫秒；Compose 预置并发 4 |
| TRANSCODE_THREADS / PRESET | 0 / superfast | x264 编码线程（0 自动）与预设；Compose 预置线程 1 |
| TRANSCODE_MAXRATE / BUFSIZE | 6000k / 12000k | 码率上限与缓冲；另有 `VAAPI_BITRATE=5000k`、`VAAPI_DEVICE=/dev/dri/renderD128`、`NVENC_PRESET=p4`、`NVENC_CQ=23` |
| TRANSCODE_READ_TIMEOUT_MS / JOB_TIMEOUT_MS | 60000 / 600000 | 上游读停滞超时与单任务硬超时（至少 60000） |
| HLS_TC_TTL_MS / IDLE_MS / FIRST_SEGMENT_WAIT_MS | 1800000 / 300000 / 25000 | 按需转码任务保留/空闲回收/首片等待；另有清理间隔等 `HLS_TC_*` 变量 |
| HLS_TC_CACHE_DIR / TTL_MS / MAX_BYTES | `DATA_DIR/hls-cache` / 86400000 / 2147483648 | 已完成转码的跨重启缓存；容量 0 关闭，TTL 60 秒–30 天 |
| FFMPEG_PATH / FFPROBE_PATH | ffmpeg / 同目录 ffprobe | 合并、转码、JS 源下载依赖；官方镜像自带 ffmpeg |

高级排障还存在 `TRANSCODE_STAGE_ROOT`、`HLS_TC_ROOT`、`SOURCE_FETCH_*` 等内部/配额变量，源码为权威。不要随意把临时目录改到数据卷之外，否则重启可能残留或空间不可控。


### 下载与保存位置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| DOWNLOAD_DIR | downloads | 默认下载位置：`DATA_DIR` 内相对目录（如 `downloads`），或挂载进容器的绝对目录（如 `/mnt/downloads`）。绝对 `DOWNLOAD_DIR` 会被隐式加入允许根；重挂后的新容器需保证该路径存在且仍被配置允许 |
| DOWNLOAD_ROOTS | 空 | 额外允许写入的容器挂载根，逗号/分号/换行分隔的绝对路径列表，如 `/mnt/downloads,/mnt/nas2/短剧`；每个根须已存在、为普通目录且非符号链接，与 `DATA_DIR`/状态目录/旧媒体库不重叠。只允许写入根内子目录；不设则只有 `DATA_DIR`（及绝对 `DOWNLOAD_DIR`）可写 |
| DOWNLOAD_CONCURRENCY | 1 | 同时运行的后台下载任务数；与单文件分块线程是两件事 |
| DOWNLOAD_THREADS | 4 | 内置红果单任务分块线程数，1–8；可在任务面板为每个任务指定；外部 JS 源由 ffmpeg 取流，仍是单 ffmpeg 进程 |
| DOWNLOAD_MAX_EPISODES | 2000 | 单个下载任务累计集数上限（不是全剧总集数）；默认给千集以上长剧留余量，超长剧可显式调大 |
| DOWNLOAD_MERGE_COMPAT | 1 | 分集编码/分辨率/像素格式/帧率/音频参数不一致时，先用 libx264+AAC 归一化再合并；设 0 则不一致时跳过合并并保留分集 |
| DOWNLOAD_NFO | 1 | 合并后自动生成 NFO 与本地封面；`0` 只关闭它们的自动生成，仍按“保留覆盖最完整的规范合集、仅折叠已覆盖分集”的规则整理，不删除未被覆盖的分集 |
| DOWNLOAD_FOLDER_SUFFIX | 空 | 默认同剧共用一个目录、后续任务复用，同名不同剧才加 -2；设 1/true/yes/on/id/random 回到每任务随机后缀独立目录的旧命名，不推荐 |
| DOWNLOAD_FFMPEG_TIMEOUT_MS / MERGE_TIMEOUT_MS | 1800000 / 3600000 | ffmpeg 单次超时与合集合并超时 |
| DOWNLOAD_MAX_EPISODE_MB / MAX_MERGE_MB | 4096 / 0 | 单集/合集大小上限（MB）；0 表示不额外限制合集 |
| DOWNLOAD_MIN_FREE_MB | 512 | 磁盘保留空间下限；低于阈值时拒绝继续写入，给系统留余量 |
| DOWNLOAD_BASE_URL | `http://127.0.0.1:<PORT>` | 下载任务回调自身 NFO/访问所用的内部基址，通常不用改；反代域名在外部已配置的路径访问 |

下载与信息文件细节见 [docs/下载媒体库NFO.md](docs/下载媒体库NFO.md)。任务是**实例全局**的，不按本站登录用户隔离；多人共用实例时必须把 `TOKEN` 当作管理员凭据，并理解任何持口令者可查看/下载/删除这些任务与文件。

### 源运行与探针告警

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| SOURCE_AUTO_UPDATE | 1 | 关闭整个源后台更新调度器；手动检查仍可用。单个源还须显式开启自动更新且为可信 HTTPS |
| SOURCE_UPDATE_INTERVAL_HOURS | 6 | 后台检查间隔；另有 `SOURCE_UPDATE_START_DELAY_SECONDS=15` 首次延迟 |
| SOURCE_WORKER_MAX_OLD_MB / MAX_YOUNG_MB / STACK_MB | 64 / 16 / 4 | 源子进程 V8 内存与栈上限（各有下限）；不是越大越安全 |
| SOURCE_WORKER_HEARTBEAT_MS / STALL_TIMEOUT_MS | 1000 / 10000 | 心跳间隔与无心跳回收阈值，后者不低于前者 3 倍 |
| SOURCE_TIMER_CALLBACK_TIMEOUT_MS | 5000 | 源内定时器回调执行上限，50–60000 |
| PLAYBACK_MONITOR / INTERVAL_MINUTES / ALERT_THRESHOLD | 1 / 10 / 3 | 内置播放通道探针、间隔、连续失败翻转阈值 |
| ALERT_WEBHOOK_URL | 空 | 状态翻转时 POST JSON；留空只写日志。不要把含秘密的内部地址随意发送到不可信 Webhook |

### 轻量热更新 OTA

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| UPDATE_REPO | 镜像 ENV 注入仓库 | GitHub `owner/repo`，官方镜像已带入；自建时由完整包构建参数注入 |
| UPDATE_MANIFEST_URL / UPDATE_MIRROR_URL | 空 | 自定义清单/备用线路；默认从发布仓库获取 |
| UPDATE_PUBLIC_MIRRORS | 0 | 是否使用仓库列出的公共加速线路 |
| UPDATE_GITHUB_TOKEN | 空 | 可选 GitHub 读令牌，用于更高 API 配额；不要写进公开 Compose |
| UPDATE_ALLOW_UNSIGNED | 0 | 默认拒绝未签名清单；仅完全可控的离线开发测试才考虑改，不要在生产关闭签名验证 |
| UPDATE_AUTO | 1 | 自动检查的总开关；是否能自动应用仍取决于设置页策略/闲时窗口。默认策略是 `notify`，只通知不擅自替换 |
| UPDATE_CHECK_INTERVAL_MINUTES | 360 | 检查间隔，15–1440 分钟 |
| UPDATE_HEALTHY_DELAY_SECONDS | 20 | 补丁生效后需持续通过健康探测的观察秒数，3–300；完整通过前再次重启会回滚 |
| UPDATE_RESTART | 1 | 安全闸门通过后由重启策略拉起新代码/完成回滚；`0` 则只提示手动处理 |
| UPDATE_RUNTIME_DIR / UPDATE_FACTORY_DIR | `DATA_DIR/runtime` / 镜像 `/app/.factory` | 运行层与只读出厂基线目录；普通部署不要修改，也不要把运行层当镜像备份 |
| UPDATE_FACTORY_DIR（代码兜底） | `DATA_DIR/updates/factory` | 仅镜像 ENV 未设置时的兜底；容器镜像正式值仍是只读 `/app/.factory` |

下载任务数、转码与下载目录等还受运行时状态/磁盘余量约束；接收到 Ctrl+C/SIGTERM 会尽量取消上游读取并保留可恢复元数据。更新器的 12 个 `DOCKER_UPDATE_* / DOCKER_UPDATER_CONTAINER / DOCKER_SOCKET` 配置见上文专节，只有独立更新器读取。

## 使用指南

### 浏览、搜索与推荐

- 打开首页是公开目录浏览，左侧/顶部选择数据源；支持内置红果及导入的第三方源。`__all`（或全源聚合）用于多源搜索，慢源失败会以局部错误呈现，不应把聚合当作所有源都有结果。
- “推荐”有榜单与受众偏好；“猜你喜欢”未登录时用本地历史种子，登录后由 `POST /api/for-you` 使用服务端历史。受众分类是标题/简介/标签的本地估算，仅供筛选，不是平台官方画像。
- 深链：`/?rec=1` 推荐、`/?foryou=1` 猜你喜欢、`/?source=<id>` 选源、`?q=` 搜索、`?id=` 详情、追加 `&ep=0` 从第一集（索引 0）播放、`?manage=1` 源管理、`?hist=1` 历史、`?debug` 调试入口、`?quality=compat` 记录手选兼容档位。带口令的公开页面首次访问会先出口令门。

### 播放器与快捷键

- 清晰度、倍速（0.5/0.75/1/1.25/1.5/2×）、选集、上一集/下一集、自动连播、定时关闭、全屏；进度续播。定时支持播完本剧和多档分钟数，默认 30 分钟。
- 内置红果播放失败时，自动动作限于同一响应的直连/代理切换、档位回退与可解码兼容档；**不会无提示自动换到别的源或另一部剧**。用户点“换源/替代源”才查找同剧替代或选择另一源。
- 快捷键（焦点不在输入框/交互控件且播放器打开）：空格或 K 播放/暂停，←/→ 前后 5 秒（界面按钮为 ±10 秒），↑/↓ 音量 ±10%，M 静音，F 全屏，`,` / `.` 调整倍速，B 上一集，N 下一集，Esc 逐级关闭菜单/全屏/播放器。
- HEVC 1080P 在支持硬件/软件解码的浏览器可原片直连；无头或旧浏览器可能只有声音无画面，此时可切 360P 兼容线路或等服务器按需转成 H.264。界面提示“当前设备解不了这一档画面（常见于 HEVC 有声音无画面），请切到 360P 兼容线路或换源。”不等于上游没有链接，也不保证无头 Chrome 能直接显示 HEVC。

### 可选客户端超分（Anime4K WebGPU）

- 播放器右上角「✦ 超分」提供本机实时放大：WebGPU 可用且页面为 HTTPS 或 localhost 时显示；默认关闭 / `ModeA` / `2×`，可选六种算法与 `1.5×/2×/3×/4×`。偏好只存本浏览器，不需要环境变量或服务端配置。
- **只做空间超分，不插帧、不改变帧率，也不改变服务端码率、下载内容或 NFO。** MoonTVPlus 本身没有插帧实现；本项目未复制其 CC BY-NC-SA 代码，而是集成 npm `anime4k-webgpu@1.0.0`（MIT）并编写独立适配层，许可见 [第三方声明](THIRD-PARTY-NOTICES.md) 与 [客户端超分说明](docs/客户端超分.md)。
- 大库约 3.4 MB，仅用户开启时按需加载；各模式/倍数切换会重建并释放旧 GPU 会话；关闭开关、关闭播放器或播放器隐藏时释放资源并恢复原始 video。无 WebGPU、组件加载失败、设备丢失或分辨率超限时停止本次超分并回落到原播放，保留用户显式偏好供重试，不阻塞观看。
- 超分消耗**客户端** GPU、显存与电量，真人内容收益有限；建议从默认轻量档试用。只支持 WebGPU 的浏览器/设备，不代表在无头软件渲染下验证过的画质或速度等同真实 GPU；详见 [客户端超分说明](docs/客户端超分.md)。

### 下载到任意已挂载目录

下载位置不再限定在 `/app/data`。应用只在**管理员明确允许的容器内目录**写入；不会接受宿主机路径或未挂载目录，仍需 Docker 卷映射把容器目录映射到宿主机。以下示例直接写在 Compose 中（不使用 `.env` 或变量插值）：

```yaml
services:
  hongguo-web:
    volumes:
      - ./hongguo-data:/app/data
      - /mnt/nas/downloads:/mnt/downloads   # 左边是宿主机/NAS 路径，右边是容器内挂载点
    environment:
      DOWNLOAD_ROOTS: "/mnt/downloads"       # 只允许写这个根及其子目录
      # 或只改默认位置：DOWNLOAD_DIR: "/mnt/downloads"（绝对路径本身也会成为允许根）
```

1. 把宿主机目录挂到容器内任意绝对挂载点（无需 `/app/data` 前缀），重启容器使挂载生效。挂载路径必须是已存在的普通目录，不能是文件、失效挂载、符号链接、文件系统根，也不能与 `DATA_DIR`、`DATA_DIR/downloads` 状态区或旧 `DATA_DIR/media-library` 重叠。
2. 在 `DOWNLOAD_ROOTS` 中列出允许写入的挂载根（逗号、分号或换行分隔），或在 `DOWNLOAD_DIR` 直接填一个绝对路径。两者都是管理员配置，不提供任写整个容器的开关；`DOWNLOAD_ROOTS` 不会自动创建或重新挂载宿主机目录，配置时刻已不存在的根会被忽略并记录日志。
3. 在「下载任务 → 保存目录」或单次下载弹窗的「保存位置」填 `/mnt/downloads` 或其下子目录，例如 `/mnt/downloads/短剧/红果`。缺失的子目录会在已允许的根或 `DATA_DIR` 内创建；也可继续填相对路径（相对 `DATA_DIR`），默认仍是 `downloads`。通过服务 API 设置/新建任务时 `subdir` 同样接受这两种形式。
4. 路径会被规范化并解析真实路径：`..`、UNC、控制字符和符号链接逃逸被拒绝；外部根与任务目录都必须落在允许根的规范化真实路径内，且不与数据/状态/旧媒体库重叠。下载根与任务目录由受管标记保护，卸载、改为不允许或换成同名软链接后不会把旧任务当作可删除目录，也不会继续向旧路径写入。
5. 卸载卷或从 `DOWNLOAD_ROOTS` 移除后，已保存的全局下载位置若已不可用会回退默认并记录 `downloads_saved_dir_rejected`；对不可用位置的新任务会明确报错，不会悄悄改到别处。应用不会自动迁移或删除外部卷中的文件；重新挂回并恢复允许后，需重启应用，已有的受管任务会在重新校验根与任务标记后恢复识别（运行中不轮询挂载变化；任务记录仍存于 `DATA_DIR`，因此不要把数据卷和外部下载卷当作同一份备份）。

### 下载、合集、NFO 与本地封面

- 详情页可下载当前剧或选若干集，选集行也有单集 ⬇。在下载面板指定**保存位置**：可填 `DATA_DIR` 下的相对子目录（如 `downloads/我的短剧`），或按上一节先挂载并经 `DOWNLOAD_ROOTS`/绝对 `DOWNLOAD_DIR` 允许的容器绝对路径（如 `/mnt/downloads/我的短剧`）。未配置的绝对路径、盘符/UNC、`..`、控制字符与符号链接逃逸会被拒绝；NFO、封面和媒体文件写在该任务的下载目录内，不要求位于 `/app/data`。
- **多线程**：内置红果按 `DOWNLOAD_THREADS`（默认 4，可每任务 1–8）做有界分块并行下载与顺序落位，失败中止并给出明确错误，不是把“同时下几个任务”叫文件多线程。外部 JS 源走 ffmpeg，单任务只有一个 ffmpeg 进程，不能选 1–8 分块；ffmpeg 自身可用的线程由它决定，本项不承诺第三方源分块并行。
- 同剧同目录有有效合集时，**优先保留分集覆盖最完整的规范合集**（合并成功且校验通过）；只折叠清理已被规范合集实际覆盖的原始分集。未被它覆盖的分集、以及互不包含且各自完整的独立部分合集仍保留，避免丢集；完全没有有效合集时只保留分集。规范布局不生成硬链接镜像，也不再另建一套并行的单集目录；任务只对应一个目录。`DOWNLOAD_NFO=0` 仍保持该整理规则，只关闭自动 NFO/封面。旧版已遗留的重复/镜像只在能证明由下载器受管且同剧时才清理，不删除用户自己放进来的文件。
- 存在规范合集时，长篇合集 NFO 是**影片级电影 NFO**（`movie.nfo`）：标题、剧情/简介为该短剧介绍，不是某一集的简介；元数据取上游真实值（标题、简介、标签、状态、年份/评分等有则写），封面优先下载并保存为本地文件，供 Emby/Jellyfin/飞牛等识别；取不到封面/字段时省略或不写该字段，并记录原因，绝不为缺失值编造元数据、联网刮削演员或评分。若同目录还有未覆盖的原始分集，会同时为它们写 `tvshow.nfo` 与每集同名 `.nfo`，因此同一目录可能同时存在 `movie.nfo` 与剧集侧车；完全无可播放合集、只保留分集时仅用剧集布局（`tvshow.nfo` + 每集同名 `.nfo` 与可选本地封面）。失败/取消的部分合集不会替换已可用合集，重试合并继续使用同一任务目录。
- NFO 是给媒体服务器扫描的；本应用不主动通知 Emby/Jellyfin/飞牛。至少留 512MB 余量，下载与合并需要额外临时空间；ffmpeg 合并时长受 `DOWNLOAD_MERGE_TIMEOUT_MS`、超时/取消可能保留原分集，具体见下载媒体库文档。下载任务是全局的，删除任务前确认没有别的用户正在用。

### 本站账号、个人数据与红果同步

- 右上菜单注册/登录本站账号；用户密码与站点 `TOKEN` 是两层不同凭据。个人收藏、追更、新季订阅、观看历史与偏好保存在实例 SQLite，可在不同设备登录同一本站账号同步；未登录历史在浏览器 localStorage，登录后与服务端合并。
- “红果账号同步”通过手机红果 App 扫码连接**本人**红果账号，双向同步历史/收藏，范围仅内置红果源；凭据在服务端加密保存。不提供邮箱找回、短信推送、管理员角色或第三方源账号同步；真实手机扫码流程依赖上游，自建升级前保留 `DATA_DIR/account.key` 与其数据库，不要发给他人。
- “系统设置”里可改外观、OTA 策略/窗口/检查间隔、线路，查看补丁/出厂版本，手动检查或离线更新、回滚上一补丁、恢复出厂。主题支持浅/深/跟随；退出登录不删除浏览器中已保留的个人本地偏好。


## 数据源扩展

内置源是镜像的一部分，可选用第三方源是数据卷中的插件。网页右上菜单“源”可切换当前源、打开源管理、导入、查看日志与健康状态、设置自动更新和删除；源管理可切换使用哪个源，没有单独的系统服务启停开关；安装/更新先复制到临时位置并仅在自检成功且原子换入后生效，失败保留上一可用版本。删除用户源前请确认版本/配置，内置源受保护，用户目录同 id 的文件不能覆盖它们。

### 内置源与可用性

- 内置红果是主源，不依赖用户导入。另有 [牛牛短剧](sources/builtin/niuniu.js)、[七猫短剧](sources/builtin/qimao.js)、[西饭短剧](sources/builtin/xifan.js)、[星芽短剧](sources/builtin/xingya.js) 四个内置 JS 适配。它们是第三方上游接口适配，可能因上游改版/风控失效，不代表本项目保证长期可用；某源失败时通过其他源或换源继续，不应靠无限重试当作正常。
- **黄果不是内置源。** 仓库没有内置黄果文件；社区黄果包属于 HGhubX 兼容范围，格式与运行时有专门实现和离线回归，但该社区包的完整在线功能（包括账号同步、登录）未通过本项目端到端保证。若导入后失败，先看源健康/日志，区分“兼容层拒绝此包”与“上游不可达/无数据”，不要把能识别格式等同于该包业务一定可用。
- 星芽使用运行期生成的匿名设备标识；旧设备被上游禁用或鉴权失败时自动轮换并重登重试一次（修复旧固定设备号导致的 FromValidate/账号禁用）。这不会绕过登录限制，频繁失败仍应停用/更新源。

### 糖葫芦（THLRedGuo / CatPaw）单文件 JS

[server/sources/runtime.mjs](server/sources/runtime.mjs) 与 [server/sources/worker.mjs](server/sources/worker.mjs) 是契约权威。一个源是 ≤2 MB 的文本文件，定义全局 `spider = { ... }`；`id` 仅字母数字点下划线连字符（最长 64），`name`，`version` 必须 `x.y.z`。入口是 `init`（可选）、`home(filter)`、`category(tid, page, filter, extend)`、`detail(id)`、`search(wd, quick, page)`、`play(flag, id, flags)`；其它可选方法如榜单/弹幕不会由本宿主全部调用，只有上述核心能力接入。

- `home` 返回 `{class:[{type_id,type_name}], list:[...], page, pagecount?, hasMore?}`；分类/搜索返回列表与分页；`detail` 返回影片对象/`{list}`/数组；`play` 返回可直接播放的 m3u8/mp4 直链，或 `{url, header|headers}`。对象命名兼容 `vod_id/vod_name/vod_pic/vod_remarks/vod_content` 等常见字段。
- 内置运行在受限子进程 + `vm`，无 Node `require`/`fs`/`process`，不能直接联网，只能调用宿主提供的异步 `fetch(url, options)`（请求由父进程做 SSRF/大小/超时/并发限制）和受限 `html.parse` 选择器（tag、.class、#id、后代等基础子集，不是完整 DOM/浏览器）；另有 `console` 与标准 JavaScript 异步能力。无 WebView 嗅探、`setTimeout`/DOM/文件系统，`parse:1` 不代表可借浏览器解析。
- `play` 只能给网页可播放格式；flv/加密未解流/需要登录页面的链接不能直接播。`flag` 在当前宿主通常为字符串 `"flag"`，`id` 可为带线路/集标识的字符串；`vod_play_url` 支持 `$$$` 线路、`#` 集、`$` 名称与 ID 分隔（按宿主解析结果为准，别依赖宿主未承诺的私有字段）。
- 导入后自检**只调用 `home`**，成功不等于详情和播放已验证；上线前请在 UI 实测首页→分类→搜索→详情→播放。自动更新需在源设置中显式开启，仅 HTTPS、最终地址与配置同源；要求 id/类型不变且版本严格递增，同版本内容变化不覆盖。不支持的远端源仍可手动下载核对后导入，但不要绕过 TLS 信任或导入来源不明脚本。示例与完整字段可参照内置四源源码。

### HGhubX v1 单源 JSON

包是单个完整 JSON：`{schemaVersion:1, manifest:{...}, code:"...", updateUrls?:[...]}`；不是把 HGhubX 的 TS/目录直接当源，也不适用本仓库原有的 `spider` 契约。网页“源管理 → 新增”粘贴整个包或填返回 JSON 的 HTTPS 地址，导入时校验后保存为 `DATA_DIR/sources/<manifest.id>.json`。注意事项：

- ≤2 MB；`schemaVersion` 必须是数字 `1`；`manifest.id`、非空 `name`、`x.y.z`（可带后缀）的 `version`、`apiVersion:1`、`runtime:{kind:"quickjs",entry:"inline"}` 与至少一个 HTTPS `network.origins`/`publishOrigins`。**不验证作者签名**，只能导入你信任的包；列表是社区插件不是安全审计。
- 在专用 worker 线程中运行内联 `code`；支持插件 `init` 及 `home/category/search/detail/playback` 到本应用目录/播放的统一映射，播放返回中的剧集与 headers 会被读取。支持 `host.fetch/fetchAsync/browserFetch`（仅白名单 HTTPS GET，不是浏览器）、`host.htmlQuery`、`host.storage`（来源隔离的持久 KV）、`host.crypto`（哈希/HMAC/AES/PBKDF2/HKDF/ECDH P-256 等），以及 `host.info` 等兼容 API。
- Cookie Jar 仅是 `host-only`、按精确 origin 隔离的**内存**容器，不读取浏览器 Cookie、不持久化、不发送到 `publishOrigins`，重定向离开初始 origin 即退出 Cookie 管线。`host.auth.token` 固定 `null`：不支持 HGhubX 账号登录/凭据注入，也不支持浏览器渲染、发帖/话题/作者等扩展目录、`decrypt`/`playlist`/多清晰度协商。能映射的是核心目录与直接播放。
- 自动更新与 JS 源同样走显式 HTTPS、同 id/同类型、严格版本递增和 `home` 自检；仓库在线核对过的真实社区包有限（如已完成格式适配的 ffzyapi）；duanju、haijiao、社区黄果等不能根据离线 mock 就宣称已在线验证。完整字段、兼容矩阵、错误与宿主 API 见 **[docs/HGhubX源格式.md](docs/HGhubX源格式.md)**。

## HTTP API

所有 `/api/*` 返回 JSON（媒体范围/流除外），错误主体通常为 `{error, code}`，路由按方法返回 403/404/405。提供 API 是为了自建前端/自动化，不是公开免鉴权接口。

| 分组 | 主要路径 | 权限/用途 |
| --- | --- | --- |
| 健康/运维 | `GET /health`；`GET /api/metrics`、`GET /api/alerts`；`POST /api/alerts/check`、`/api/cache/clear`、`/api/prewarm` | `/health` 始终公开；其余运维接口需站点 `TOKEN`，无口令只读模式拒绝 |
| 本站账号 | `POST /api/auth/{register,login,logout}`；`GET/DELETE /api/auth/me` | 站点口令（若启用）+ 用户会话 `X-Auth-Token`；删除账号需当前密码 |
| 个人数据 | `GET/PUT/DELETE /api/me/history` 与 `DELETE /api/me/history/:source/:id`；`GET/POST /api/me/favorites`、`follows`、`subscriptions`，取消单条用 `DELETE /api/me/{favorites,follows,subscriptions}/:source/:id`；`GET /api/me/follows/updates`、`subscriptions/updates`，`POST /api/me/subscriptions/read` 标记新季已读；`GET/PUT /api/me/prefs` | 用户会话；数据按账号隔离 |
| 红果同步 | `GET /api/me/hongguo`；`POST /api/me/hongguo/qr`；`GET /api/me/hongguo/qr/:attemptId`；`POST .../cancel`、`.../sync`；`DELETE /api/me/hongguo` | 用户会话；匿名二维码轮询/取消/断开均需登录 |
| 发现 | `GET /api/home`、`/api/recommend`、`/api/category`、`/api/search`、`/api/detail`；`POST /api/for-you` | 设 TOKEN 后均需口令；无 TOKEN 只读模式不含 POST for-you 与个人写操作 |
| 播放/媒体 | `GET /api/play`、`/api/play/fallback`、`/api/media`、`/api/hls`、`/api/stream/:epId`、`/api/tc/:epId/:quality/...` | 读接口也可用查询口令；Range/HLS/转码读取媒体。`ALLOW_PRIVATE_MEDIA` 与 allowlist 控制 SSRF 面 |
| 源管理 | `GET /api/sources`；`POST /api/sources/{import,active,check-updates}`；`POST /api/sources/:id/{check-update,auto-update}`；`GET /api/sources/:id/{log,health}`（健康支持 `deep=1`）；`DELETE /api/sources/:id` | 写操作需 TOKEN；无 TOKEN 只读模式仅允许列源。内置源受保护 |
| 下载 | `GET/POST /api/downloads`；`GET/POST /api/downloads/settings`；`/api/downloads/:id`、`.../{cancel,retry,nfo}`；`DELETE /api/downloads/:id`；`GET/HEAD .../file`、`.../episodes/:index` | 需 TOKEN；任务与文件访问是全实例共享，不按登录用户隔离；POST 新任务可传 `threads` 与 `subdir` |
| OTA | `GET /api/update`；`POST /api/update/{check,apply,upload,settings,rollback,factory-reset}` | 需 TOKEN；`upload` 是 multipart（`manifest` + `archive`），其它写请求为 JSON |

**鉴权方式与边界**

- 设置 `TOKEN` 后：`/health` 与公开静态资源（css/js/png/webmanifest 等非 `/api/`）免口令；其他页面首访先显示原生口令门。API 请求用 `Authorization: Bearer <TOKEN>`；读/媒体 GET/HEAD 也可带查询参数 `?at=` 或 `?token=`，但查询口令可能进入浏览记录/访问日志，生产优先用请求头。
- **设置 `TOKEN` 后，需要站点口令的请求必须携带 `Authorization` 头，查询口令只用于读/媒体、不能用于写；`/api/*` 不认 Cookie；口令门同样覆盖 `/api/auth/register`、`/api/auth/login` 等账号入口。** 没有口令调用这些入口会失败（设置 TOKEN 时 401；未设置 TOKEN 时受只读白名单限制为 403），它们只是在站点口令之外不需要已有用户会话，并不是匿名免口令入口。浏览器 `hg_access` Cookie 只用于页面文档。CSRF：非 GET/HEAD/OPTIONS 的 `/api` 必须 `Content-Type: application/json`（唯一例外是上传 OTA 的 multipart）；有 `Origin` 时须同 Host，`Sec-Fetch-Site: cross-site` 被拒。脚本/自动化需显式带正确头。
- `TOKEN` 显式设为空串只进入无状态只读白名单（仅部分 GET/HEAD 浏览、播放与列出源），不开启个人数据/写/下载/运维。回环访问、内网 IP 或伪造 `X-Forwarded-For` **不能**使它变成管理员；只有 `TRUST_PROXY` 开启且对端属于 `TRUSTED_PROXIES` 时才解析 XFF。错误口令按 IP 限流；对外发布请同时用 HTTPS 反代/防火墙，不把 8787 明文裸露到公网。
- 命令示例：`curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8787/api/sources"`。`TOKEN` 是浏览器/API 管理口令，账户密码是站内用户口令，两者不要复用；日志、截图与公开 Issue 中先脱敏。


## 架构、安全与已知限制

### 组件与数据流

- **单实例 Node.js 后端 + 原生前端**：要求 Node ≥ 22.13（SQLite/ESM 等运行条件），入口 [server/start.mjs](server/start.mjs)，依赖在 [server/package.json](server/package.json)；前端位于 `web/`（原生 JS、HLS 播放与 hls.js；可选客户端超分的独立适配在 `web/enhance.js`，MIT 算法库原样放在 `web/vendor/anime4k-webgpu/`），由同一 HTTP 服务托管。`WEB_CONCURRENCY>1` 时启用 cluster 只读边缘 worker，属高级部署能力，不是多租户隔离。
- **目录与播放层**：`server/catalog.mjs` 聚合内置红果和第三方的 home/category/detail/search；`provider.mjs` / `official.mjs` / `vendor/hongguo.cjs` 负责官方签名、模型档位、取址和解密；`media.mjs` / `stream.mjs` / `transcode.mjs` / `hls-tc.mjs` 负责安全代理、Range、兼容转码与缓存。`server/updater.mjs` 是轻量 OTA；`server/docker-updater.mjs` 是独立镜像更新器；`sources/` 是 JS 与 HGhubX 源的沙箱、校验、安装和管理。
- **数据位置**：`DATA_DIR` 是唯一状态根，典型包括 `hongguo.db`（账号/个人数据等 SQLite）、`account.key` 或外部 `HG_ACCOUNT_KEY`、`sources/`（用户源）、`source-storage/`（HGhubX 持久 KV）、`downloads/`（任务状态）、下载内容及封面/NFO、`runtime/` 与更新备份、`catalog-cache` / `hls-cache` / 临时转码区。官网镜像的只读基线在 `/app/.factory`；`APP_VERSION` 是镜像出厂版本，当前生效补丁版本由 OTA 状态报告，两者可以不同，这是设计而非故障。
- **后端网络**：官方播放签名属于上游客户端兼容实现，可能受区域、设备身份、风控、上游协议变更与网络环境；源码保留了主链失败后的降级/回退并返回明确错误，不能承诺所有档位任意时间可用。内置账号扫码同步仅面向本人账号，凭据加密保存在服务端，不提供第三方源登录接管。

### 安全边界

- 主应用容器默认非 root、只读根文件系统、丢弃全部 capability，不挂 Docker socket；数据写权限仅数据卷/临时目录。不要把数据卷挂成公网共享，不要公开 `hongguo.db`、`account.key`、`sources/` 源码、Compose 的 TOKEN 或任何 `.env` 备份。
- **更新器是独立的高权限组件**：它挂载 Docker Engine socket，Compose 以 `root`、`network:none`、只读根与必要 capability 运行。能控制此容器的攻击者等同可控制宿主机 Docker，因此只运行官方固定版本/可信镜像；不要给主应用挂 socket，不要把 socket 暴露到 TCP，也不要将更新器换成来源不明的镜像。更新器不直接执行容器内 shell，只经 Docker API 拉取、创建并健康验证公开镜像。
- `TOKEN` 是管理级口令：可调用下载、源管理、OTA 等。通过 HTTPS 反代暴露，限制来源 IP/网络；反向代理必须正确清理/设置 XFF，只有可信代理地址才配 `TRUST_PROXY`。API 写请求必须 `Authorization` 头，`?token=` 仅可用于读/媒体；不要从不可信页面携带口令调用。浏览器 Cookie 只用于页面口令门，不是 API 认证。
- JS 源与 HGhubX 插件都来自第三方，在受限进程/线程、内存/超时/网络白名单/Watchdog 下运行，不是对恶意本机代码的绝对隔离保证；只导入可信源。HGhubX 单源 JSON **不验签**，格式合法不等于作者可信。内置源同样访问第三方上游，页面/接口返回的文本、封面 URL 属不可信数据，仅按 URL 规则加载与代理。
- 对媒体和源请求默认禁止内网/回环 SSRF；`ALLOW_PRIVATE_MEDIA`、`ALLOW_PRIVATE_FETCH` 与各自白名单是为真实内网媒体需求准备的危险开关，启用前理解其影响。不要把 `ALLOW_PRIVATE_FETCH` 当作绕过上游风控的办法。

### 已知限制与故障边界

- 单一实例面向个人/家庭自托管；下载任务、播放通道探针和更新器状态是全局的，没有按用户分权或商业平台的审计/管理员角色。账户无邮件找回/短信验证。
- 第三方源上游说变就变；中文聚合类源可能分页到末页不完整、账号被禁、地区不可用或接口要求自研签名。能用“导入/自检通过”不等于长期稳定。黄果社区包未在线全面验证；星芽等登录鉴权若上游风控升级仍可能失败。
- 无头 Chrome 或浏览器缺 HEVC/VVC 解码时可能仅声音或触发服务端转码，转码受 CPU/GPU、输入上限、磁盘与超时影响；高码率长视频应留足空间并观察 `/api/metrics`、日志与任务错误。客户端性能和 CDN 等网络状况不是服务端能完全控制的。
- 客户端超分仅在支持 WebGPU 的安全上下文（HTTPS 或 localhost）可用；纯前端空间放大，不补帧、不提高片源真实分辨率，也不替代解码兼容转码。更高倍数/细节模式增加本机 GPU 负载；本仓库的真实验证使用无头 Chrome 的软件 WebGPU 适配器，未验证所有物理手机/硬件 GPU/iOS WebKit 的帧率与画质，不支持或设备丢失时自动回到原始播放。
- 自动更新器当前只匿名拉取公开镜像、无法拉取私有仓库；旧容器使用静态 IP 时会跳过更新（`docker_updater_skip_static_ip`）；仅处理普通单容器换镜像，不升级 Docker Engine/Compose 插件，也不自动修改 Compose 文件。运行中切换事务没有持久化事务日志：Docker daemon 崩溃或强杀可能留下 `-next-` / `-previous-` 容器需人工恢复，详见上文与运维报告。
- 轻量 OTA **永远不会升级镜像本身**，也不会修改镜像出厂版本、只读根或新增二进制依赖；默认只是通知。不要在旧镜像的 OTA 上期望获得新镜像的启动级修复，版本异常时先按上文拉取/重建镜像。

## 轻量热更新 OTA

OTA 是更新**可写运行层中的白名单文件**，不是 Docker 镜像升级。镜像内仍是经签名校验的启动引导与只读出厂文件；补丁下载到 `DATA_DIR/runtime` 的临时位置，校验清单签名/文件 SHA-256/大小/路径，再原子切换，保留旧版备份。发布清单由 `scripts/make-update-manifest.mjs` 生成，生产签名密钥只在发布环境保护步骤中注入；客户端用内置公钥验证，不把私钥下发镜像。`UPDATE_ALLOW_UNSIGNED` 默认关闭，只用于离线开发；手动离线更新同样走清单校验。

1. **检查**：系统设置可手动检查，`UPDATE_AUTO=1` 允许后台检查；默认策略优先通知而不是自动替换。默认闲时窗口 03:00–06:00，检查间隔 `UPDATE_CHECK_INTERVAL_MINUTES` 默认 6 小时；有 GitHub API 限额可用只读 `UPDATE_GITHUB_TOKEN` 或镜像线路，但不要信任第三方未签名的补丁。
2. **应用与重启**：**自动应用**只在安全闸门 `streams===0 && transcodes===0 && downloadsActive===0`（没有播放流、转码任务与下载中任务）满足时调度。**手动** `POST /api/update/apply` 不检查这个闸门，会立即校验并写入新文件，只把重启延后到空闲；因此不要在播放、下载或合并中手动触发。`UPDATE_RESTART=1` 时，应用/回滚/恢复出厂文件操作完成后，进程会等待安全闸门满足再优雅退出，由 Docker `restart: unless-stopped` 拉起新状态；`0` 只提示手动重启，适合不用重启策略的开发环境。
3. **验证与自动回滚**：新运行层启动后应用持续探测 `/health`，异常立即回滚并保留失败记录；`UPDATE_HEALTHY_DELAY_SECONDS` 默认 20 秒的观察窗必须**连续完整通过**。当前实现中，观察窗内再次重启会直接失败回滚（日志 `boot_observation_incomplete` / `boot_failed_rollback`），不会把未确认补丁当成稳定版本。确认后才成为当前生效补丁，状态页分别显示生效版本与镜像出厂版本。
4. **回滚/出厂恢复**：设置页可回滚到上一补丁，或恢复镜像出厂版本：清理运行层/补丁备份后继续用镜像内基线。无论 OTA 生效多少次，`/health` 的 `version` 可变成补丁版本，设置页“出厂版本”仍是镜像 `APP_VERSION`；要改变出厂版本只能更换镜像。旧镜像的更新器白名单可能不认识后来新增的载荷文件；从很旧版本升级时优先直接更换镜像或使用完整包。

上手顺序：先看设置页当前运行/出厂版本与更新状态；需要自动镜像升级用默认 Compose 的独立更新器，需要固定/离线版本按镜像或完整包章节操作，不要把三种升级通道混为一谈。


## 维护、发布说明与自测

### 本地自测

需要 Node.js ≥ 22.13；在仓库根执行：

```bash
node server/selftest.mjs
for t in server/tests/*.mjs; do node "$t" || exit 1; done
```

自测为离线/无外网依赖的单元与集成断言（当前约 1250 条，随版本增加）；专项脚本覆盖源沙箱、HGhubX 兼容、下载多线程/保存位置/合并/NFO/旧布局回归、星芽源、OTA 策略、完整包工具链、Docker 更新器的状态机/重建配置模拟边界等，数量随版本增长，以实际输出为准。可选超分的专项回归为 `server/tests/p28-superres.mjs`；其中 mock 验证逻辑与生命周期，真实浏览器验证见 [客户端超分说明](docs/客户端超分.md)。本地不装 `pnpm` 时 CI 会在固定 Node 镜像里安装生产依赖并运行同一套检查；GPU、ffmpeg、真实上游与 Docker Engine 行为需额外环境，不应当用 mock 测试冒充真实硬件/上游已验收。

### GitHub Actions 与发布流水线

- `push main`、`push v* tag` 与手动 `workflow_dispatch` 触发 **verify**（只读内容权限）：标签格式校验、离线自测、全部专项测试与生产依赖审计；正式 tag 还在 verify 阶段用 `scripts/release-notes.mjs --tag vX.Y.Z` 核对 tag、`server/package.json` 与说明一致，随后 **image** 才可构建版本镜像。当前工作流**没有 `pull_request` 触发器**，PR 不会自动运行校验，合并前需本地自测或手动触发校验。工作流顶层零权限、动作固定 commit、基础镜像固定 digest，所有不可信输入通过 env 中转而不是直接插值进 run 脚本。
- 正式发布只由纯 `vX.Y.Z` tag 触发。`release` job 属于受保护的 `ota-release` 环境，GitHub 仓库应启用 **Rulesets** 保护 main/tag 与 **Required reviewers**；工作流先检查 tag 提交是 origin/main 的祖先（`merge-base --is-ancestor`），再验证 `release-notes/v<版本>.md`，然后仅在这一步注入签名私钥生成 OTA 补丁与清单。没有密钥、审计或其他不当权限的构建步骤拿不到签名私钥。
- 每次正式发布生成 **一个完整出厂包（full）、一个 OTA 补丁（patch）和一份 update-manifest.json** 三个不可变资产，正文由人工维护的详细 Release notes 提供，不再只靠 GitHub 自动生成提交列表。镜像经 `scripts/resolve-image-tags.sh` 决定是否推进 `latest`，并推送到 GHCR 与 Docker Hub、输出多架构 digest；digest 可从发布日志核对，离线无法确认线上是否已完成推送，以 GitHub Actions 结果、Release 与注册表为准。
- 从 v0.31.0 起，正式 OTA 补丁与清单可按同一提交重放：CI 将 tag 提交时间作为 `--source-date-epoch` 同时固定补丁 tar 的 mtime 与清单 `releasedAt`，Ed25519 签名本身确定，因此同一提交在固定 Node 发行镜像中重跑应生成相同字节。已存在 Release 重跑时逐个核对三项资产：相同则跳过，缺失项补传，全部一致后执行 `gh release edit --notes-file` 刷新详细正文；SHA 不同的已发布二进制仍拒绝覆盖，不使用 `--clobber`。由 v0.30.0 及更早非确定性流程生成的旧资产无法靠重跑刷新正文，也不应删除资产强行替换；旧版与历史说明用 `gh release edit vX.Y.Z --notes-file release-notes/vX.Y.Z.md` 单独更新。v0.31.0 及以后同理：同一提交的未变更说明会随重跑刷新；要修订已发布 tag 的正文，需在新提交中更新说明后手工执行 `gh release edit`，重跑不会因说明改变而覆盖已发布资产。已发布版本及其制品应冻结，行为变化请发布新的 patch 版本。维护者手工生成补丁需要受保护的 `OTA_SIGNING_KEY`，本地可用带显式 `--unsigned` 的开发检查但不可把它上传为正式版；完整包不携带私钥或运行时秘密。

### 发布说明规范

从 v0.31.0 起，每个 tag 对应一份 `release-notes/vX.Y.Z.md`。脚本 `scripts/release-notes.mjs --version X.Y.Z` 校验说明；`--tag vX.Y.Z` 另外核对 tag 与 `server/package.json` 版本一致，由 verify 在构建镜像前运行，release 在签名前再次校验。规则要求合法 UTF-8（允许 BOM，CRLF 归一）；唯一一级标题“# hongguo-web vX.Y.Z”；必需二级标题“更新内容”“升级说明”“验证情况”各一个且各有实质正文；“更新内容”至少三条列表项。标题接受常规空白、闭合 `#` 等 ATX 形式与 Setext；额外的一级标题与重复的必需二级标题会被拒绝，其他补充二级小节允许存在。扫描识别顶层（不嵌套于引用或列表）的反引号/波浪线代码围栏：其中示例标题、注释与 TODO 不计入正文，必需章节、列表项和实质文字也不能只藏在围栏里；引用块或缩进代码里的示例请改为顶层围栏。正文拒绝 TODO/TBD/FIXME/待补充/待完善/占位内容/HTML 注释，也不允许用自动生成的 Full Changelog 替代。正文会作为 GitHub Release 的说明；**不放入签名 OTA 清单**，因为 OTA 状态里的小段 notes 有长度上限。发布说明必须区分已实测和未覆盖边界，别写未上线的承诺。正文校验只检查结构与禁用占位，不是完整的 CommonMark 解析器（不解析原始 HTML 块或引用/列表中的嵌套围栏），事实准确性由维护者、评审与实测负责。`release-notes/` 目录保存已发布说明版本；历史 releases 可用 `gh release edit vX.Y.Z --notes-file release-notes/vX.Y.Z.md` 回填正文，但不可因此更改已发布二进制资产，旧 tag 的工作流也不会自动回填。

### 版本说明

- **v0.33.0**：播放器新增默认关闭的可选客户端 Anime4K WebGPU 超分。支持 WebGPU 的安全上下文中可按需启用六种算法预设与 1.5×/2×/3×/4× 放大，仅增强本机显示，不插帧、不修改服务端取流/下载文件/码率/帧率，失败时回落原始播放；许可与验证边界见 `docs/客户端超分.md`。
- **v0.32.0**：下载目录支持容器内任意已挂载绝对路径。新增 `DOWNLOAD_ROOTS` 允许根（绝对 `DOWNLOAD_DIR` 也可隐式允许），下载面板/API 可保存或按任务指定挂载根内子目录；外部目录沿用受管根/任务标记、真实路径边界、独占目录清理与重启恢复，并继续兼容 `DATA_DIR` 内相对保存位置。
- **v0.31.0（文档与发布工程）**：重写 README，按实际代码校准 OTA 自动闸门与手动写盘/延后重启的区别、镜像出厂版本、更新器安全与停止边界、下载合集与混合分集/NFO 布局、鉴权与源兼容性、环境变量及实际工作流触发器；记录 docker.sock 自动升级与重启语义；每个正式 Release 使用随源码评审、由 CI 校验的详细说明，并为 v0.29.0、v0.30.0 回填正文。发布工具链以 tag 提交时间固定 OTA 补丁 tar mtime 与清单 `releasedAt`，使同一提交重跑可复现，并在 verify 阶段核对 tag、`server/package.json` 与说明一致。应用运行时行为与 v0.30.0 相同，实际功能是截至 v0.30.0 的稳定实现。
- **v0.30.0**：Docker 部署新增独立 `docker-updater` 自动跟随最新公开镜像，健康验证/失败恢复、配置/端口/卷/健康检查继承新镜像默认并保留用户覆盖；完整包本地构建默认禁用自动跟随。
- **v0.29.0**：内置红果下载 1–8 分块线程与每任务保存位置；有有效合集时只保留规范合集/不再镜像硬链接到两个目录；合集 NFO 用剧集介绍并补本地封面元数据；黄果 Cookie 隔离适配与星芽随机设备重登修复（黄果在线业务仍需具体上游验证）。
- **v0.28.0**：每个正式 Release 增加完整出厂包；**v0.27.0**：HGhubX v1 JSON 源适配；**v0.26.0**：红果高清取址主链保留并补 player 单集兜底。更早变更、已知差异与各版本 SHA/签名清单见 [GitHub Releases](https://github.com/kid941005/hongguo-web/releases)；不要从历史 PR 或旧截图推断当前行为。

### 贡献与许可

欢迎提交不泄露上游凭据/站点口令的最小复现、测试、文档修正和兼容性改进。改动下载/更新/鉴权等安全边界必须带针对性回归；不要提交真实 TOKEN、Cookie、签名媒体 URL、账号数据库或私有密钥。本项目以 **GPL-3.0-only** 发布，详见 [LICENSE](LICENSE)；仅用于个人学习与合法自用。
