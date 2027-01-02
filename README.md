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

<p align="center"><b>把红果短剧搬进浏览器。</b><br>一个 Docker 容器，内置红果源开箱即用，也兼容糖葫芦（THLRedGuo / CatPaw）格式的单文件 JS 源和 HGhubX v1 单源 JSON 包。</p>

> 仅供个人学习与自用。内容版权归各平台所有，请勿用于商业分发。

---

## 为什么是它

红果网页端几乎没法直接看：播放地址要现场签名，视频是 CENC 加密，清晰度还混用 HEVC / VVC / H.264。本项目把这些麻烦全部收进服务端，浏览器面对的只是一个普通网站。

- **开箱即用。** 一个容器、一个端口，内置红果源，不需要额外配置播放器或代理。
- **服务端兜底。** 签名取址、CENC 分块解密、Range 转发、HLS 清单重写、VVC / HEVC 转码都在容器里完成，前端拿到标准 HLS / MP4。
- **第三方源可扩展。** 糖葫芦格式的 JS 源与 HGhubX v1 单源 JSON 包直接导入；播放线路支持「直连优先 / 代理优先」，源站 CORS 或防盗链失败时自动回退本站代理。
- **一个站点看全部。** 首页、分类、搜索、推荐、猜你喜欢、详情、选集、播放、账号、历史、收藏、追更在同一套界面里，桌面与手机共用。
- **自托管、可加固。** 数据存 SQLite，落在宿主机目录；容器默认非 root、只读根文件系统、丢弃全部 capability。

## 功能

| 模块 | 能力 |
| --- | --- |
| 内置红果 | V5 签名取址（SM3 + x-helios / x-medusa / x-ss-stub）+ CENC 分块解密 + Range 转发；360P H.264、720P VVC、1080P HEVC；支持 HEVC 的浏览器 1080P 原片直连，其余由服务端按需转成 H.264 HLS；系列剧季表切换 |
| 第三方源 | 糖葫芦单文件 JS（`spider`）与 HGhubX v1 单源 JSON（`schemaVersion` / `manifest` / `code`）均可导入；各自运行在受限子进程沙箱；网页内导入 / 自检 / 删除 / 自动更新；多源聚合搜索；播放失败自动换源；直连 / 代理线路一键切换 |
| 发现 | 首页、分类分页、搜索、推荐（多榜单真实评分合并，可按男频 / 女频偏好重排）、猜你喜欢（协同过滤 + 相似题材 + 热门兜底）、无限滚动 |
| 播放 | HLS 多码率切档、当前分辨率徽标、0.5×–2× 倍速、全屏、上一集 / 下一集、定时关闭（5–720 分钟或播完本剧）、换集工具栏静默、常显进度、单击暂停 / 双击全屏、失败诊断、替代源 |
| 下载 | 详情页一键下载到 NAS（服务端后台执行，关页面不中断）；选集里每集带 ⬇ 角标可单集直下；内置红果支持 1–8 路分块多线程与每任务保存位置；完结合并后只保留一份正片并在唯一剧目录生成电影 NFO/本地封面，无有效合集才保留分集与剧集 NFO，详见 [下载目录、NFO 与封面](docs/下载媒体库NFO.md)；任务列表看进度、取消、重试、删除、生成/刷新 NFO、直接播放成品 |
| 个人数据 | 账号登录、观看历史 / 续播、收藏、追剧提醒、新一季上线订阅与站内提醒、倍速偏好，SQLite 跨设备同步；可选用本人红果短剧官方账号扫码连接，双向同步内置红果源的观看历史与收藏 |
| 界面 | 深色 / 浅色 / 跟随设备、响应式、手机端菜单抽屉、PWA、深链 |
| 运维 | /health、/api/metrics、/api/alerts、缓存清理、下一集预热、访问日志、Webhook 告警、播放通道探针、在线热更新（OTA） |
| 质量 | server/selftest.mjs 离线自测（1253 断言）+ 专项回归（38 套），CI 构建镜像前先跑离线自测、专项回归与生产依赖审计 |

## 界面

截图来自 `v0.14.40` / `v0.15.0` 的实际运行页面（1440×900 桌面 / 390×844 手机，深色主题）。

| 首页 | 推荐 |
| --- | --- |
| ![首页](docs/screenshots/home.png) | ![推荐](docs/screenshots/recommend.png) |

| 详情 | 播放器 |
| --- | --- |
| ![详情](docs/screenshots/detail.png) | ![播放器](docs/screenshots/fullscreen.png) |

| 手机端 | 手机端菜单 |
| --- | --- |
| ![手机端](docs/screenshots/mobile.png) | ![手机端菜单](docs/screenshots/mobile-menu.png) |

![系统设置：轻量热更新](docs/screenshots/settings.png)

## 快速开始

### 前置条件

- Docker Engine 20.10+ 或 Docker Desktop（需要 `docker compose` v2）
- 能访问 ghcr.io 或 Docker Hub；镜像已公开，直接拉取无需登录

### 三步启动

```bash
git clone https://github.com/kid941005/hongguo-web.git
cd hongguo-web
# 先编辑 compose.yaml：把 TOKEN 的占位符 CHANGE_ME_ACCESS_TOKEN 改成你自己的长随机口令
docker compose up -d
```

> `compose.yaml` 里的 `TOKEN: CHANGE_ME_ACCESS_TOKEN` 是占位符：**必须改成自己的长随机口令，否则启动拒绝**（`start.mjs` 输出 `token_placeholder_rejected` 并以退出码 1 结束，不监听端口、不写数据），避免默认口令或空口令裸奔。配置全部直接写在 compose 文件里，不使用 `.env`，也不支持 `${PORT}` 之类的 shell / 环境变量插值。

首次启动会拉取镜像并创建主应用、独立的镜像自动更新器与持久数据（默认 `pull_policy: always`：每次 `docker compose up -d` 先核对最新镜像摘要；之后即使不手动操作，`docker-updater` 也会定期检查并自动升级到最新发布）：

- 主应用容器：`hongguo-web`（非 root、只读根文件系统、不持有 Docker socket）
- 自动更新器容器：`hongguo-web-updater`（独立的受控小容器；它是唯一挂载 `/var/run/docker.sock` 的服务，详见「镜像自动升级」）
- 数据目录：`./hongguo-data`（账号、历史、收藏、导入的源都在这里，可直接备份）

默认端口映射为 `127.0.0.1:8787:8787`，只绑定宿主机回环地址，浏览器打开 <http://localhost:8787> 即可。换端口直接改 `compose.yaml`（`ports` 与 `environment.PORT` 两处一起改），再执行 `docker compose up -d`。

> 仅本机只读调试时才可以显式写成 `TOKEN: ""`：此时按只读白名单默认拒绝，只放行无状态公开浏览/播放，所有写请求、账号/我的数据、源日志与健康检查、更新、下载、`/api/metrics` 等一律返回 403 `PROTECTED`。需要账号、收藏、源管理或任何对外暴露时，必须设置长随机口令。

### 确认部署成功

```bash
docker compose ps                 # STATUS 列应显示 healthy
docker compose logs -f            # 实时日志，Ctrl+C 退出
curl -s http://localhost:8787/health
```

正常返回：

```json
{"service":"hongguo-web","ok":true,"version":"0.30.0","active":"hongguo","sources":5,"accounts":true,"tokenRequired":true,"update":{"available":false,"version":""}}
```

也可以跑仓库自带的冒烟脚本（健康、源列表、首页、猜你喜欢、通道探针，并在未设 `TOKEN` 的只读实例上校验 `/api/metrics` 拒绝未带或伪造 `X-Forwarded-For` 的请求）：

```bash
BASE=http://127.0.0.1:8787 node server/scripts/smoke.mjs
```

冒烟脚本对每个请求默认 15 秒超时（可用 `SMOKE_TIMEOUT_MS` 调整）。脚本本身不携带口令：设置了 `TOKEN` 的实例上 `/api/*` 会返回 401，仅 `admin-xff` 探针项会明确 skip，其余检查会失败；请在显式 `TOKEN: ""` 的本机只读实例上运行，或自行用 `Authorization: Bearer <TOKEN>` 调用 `/api/*`。

### 升级与卸载

```bash
docker compose pull && docker compose up -d   # 拉取并重建，./hongguo-data 保留（默认 pull_policy: always 时 up 本身也会检查）
docker compose down                           # 停止并删除容器，./hongguo-data 保留
rm -rf ./hongguo-data                         # 彻底清空数据（账号/历史/源全部丢失）
```

默认 `compose.yaml` / `compose.host.yaml` 会同时启动 `docker-updater`：它启动 30 秒后进行首次检查，之后每 30 分钟检查一次 `ghcr.io/kid941005/hongguo-web:latest`；检测到镜像 ID 变化就拉取并自动重建主容器，无需手动执行 `pull`/`up`。`docker compose restart` 仍只是重启现有容器，不会拉取新镜像。手动升级命令保留用于立即升级或应急。

### 镜像自动升级（docker-updater）

Docker socket 只是权限，不会自行触发升级；真正执行升级的是随默认 compose 一起交付的独立 `docker-updater` 服务。它和主应用使用同一份官方镜像，入口是 `server/docker-updater.mjs`，只通过 Docker Engine Unix socket 工作。

- **检查与拉取**：启动延迟与检查间隔可调；每次向 Docker daemon 请求拉取目标镜像（默认 `ghcr.io/kid941005/hongguo-web:latest`），再比较新旧容器的镜像 ID。相同只记一次 `docker_updater_up_to_date`，不会重启应用。拉取失败只记录 `check_failed` 并按周期重试，旧容器继续服务。
- **重建与回滚**：有新版时保留旧容器的端口映射、数据卷（含镜像 VOLUME 生成的匿名卷）、网络别名、设备与资源限制；环境变量、标签、CMD/Entrypoint、User、健康检查等以新镜像默认值为基线，保留用户显式覆盖，不会把旧镜像的 `APP_VERSION` 等默认值带入新容器。升级以临时名字先创建新容器，停止旧容器、切换名字并启动新容器，等待主应用 Docker 健康检查变为 `healthy` 后才删除旧容器。创建、启动、超时或健康检查失败会清理新容器、把旧容器改回原名并重新启动；即使停止响应丢失但旧容器实际已被停止，也会无条件尝试重启旧容器。回滚不完整的警告会写入更新器日志，不会谎报成功。
- **更新器自升级**：主容器更新成功后，如更新器仍是旧镜像，会请新镜像启动一个一次性 helper 容器来替换更新器自身；helper 无网络、只读、只挂 socket，退出后由 Docker 自动删除。无需手工重建更新器即可获得后续更新器修复。
- **查看状态**：`docker compose ps` 应看到主应用 `healthy`、`docker-updater` 为运行中（更新器刻意禁用健康检查，不监听端口）；`docker compose logs -f docker-updater` 查看结构化事件（`docker_updater_started` / `docker_updater_up_to_date` / `docker_updater_update_available` / `docker_updater_replace_ok` / `docker_updater_replace_failed` / `docker_updater_stop_before_switch` / `docker_updater_skip_static_ip` 等）。升级后 `/health` 的 `version` 与新镜像出厂版本一致；`./hongguo-data` 持续保留。
- **常用配置**（直接写在 `docker-updater.environment`）：`DOCKER_UPDATE_CHECK_INTERVAL_MINUTES` 检查间隔，默认 `30`（1–10080）；`DOCKER_UPDATE_START_DELAY_SECONDS` 首次检查延迟，默认 `30`；`DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS` 新容器健康确认上限，默认 `180`；`DOCKER_UPDATE_STOP_TIMEOUT_SECONDS` 旧容器优雅停止超时，默认 `15`；`DOCKER_UPDATE_IMAGE` 目标镜像，默认 GHCR `:latest`；`DOCKER_UPDATE_CONTAINER` / `DOCKER_UPDATER_CONTAINER` 主容器与更新器名字，默认 `hongguo-web` / `hongguo-web-updater`。另有 `DOCKER_SOCKET`、`DOCKER_UPDATE_REQUEST_TIMEOUT_MS`、`DOCKER_UPDATE_POLL_MS`、`DOCKER_UPDATE_NO_HEALTH_GRACE_SECONDS`。
- **关闭自动升级**：在 compose 文件中删除或注释整个 `docker-updater:` 服务（及其上面的注释块），然后执行 `docker compose up -d --remove-orphans`。也可以设置更新器环境 `DOCKER_UPDATE_DISABLED: "1"`。仅 `docker compose stop docker-updater` 只临时停掉它，下一次 `up` 会重新启动。
- **固定 digest、自建镜像/源码构建**：这些场景必须同时删除或注释 `docker-updater` 服务，否则它会把主容器替换成 `DOCKER_UPDATE_IMAGE` 指定的 GHCR 最新版。停用时必须确认没有遗留的运行中更新器：删除或注释服务后 `docker compose up -d --remove-orphans`；若之前默认部署已经留下运行中的更新器，还要停止并删除该容器（默认 `docker rm -f hongguo-web-updater`）。本地 `-f compose.release.yaml` 的 profile 只阻止本次 compose 启动新更新器，不会清除此前部署遗留的旧容器。若你确实想自动跟随其他公开标签，把 `DOCKER_UPDATE_IMAGE` 改成带标签的镜像引用；不支持 `@sha256:` digest 作为更新目标。
- **固定 IP（`ipv4_address` / `ipv6_address` / `--ip`）的限制**：旧容器停止后 Docker 仍保留该静态地址，直接用同一地址启动新容器会 IP 冲突。更新器检测到静态 IP 配置后会记录 `docker_updater_skip_static_ip` 并保留旧容器继续服务，不尝试停旧/启动新（避免周期性中断）；此场景不会自动完成镜像升级，请改用动态地址，或在维护窗口自行删除并重建该容器。普通 `ports` / 动态 IP 部署不受影响。
- **退出宽限期**：两份 compose 为 `docker-updater` 设置 `stop_grace_period: 4m`，覆盖新容器健康确认（默认 180 秒）与旧容器优雅停止（默认 15 秒）等交接步骤，避免默认 10 秒宽限期在切换窗口把更新器强杀。宽限期**不包含完整拉取耗时**：拉取请求每段无数据的空闲超时是 180 秒，但持续低速传输的总时长可能超过 4 分钟。收到 `SIGTERM`/`SIGINT` 不会中断已在途的拉取请求；拉取返回后会立即识别停止标志，记录 `docker_updater_stop_before_switch` 并退出，不检查或改动主容器、不创建新容器、不调度自更新。若信号在临时容器创建后、停止旧容器前到达，只清理尚未启动的临时容器，旧容器保持原样。若拉取本身超过宽限期被 Docker `SIGKILL`，旧容器会继续运行，未完成的拉取由下次启动重新检查。
- **安全边界**：能调用 Docker socket 就等价于宿主机 root，这是自动重建容器无法避免的权限。因此默认配置刻意不让主应用取得 socket：`docker-updater` 只有 socket 挂载，没有数据卷、端口发布或外网（`network_mode: none`）、根文件系统只读、`no-new-privileges`、`cap_drop: ALL`，仅因 Linux 打开宿主机 socket 的属主/属组权限检查而使用 `user: "0:0"` 并保留 `DAC_OVERRIDE` 一项能力。不要把这个 socket 再挂给 `hongguo-web`、不要改成网络暴露、不要让不可信用户控制更新器环境或 Docker daemon；更新器当前只匿名拉取公开镜像，不支持私有镜像认证：Docker Engine 的 `/images/create` 只认单次请求携带的 `X-Registry-Auth`，`docker login` 只影响客户端，daemon 并不保存该登录态。使用私有镜像需自行扩展认证，或改用公开镜像并手动执行 `docker compose pull && docker compose up -d`。

> **版本一直显示 v0.15.0（当前版本、镜像出厂版本都是）？** 说明容器仍在跑旧镜像，不是本仓库把应用版本固定成了 0.15：
>
> - `Dockerfile` 的 `FROM` 是官方 Node 构建基座，从不 `FROM` 某个红果短剧发布镜像；应用的 `APP_VERSION` 由 CI 每次按触发发布的 git tag 注入，出厂基线 `/app/.factory` 随该次构建一起生成。`scripts/make-factory.mjs`、`scripts/make-update-manifest.mjs` 也没有写死版本。
> - 旧版 `compose.yaml` 没写 `pull_policy`，Compose 默认是 `missing`：本机一旦缓存过 `:latest`，后续 `docker compose up -d` 不会再访问镜像仓库，旧镜像层会一直被复用。
> - OTA 只覆盖可写运行层里的 `web/`、`server/` 与 `sources/builtin/` 运行文件，永远不改镜像、`/app/.factory` 和镜像元数据里的 `APP_VERSION`；所以只点“立即更新”或 `docker compose restart` 不会升级镜像出厂版本。
> - 修复方式：更新为当前 compose 后执行 `docker compose up -d --force-recreate`（会启动 `docker-updater` 自动升级），或显式执行 `docker compose pull && docker compose up -d --force-recreate`，再看 `/health` 的 `version` 和设置页的镜像出厂版本。拉取失败（网络/镜像源缓存）时不会假升级，页面仍显示旧版本是如实反映本地镜像；自动更新也遵循同样原则，只在新容器健康确认后切换。

> 从旧版本升级（以前用命名卷 `hongguo-data`）时，数据不会自动搬过来，先迁移一次：
>
> ```bash
> docker compose down
> docker volume ls | grep hongguo-data
> docker run --rm --user root -v <旧卷名>:/from -v "$PWD/hongguo-data:/to" --entrypoint sh ghcr.io/kid941005/hongguo-web:latest -c "cp -a /from/. /to/ && chown -R 1000:1000 /to"
> docker compose up -d
> ```

## 部署

### 用现成镜像（推荐）

仓库根目录的 [compose.yaml](compose.yaml) 默认使用 `ghcr.io/kid941005/hongguo-web:latest`（bridge 网络 + 仅回环端口映射 `127.0.0.1:8787:8787`），已写好 read_only、tmpfs /tmp、cap_drop ALL、no-new-privileges、非 root 等加固选项，以及常用环境变量注释。基础配置明确 `TRANSCODE_ENCODER: "x264"` 软编，**不映射任何 GPU 设备**，没有核显的 VPS / 云主机 / 普通服务器可以直接启动；有 Intel/AMD 核显时再叠加可选的 [compose.gpu.yaml](compose.gpu.yaml)（见下文「服务端转码」）。

同一份镜像同步推送到 Docker Hub：`docker.io/kid941005/hongguo-web:latest`，标签与 GHCR 一一对应。

| 触发 | 是否推送镜像 | 产出标签 |
| --- | --- | --- |
| push main | 是 | `:edge` |
| push `v*` 标签（纯 `x.y.z`，由 verify 先校验） | 是 | `:版本号`；仅最高已发布版本额外推进 `:latest` |
| 手动 workflow_dispatch（main 分支） | 是 | `:edge` |
| 手动 workflow_dispatch（其他分支或 tag） | 否（只跑只读校验，image/release 跳过） | 无 |

镜像为 linux/amd64 + linux/arm64 多架构；构建前会先跑离线自测与生产依赖漏洞门禁。

`:latest` 不再无条件跟随任何 tag 构建：`scripts/resolve-image-tags.sh` 每次读取仓库已正式发布的稳定 Releases（排除草稿/预发布），只有本次版本等于最高版本时才把 `:latest` 加入 GHCR 与 Docker Hub 的推送标签；重跑旧 tag（例如 v0.15.0）只更新它自己的版本号标签，不会把 `:latest` 倒退。镜像的 `APP_VERSION` 始终是本次触发的 tag 版本，无固定版本常量。

**用 digest 固定镜像（推荐用于生产验收）**：`image` job 构建推送后会校验 buildx 产出的 `sha256:<64位>` digest，写入该 job 的 Summary 与 job output `digest`；`release` job 只在该 tag 的 `verify` + `image` 都成功后运行。可变标签 `:latest` / `:edge` 只是别名，不应当作发布验收依据。部署时把 compose 的 `image:` 改成不可变引用：

```yaml
    image: ghcr.io/kid941005/hongguo-web@sha256:<image job Summary 里的 64 位 digest>
```

**并发与不可变发布**：工作流顶层 `concurrency` 按 `github.ref` 分组且 `cancel-in-progress: false`（同一 ref 串行、不取消进行中的运行，不同 ref 可并行）；`release` job 另有全局互斥组 `ota-release`（同样不取消进行中）。已存在的 Release 资产禁止覆盖：CI 会下载已发布资产并与本次构建产物比对 SHA-256，完全一致则跳过并成功，不一致则失败退出并保留旧资产（必须提升版本号重新发布）；只有缺失的资产才补传，全程不使用 `--clobber`。

> 用 digest 固定是刻意锁定某个已验收镜像，不会自动跟随最新发布；要升级时把 digest 换成新版本 image job 输出的摘要。**固定 digest 时必须同时删除或注释 compose 里的 `docker-updater` 服务**，否则它仍会跟随 GHCR `:latest` 自动替换主容器。日常跟随最新版请保留默认 `:latest` 与 `docker-updater`（`pull_policy: always` 负责手动 `up`，更新器负责后台自动升级）。

### 用完整出厂包本地构建

每个正式 `v*` Release 除 OTA 补丁外，还附带 `hongguo-web-full-<版本>.tar.gz` **完整出厂包**（不是热更新输入，不能上传到 OTA）。它包含该版本全部 git 跟踪的源码、测试、文档、部署配置，以及按版本生成的 `release.json`（记录 tag、提交、提交时间）和 `compose.release.yaml`（本地构建覆盖配置）。

```bash
tar -xzf hongguo-web-full-0.30.0.tar.gz
cd hongguo-web-0.30.0
# 先把 compose.yaml 里的 TOKEN 改成自己的长随机口令（host 模式改 compose.host.yaml）
# 如果此前用默认 compose 部署过，先移除仍在运行的旧更新器（可能返回 No such container，可忽略）：
docker rm -f hongguo-web-updater
docker compose -f compose.yaml -f compose.release.yaml up -d --build
docker ps   # 确认只有本地构建的主应用，没有旧的 hongguo-web-updater 仍在运行
# host 网络：docker compose -f compose.host.yaml -f compose.release.yaml up -d --build
# 需要核显硬编再追加：-f compose.gpu.yaml
```

`compose.release.yaml` 将镜像设为本地构建的 `hongguo-web:<版本>`（`pull_policy: never`），并把 `APP_VERSION=<版本>`、`UPDATE_REPO=<owner/repo>` 作为构建参数传入；因此构建出的镜像与 `/app/.factory` 出厂基线都标记为该版本，可完全脱离补丁独立运行，也可继续接收后续 OTA 补丁。完整包是从源码重建，不保证镜像 digest 与 CI 预构建镜像逐字节相同；要直接使用 CI 已验证的镜像，请用上方现成镜像或 digest。归档生成是确定性的：同一提交、版本、仓库与提交时间得到相同归档字节。

生成的 `compose.release.yaml` 用独立 profile 默认停用 `docker-updater`，**只阻止这次 compose 启动更新器**；它不会停止或删除此前默认部署已留下、仍在运行的 `hongguo-web-updater`（`--remove-orphans` 也不会清理被 profile 停用的服务）。因此从默认官方镜像部署切换过来时，必须先按上面的命令移除旧更新器，并用 `docker ps` 确认没有更新器残留；若自定义过更新器容器名，移除实际名称的容器。否则旧更新器仍会按周期拉取 GHCR `:latest`，把本地构建的主容器覆盖回官方镜像。确认无残留后，本地构建默认不启动更新器，也不自动跟随远端标签。要使用后台自动升级，请改用默认官方镜像部署，或自行维护兼容的镜像仓库与更新配置。

### 不克隆代码

任意空目录新建 `compose.yaml`：

```yaml
services:
  hongguo-web:
    image: ghcr.io/kid941005/hongguo-web:latest
    pull_policy: always
    container_name: hongguo-web
    ports: ["127.0.0.1:8787:8787"]
    environment:
      PORT: "8787"
      HOST: "0.0.0.0"
      TOKEN: CHANGE_ME_ACCESS_TOKEN   # 必须改成自己的长随机口令，否则启动拒绝
    volumes: ["./hongguo-data:/app/data"]
    restart: unless-stopped
```

然后 `docker compose up -d`（`pull_policy: always` 会先核对并拉取远端最新镜像）；换端口、改数据目录、设置口令都直接改这个文件（不使用 `.env`，不做变量插值）。默认只绑定宿主机回环；对外暴露前必须先把 `TOKEN` 改成自己的长随机口令，再把 `ports` 的宿主机地址改为 `0.0.0.0`（并配置防火墙/反向代理）。

### host 网络模式

某些 NAS / Linux 主机希望容器直接占用宿主机网络，用 [compose.host.yaml](compose.host.yaml)：先直接编辑该文件里的 `TOKEN`（把 `CHANGE_ME_ACCESS_TOKEN` 改成自己的长随机口令）、`PORT`（默认 `"8787"`）与 `HOST`（默认 `"127.0.0.1"`），再启动：

```bash
docker compose -f compose.host.yaml up -d
# 默认仅本机可访问：http://127.0.0.1:8787
```

- 没有 `ports` 段，监听端口与监听地址只由文件里的 `PORT` / `HOST` 决定；host 模式不读 `.env`，也不做 shell 变量插值。
- 与默认模式一样带 `pull_policy: always`：`docker compose -f compose.host.yaml up -d` 会先核对远端最新镜像摘要，再按需重建。
- 安全默认 `HOST: "127.0.0.1"` 只监听本机回环。**要对外暴露（局域网/公网/NAS）必须同时**：先把 `TOKEN` 改成自己的长随机口令（占位符未改会拒绝启动），再把 `HOST` 改成 `"0.0.0.0"`；建议前置 HTTPS 反向代理并限制防火墙来源。
- 仅本机只读调试时可显式写 `TOKEN: ""`（只读白名单，默认拒绝所有写与敏感读）。
- 同一端口只能有一个进程占用，host 模式与默认 bridge 模式不要同时启动。
- Docker Desktop（Windows/macOS）的 host 网络能力受版本与平台限制，这类系统建议用默认 compose。

### 从源码构建

把 compose.yaml 里的 `image:` 与 `pull_policy:` 注释掉、取消 `build: .` 的注释（并把 `TOKEN` 改成自己的长随机口令），同时**删除或注释文件末尾整个 `docker-updater` 服务**并先执行 `docker rm -f hongguo-web-updater` 移除旧部署已经运行的更新器（只改文件不会停掉旧容器），然后：

```bash
docker compose up -d --build
# 需要核显硬编时叠加：docker compose -f compose.yaml -f compose.gpu.yaml up -d --build
```

完全不用 compose 时（把 `换成你自己的长随机口令` 替换为真实口令；`-p 127.0.0.1:8787:8787` 只绑定本机回环，对外暴露需同时设置长随机口令并调整绑定地址）：

```bash
docker build -t hongguo-web .
docker run -d --name hongguo-web -p 127.0.0.1:8787:8787 -e PORT=8787 -e HOST=0.0.0.0 -e DATA_DIR=/app/data -e SOURCES_DIR=/app/sources/builtin -e TZ=Asia/Shanghai -e TOKEN='换成你自己的长随机口令' -e TRANSCODE_ENCODER=x264 -e MAX_STREAMS=8 -e ALLOW_PRIVATE_MEDIA=0 -e ALLOW_PRIVATE_FETCH=0 -v "$PWD/hongguo-data:/app/data" --restart unless-stopped --read-only --tmpfs /tmp --security-opt no-new-privileges --cap-drop ALL hongguo-web
```

> 占位符拒绝启动在应用启动层（`start.mjs`）生效，与是否使用 compose 无关；空 `TOKEN` 会进入受限只读白名单模式，请务必显式传入自己的长随机口令。

## 轻量热更新（OTA）

镜像发布之后，网页端、server 端代码和内置 JS 源（`sources/builtin/`）还能继续在线小版本更新，不用等新镜像：设置页检查 GitHub Releases 上的补丁包，校验后写入可写的运行层，重启进程生效。镜像层与出厂基线保持只读，失败自动回滚，也能一键恢复出厂。

### 怎么用

1. 打开「账号 → ⚙ 系统设置」（手机端在 ☰ 菜单 → 账号）；
2. 「检查在线更新」→ 有新版时「立即更新」；
3. 更新写入完成后提示需要重启：`docker compose restart`（compose 默认带 `restart: unless-stopped`，容器重启后会自己起来）；
4. 「恢复为镜像出厂版本」会删除所有补丁并重启，回到镜像自带版本。

自动检查失败、或当前实例无法访问更新源时，可在同一设置页的「手动离线更新」中，从 [Releases](https://github.com/kid941005/hongguo-web/releases/latest) 下载同一版本的 `update-manifest.json` 与 `hongguo-web-patch-<版本>.tar.gz` 后一起选择并上传。手动更新只校验本地文件，不需要配置 `UPDATE_REPO`；它沿用在线更新的发布者验签、清单/文件哈希与大小、路径白名单、语法校验、备份和失败回滚链路。

设置页同时显示：当前生效版本、镜像出厂版本、本次启动是否加载了补丁、上次检查时间、补丁大小与更新历史；下方是更新线路与自动策略。

### 工作方式

- **运行层**：容器根文件系统是只读的。补丁不写 `/app`，而是写 `DATA_DIR/runtime`；启动时由 `server/start.mjs` 用镜像内 `/app/.factory` 的出厂基线物化运行层，再从运行层加载 `server/index.mjs`。
- **补丁内容**：`web/`、`server/` 下的运行文件，以及 `sources/builtin/` 下直接存放的 `*.js` 内置源（不递归、不带 Markdown/JSON/用户源；`server/updater.mjs`、`server/start.mjs` 属引导层，永不参与热更）。补丁是全量文件包而非 diff，天然可重复应用。补丁里的内置源会备份、可回滚，并随出厂基线一起恢复。
- **校验**：manifest 限定 schema / app / 版本格式 / 文件白名单 / 路径穿越；默认要求 manifest 带内置公钥验证通过的 Ed25519 发布者签名（签名覆盖除 `signature` 外的全部字段），然后才信任清单里的摘要；下载包与每个文件都核对 SHA-256 和大小；`.js/.mjs/.cjs` 先 `node --check`，`.json` 先 `JSON.parse`，通过后才原子写入。仅自建源可显式设 `UPDATE_ALLOW_UNSIGNED=1` 关闭验签，不应在公网部署使用。
- **回滚**：应用前备份被覆盖文件并写 `pending`；补丁进程监听成功后立即在 `pending.json` 记下 `readyAt`，观察窗口（默认 20 秒）到期记为生效。观察窗口内被看门狗、编排器或手动再次重启只确认生效、不回滚；只有补丁进程在监听成功前就崩溃退出，下次启动才自动恢复备份。也可在设置页手动「回滚到上一版本」。
- **镜像升级**：默认部署的 `docker-updater` 会自动拉取并健康切换主容器，也可手动执行 `docker compose up -d`（或显式 `docker compose pull && docker compose up -d`）。新的镜像出厂指纹使运行层自动重建，旧 OTA 补丁丢弃，不会盖住新镜像。**OTA 永远不会升级镜像本身**：补丁只改可写运行层，Docker 镜像升级由默认 `docker-updater` 或手动 `pull` 完成；镜像出厂版本只有拉取并运行新镜像才会变。若设置页当前版本与镜像出厂版本都停在旧版，请检查 `docker compose logs docker-updater` 与上文「镜像自动升级」的拉取/回滚记录。
- **安全闸门**：自动应用只在 0 路播放、0 个转码、0 个 HLS 任务时进行；重启前也会再确认一次，避免打断正在看剧的人。

### 更新线路

| 选项 | 行为 |
| --- | --- |
| 自动优选（默认） | 官方优先：先访问 github.com 的 Releases 页面取最新版本（不消耗 API 配额），失败或超时再走 api.github.com。官方都不可用时不回滚到旧版；配置了带 `{url}` 的 `UPDATE_MIRROR_URL` 时用它兜底，否则仅在显式开启 `UPDATE_PUBLIC_MIRRORS=1` 时才依次试内置公共镜像。任何来源返回的清单都必须先通过 Ed25519 验签。不含 `{url}` 的模板不参与取清单。 |
| GitHub 直连 | 只走 github.com / api.github.com，绝不使用任何镜像，适合只信任官方地址的部署。 |
| 镜像加速 | 配置了含 `{url}` 的 `UPDATE_MIRROR_URL` 时，清单与补丁只走该自建代理，不请求官方或内置公共镜像；配置的模板不含 `{url}` 时，先用官方线路取 tag 与清单，补丁只从自建镜像下载；未配置 `UPDATE_MIRROR_URL` 时，清单与补丁都只走内置公共镜像。 |

内置公共镜像依次为 `https://gh-proxy.com/`、`https://gh-proxy.org/`、`https://ghproxy.imciel.com/`，只转发官方 `releases/latest/download/update-manifest.json` 与 release 归档。它们**不是官方的**，可用性不受本项目保证。v0.18.0 起默认关闭，只有显式设置 `UPDATE_PUBLIC_MIRRORS=1` 才参与兜底，并且只接受通过内置发布者公钥验签的清单；详见下方「OTA 信任链」。

### 自动策略

| 选项 | 行为 |
| --- | --- |
| 关闭 | 不自动检查，也不自动更新（仍可手动操作） |
| 仅通知（默认） | 每 `UPDATE_CHECK_INTERVAL_MINUTES` 检查一次，有新版只在设置页提示 |
| 闲时静默 | 只在设定的闲时时段内、且无播放/转码时检查并应用 |
| 实时自动 | 检查到新版即应用（仍需重启进程生效；有播放/转码时等待空闲） |

窗口与间隔可在设置页修改：时段按整点设置（0–23 点，开始与结束相同表示全天，结束早于开始表示延续到次日），默认 03:00–06:00；检查间隔支持 15–1440 分钟的任意整数，默认 360 分钟。自动应用前会复核活跃播放流与转码任务，有任务时延后而不打断观看。

### 发布完整出厂包与补丁（维护者）

CI 在 push `v*` 标签（且 tag 指向的提交已合并进 `origin/main`）时自动完成：只读校验 → 构建并推送镜像（注入 `APP_VERSION`、`UPDATE_REPO`，并在 job Summary 输出不可变 digest）→ 在 `ota-release` 环境中生成三项资产 → 创建同名 GitHub Release 并上传：

| 资产 | 用途 |
| --- | --- |
| `hongguo-web-full-<版本>.tar.gz` | **完整出厂包**。该版本全部 git 跟踪的源码、测试、文档与部署配置，加上生成的 `release.json`、`compose.release.yaml`。用于本地重建同版本出厂镜像，长期归档与审计。 |
| `hongguo-web-patch-<版本>.tar.gz` | OTA 轻量热更新补丁，只含运行文件。 |
| `update-manifest.json` | OTA 清单（含文件哈希与 Ed25519 签名），与上面的补丁配套。 |

完整包与补丁分工不同：完整包是**每版都可独立构建、独立作为出厂版本**的来源快照（构建时注入该版本 `APP_VERSION`，见「用完整出厂包本地构建」）；它不是 OTA 输入，不要上传到「手动离线更新」。OTA 补丁只覆盖可写运行层，仍需从对应版本或更新版本的镜像运行，不能代替升级镜像。

**已发布的 Release 资产不可变**：Release 已存在时 CI 逐资产（完整包、补丁、清单）下载并比对 SHA-256，完全一致则跳过并成功，不一致则失败退出并保留旧资产，绝不使用 `--clobber`；只有缺失的资产才补传（同样不带 `--clobber`）。v0.28.0 之前的 tag 提交不含完整包生成步骤，历史版本如需补发，须按该 tag 的源码手动生成后再作为缺失资产上传，不要覆盖任何已有资产。

手动发布时先在干净的仓库检出上生成完整包与补丁，再创建 Release（签名私钥通过 `OTA_SIGNING_KEY` 环境变量提供，不要写进命令历史或仓库）：

```bash
node scripts/make-full-package.mjs --version 0.28.0 --repository kid941005/hongguo-web --out dist
node scripts/make-update-manifest.mjs --version 0.28.0 --out dist
gh release create v0.28.0 dist/hongguo-web-full-0.28.0.tar.gz dist/hongguo-web-patch-0.28.0.tar.gz dist/update-manifest.json --title "v0.28.0" --generate-notes
```

`make-full-package.mjs` 默认从当前干净的 git 工作树取 `git ls-files`、`HEAD` 与提交时间，工作树有未提交改动会拒绝生成；`release.json` 记录版本、tag、仓库、提交与提交时间。CI 在固定 Node 容器内通过 `--commit`、`--source-date-epoch`、`--files-from` 传入宿主机 runner 的 git 元数据。归档固定文件模式、属主与 mtime（取提交时间），按路径排序，同一输入得到相同字节；生成文件不要手改。

若 Release 已存在且只缺资产，可先下载已发布资产核对 SHA-256，再用不带 `--clobber` 的 `gh release upload v<版本> <缺失文件>` 补传；内容不一致时请提升版本号重新发布，不要覆盖旧资产。

约束：版本号用纯 `x.y.z`（不要预发布后缀），Release tag 为 `v<版本>`，manifest 内的 SHA-256 必须与实际补丁包一致。

### 发布与供应链保护（管理员 / 维护者）

工作流 [.github/workflows/docker.yml](.github/workflows/docker.yml) 的当前护栏（仓库文本层面；**GitHub 仓库实际保护规则需管理员在线核实，离线无法确认是否已配置**）：

- **触发与并发**：`push main`、`push v*`、`workflow_dispatch`。顶层 `concurrency` 按 `github.ref` 分组、`cancel-in-progress: false`；`release` job 另有全局互斥 `concurrency: group: ota-release`（同样不取消进行中）。
- **镜像推送范围**：`image` job 仅在 `refs/heads/main` 或 `push` 的 `refs/tags/v*` 上运行；其他分支或 tag 的手动 dispatch 只跑只读 `verify`，不推送任何标签。非 tag 的标签计算只接受 `main → :edge`，其他分支直接失败退出。tag 的 `v<主>.<次>.<修>` 格式先由 `verify` 校验，非法 tag 不会进入构建。
- **OTA 发布门禁**：`release` job 只在 `push` 的 `refs/tags/v*` 上运行，绑定 GitHub Environment `ota-release`；在接触 `OTA_SIGNING_KEY` 之前先 `git fetch origin main` 并执行 `git merge-base --is-ancestor "$GITHUB_SHA" refs/remotes/origin/main`，非 `origin/main` 祖先的 tag 提交直接失败，不会生成签名。签名密钥只注入 `release` job 的签名步骤环境，不暴露给 `verify` / `image`。
- **完整出厂包随每版发布**：每个包含本功能的 `v*` tag 的 `release` job 都生成 `hongguo-web-full-<版本>.tar.gz` 并作为第三项 Release 资产；它取自同一 tag 提交的全部跟踪文件，不依赖 OTA 签名密钥，也不参与热更新。
- **发布资产不可变**：已存在的 Release 资产（完整包、补丁、清单）按 SHA-256 比对，一致跳过、不一致失败，绝不 `--clobber`。
- **镜像验收用 digest**：以 `image` job Summary 输出的 `ghcr.io/...@sha256:<digest>` 为准；可变 tag 只是别名。

**管理员必须完成的仓库侧配置（本仓库代码无法替代，当前是否已配置未离线核实）：**

1. **Settings → Environments**：创建名为 `ota-release` 的 Environment；配置 **Required reviewers**（受信发布者/审批人）以及部署分支/标签限制（只允许受保护分支与 `v*` 标签部署）。把 `OTA_SIGNING_KEY` 配置为该 Environment 的 Secret（或组织级受保护 Secret），不要放在所有 job 都能读取的普通仓库 Secret 中。未配置审批人的同名环境不提供保护。
2. **Settings → Rules → Rulesets（Tag ruleset）**：为 `v*` 标签启用 Ruleset，限制创建 tag 的主体（仅受信发布者或受信 GitHub App），禁止更新（update）与删除（delete）已存在的 `v*` tag，阻止非受信协作者在未合并分支上打发布 tag。
3. 保持默认分支保护（`main` 仅经受审核 PR 合并），否则主线祖先校验不能保证 tag 提交经过审核。
4. 发布后核对：`release` job 成功、`verify`/`image` 与 `release` 使用同一 tag 提交、`image` job Summary 的 digest 已记录并用于部署固定。

> 说明：GitHub 对同一 job 级并发组已有运行中任务时，新进入的任务为 pending，旧的 pending 会被新 pending 取代；`ota-release` 中被取代的 tag 重新运行即可安全补发（资产不可变，不会覆盖）。

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| UPDATE_REPO | 镜像内写入的 `owner/repo` | 从 GitHub Releases 取最新补丁；置空则只认 `UPDATE_MANIFEST_URL` |
| UPDATE_MANIFEST_URL | 空 | 直接指定 `update-manifest.json`（自建源 / 内网） |
| UPDATE_MIRROR_URL | 空 | 自建/第三方加速线路。含 `{url}` 时把目标官方地址整段拼在其后（可代理清单与补丁）；否则按 `{tag}` / `{asset}`（或 `base/{tag}/{asset}`）替换，只用于加速补丁归档，清单仍需官方线路可达 |
| UPDATE_PUBLIC_MIRRORS | 0 | 默认关闭内置公共镜像，只保留官方或你配置的 `UPDATE_MIRROR_URL`；设为 `1` 才在官方与自建线路都不可用时依次尝试内置公共镜像（仍需验签）；「GitHub 直连」始终只用官方 |
| UPDATE_GITHUB_TOKEN | 空 | GitHub Token：私有仓库必需；公共仓库遇到 API 限流时也可配置以提高配额。只发给 api.github.com |
| UPDATE_AUTO | 1 | `0` 关闭自动检查（手动检查/更新仍可用） |
| UPDATE_CHECK_INTERVAL_MINUTES | 360 | 自动检查间隔（15–1440） |
| UPDATE_HEALTHY_DELAY_SECONDS | 20 | 重启后的生效确认窗口：监听成功后存活该时长记为生效；窗口内再次重启不回滚，只有监听成功前的启动失败才回滚 |
| UPDATE_RESTART | 1 | `0` 时不主动退出进程，只提示需要重启（交给外部编排） |
| UPDATE_RUNTIME_DIR | DATA_DIR/runtime | 运行层目录 |
| UPDATE_FACTORY_DIR | 镜像内 /app/.factory | 出厂基线目录 |

### 常见问题

**更新时报 `EROFS: read-only file system, copyfile ... -> '/app/server/xxx.ota-*'`**
容器绕过了镜像默认的启动命令 `node server/start.mjs`（常见于旧 compose 里的 `command:` 或 NAS 的「执行命令」），OTA 拿不到可写运行层，补丁就会写到只读的 `/app` 并失败。v0.15.2 起 `server/index.mjs` 检测到这种直接启动会自动转交 `start.mjs`，拉取新镜像即可；自定义启动命令时请保持镜像默认 `CMD`，不要覆盖。

**旧镜像 OTA 后启动报缺少 `MAX_ARCHIVE_BYTES` 导出？**
v0.18.0 / v0.19.1 等旧镜像的引导层只转发 `server/updater.mjs` 的导出，当时体积上限常量没有导出。修复后上限独立在 `server/update-limits.mjs`，由 `http.mjs` 与 `updater.mjs` 直接导入，旧引导无需认识这些名称；该修复随 OTA 补丁生效，不需要先拉新镜像。

**检查更新 / 应用更新失败：`下载失败：HTTP 403`，或 `网页线路也失败：下载失败：fetch failed`**
GitHub 未认证 API 按出口 IP 限 60 次/小时；即使走不消耗 API 配额、优先取 Releases 页面的网页线路，github.com 或 release 资产也可能被当前网络出口拦截/超时。v0.17.4 起「自动优选」在官方网页与 API 都失败后，会尝试带 `{url}` 的自建镜像读取清单、下载补丁；v0.18.0 起内置公共镜像默认关闭，只有显式设置 `UPDATE_PUBLIC_MIRRORS=1` 才会依次尝试内置公共镜像（清单仍须通过内置公钥验签），也可以直接选「镜像加速」。若仍失败，可换时段重试、设置 `UPDATE_GITHUB_TOKEN` 提高 GitHub API 配额，或把 `UPDATE_MIRROR_URL` 指向你信任且支持 `{url}` 的加速服务。

**v0.18.0 起公共加速默认关闭并强制验签。** 引导层不随 OTA 补丁下发，旧镜像须先拉取一次新镜像（`docker compose pull && docker compose up -d`，NAS 用对应的「拉取镜像并重建容器」）才能得到签名校验与安全修复。临时直连困难可配置 `UPDATE_GITHUB_TOKEN` 让官方 API 兜底通过（v0.16.2+ 才有 API 兜底，v0.15.x 请直接换新镜像）。

### 边界

- 只热更 `web/` 与 `server/` 运行代码，**不更新镜像、Node、ffmpeg、原生依赖或 `package.json`**；这类变更仍要发新镜像。
- 引导层（`server/updater.mjs`、`server/start.mjs`）不可热更，保证任何坏补丁都能启动并回滚；更新器自身的修复只能通过拉取新镜像交付，不能靠 OTA 修改旧镜像。
- 发布清单用 Ed25519 签名，镜像内置受信公钥（key id `hongguo-ota-2026-12`），默认所有来源（包括自建镜像和公共加速）都必须验签；缺少签名、算法/密钥不匹配、签名失败或任何清单字段被改都会拒绝更新。SHA-256 仍用于校验传输完整性与文件内容。私钥只存在受保护的 GitHub Environment `ota-release` 中的 CI Secret `OTA_SIGNING_KEY`（仅 `release` job 的签名步骤可见），不进入镜像或仓库。`UPDATE_ALLOW_UNSIGNED=1` 只供自建发布者明确选择无签名信任，公网部署不应开启。
- 应用补丁后必须重启进程才会生效；`/health` 的 `update.available` 可用于外部监控。

## 配置

所有变量都能写在 [compose.yaml](compose.yaml)（或 [compose.host.yaml](compose.host.yaml)）的 `environment` 里，**直接修改文件**后 `docker compose up -d` 生效；compose 文件不使用 `.env`、`env_file` 或 `${VAR}` 变量插值，所有值直接写死。容器运行时仍按同名进程环境变量读取这些值。

### 常见定制

| 需求 | 做法 |
| --- | --- |
| 换端口（bridge） | 直接改 `compose.yaml`：`ports` 的宿主机端口、容器端口与 `environment.PORT` 三处一起改（默认 `127.0.0.1:8787:8787` 与 `PORT: "8787"`），再 `docker compose up -d` |
| 换端口（host） | 直接改 `compose.host.yaml` 的 `PORT`（默认 `"8787"`），再 `docker compose -f compose.host.yaml up -d` |
| 改数据目录 | volumes 左边改成目标路径，如 `/volume1/docker/hongguo-data:/app/data` |
| 加访问口令 | 把 `TOKEN` 的占位符 `CHANGE_ME_ACCESS_TOKEN` 改成自己的长随机口令（占位符未改会拒绝启动）：整站都要口令，未带口令时只显示登录页（界面外壳也不给），也可用 `?at=<口令>` 打开一次；输入后浏览器会记住（刷新/新标签页无需重输） |
| 对外暴露（局域网/公网/NAS） | 必须先把 `TOKEN` 改成自己的长随机口令；bridge 模式再把 `compose.yaml` 的 `ports` 宿主机地址从 `127.0.0.1` 改为 `0.0.0.0`（`"0.0.0.0:8787:8787"`），host 模式把 `compose.host.yaml` 的 `HOST` 从 `"127.0.0.1"` 改为 `"0.0.0.0"`；建议再加 HTTPS 反向代理与防火墙 |
| 启用核显硬编（QSV） | 在基础 compose 上叠加 `compose.gpu.yaml`：`docker compose -f compose.yaml -f compose.gpu.yaml up -d`（host 模式：`docker compose -f compose.host.yaml -f compose.gpu.yaml up -d`）；先按宿主机修改该文件里的 `group_add` GID |
| 放大并发播放 | `MAX_STREAMS: "12"` |
| 低配机器省 CPU | `HONGGUO_HEVC_TRANSCODE: "0"`（关闭 1080P 转码） |
| 关闭官方 SDK 取址 | `HONGGUO_SDK_PLAYBACK: "0"` |
| 允许代理内网媒体 | 同时设 `ALLOW_PRIVATE_MEDIA: "1"` 与 `MEDIA_PRIVATE_ALLOWLIST`（如 `192.168.1.20,media.example.com` 或 `.example.com`）；默认拒绝，只开总开关不配白名单仍全部拒绝（防 SSRF） |
| 改时区 | `TZ: "Asia/Shanghai"` |
| 固定版本 | 镜像改成 `:0.30.0`，并删除/注释 `docker-updater` 服务以免被自动替换 |
| 保护红果同步凭据 | 可选在 compose 的 `environment` 直接设置 `HG_ACCOUNT_KEY`（32 字节随机值的 64 位 hex 或 base64url）。未设置时首次启动在 `DATA_DIR` 生成 `account.key`（0600）。该服务端主密钥用于加密已连接红果账号的登录凭据，请随数据目录一并备份，不要提交到公开仓库；更换前先断开旧连接，密钥丢失或更换后旧密文无法解密，只能恢复原密钥或清除旧连接后重新扫码 |
| 开启在线热更新 | 设置 → 系统设置；补丁源默认取镜像内 `UPDATE_REPO` 指向的 GitHub Releases |

<details>
<summary><b>完整环境变量</b>（点击展开）</summary>

### Docker 镜像自动升级（仅 `docker-updater` 服务）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| DOCKER_SOCKET | /var/run/docker.sock | 宿主机 Docker Engine Unix socket 路径；必须与更新器 `volumes` 的容器内目标路径一致 |
| DOCKER_UPDATE_DISABLED | 0 | 设为 `1` 关闭检查（更新器保持空闲等待信号，不进入重启循环） |
| DOCKER_UPDATE_CHECK_INTERVAL_MINUTES | 30 | 两次检查的间隔，1–10080 分钟 |
| DOCKER_UPDATE_START_DELAY_SECONDS | 30 | 启动后首次检查延迟，0–3600 秒 |
| DOCKER_UPDATE_HEALTH_TIMEOUT_SECONDS | 180 | 新容器等待 Docker `healthy` 的上限，5–1800 秒；超时回滚旧容器 |
| DOCKER_UPDATE_STOP_TIMEOUT_SECONDS | 15 | 停止旧容器的优雅超时，1–120 秒 |
| DOCKER_UPDATE_IMAGE | ghcr.io/kid941005/hongguo-web:latest | 要跟随的带标签镜像引用；会先拉取再比较镜像 ID，不支持 digest |
| DOCKER_UPDATE_CONTAINER | hongguo-web | 被更新的主容器名；与 compose 的 `container_name` 一致 |
| DOCKER_UPDATER_CONTAINER | hongguo-web-updater | 更新器自身容器名，用于自升级；与 compose 的 `container_name` 一致 |
| DOCKER_UPDATE_NO_HEALTH_GRACE_SECONDS | 3 | 目标容器没有 Docker healthcheck 时，需持续 running 的观察秒数 |
| DOCKER_UPDATE_REQUEST_TIMEOUT_MS | 15000 | Docker Engine API 单次请求/无响应超时；镜像拉取固定最长 180 秒无响应 |
| DOCKER_UPDATE_POLL_MS | 1500 | 等待新容器健康状态的轮询间隔，10–60000 毫秒 |

主应用 `hongguo-web` 不读取以上任何变量，也不需要挂载 Docker socket。

### 基础与访问

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| PORT | 8787 | 容器内监听端口 |
| HOST | 0.0.0.0 | 监听地址 |
| DATA_DIR | /app/data | 配置、用户源、缓存、账号库目录；必须可写并挂到宿主机 |
| SOURCES_DIR | /app/sources/builtin | 内置源目录，镜像自带。启用 OTA 运行层后，未设置或仍为镜像默认值时自动改读运行层内的 `sources/builtin/`（可被补丁更新）；显式配置为其他路径时保留该自定义目录 |
| TOKEN | 空（compose 为占位符 `CHANGE_ME_ACCESS_TOKEN`） | 访问口令。设置后整站（页面与所有 /api/*）都需 `Authorization: Bearer <TOKEN>` 或 `?at=<TOKEN>`，未带口令的页面请求只返回一张登录页；浏览器输入口令后会同步 `hg_access` Cookie 记住页面访问（仅整页 GET/HEAD 文档，刷新/新标签页不用重输；`/api/*` 仍只认 Authorization 头或 `?at=`，不认 Cookie）。**占位符拒绝启动**：`start.mjs` 在启动任何角色前校验 `TOKEN`（去除首尾空白后匹配），若仍是 `CHANGE_ME_ACCESS_TOKEN`（或 `CHANGE_ME` / `REPLACE_ME` 及其下划线后缀的占位形式，大小写不敏感）会向 stderr 输出 JSON（`event: token_placeholder_rejected`）并以退出码 1 退出，不监听端口、不写数据。显式留空/未设置时进程可启动，但进入受限只读白名单模式（默认拒绝）：只放行无状态公开浏览/播放（`/api/home`、`/api/category`、`/api/recommend`、`/api/detail`、`/api/search`、`/api/play`、`/api/play/fallback`、`/api/stream/*`、`/api/tc/*`、`/api/media`、`/api/hls`、`GET /api/sources` 列表）、`/health` 与静态/PWA 资产；所有非 GET/HEAD 的 `/api` 写（含 for-you、auth、me、sources/active）以及账号/我的数据、源日志与健康检查、update、downloads、alerts、prewarm、cache 等敏感管理读一律 403 PROTECTED（不因来源是回环/私网而放行）。需要使用账号、源管理、缓存、更新等任何写/管理功能或对外暴露必须设置长随机口令；compose 默认只绑定宿主机回环 `127.0.0.1` |
| TRUST_PROXY | 空 | 仅设为 1/true/yes 时，且 TCP 对端命中显式 `TRUSTED_PROXIES`，才从 `X-Forwarded-For` 从右往左解析真实客户端。未配置受信代理时始终使用 TCP 对端地址，不默认信任私网，也不取 XFF 最左项 |
| TRUSTED_PROXIES | 空 | 逗号分隔的可信反向代理 IP 或 CIDR（如 `172.18.0.0/16,127.0.0.1`）；仅在 `TRUST_PROXY=1` 时生效。应只列出你的实际代理地址，并让代理覆盖而非追加不可信的 XFF |
| RATE_BUCKETS_MAX | 10000 | 登录/敏感接口限流键的桶容量上限；桶满时淘汰最旧的过期/空闲键，避免伪造大量地址使内存增长 |
| HG_ACCOUNT_KEY | 空（自动生成 `DATA_DIR/account.key`） | 可选，红果官方账号同步的服务端主密钥：32 字节随机值的 64 位 hex 或 43/44 位 base64url（可带一个 `=`）。未设置时首次启动在数据目录原子生成 `account.key`（非 Windows 校验 0600）；已有密钥文件格式或权限不对会显式报错，不会悄悄换钥。密钥不会下发给浏览器、API 或日志；更换前先断开旧连接，丢失后旧连接密文无法解密，需恢复原密钥或用 `DELETE /api/me/hongguo` 清除旧连接再重新扫码 |

### 多核与目录缓存

`WEB_CONCURRENCY` 大于 1 时启用共享端口边缘集群：1 个内部 backend 负责账号库、源管理、媒体代理、转码、下载、OTA、监控等全部有状态与写操作；N 个只读边缘 worker 通过 Node cluster 共享公共 `PORT`，只本地直出已鉴权的 `GET/HEAD` 目录接口（home/category/recommend/detail/search），其余请求由边缘代理到内部 backend。公共读请求按边缘看到的真实 TCP 对端 IP 限流，客户端伪造的 `X-Forwarded-For` 不生效。实测 4 个读副本相对单进程约 1.3–2.05×（共享测试机轮间波动明显），建议从 2–4 开始按实际核数与压测调整，不承诺线性。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| WEB_CONCURRENCY | 1 | 对外只读边缘 worker 数；`1` 为单进程。大于 1 时另起 1 个内部 backend，内存/缓存预算按副本数分摊 |
| CATALOG_CACHE_DIR | DATA_DIR/catalog-cache | 目录公共数据（home/category）持久磁盘缓存目录；`0` 关闭磁盘缓存（仅内存缓存）。集群模式为每个副本使用独立分片，启动时清理不再属于当前拓扑的旧分片 |
| CATALOG_CACHE_MAX_ENTRIES | 512 | 磁盘缓存总条目预算；集群模式在 backend 与各只读副本间均分 |
| CATALOG_CACHE_MAX_BYTES | 33554432 | 磁盘缓存总字节预算（32MiB）；集群模式均分，启动扫描即按当前预算淘汰超限旧条目 |
| CATALOG_CACHE_MAX_ENTRY_BYTES | 262144 | 单条磁盘缓存上限（256KiB），且不超过分片字节预算；超限条目跳过不写盘 |

### 解密缓存与日志

内置红果播放流在服务端解密后可落盘，后续同一集直接按 Range 从磁盘直出；起播 3 秒后会静默预热下一集。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| EPISODE_CACHE | 1 | 0 关闭解密落盘缓存与预热 |
| EPISODE_CACHE_MAX_FILES | 30 | 最多保留的完整分集文件数 |
| EPISODE_CACHE_MAX_BYTES | 2147483648 | 缓存目录总字节上限（2GB） |
| EPISODE_CACHE_MAX_FILE_MB | 512 | 单个分集文件上限（MB） |
| EPISODE_CACHE_TTL_HOURS | 24 | 缓存有效期（小时），0 表示不过期 |
| EPISODE_CACHE_CONCURRENCY | 1 | 同时下载 / 预热任务数 |
| EPISODE_CACHE_DIR | DATA_DIR/episode-cache | 缓存目录 |

### 播放与清晰度

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| MAX_STREAMS | 6 | 内置红果解密流最大并发（compose 预置 8） |
| ALLOW_PRIVATE_MEDIA | 空 | 媒体内网总开关：仅当设为 `1` 且目标主机命中 `MEDIA_PRIVATE_ALLOWLIST` 时，才允许 /api/media、/api/hls 代理该内网主机；默认拒绝 |
| MEDIA_PRIVATE_ALLOWLIST | 空 | 配合 `ALLOW_PRIVATE_MEDIA=1`：逗号分隔的精确主机名（如 `192.168.1.20`、`nas.lan`），或以 `.` / `*.` 开头的域名后缀（如 `.example.com`，按 DNS 标签边界匹配后缀自身及子域）。只匹配 URL 主机名、不看 userinfo/端口/路径；每次重定向都重新判定。留空时即使总开关为 1 也一律拒绝内网媒体 |
| MEDIA_IDLE_TIMEOUT_MS | 20000 | 媒体上游读取空闲超时（毫秒，钳制在 50–600000）；非法值回退默认。下游播放端背压（读得慢）不算上游空闲，不会误杀 |
| ALLOW_PRIVATE_FETCH | 空 | 1 允许 JS 源 fetch 与按 URL 导入源访问内网 |
| HONGGUO_DEVICE_ID | 空 | 钉死红果播放通道匿名设备号（10–20 位数字） |
| HONGGUO_INSTALL_ID | 空 | 配合 HONGGUO_DEVICE_ID 的 install id |
| HONGGUO_OFFICIAL_UNSIGNED | 空 | 1 改用旧的「无签名 + 注册身份」取址；仅上游确已关闭签名校验时使用 |
| HONGGUO_CURRENT_APP | 1 | currentApp 协议通道：preload → SDK → video_tab → 单集 video_model → 旧链；`first` 优先单集，`0` 关闭 video_tab 与单集 |
| HONGGUO_HEVC_TRANSCODE | 1 | 0 关闭「客户端不支持 HEVC 时」的 1080P 服务端转码，1080P 只给原始 HEVC 直连（支持 HEVC 的浏览器始终直连原片） |
| HONGGUO_MODEL_CACHE_MAX | 512 | 官方播放模型缓存条目上限（最小 16） |
| HONGGUO_SDK_PLAYBACK | 1 | 官方 SDK v5 取址开关 |
| HONGGUO_SDK_TIMEOUT_MS | 45000 | 单次 SDK 取址超时（毫秒） |
| HONGGUO_SDK_CONCURRENCY | 2 | SDK 取址并发上限 |
| HONGGUO_PYTHON | python3 | SDK 子进程使用的 Python 解释器 |
| SDK_CACHE_DIR | DATA_DIR/sdk-cache | SDK 素材与设备身份缓存目录 |

### 服务端转码

浏览器没有 VVC（H.266）解码器；1080P 是 HEVC、中间档是 VVC、360P 是 H.264。默认用 libx264 软编；有 Intel/AMD 核显的 NAS 可用 QSV / VAAPI，有 NVIDIA 显卡可用 NVENC，明显降低 CPU 占用。支持 HEVC 的浏览器请求 `/api/play` 时带 `hevc=1`，自动档/1080P 返回原片直连（`/api/stream`），不再二次转码；不支持或未声明 HEVC 的客户端仍由服务端转成 H.264 HLS，VVC 档始终走服务端转码。硬编（QSV / VAAPI / NVENC / auto）会异步做小样本试编，编码器不可用或缺少对应设备时自动回退 x264；探测为异步单飞，不阻塞事件循环。`/health` 的 `transcodeEncoder` 显示实际编码器。

VAAPI 使用显式 VBR（`-rc_mode VBR -b:v 5000k -maxrate 6000k -bufsize 12000k`），避免只给 `-qp` 时落入 CQP 导致码率上限失效；x264 / QSV 的码率上限同步从 2500k/5000k 提升到 6000k/12000k，减轻 1080P 重编码的块状失真。可用 `TRANSCODE_MAXRATE` / `TRANSCODE_BUFSIZE` / `TRANSCODE_VAAPI_BITRATE` 覆盖。NVENC 使用 `h264_nvenc`，需要宿主机 NVIDIA 驱动与容器 GPU 运行时（如 `--gpus all`）；`compose.gpu.yaml` 仅用于 Intel/AMD 的 `/dev/dri`，NVIDIA 部署请按自己的运行时额外透传 GPU。

**默认 compose 与 GPU override**：基础 `compose.yaml` / `compose.host.yaml` 明确设置 `TRANSCODE_ENCODER: "x264"`，不映射任何设备、不 `group_add` GPU 组，因此无核显主机不会因缺少 `/dev/dri` 而容器创建失败。有 Intel/AMD 核显时使用可选 [compose.gpu.yaml](compose.gpu.yaml) 叠加：

```bash
# bridge 网络
docker compose -f compose.yaml -f compose.gpu.yaml up -d
# host 网络（compose.host.yaml 的 network_mode: host 保持不变）
docker compose -f compose.host.yaml -f compose.gpu.yaml up -d
```

`compose.gpu.yaml` 提供 `devices: /dev/dri:/dev/dri`、数值 `group_add`（`"44"` video 组、`"107"` render 组）与 `TRANSCODE_ENCODER: "qsv"`；**不读 `.env`、不使用变量插值**。不同宿主机的 render GID 可能不同：请直接修改 `compose.gpu.yaml` 里的数值，用 `stat -c '%g' /dev/dri/renderD128` 查 render GID、`getent group video | cut -d: -f3` 查 video GID。AMD 或部分老 Intel 核显可把该文件的 `TRANSCODE_ENCODER` 改为 `"vaapi"`，不确定用 `"auto"`（nvenc→qsv→vaapi→x264）。宿主机根本没有 `/dev/dri` 时不要叠加该文件（否则容器会在设备映射阶段失败）；叠加后若硬编探测不可用，应用仍会自动回退 x264。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| FFMPEG_PATH | ffmpeg | 服务端转码用 ffmpeg；官方镜像已装 |
| TRANSCODE_ENCODER | x264 | `x264` / `qsv` / `vaapi` / `nvenc` / `auto`（nvenc→qsv→vaapi→x264） |
| VAAPI_DEVICE | /dev/dri/renderD128 | VAAPI 渲染节点；节点不同时改这里 |
| TRANSCODE_MAXRATE | 6000k | 视频码率上限（x264 / QSV / VAAPI / NVENC 通用） |
| TRANSCODE_BUFSIZE | 12000k | 视频码率缓冲区（x264 / QSV / VAAPI / NVENC 通用） |
| TRANSCODE_VAAPI_BITRATE | 5000k | VAAPI VBR 目标码率 |
| TRANSCODE_NVENC_PRESET | p4 | NVENC 预设（p1 最快 … p7 最慢、质量更高） |
| TRANSCODE_NVENC_CQ | 23 | NVENC VBR 恒定质量（数值越小质量越高） |
| TRANSCODE_PRESET | superfast | x264 预设；追求画质可设 veryfast，极低配可设 ultrafast |
| TRANSCODE_THREADS | 0 | x264 每路线程数；0=自动。4 路 1080P 建议设 1，仅 x264 生效 |
| TRANSCODE_MAX_INPUT_BYTES | 100663296 | 单集转码输入上限（96MB） |
| TRANSCODE_MAX_CONCURRENT | 2 | 同时转码任务上限；compose 预置 4 |
| TRANSCODE_QUEUE_WAIT_MS | 8000 | 槽位排满时最长排队等待毫秒；0 立即返回 503 |
| TRANSCODE_READ_TIMEOUT_MS | 60000 | 单次读取上游停滞超时 |
| TRANSCODE_JOB_TIMEOUT_MS | 600000 | 单个转码任务硬超时（最小 60000） |
| HLS_TC_TTL_MS | 1800000 | 转码产物保留时长（30 分钟） |
| HLS_TC_IDLE_MS | 300000 | 无人观看自动取消阈值（默认 5 分钟，最小 20000）；回收后再次请求清单或分片会按需自动重建同一转码任务，不再直接裸 404 |
| HLS_TC_FIRST_SEGMENT_WAIT_MS | 25000 | 请求清单时等待首个分片就绪的最长毫秒数（最小 50）；超时返回 `BUSY` 与 `retryAfter`，任务继续保留供重试 |
| HLS_TC_SWEEP_INTERVAL_MS | 15000 | 空闲取消与过期任务清扫间隔（毫秒，最小 10） |
| HLS_TC_CACHE_DIR | `DATA_DIR/hls-cache` | 已完成转码产物的跨重启持久缓存目录（独立于临时任务目录，停服/重启不删除） |
| HLS_TC_CACHE_TTL_MS | 86400000 | 持久转码缓存有效期（默认 24 小时，范围 60 秒–30 天）；命中会刷新最近访问时间 |
| HLS_TC_CACHE_MAX_BYTES | 2147483648 | 持久转码缓存总量上限（默认 2GB，按最近访问时间 LRU 回收；`0` 关闭持久缓存） |

已落盘的初始化段与分片按不可变内容提供，支持 `ETag`/`304`、`Range`/`206`/`416`、`HEAD` 与私有长期缓存；清单请求与真实存在的分片请求才会刷新任务活跃时间，反复请求不存在分片不能绕过无人观看回收。转码任务被空闲回收或产物过期后，只要最近一次清单请求的上下文仍在，再次请求该档位清单或分片会按需自动重建同一任务（无需手动清缓存或重开页面）。

完整转码结束的剧集会原子发布到独立的持久 HLS 缓存（默认 `DATA_DIR/hls-cache/<集id>-<档位>`，单集占用取决于档位与时长，受 `HLS_TC_CACHE_TTL_MS` 与 `HLS_TC_CACHE_MAX_BYTES` 约束）。进程重启或内存任务回收后，同集同档直接复用磁盘上的清单、初始化段与分片，不重新取流、不启动 ffmpeg；每次命中生成新的代次，旧 URL 不复用。缓存键只含集 id 与档位，上游内容替换后如需立即重转请清空该缓存目录；当前实例仍引用的条目不会被 LRU 删除。

ffmpeg 可用性、硬编码器（QSV/VAAPI/NVENC）探测均为异步单飞（并发调用共享同一个探测子进程，不再 `execFileSync` 阻塞事件循环）；`/api/play` 与转码清单请求会 `await` 真实探测结果，`/health` 只读已缓存结果（未完成时标记 pending 并暂报配置值），`HEAD` 不触发转码或探测。

### 下载到 NAS

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| DOWNLOAD_DIR | downloads | 默认保存子目录（相对 DATA_DIR）；也可在下载面板里随时改，支持多级如 `短剧/红果` |
| DOWNLOAD_CONCURRENCY | 1 | 同时下载的任务数；NAS 性能富余可调大 |
| DOWNLOAD_MAX_EPISODES | 2000 | 单个下载任务最多包含多少集（默认覆盖 1000 集以上的短剧；只下一集不受整部剧集数影响；更长的剧可自行调大，例如 3000） |
| DOWNLOAD_FOLDER_SUFFIX | 空（关） | 设为 `1` 恢复旧版目录命名：每个任务一个 `<剧名>-<随机后缀>` 目录；默认同一部剧共用一个 `<剧名>` 目录 |
| DOWNLOAD_MERGE_COMPAT | 1 | 分集编码/分辨率/像素格式/帧率/SAR/音频参数不一致时，默认逐集归一化为 H.264 + yuv420p + AAC 48kHz 双声道（无音轨补静音）再合并；设为 `0` 恢复旧行为（不一致时跳过合并、只保留每集文件） |
| FFMPEG_PATH | ffmpeg | 合并长视频与第三方源取流使用的 ffmpeg |
| FFPROBE_PATH | 与 ffmpeg 同目录 | 校验分集编码 / 分辨率 / 时长；缺失时跳过合并 |
| DOWNLOAD_BASE_URL | 空（用 `http://127.0.0.1:<PORT>`） | 下载第三方 JS 源时 ffmpeg 访问本站代理的地址；容器内一般不用改 |
| DOWNLOAD_FFMPEG_TIMEOUT_MS | 1800000 | ffmpeg 子进程默认超时（毫秒，默认 30 分钟）；第三方源单集下载使用该超时，超时终止并清理临时文件 |
| DOWNLOAD_MERGE_TIMEOUT_MS | 3600000 | 合并长视频的 ffmpeg 超时（毫秒，默认 60 分钟）；超时终止并保留已下载的每集文件 |
| DOWNLOAD_MAX_EPISODE_MB | 4096 | 第三方源单集下载结果大小上限（MB，默认 4096）；超限丢弃并报错 |
| DOWNLOAD_MAX_MERGE_MB | 0 | 合并输出大小上限（MB）；`0` 表示自动取 `DOWNLOAD_MAX_EPISODE_MB × 本次已下载集数`；预计或实际超过上限时拒绝合并并保留每集文件 |
| DOWNLOAD_MIN_FREE_MB | 512 | 下载与合并前要求数据卷保留的最小剩余空间（MB）；不足时拒绝/中止，合并失败保留每集文件 |
| DOWNLOAD_FFMPEG_POLL_MS | 500 | ffmpeg 进度与超时轮询间隔（毫秒，最小 50） |
| DOWNLOAD_THREADS | 4 | 内置红果单任务的并发分块线程数默认值（1–8）；每个任务可在下载弹窗覆盖。JS 源固定 1 线程 |
| DOWNLOAD_NFO | 1 | 下载完成后是否自动在唯一任务目录生成 NFO 与本地封面；设为 `0` 仅关闭自动生成，仍保留「有合集只留合集、否则保留分集」的目录整理，且可在任务面板手动生成或刷新 |

### JS 源沙箱与监控

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| SOURCE_WORKER_MAX_OLD_MB | 64 | 每个源线程 V8 老生代上限（MB，最小 32） |
| SOURCE_WORKER_MAX_YOUNG_MB | 16 | V8 新生代上限（MB，最小 8） |
| SOURCE_WORKER_STACK_MB | 4 | 栈上限（MB，最小 2） |
| SOURCE_WORKER_HEARTBEAT_MS | 1000 | 源子进程心跳上报间隔（毫秒，worker 内钳制在 20–600000）；用于检测源脚本是否卡死事件循环 |
| SOURCE_WORKER_STALL_TIMEOUT_MS | 10000 | 超过该毫秒数未收到心跳判定源进程无响应并强制回收（实际阈值不低于心跳间隔的 3 倍）；下次调用自动重启 worker |
| SOURCE_TIMER_CALLBACK_TIMEOUT_MS | 5000 | 定时器回调（setTimeout / setInterval 回调）执行超时（毫秒，钳制在 50–60000）；回调内死循环或长时间阻塞会被终止回收 |
| SOURCE_AUTO_UPDATE | 1 | 是否启动后台源更新调度器；0 完全关闭。注意：第三方 JS 源默认不自动更新，只有显式开启自动更新的源（且配置 HTTPS 上游地址）才会被检查/更新；内置源随镜像与 OTA 补丁发布，不参与源自身的自动更新调度 |
| SOURCE_UPDATE_INTERVAL_HOURS | 6 | 自动检查间隔（小时，最小 1） |
| SOURCE_UPDATE_START_DELAY_SECONDS | 15 | 启动后首次检查延迟（秒）；到点后仅检查已显式开启自动更新的第三方 HTTPS 源 |
| PLAYBACK_MONITOR | 1 | 定时探针检测内置红果通道；0 关闭 |
| PLAYBACK_MONITOR_INTERVAL_MINUTES | 10 | 探针间隔（分钟，最小 1） |
| PLAYBACK_ALERT_THRESHOLD | 3 | 连续失败多少次判定不可用并告警 |
| ALERT_WEBHOOK_URL | 空 | 状态翻转时 POST JSON，可接钉钉 / 飞书 / Slack |

</details>

## 使用指南

### 浏览与搜索

- **顶栏**：桌面端是「外观 / 账号 / 历史 / 源」四组下拉；手机端收进右上角「☰ 菜单」抽屉，一格一点即达。
- **首页 / 分类**：首页含今日精选 Hero（6 部轮播）与热播片单；分类页分页浏览，支持无限滚动。
- **推荐**：把内置红果四个榜单（热播 / 真人 / 漫剧 / AI）按真实评分合并排序，卡片显示评分。推荐页与猜你喜欢页提供「全部 / 男频 / 女频」受众偏好；跨榜轮流取剧、同一系列只保留一部，选择保存在浏览器 `localStorage` 的 `hg_audience`。
- **猜你喜欢**：协同过滤、相似题材、热门兜底三路信号合并；登录后跨设备一致；同样支持受众偏好。
- **受众偏好的边界**：上游榜单没有可用的性别字段，男频 / 女频由标题与简介关键词在本地估算，仅供参考；只排除确定属于另一侧的剧，无法判断的保留，不保证每部都符合偏好。
- **搜索**：红果内置源按「官网索引 → App 签名通道 → 首页推荐池」三级降级；源下拉选「全部源」可并发聚合，卡片带源名徽标。
- **多源聚合**：各源并发、先回先展示；顶部提示条显示已返回源数、总条数与失败原因。

### 播放

- **控制层**：顶部剧名 / 集数 / 线路 / 分辨率徽标与关闭；中央播放键；底部进度条、播放暂停、±10 秒、音量、倍速、清晰度、选集、连播、上一集、下一集、全屏；2.6 秒无操作自动淡出。控制条淡出后右下角仍常显集数、当前 / 总时长与播放状态。自然播完自动续播下一集时沿用已淡出的状态，不会重新弹出；点按、移动鼠标/触摸或按播放器按键才唤出。
- **操作**：单击画面播放 / 暂停（避开底部控制条区域），双击全屏；空格在 document capture 阶段接管，不会同时触发浏览器滚动。
- **清晰度**：控制条常显解码分辨率；HLS master 多码率源支持自动 / 各档切换并尽量保持位置；单码率 HLS 与 MP4 只显示一种。
- **选集**：详情页选集；播放中可开右侧（手机底部）选集抽屉直接切集；多线路先选线路。
- **多季**：内置红果系列剧在详情页显示「季」选择条，进度按季独立记录；自动连播可跨季衔接下一可播季。
- **倍速**：0.5×–2× 首尾循环（点 1.0× 前进，逗号键反向），刷新和换集保持。iOS Safari 没有 MSE，服务端转码是边转边追加分片的 HLS，原生播放器会当直播流忽略 playbackRate：此时改倍速会自动切到「360P 兼容」直连线路（H.264 完整文件，倍速与拖动都正常），并提示已切换；起播、全屏进出、seek 之后还会自动把倍速重新设回去。桌面端 hls.js 可用时不切档。
- **连播**：默认开启，可点「连播 开 / 关」；关闭后播完停在当前集并落盘进度。当前季最后一集播完后，如果季表里有下一可播季（已上线且有分集），会自动加载该季并从第 1 集续播；只有一季、没有下一季或下一季待上线时停在末集并提示「已播完最后一季」。后台、弹层打开、连播关闭或定时关闭设为「播完本剧」时不会跨季。服务端转码是边转边追加分片的 HLS，只有清单出现结束标记才算真的播完。
- **失败处理**：浮层区分「内容源不可用 / 设备不支持 VVC / 解不了这一档 / 地址可用但播放异常」，给出重试、切 360P 兼容或换源；转码排队时提示并保持原清晰度重试。

### 下载到 NAS

- **入口**：详情页标题下的「⬇ 下载」（完结剧显示「下载全集」，连载剧显示「下载」）；选集里每一集右上角的「⬇」角标可直接下载这一集（沿用上次在弹窗里选的清晰度，默认自动）；「历史」菜单里有「⬇ 下载」可打开任务列表。
- **范围**：默认下载当前线路的全部集数；也可只下「仅当前集」。下载在服务端后台进行，关闭页面、关电脑都不影响。
- **上限**：单个下载任务默认最多 2000 集（可用 `DOWNLOAD_MAX_EPISODES` 调大）；上限按本次实际选择的分集数计算，只下一集不受整部剧有多少集影响。向已有任务追加分集时按累计总数检查。
- **清晰度**：内置红果可选自动 / 1080p / 720p / 540p / 480p / 360p / 兼容（H.264）。同一部剧不同分集可能混 HEVC 与 H.266（VVC），VVC 档会自动改下 360P 兼容版，任务里会写明原因。
- **追加**：同一部剧已经有任务在下载时，再点其它集不会报「该剧已有视频下载中」，而是把这一集追加进正在跑的任务（已经在队列里/已下完的集会自动跳过）。
- **合并**：勾选「合并为一个长视频」时，全部集下载完成后用 ffmpeg 拼接成 `<剧名>.mp4`。分集编码、分辨率、像素格式、帧率、SAR 或音频参数完全一致时走 `-c copy` 无损快路径；任一项不一致时自动走兼容模式（`merged.mode=compat`）：逐集归一化为 H.264 + yuv420p + AAC 48kHz 双声道（分辨率取各集最大、帧率取最高、无音轨补静音），再无损拼接并校验成品时长，分集原文件始终保留。兼容模式峰值磁盘约为原分集 3.2 倍；设为 `DOWNLOAD_MERGE_COMPAT=0` 可恢复「不一致则跳过合并」。
- **文件位置与线程**：`DATA_DIR/<保存位置>/<剧名>/`；弹窗可为本次任务选择 `DATA_DIR` 内的相对保存子目录（默认沿用设置），拒绝绝对路径、`..` 与链接，Docker 其他磁盘须先在 Compose volumes 映射。内置红果可选每任务 1/2/4/8 个并发分块线程（默认 4，也可用 `DOWNLOAD_THREADS` 设置），单块 4 MiB 独立 Range、固定偏移写入并在全部校验完成后原子换名；JS 源仍为单 ffmpeg。`DOWNLOAD_CONCURRENCY` 是同时运行的任务数，不是单文件线程数。
- **任务面板**：显示进度、体积、线程、实际唯一保存目录、失败原因；进行中可取消，失败 / 中断可重试，完成后可删除或点「▶ 长视频」直接在网页里播放。
- **唯一目录、NFO 与封面**：不再生成 `DATA_DIR/media-library` 镜像或硬链接。合并校验成功时，剧目录只保留规范合集 `.mp4`、`movie.nfo`（介绍来自短剧详情，不是单集标题）与本地封面；其他分集正片/旧 NFO 会清理。没有有效合集时才保留分集、`tvshow.nfo`、每集同名 NFO 与封面。同一剧同目录的多个任务共享一份规范合集并通过任务/API 正常播放；删最后一个任务才清目录。元数据只写来源真实提供的剧情、标签、年份、首播日期、地区、评分、演员、导演等；封面尝试从详情封面链接受限下载并校验图片类型，已有用户 `poster.*` 不覆盖，失败不编造。把 Emby / 飞牛指向实际下载根扫描即可；旧版受管硬链接镜像按原签名清单校验清理，旧布局自动迁移，只读历史目录不改写。详细字段、限制与故障排查见 [下载目录、NFO 与封面](docs/下载媒体库NFO.md)。
- **注意**：下载与转码共用 CPU / 带宽，默认一次跑 1 个任务（`DOWNLOAD_CONCURRENCY`）；下载期间自动更新会等待任务结束。第三方源单集下载与合并由 ffmpeg 执行，受 `DOWNLOAD_FFMPEG_TIMEOUT_MS` / `DOWNLOAD_MERGE_TIMEOUT_MS`（默认 30 / 60 分钟）、`DOWNLOAD_MAX_EPISODE_MB`（默认 4096）、`DOWNLOAD_MAX_MERGE_MB`（默认 0 即单集上限 × 集数）和 `DOWNLOAD_MIN_FREE_MB`（默认 512MB 余量）约束，超限会中止并清理临时文件，合并失败保留每集文件。

### 账号、收藏与追剧

- 顶栏「账号」→ 登录 / 注册（用户名 3–20 位中英文数字下划线，密码 6–64 位）；不登录也能正常看剧。
- 观看进度每 5 秒、暂停、关闭播放器时落盘（上限 100 条）；详情页显示续播条，已看过的集变暗。
- 收藏 / 追更在详情页操作；追更定时检查集数变化，有新集时显示角标。
- **订阅新季**：详情页点「📬 订阅新季」按系列订阅，记录当前最高可播季为基线；顶部「历史」菜单里的「📬 订阅」可查看已订阅剧集与新季通知。登录 / 打开页面、回到前台、每 10 分钟及手动「立即检查新季」时检查官方季表，发现更高且可播的季时写入站内通知（唯一去重）、显示未读徽标与 toast，并推进基线；只做站内提醒，不发浏览器推送 / 邮件。上游查询失败或暂时返回空只记录检查时间，不降基线、不误报。取消订阅只删除该系列的订阅与通知，不影响收藏和追更。
- 历史、收藏、追更、倍速偏好存服务端 SQLite；本地与服务端按时间戳取新合并，旧进度不会覆盖新进度。
- **红果官方账号同步（可选）**：先登录本站账号，顶栏「账号 → 🍎 红果账号同步」→「获取二维码」，用手机红果短剧 App 扫码并在手机上确认。连接成功后自动同步一次；之后点「立即同步」会先把浏览器中待上报的本站历史补到本站，再同步红果。该功能需要服务端数据目录可写并已设置站点访问口令；服务端初始化失败时其他功能不受影响，弹窗会提示未启用。
- **红果历史**：只处理内置红果源、id 为 1–24 位纯数字的系列。每系列取较新的观看进度（2 秒容差）：本站较新或仅本站有的上传到红果，红果较新或仅红果有的导入本站；不上传、不传播删除，本站删除历史不会删除红果官方记录，官方仍保留的条目下次同步会重新导入。官方限流时按响应冷却后再试，失败的条目不覆盖较新数据。
- **红果收藏**：首次连接取双方现有收藏的并集；此后以「上次同步后双方都已确认」的基线判断新增/取消，任一边移除会尝试取消另一边。写红果只发一次并延迟回读确认；未确认时保留本站条目和旧基线以便下次重试。分页或回退读取不完整时本次不删除收藏、不改基线。第三方 JS 源的收藏、追更、站内订阅、下载任务与本站偏好不参与同步。
- **红果连接管理**：同步按用户串行；同步途中断开或换绑会让本次旧同步停止，不把旧账号的摘要写入新连接。关闭弹窗/切换本站账号/退出/刷新会尽力取消未完成的扫码尝试。断开连接会删除保存的红果登录凭据，但保留本站历史与收藏。红果登录只在服务端用二维码完成，不保存或索要红果密码、短信验证码，浏览器也拿不到红果登录凭据。
- **历史 / 收藏 / 追剧 / 下载任务面板**：顶部工具条随滚动保持可见，原来的清空 / 刷新 / 关闭等按钮都在这里；可在「列表 / 封面墙」间切换，每个面板独立记住选择。按 `Esc` 或点击面板外遮罩可关闭。

### 源管理

- 顶栏「源」→「目前数据源」切换；管理面板可查看版本 / 类型 / 是否使用中，一键启用。
- 「自检」做连通性检查；Shift 点击内置红果会真实取流校验首块 ftyp。
- 「＋ 新增」粘贴 HTTPS 源地址、JS 源码或 HGhubX v1 JSON 包；导入后先跑一次 home 自检，失败不保存。
- 有 HTTPS 上游地址的第三方源可开自动更新（默认关闭，需显式开启）；更新失败保留旧版本并记录原因。

### PWA、快捷键与深链

Chrome / Edge 地址栏会出现「安装」；手机浏览器「添加到主屏幕」后独立窗口运行。Service Worker 需要安全上下文（https:// 或 http://localhost），局域网纯 HTTP 可用但没有离线缓存。PWA 回到前台时会比对服务端版本，发现新版本只提示，不会强制整页刷新；新 Service Worker 接管后由顶部提示提供「立即刷新 / 稍后」，播放、弹窗、输入聚焦或页面在后台时延后，确认安全后再应用。

| 按键 | 作用 |
| --- | --- |
| 空格 / K | 播放 / 暂停 |
| ← / → | 后退 / 前进 5 秒 |
| ↑ / ↓ | 音量 ±10% |
| M | 静音切换 |
| F | 全屏 / 退出全屏 |
| , / . | 减速 / 加速（0.5×–2× 循环） |
| B | 上一集 |
| N | 下一集 |
| Esc | 先关闭打开的二级面板；否则先关菜单 / 退出全屏，再按一次关闭播放器 |

快捷键在播放器打开时生效；焦点在输入框里时不拦截。

```text
/?rec=1                                  推荐页
/?foryou=1                               猜你喜欢
/?source=qimao                           指定源
/?source=__all&q=总裁                    聚合搜索
/?source=qimao&id=5207                   剧集详情
/?source=qimao&id=5207&ep=0              直接播放第 1 集（从 0 计数）
```

## 自定义 JS 源

源是单个 `.js` 文件，声明一个全局 `spider` 对象。每个源跑在独立受限子进程的 `vm` 沙箱里（默认 64MB 内存上限），只通过消息通道拿到 `fetch`，碰不到 `require` / `process` / 文件系统等 Node API。

```js
var spider = {
  id: "my_source",                 // 唯一 id
  name: "我的源",                   // 显示名
  version: "1.0.0",                // 可选；给了就必须是 x.y.z
  updateUrl: "https://example.com/my_source.js", // 可选；HTTPS 上游地址

  home: function (filter, isFirst) {
    return {
      class: [{ type_id: "1", type_name: "全部" }],
      list: []                     // 可省略，服务端会用第一个分类兜底
    };
  },

  category: function (tid, page, filter, extend) {
    const list = [{
      vod_id: "id1",
      vod_name: "剧名",
      vod_pic: "https://…",
      vod_remarks: "更新至10集"
    }];
    const hasMore = list.length > 0;
    return { page: page, pagecount: hasMore ? page + 1 : page, hasMore: hasMore, list: list };
  },

  detail: function (id) {
    return {
      list: [{
        vod_id: id,
        vod_name: "剧名",
        vod_tag: "都市/甜宠",       // 可选，多个用 / 分隔
        vod_play_from: "线路A",     // 多个用 $$$
        vod_play_url: "第1集$ep1#第2集$ep2" // 集用 #，集名与集 ID 用 $
      }]
    };
  },

  search: function (wd, quick, page) {
    const list = [];
    const hasMore = false;
    return { page: page, pagecount: hasMore ? page + 1 : page, hasMore: hasMore, list: list };
  },

  play: function (flag, id, flags) {
    return "https://example.com/stream.m3u8"; // 或 { url, header }
  }
};
```

要点：

- 有网可用 `await fetch(url, { headers, timeoutMs })`；`html.parse(...)` 支持 tag、`.class`、`#id`、`tag.class`、空格后代选择器。
- `updateUrl` 必须是 HTTPS 且返回同一个 id 的源；更新前会跑一次 home + 首条详情自检，失败保留旧版本。按 URL 导入时即使 meta 没写 updateUrl，也会用导入地址作为上游。
- `play` 必须返回可直连的 m3u8 / mp4；flv 能识别但没有播放器。返回 `parse: 1`（需要 webview 嗅探）本服务不支持。
- 分页建议返回 `pagecount: hasMore ? page + 1 : page` 并明确 `hasMore`；写死 `page + 1` 会让前端无限翻页。
- 可选实现 feed / rankings / recommendations / rankingBoards / seriesSeasons / danmaku 等；目前对 JS 源只调用核心方法。
- 不得 import / require，不得访问 Node 内置模块或文件系统。

## 自定义 HGhubX JSON 源

也可以直接导入 **HGhubX v1 单源 JSON 包**：顶层为 `{ schemaVersion: 1, manifest: { id, name, version, apiVersion: "1", runtime: { kind: "quickjs", entry: "inline" }, catalog, network, capabilities }, code: "<内联插件 JS>" }`。插件用 `module.exports = { home, category, search, detail, playback, ... }` 导出方法，通过宿主 `host.fetch` / `host.fetchAsync` / `host.storage` / `host.crypto` / `host.htmlQuery` 访问网络与运算。

- 网页「源管理 → ＋ 新增」粘贴完整 JSON 或填 HTTPS 直链即可；导入后先校验包并调用 `home` 自检，失败不保存。文件存为 `DATA_DIR/sources/<manifest.id>.json`，管理列表显示「HGhubX JSON 源」。
- 运行在独立子进程 + `vm` 插件线程：guest 无 Node `require` / `fs` / `process` / 直接网络权限，只能通过受限 `host` 桥访问 `manifest.network.origins` / `publishOrigins` 白名单内的 HTTPS 地址；同步 `host.fetch` 由主线程转发。
- `host.crypto` 支持常用哈希/HMAC/AES-GCM/压缩/编码，以及社区黄果边缘协议用到的 ECDH P-256 + HKDF 派生；`host.storage` 持久化到 `DATA_DIR/source-storage/<id>.json`，移除源时清理。
- 当前适配首页、分类、搜索、详情、播放五类核心能力；`host.auth.token` 固定为空，未实现 HGhubX 账号登录、浏览器渲染与发帖/话题等扩展界面；`host.fetch` 已提供仅限内存的 host-only Cookie Jar（带来源隔离与重定向退出策略，不持久化、不读浏览器 Cookie）；插件 `playback` 需返回可直连的 `video_url` / `streams.main` 等 URL。
- 完整格式、host API、映射关系与已验证边界见 [HGhubX v1 JSON 源兼容说明](docs/HGhubX源格式.md)。

## HTTP API

所有错误统一返回 `{ error, code }`。个人数据接口需登录并带 `X-Auth-Token`；应用级 TOKEN 支持 `Authorization: Bearer` 或 `?at=`。

<details>
<summary><b>基础、认证与源管理</b></summary>

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | /health | 健康检查（accounts / tokenRequired / transcodeEncoder） |
| GET | /api/metrics | uptime、RSS、取流、熔断、转码、官方设备、缓存、访问日志等 |
| GET | /api/alerts | 通道监控快照：ok / degraded / down / unknown |
| POST | /api/alerts/check | 立即跑一次通道探针 |
| POST | /api/cache/clear | 清首页 SWR、推荐池、vendor 缓存、播放模型与解密分集缓存 |
| POST | /api/prewarm | 预热内置红果下一集：`{ source, id, quality }`；返回 202 |
| POST | /api/auth/register | 注册：`{ username, password }` → `{ token, user }` |
| POST | /api/auth/login | 登录：同上 |
| POST | /api/auth/logout | 注销当前令牌 |
| GET | /api/auth/me | 当前用户 |
| DELETE | /api/auth/me | 删除当前账号：`{ password }`，需重新验证密码并事务清理该账号数据 |
| GET/PUT/DELETE | /api/me/history | 云端观看历史：列表 / 上报 / 清空 |
| DELETE | /api/me/history/:source/:id | 删除一条历史 |
| GET/POST | /api/me/favorites | 收藏列表 / 新增 |
| DELETE | /api/me/favorites/:source/:id | 取消收藏 |
| GET/POST | /api/me/follows | 追剧列表 / 新增 |
| DELETE | /api/me/follows/:source/:id | 取消追剧 |
| GET | /api/me/follows/updates?force=1 | 检查追更（默认 10 分钟节流） |
| GET/POST | /api/me/subscriptions | 新一季订阅列表 / 新增（按系列记录最高可播季基线） |
| DELETE | /api/me/subscriptions/:source/:key | 取消订阅并删除该系列通知 |
| GET | /api/me/subscriptions/updates?force=1 | 检查新一季（默认 10 分钟节流，手动 force 60 秒冷却） |
| POST | /api/me/subscriptions/read | 全部新季通知标为已读 |
| GET/PUT | /api/me/prefs | 个人偏好（播放倍速） |
| GET | /api/me/hongguo | 红果同步状态：是否启用/已连接、脱敏账号信息、最近同步时间/摘要/错误；服务端禁用时返回 `{ enabled:false }` |
| POST | /api/me/hongguo/qr | 创建扫码尝试，返回 `{ attemptId, image, expiresAt }`；每用户同时只有一个活动尝试 |
| GET | /api/me/hongguo/qr/:attemptId | 查询扫码状态：等待/已扫码待确认/已过期/已取消/已连接；只接受当前本站用户自己的尝试 |
| POST | /api/me/hongguo/qr/:attemptId/cancel | 取消扫码尝试（幂等） |
| DELETE | /api/me/hongguo | 断开红果连接并删除服务端保存的红果登录凭据；不影响本站历史收藏，其他本站用户不受影响 |
| POST | /api/me/hongguo/sync | 立即双向同步一次。返回 `{ ok, summary, status }`；部分项目失败时可能 `ok:true` 且摘要中有失败/未确认计数；未连接为 409 `HONGGUO_NOT_CONNECTED` |

红果账号同步的 6 个接口都要求本站用户会话（`x-auth-token`），写请求还须带站点口令、同源校验与 JSON Content-Type。二维码接口只返回短期 `attemptId`、二维码图片 data URL 与有效期，不向浏览器返回二维码内部值或红果登录凭据。错误分类：连接未建立/资料未初始化/同步中连接已变更 409，扫码尝试失效 410，扫码服务或同步失败 502，功能未启用或主密钥无效 503；存储损坏/解密失败/密钥权限 500。错误消息使用固定安全文案，详细上游信息不入库、不回传、不写访问日志。
| GET | /api/sources | 源列表 + 当前启用源 |
| POST | /api/sources/import | 导入源：`{ url }` 或 `{ code }` |
| POST | /api/sources/active | 切换启用源：`{ id }` |
| GET | /api/sources/:id/log | 源最近运行日志 |
| GET | /api/sources/:id/health | 源健康检查；`?deep=1` 时内置红果真实取流 |
| DELETE | /api/sources/:id | 删除用户源（内置源不可删） |
| POST | /api/sources/check-updates | 立即检查所有可更新的 JS 源 |
| POST | /api/sources/:id/check-update | 立即检查单个源更新 |
| POST | /api/sources/:id/auto-update | 开关单个源自动更新：`{ enabled: true }` |
| GET | /api/update | OTA 状态：生效/出厂版本、线路、策略、进度、安全闸门、更新历史 |
| POST | /api/update/check | 立即检查更新 |
| POST | /api/update/apply | 下载并应用补丁，返回 202；重启后生效 |
| POST | /api/update/upload | 手动上传更新包（`multipart/form-data`，字段 `manifest` 与 `archive`），返回 202；不依赖更新源，仍验签并校验，重启后生效 |
| POST | /api/update/settings | 保存线路与策略：`{ line, mode, windowStart, windowEnd, checkIntervalMinutes }` |
| POST | /api/update/rollback | 回滚最近一次补丁 |
| POST | /api/update/factory-reset | 恢复出厂：`{ confirm: "FACTORY_RESET" }` |

</details>

### 内容与播放

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | /api/home?source=&page= | 首页（classes + items），带 SWR 语义 |
| GET | /api/recommend?page=&audience= | 推荐页：四榜单按真实评分合并排序；`audience=all\|male\|female`（默认 `all`）按受众偏好重排 |
| POST | /api/for-you | 猜你喜欢：`{ seeds?, refresh?, audience? }`；`audience` 同推荐接口 |
| GET | /api/category?source=&tid=&page= | 分类列表 |
| GET | /api/search?source=&q=&page= | 搜索；`source=__all`（或 `all=1`）为多源聚合 |
| GET | /api/detail?source=&id= | 详情（标签、线路、剧集；内置红果带 seasons） |
| GET | /api/play?source=&flag=&id=&direct= | 取播放地址；第三方源 `direct=1` 时返回直链 + proxyUrl |
| GET | /api/play/fallback?source=&id=&index= | 播放失败时的替代源，最多 3 个 |
| GET | /api/media?u=&r=&at= | 媒体透传（支持 Range，`r` 为 Referer） |
| GET | /api/hls?u=&r=&at= | HLS 清单重写（分片走 /api/media） |
| GET/HEAD | /api/stream/:epId?q=&at=&vvc= | 内置红果分集流（服务端解密 + Range）；q 支持 auto / 1080p / 720p / 540p / 480p / 360p / compat |
| GET | /api/tc/:epId/:q/index.m3u8 | 内置红果 VVC / HEVC 档的服务端 HLS 转码清单 |
| GET | /api/tc/:epId/:q/:file | 转码清单里的 init.mp4 / seg_NNNNN.m4s（支持 Range） |
| GET/POST | /api/downloads | 下载任务列表（含 `nfo` 开关与 `nfoDir` 旧字段）/ 新建：`{ source, id, mode: "all" / "episodes", episodes: [0,1], merge, quality, threads, subdir }`；内置红果 `threads` 为 1–8 整数，`subdir` 为 DATA_DIR 下本次保存子目录 |
| GET | /api/downloads/:id | 单个任务详情（进度、分集状态、合并结果、绝对路径） |
| POST | /api/downloads/:id/cancel | 取消进行中的任务 |
| POST | /api/downloads/:id/retry | 重试失败 / 中断 / 已取消的任务 |
| POST | /api/downloads/:id/nfo | 手动生成 / 刷新唯一剧目录的 NFO 与封面（无可用成品 400，写盘失败 502 `DOWNLOAD_NFO_FAILED`） |
| DELETE | /api/downloads/:id | 删除任务及其文件 |
| GET/HEAD | /api/downloads/:id/file | 合并后的长视频（支持 Range） |
| GET/HEAD | /api/downloads/:id/episodes/:index | 单集文件（支持 Range，index 为该集的稳定原始序号，不是当前任务数组下标） |
| GET/POST | /api/downloads/settings | 读取 / 保存默认下载目录、自动 NFO 与默认线程：`{ subdir: "短剧/红果", nfo: true, threads: 4 }`（均可选、至少一项；目录相对 DATA_DIR，禁止 `..` 逃逸，且不得已与媒体库互相包含；线程 1–8） |

常见错误码：BAD_INPUT / BAD_JSON / BAD_URL（400）、UNAUTHORIZED / TOKEN_REQUIRED（401）、PROTECTED（403）、NOT_FOUND（404）、USER_EXISTS（409）、CODEC_UNSUPPORTED（415）、RATE_LIMITED（429）、BUSY / UPSTREAM_COOLDOWN / UPSTREAM_EMPTY（503）、TIMEOUT（504），其余上游问题 502。OTA 相关：UPDATE_NOT_CONFIGURED（503）、UPDATE_BUSY / UPDATE_NO_UPDATE（409）、UPDATE_BAD_MANIFEST / UPDATE_BAD_PATCH / UPDATE_DOWNLOAD（502）。凡「过一会儿再来」的码都带 Retry-After。

访问日志：每个 /api/* 请求与失败的静态请求写一条 `{"event":"access",method,path,status,ms}`；静态资源 200 不记。

## 架构与目录

```text
hongguo-web/
├─ Dockerfile / compose.yaml / compose.host.yaml / compose.gpu.yaml
├─ LICENSE / THIRD-PARTY-NOTICES.md
├─ .github/workflows/docker.yml     # main→:edge，push v* tag→:版本+:latest（其他 ref 不推送）；release 需 ota-release 环境 + 主线祖先校验
├─ docs/                            # research.md + screenshots/
├─ server/
│  ├─ start.mjs                     # 引导：物化运行层 → 加载 index（OTA 的可写层）
│  ├─ updater.mjs                   # 轻量热更新：检查 / 校验 / 应用 / 回滚 / 恢复出厂
│  ├─ docker-updater.mjs            # 可选独立服务：通过 Docker socket 自动升级镜像并回滚
│  ├─ update-limits.mjs             # OTA 清单 / 归档体积上限（独立导出，兼容旧镜像引导）
│  ├─ index.mjs                     # 入口：装配 provider + 源管理 + HTTP + 监控
│  ├─ provider.mjs                  # 内置红果取流编排 + 熔断
│  ├─ official.mjs                  # V5 签名取址、设备身份、档位解析
│  ├─ vendor/hongguo.cjs            # 红果解析核心（drpys 派生，GPL）
│  ├─ catalog.mjs                   # 内置源与第三方 JS / HGhubX JSON 源归一成同一套 API
│  ├─ card-meta.mjs                 # 卡片元数据缓存、详情回填与 HEIC 封面规范化
│  ├─ media.mjs                     # /api/media 透传 + /api/hls 重写
│  ├─ stream.mjs                    # /api/stream 解密流（Range、并发、去重）
│  ├─ transcode.mjs / hls-tc.mjs    # VVC / HEVC → H.264 转码与 HLS 任务
│  ├─ monitor.mjs                   # 通道探针与告警
│  ├─ recommend.mjs                 # 推荐 / 猜你喜欢排序
│  ├─ recommend-audience.mjs        # 男频 / 女频本地估算、同系列去重与跨榜打散
│  ├─ db.mjs / users.mjs            # SQLite 与用户数据
│  ├─ http.mjs                      # 路由、鉴权、访问日志
│  ├─ account-service.mjs / account-store.mjs # 红果扫码会话与同步服务；AES-256-GCM 加密连接、密钥与连接代次
│  ├─ account-client.mjs / account-device.mjs # 红果官方账号/passport HTTP 客户端、匿名设备注册与持久身份
│  ├─ account-sync.mjs / account-sign.cjs     # 历史与收藏双向合并引擎；独立签名移植（Apache-2.0，仅 node:crypto）
│  ├─ LICENSE-APACHE-2.0.txt / NOTICE-ACCOUNT-*.md # 签名移植的完整许可、来源、修改与设备注册来源说明
│  ├─ nfo.mjs / downloads.mjs        # 下载与媒体库：标准 NFO 生成、硬链接分集、媒体库刷新
│  ├─ selftest.mjs                  # 离线自测（1253 断言）
│  ├─ tests/                        # 专项回归（含 hghubx-runtime、account-*、NFO 与前端抽取回归）
│  └─ scripts/smoke.mjs             # 发布冒烟
├─ scripts/                         # make-update-manifest.mjs / make-factory.mjs（补丁包 / 出厂基线）
├─ sources/builtin/                 # qimao / xifan / xingya / niuniu
└─ web/                             # 前端静态页 + hls.js + PWA
```

技术栈：前端原生 JS + hls.js；后端 Node.js ESM（Node ≥ 22.13，用到 node:sqlite）；数据 SQLite；容器 node:22-trixie-slim + ffmpeg 7.1。

## 安全说明

- **默认部署（compose）**：`TOKEN: CHANGE_ME_ACCESS_TOKEN` 是占位符，**必须改成自己的长随机口令，否则启动拒绝**（`token_placeholder_rejected`，退出码 1，不监听端口、不写数据）。`compose.yaml` 的端口映射固定为 `127.0.0.1:8787:8787`，`compose.host.yaml` 的 `HOST` 默认为 `127.0.0.1`：默认只绑定宿主机回环，仅本机可访问。**对外暴露（局域网/公网/NAS/反代）前必须**先把 `TOKEN` 改成自己的长随机口令，再按需调整监听/端口映射（bridge 改 `ports` 宿主机地址为 `0.0.0.0`，host 改 `HOST` 为 `0.0.0.0`），并自行配置防火墙与 HTTPS 反代。
- **公网 / NAS 部署务必设置 TOKEN。** 设置后整站都要口令：未带口令的浏览器只会拿到一张登录页（不加载 app.js，连界面外壳和数据都不给），输入一次口令后写进 localStorage，并同步写一份 `hg_access` Cookie 供整页导航使用（`SameSite=Lax`，HTTPS 下加 `Secure`；仅用于页面文档，数据接口不认 Cookie），刷新、新标签页、重启浏览器都不必重输，多个标签页里其它页登录后切回会自动恢复；也可用 `?at=<口令>` 打开一次。升级 v0.17.2 后首次访问需重新输入一次口令以写入 Cookie。口令改错了入口在「账号 → 🔑 口令」，可改可清（会同步更新或删除 Cookie）。界面必需的静态资源（`style.css`、`app.js`、`vendor/hls.light.min.js`、图标、`manifest.webmanifest`）不受口令限制，只放行这些公开文件，`index.html` 与数据接口仍然要口令。
- **未设 TOKEN（显式 `TOKEN: ""`）时**：进入受限只读白名单模式（默认拒绝）：只放行无状态公开浏览/播放接口（`/api/home`、`/api/category`、`/api/recommend`、`/api/detail`、`/api/search`、`/api/play`、`/api/play/fallback`、`/api/stream/*`、`/api/tc/*`、`/api/media`、`/api/hls`、`GET /api/sources` 列表）、`/health` 与静态/PWA 资产；所有非 GET/HEAD 的 `/api` 写（含 for-you、auth、me、sources/active）、账号注册/登录/我的数据、源日志与健康检查、update、downloads、alerts、prewarm、cache、`/api/metrics` 等敏感管理读一律返回 403 `PROTECTED`，回环、私网、Docker 网桥或伪造 XFF 都不能绕过。仅建议本机只读调试时使用；要使用账号、源管理、更新等功能或对外暴露必须设置长随机口令。
- **管理写与 CSRF**：所有 `/api/*` 的 POST/PUT/PATCH/DELETE（包括不读请求体的动作与 `DELETE`）都要求 `Content-Type: application/json`；带 `Origin` 或 `Referer` 时必须与站点 Host 同源，`Sec-Fetch-Site: cross-site` 一律拒绝。命令行客户端须持有口令并设置 JSON Content-Type；浏览器界面已同步适配。
- **反代与限流**：只在确认前面是受信反向代理时才设 `TRUST_PROXY=1`，并且必须用 `TRUSTED_PROXIES` 明确列出代理 IP/CIDR。解析从右往左跳过多层受信代理，遇到第一个非受信地址即为客户端，最左侧自报值不能改写真实限流键。
- **SSRF**：默认禁止代理内网媒体、禁止 JS 源访问内网。媒体代理确有需要时必须**同时**设置 `ALLOW_PRIVATE_MEDIA=1` 与 `MEDIA_PRIVATE_ALLOWLIST`（逗号分隔的精确主机名，或 `.example.com` / `*.example.com` 后缀，按 DNS 标签边界匹配）；只开总开关而不配白名单时内网媒体仍全部拒绝，且每一跳重定向都按新地址重新判定。JS 源访问内网仍由 `ALLOW_PRIVATE_FETCH=1` 单独控制。
- **JS 源沙箱**：每源独立受限子进程（最小环境变量，不继承服务端口令；Node Permission Model 只读源目录并禁止子进程/Worker），另有 V8 堆上限、调用超时与原生内建捕获隔离；但源代码仍由你导入，请只安装可信来源。
- **媒体代理**：上游返回 SVG / HTML / XHTML / XML 等可执行文档时，统一降级为 `application/octet-stream` + `Content-Disposition: attachment`、移除 CORS；全部代理响应带 `X-Content-Type-Options: nosniff` 和严格 CSP（`default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; sandbox`）。视频/音频/位图白名单与内置无脚本占位图仍正常显示。
- **容器加固**：官方 compose 默认 read_only、tmpfs /tmp、cap_drop ALL、no-new-privileges、非 root。
- **OTA 信任链**：更新清单必须带有效的 Ed25519 发布者签名，内置公钥验签后才信任摘要；归档、逐文件 SHA-256、大小、路径白名单和语法校验继续保留。默认只走官方 GitHub，不再自动回退第三方镜像；`UPDATE_PUBLIC_MIRRORS=1` 才启用公共加速，且它们只转发已签名官方资产、不能伪造受信清单。更新签名密钥只注入受保护的 GitHub Environment `ota-release` 中的 `release` job 签名步骤（签名前强制校验 tag 提交是 `origin/main` 祖先），公开仓库只含公钥；详见「发布与供应链保护」。
- **红果官方账号同步**：红果登录凭据只在服务端使用与保管：`DATA_DIR/hongguo.db` 的连接表用 AES-256-GCM 加密，AAD 绑定本站用户，主密钥取 `HG_ACCOUNT_KEY` 或 `DATA_DIR/account.key`（0600，不入库、不下发、不写日志）；状态接口只返回昵称头像、脱敏摘要与固定错误分类。上游主机固定、重定向人工逐跳校验白名单，响应有大小与整段超时上限，写请求不自动重试；断开连接或扫码换绑会立即作废旧同步代次。

## 已知限制

- **内置红果搜索**：主通道是官网搜索 JSON 接口；失败才降级首页推荐池（`fallback:true`，结果不全）。
- **直连不是万能**：第三方 HLS 需要源站 CORS；MP4 可能遇到 Referer/UA 防盗链、签名过期或 HTTPS 页面遇 HTTP 源。任一失败都会自动回退本站代理。内置红果始终走服务端。
- **`parse: 1` 不可用**：本服务没有浏览器内核，需要 webview 嗅探的源不支持。
- **同时播放上限**：内置红果解密流默认 6 路（`MAX_STREAMS` 可调，compose 预置 8）；同一集同一档位多人同时点开只取址一次。
- **红果档位与编码**：360P 是 H.264；1080P 是 HEVC、中间档是 H.266/VVC。支持 HEVC 的浏览器 1080P 直连原片；不支持的客户端由服务端用 ffmpeg 7.1+ 转成 H.264 HLS，VVC 档始终需要服务端转码。1080P 25fps 实测（x264 旧上限）：6C/12T 上 4 路 x264 约 4.1 核 / 3.1GB；4 核机器设 `TRANSCODE_THREADS=1` 后 4 路约 3.95 核 / 1.2GB、约 1.6× 实时。4 路以上或 N100 这类低功耗 4 核建议用 QSV/VAAPI，有 NVIDIA 显卡可用 NVENC。VAAPI 画质修复在 v0.21.0 调整了码控参数，但无 AMD 真机，实际观感仍建议在对应 NAS 上复核。
- **红果加密格式**：只支持 CENC（AES-128-CTR）、每样本 8 字节 IV、无 subsample、moov 前置的非分片 MP4；上游若改格式会返回 CENC_UNSUPPORTED。
- **上游接口会变**：2026-11 起部分纯 HTTP 签名链路对匿名设备返回 200 空正文。本服务优先走官方 SDK v5，再走 currentApp 的 video_tab / 单集，最后才是旧链。SDK 首次取址需下载约 5.4MB 素材，约多花 3–5 秒。
- **Windows Docker Desktop**：部分 WSL2 NAT 环境无法完成到 `log.snssdk.com` 的 TLS 握手；v0.14.35 起会自动改走 currentApp video_tab，仍可拿 1080P。
- **替代源依赖同名剧**：按标题相似度跨源匹配；红果独播剧、译名差异大的剧通常找不到候选。
- **解密缓存**：只缓存内置红果完整分集，第三方 JS 源与转码产物不进入；默认最多 30 集 / 2GB / 24 小时。HLS 转码产物另有独立的持久磁盘缓存（见「服务端转码」的 `HLS_TC_CACHE_*`），两者不要混淆。
- **账号数据库**：`DATA_DIR/hongguo.db`；备份直接拷这个文件（建议先停容器）。
- **红果账号同步范围与上限**：只同步内置红果源的观看历史与收藏；红果历史按系列 id 合并，每轮上游历史最多 50 页 / 本站最多取 5000 条，收藏最多 20 页（每页 100 条）。超限或分页不完整时中止对应部分并保留收藏基线，不把截断列表当权威删除依据；超出上限的条目不保证同步。
- **红果同步的真实账号验证**：CI 与发布环境不含任何红果用户账号凭据；离线回归覆盖签名固定向量、模拟上游、凭据保管/篡改、分页完整性、连接代次撤销与前端流程。本版本已用真实进程/浏览器验证扫码登录页能向官方取得二维码、进入等待扫码状态并响应取消，但未完成真实手机确认后的凭据换取、资料读取及真实历史/收藏写入。官方账号接口、签名或二维码规则变化可能使同步失败；是否接受上传的历史观看时间戳也未经真实账号确认。失败时保留本站已有数据，可稍后重试或断开后重新扫码，其他功能不受影响。
- **剧集元数据缓存**：列表/搜索/推荐的卡片标题、封面、简介等按 id 缓存在 `DATA_DIR/card-meta.json`（最多 3000 条，按最近使用淘汰）；详情接口缺元数据时回填。fqnovelpic 的 HEIC 封面统一转为 `p3-novel.byteimg.com` 的可渲染 JPEG。
- **PWA**：Service Worker 只在 https:// 或 http://localhost 启用；局域网纯 HTTP 可用但没有离线缓存、不能安装。
- **推荐页首次加载慢**：需抓四个榜单约 20 页（约 10 秒），结果缓存 10 分钟。
- **受众偏好是本地估算**：`audience=all|male|female` 只影响推荐与猜你喜欢的重排；优先展示关键词判断为所选受众的剧，其余保留在后，不改变首页、分类、搜索。切换偏好在全部、男频、女频各自缓存。
- **聚合搜索耗时**：各源并发、先回先展示；单源上限 12 秒（内置红果 30 秒），超时只丢该源并注明。
- **JS 源沙箱**：默认 64MB 内存上限；死循环 / 超时 / 内存超限自动终止该源子进程，下次调用自动重启。源子进程按 `SOURCE_WORKER_HEARTBEAT_MS`（默认 1 秒）上报心跳，超过 `SOURCE_WORKER_STALL_TIMEOUT_MS`（默认 10 秒，且不低于心跳间隔 3 倍）未收到心跳即判定卡死并回收；定时器回调另有 `SOURCE_TIMER_CALLBACK_TIMEOUT_MS`（默认 5 秒）执行超时。
- **源自动更新**：第三方 JS 源**默认不自动更新**，需要在源管理里显式开启（且上游地址为 HTTPS）才会参与后台检查与更新；旧版本状态里残留的 `autoUpdate:true` 但无显式开启标记的源也按关闭处理。内置源随镜像与 OTA 补丁发布，不参与源自身的自动更新。`SOURCE_AUTO_UPDATE=0` 关闭整个后台更新调度器（手动检查/更新仍可用）。
- **OTA 不覆盖镜像**：只更新运行层里的 `web/`、`server/` 代码与 `sources/builtin/*.js` 内置源；Node、ffmpeg、Node 原生模块、Dockerfile 变更必须发新镜像。已经在运行的旧更新器不会自动获得新的白名单，首次需要先升级到带内置源白名单的镜像；之后的内置源修复才可随 OTA 补丁下发。补丁需写入 `DATA_DIR`，数据目录不可写时热更新不可用（设置页会提示）。
- **OTA 需要重启**：应用补丁后进程必须重启才生效；默认 20 秒确认窗口内再次重启不会丢补丁，只有新版本进程在监听成功前就启动失败，才会在下次启动自动回滚。
- **OTA 下载线路**：官方网页与 API 都可能被出口 IP 限制；公共镜像依赖第三方服务可用性，可能临时超时或限流。内置兜底只存在于 v0.17.4 及之后的更新器代码，旧版本首次升级需先拉新镜像或配置可用线路。

## 版本说明

最新发布见 [Releases](https://github.com/kid941005/hongguo-web/releases)。main 对应 `:edge`；正式版本打 v* 标签，推送 `:版本号`，仅最高已发布版本额外推进 `:latest`（重跑旧 tag 不会让 `:latest` 倒退）。

- **v0.30.0**：`compose.yaml` / `compose.host.yaml` 默认新增独立 `docker-updater` 服务，挂载 `/var/run/docker.sock:/var/run/docker.sock`，每 30 分钟检查 GHCR `:latest`，镜像 ID 变化时自动拉取并保留原配置重建主容器，等待健康检查通过后删除旧容器、失败恢复旧容器，并支持用新镜像一次性 helper 自升级；主应用本身仍非 root、只读且无 socket。完整出厂包本地构建默认停用自动跟随；源码构建/固定 digest 须移除更新器服务。`DOCKER_UPDATE_DISABLED=1` 可关闭更新器。版本号 `0.30.0`。
- **v0.29.0**：内置红果下载支持单文件 1–8 路分块多线程；下载弹窗支持每任务指定 `DATA_DIR` 相对保存位置与线程数；合并完成的 NFO 改为记载短剧详情介绍并尝试保存本地封面、写入来源真实提供的补充元数据；合并成功后只保留唯一合集，无有效合集才保留分集；不再创建硬链接镜像/重复剧目录，NFO/封面/合集同在一个任务目录，旧版本镜像自动迁移清理。黄果 HGhubX 适配补全 Cookie Jar、多条 Set-Cookie 与逐跳请求头契约。星芽短剧改为每实例随机匿名设备并在账号禁用/签名失效时重登重试一次。版本号 `0.29.0`。
- **v0.28.0**：每个正式 Release 在 OTA 补丁与清单之外新增完整出厂包 `hongguo-web-full-<版本>.tar.gz`，内含该版本全部 git 跟踪文件以及生成的 `release.json`、`compose.release.yaml`；解包后可用 `docker compose -f compose.yaml -f compose.release.yaml up -d --build` 本地构建带该版本 `APP_VERSION` 与出厂基线的镜像，历史每一版都可作为独立出厂版本。新增确定性归档生成器 `scripts/make-full-package.mjs`（版本/仓库/提交/路径校验、干净工作树门禁、无符号链接与路径穿越）与 `server/tests/p15-full-package.mjs`；CI tag 发布同时生成三项资产并全部纳入不可变校验。
- **v0.27.0**：新增 HGhubX v1 单源 JSON 包直接导入与运行支持。`schemaVersion:1` 的 `{manifest,code}` 包可通过源管理粘贴或 HTTPS 地址安装，先校验并自检后保存为 `DATA_DIR/sources/<id>.json`；在独立受限子进程的 `worker_threads` + `vm` 中运行内联插件，提供同步/异步 `host.fetch`、HTTPS 来源白名单转发、持久 `host.storage`、`host.htmlQuery` 与 `host.crypto`（哈希、HMAC、AES、压缩、编码及 ECDH P-256 + HKDF），并将插件的 `home` / `category` / `search` / `detail` / `playback` 映射到现有目录与播放链路。支持 `.json` 源扫描、更新、自动更新开关、移除及源存储清理，网页源管理显示「HGhubX JSON 源」。新增 `server/tests/hghubx-runtime.test.mjs`；selftest 1253 assertions。当前覆盖核心目录与播放，`host.auth.token` 为空，未实现账号登录、Cookie Jar、浏览器渲染及 `decrypt` / `playlist` 扩展；真实在线验证通过 ffzyapi 包，其他公开包受上游超时未完成在线验证。
- **v0.26.1**：修复 #54 换集或自动连播下一集后倍速回退到 1.0×。`applyRate` 现在同步写入 `defaultPlaybackRate` 与 `playbackRate`，避免浏览器加载新源时按默认 1.0× 复位；300ms 防抖仅在用户手动选择倍速时生效，不再被换集初始化误触发而拦掉早期补写事件；`playing` 后 400ms 再做一次延迟复核，覆盖 Safari 起播后延迟复位。selftest 1253 assertions。
- **v0.26.0**：修复官方高清档在 V5 无模型时的降级，并将内置 JS 源纳入 OTA。官方取址保留现有 V5 主链，新增对齐上游 player 签名族的单集 GET 兜底；仅在 V5 无可用模型时调用一次，成功沿用现有五档清晰度与密钥派生，失败不阻断旧降级链。签名与响应解析新增回归（含真实接口强制兜底，取址验证不含整集播放）。OTA 签名补丁与出厂基线现在包含 `sources/builtin/*.js`，启动/多进程运行时自动改读运行层内置源并保留用户显式自定义的 `SOURCES_DIR`，内置源可随补丁更新、回滚与恢复出厂。首次启用内置源热更需要先运行包含新白名单的镜像；内置源仍不参与源自身的自动更新调度。
- **v0.25.0**：修复牛牛短剧源与发布/部署版本跟随。牛牛源迁移到现行 CSJ 上游并更新列表、分类、搜索、详情与播放解析；健康检查在首页成功但无条目时不再报乐观的可用状态；前端错误空态去掉重复的“重试”，保留明确重试按钮与 toast。部署方面，compose 默认使用 `pull_policy: always`，每次 `docker compose up -d` 核对远端最新镜像，不再长期复用本机缓存的旧 `:latest`；OTA 仍只改运行层，不替代镜像升级。CI 改用 `scripts/resolve-image-tags.sh` 读取已发布稳定 Releases，只有最高版本推进 `:latest`，重跑旧 tag 不会让别名倒退；`Dockerfile` 的 `FROM` 保持官方 Node 基座，应用 `APP_VERSION` 仍由每次发布的 tag 注入。selftest 1215 assertions，36 套专项回归通过。
- **v0.24.0**：下载完成可生成 Emby / 飞牛影视可识别的标准 NFO。设置保持原下载目录与合并长视频不变，新增独立 `DATA_DIR/media-library/<剧名>/tvshow.nfo` 与 `Season 01/<剧名> - S01E01 - <集名>.mp4/.nfo`；分集优先硬链接原始文件（零额外空间），跨文件系统等无法硬链接时自动复制兜底。NFO 写入剧名、简介、题材、封面（仅 http/https）、未知保留的完结状态、每集标题与集号；不编造年份、评分、演员，不联网刮削。默认自动生成（`DOWNLOAD_NFO=0` 可关），下载完成/追加/重试/删除任务后刷新，任务列表可手动「生成/刷新 NFO」（`POST /api/downloads/:id/nfo`）；写盘失败只影响媒体库状态并给出固定提示，不损坏已下载视频；删除任务会同步清理不再受管的媒体库副本。受管媒体库清单（v2）保存在带归属标记的剧集目录内，每个条目由本机媒体库清单密钥的 HMAC 签名并绑定文件身份，清单读写统一上限 8 MiB（可容纳 2000 集共 4001 条；因每文件落盘即全量重签重写，大剧集生成较慢），清理前逐条预检且只删验签与身份吻合的文件，刷新失败不覆盖旧身份，待登记占位目标仍存在、被替换等未决项会保留归属与清单并拒绝清理；任务下载根与每个任务目录也有归属标记；清单损坏、含无法验证条目、密钥或清单缺失时，删除同样保留归属标记与文件（刷新可重建清单/密钥修复）；媒体库逐层拒绝符号链接/junction，创建下载只新建真实目录且不复用同名用户目录，刷新/删除只按验签且身份匹配的磁盘清单清理，篡改状态、清单或追加伪造条目都不会触发越界写入或删除；切换下载子目录后重启会恢复带合法标记的历史下载根，旧任务不丢失；无法证明归属而需跳过的旧任务先将覆盖前原始 tasks.json 原样另存为仅本机可读的 tasks.json.skipped-*.json 备份再继续，不明的目录或临时文件原地保留；升级时仅对命名与已完成文件都有证据的旧任务做只读接管（补 `.hongguo-download-legacy`，不升级为可写或可递归删除的归属）：仍可读取、生成 NFO，但重试须新建下载，删除任务只移除记录并保留旧目录与文件；证据不足的任务记录跳过（迁移资格逐任务核验，同父目录的合法任务不能为伪造任务背书），不删除任何不明文件；下载目录与媒体库不得互相包含（Windows 大小写等价），保存为链接的下载根回退安全默认，并发设置更新串行合并；自动开关关闭时待生成项改为「仅手动」，重启时仅对已启用且待生成的项幂等补做。新增 `server/nfo.mjs`、`server/tests/p10-nfo.mjs`、`server/tests/p11-nfo-hardening.mjs` 与详细指南 [下载媒体库 NFO](docs/下载媒体库NFO.md)；selftest 1215 assertions，35 套专项回归通过。仅离线验证文件布局、NFO 内容与实际 Emby / 飞牛导入未做端到端测试。
- **v0.23.0**：新增可选的红果短剧官方账号同步。「账号 → 🍎 红果账号同步」用手机红果 App 扫码授权后，服务端双向合并内置红果源的观看历史（按较新时间取新，不传播删除）与收藏（首次并集，之后按已确认基线双向新增/取消，写后回读确认）。提供状态、二维码创建/轮询/取消、断开、手动同步 6 个接口；浏览器只接触短期尝试 id 与二维码图片，红果登录凭据以 AES-256-GCM（AAD 绑定本站用户）保存在服务端 SQLite，主密钥来自 `HG_ACCOUNT_KEY` 或 `DATA_DIR/account.key`（0600）。同步按用户串行，带连接代次撤销栅栏、收藏分页完整性校验、上游响应大小/整段超时限制与写不自动重试；数据库迁移至 v4（新增红果连接表，账号删除时级联清除）。新增签名、设备/客户端、存储、同步、HTTP 与前端抽取回归；selftest 1209 assertions，33 套专项回归通过。签名移植附带 Apache-2.0 全文与第三方说明。已通过真实进程与浏览器验证官方二维码获取、等待扫码与取消；真实手机确认后的登录及真实历史/收藏写入尚未用真实账号做端到端验证，真实上游接口变更可能导致同步失败。
- **v0.22.0**：起播速度优化与跨重启 HLS 转码缓存。官方取址默认先走 `currentApp` 的 `video_tab`，不再先等待失败的 preload/SDK；详情复用官网 `seriesDetail.vid_list`，流头准备按集单飞缓存并由清晰度查询后台预热，清单轮询 120ms→30ms；首片读取块由 1MB 降为 512KB（后续仍 1MB），同轮 A/B 首片生成 836–848ms→648–654ms 且首片体积不变。新增独立的持久 HLS 磁盘缓存：完整转码结束后原子发布，默认 `DATA_DIR/hls-cache`、24 小时、2GB LRU，`HLS_TC_CACHE_DIR`/`HLS_TC_CACHE_TTL_MS`/`HLS_TC_CACHE_MAX_BYTES` 可调或关闭；重启后同集同档直接命中（新代次、不取流、不启动 ffmpeg），实测从点播到首片字节约 0.65–0.69s、清单 7–8ms，冷启动从详情到首片字节约 3.5s。Windows 下服务端 fork/spawn 的子进程启用 `windowsHide`，避免弹出控制台黑窗；下载任务状态与设置文件的原子替换遇 Windows 短暂占用（EPERM/EBUSY/EACCES）时有限退避重试，避免偶发保存失败。selftest 1203 assertions；27 套专项回归通过；真实接口实测到 Node 收到首片字节，不含浏览器解码上屏首帧。
- **v0.21.0**：修复 #45、#47，整合 #48 手机播放器与 NVENC 硬编，并纳入 v0.20.1 后的一轮安全/稳定性审计修复。#45：支持 HEVC 的浏览器自动档/1080P 改为原片直连，不再被 VAAPI 二次转码；VAAPI 改用显式 VBR（目标 5000k、上限 6000k、缓冲 12000k），x264/QSV 上限同步提升，改善 AMD 核显 NAS 的 1080P 画质。#47：下载合并遇到编码/分辨率/像素格式/帧率/SAR/音频参数不一致时默认进入兼容模式，逐集归一化为 H.264 yuv420p + AAC 48k 立体声后拼接并校验成品时长（`DOWNLOAD_MERGE_COMPAT=0` 可关闭）。#48：新增 NVENC 硬编（auto 顺序 nvenc→qsv→vaapi→x264）；手机播放器支持长按临时 2 倍速、更紧凑的触屏工具栏、选集自动定位、点空白关闭工具栏。审计修复包含默认拒绝未设口令的管理接口、compose 占位口令拒绝启动、源子进程沙箱、OTA 签名与发布护栏等。selftest 1193 assertions；24 套专项回归全部通过；#47 另用真实 ffmpeg 9.0.2 端到端验证，实际手机与 AMD/NVIDIA 硬件观感未做真机手测。
- **v0.20.1**：修复 #43、实现 #44。修复 `/api/home` 预序列化 gzip 多 member 拼接导致 Chromium `fetch` 只解出半截 JSON、首页显示「服务返回了非 JSON 响应（HTTP 200）」的问题，改为单个完整压缩体并新增单 member 回归断言。播放器新增定时关闭（5–720 分钟、默认 30 分钟、快捷档/自定义、播完本剧、倒计时与清理）；自动和手动换集均保持工具栏静默，点按画面或移动鼠标仍可唤出；HLS 清单出现 `ENDLIST` 时提前预热下一集。selftest 1184 assertions；真实 Chrome 端到端 31/31。
- **v0.20.0**：性能、缓存与转码路径升级（P0–P6 + CDN/持久缓存）。首页预序列化、gzip/Brotli 协商、弱 ETag/304、category/search 单飞与 TTL、provider 跨 realm 缓存治理与按路由指标；可选 `WEB_CONCURRENCY` 共享端口边缘集群，只读副本本地直出目录接口，backend 独占写与媒体，按真实客户端 IP 限流，故障自动重建与优雅退出；目录公共读支持有界分片磁盘缓存、启动按预算淘汰并清理陈旧分片；匿名无口令部署的公共目录下发 CDN 白名单缓存头；HLS 分片不可变、ETag/304/Range/HEAD、首片慢转码 BUSY 重试与无效请求不续命。selftest 1097 assertions。
- **v0.19.5**：修复 #40、#41、#42。旧镜像的 OTA 引导层仅转发 `updater.mjs` 的导出，下载清单 / 归档体积上限改为独立的 `server/update-limits.mjs` 导出，避免升级后 `http.mjs` 启动时报缺少 `MAX_ARCHIVE_BYTES`；下载上限按本次所选分集数计算并默认支持 2000 集，单集下载不再被整部剧的集数拦截，追加后同样检查累计上限；观看历史、收藏、追剧、下载任务四个面板新增滚动时置顶的工具条与「列表 / 封面墙」切换（每个面板独立记忆），可用 `Esc` 或点击面板外遮罩关闭。selftest 813 assertions。
- **v0.19.4**：优化推荐并新增男频/女频偏好（#39）。推荐页可在「全部 / 男频 / 女频」间切换，默认全部，选择保存在 localStorage 并同步影响「猜你喜欢」；`/api/recommend` 与 `/api/for-you` 支持可选 `audience=all|male|female`，各受众缓存隔离。「全部」在四个榜单间轮流取剧，同系列先推一部、其余季靠后；男频/女频按片名、简介与题材标签本地估算，优先同侧、保留待确认并排除确定属于另一侧的条目，界面标注「本地估算，仅供参考」。上游没有可靠的男女频字段，不改变首页、分类与搜索。selftest 764 assertions。
- **v0.19.3**：修复 #38。自动续播切换到下一集时继承上一集已淡出的控制层状态，不再重新弹出工具栏；自然播完时浏览器先派发的 `pause` 也不会提前亮出控制层。点按画面、移动鼠标/触摸、按播放器按键或打开菜单仍会正常唤出，手动换集、暂停、关闭连播或播放到末集保持原有显示规则。原 issue 里「播放器定时关闭（睡前设置半小时后停止）」的诉求归并到已有需求 #28，不在本版本实现。selftest 715 assertions。
- **v0.19.2**：修复 #35、#33、#30。账号菜单新增「删除账号」，需输入当前密码确认，事务删除账号及观看历史、收藏、追剧、偏好与登录令牌，并清除本机相关登录态、观看记录和倍速设置。系统设置新增「手动离线更新」：自动更新源不可用时，可从发布页下载 `update-manifest.json` 与同版本 `.tar.gz` 补丁包后一起上传，仍强制 Ed25519 验签、SHA-256/大小、路径白名单、语法校验与失败回滚，不依赖在线更新源。修复 VVC 低清晰度（720P/540P/480P/360P）转码音画不同步：从源 MP4 的 `stts` 推断真实帧率（实测 30fps，ffmpeg vvc 裸流默认 25fps）再传给转码器，1080P HEVC 路径不受影响。selftest 677 assertions。
- **v0.19.1**：修复 #32、#34。出厂基线重新包含 `server/sdk-playback` 的 Python 解析器及随附资源（仍排除 `__pycache__`）；为兼容旧更新器的校验白名单，OTA 清单不带这些 Python 文件，运行层缺失时改从镜像内不可变副本读取，重新拉取镜像后完整写入出厂基线。列表、搜索、推荐卡片按 id 将标题、封面等元数据缓存到 `DATA_DIR/card-meta.json`（最多 3000 条），官网/App 详情返回挑战或空元数据时自动回填；fqnovelpic 的 HEIC 封面统一转为可渲染的 byteimg JPEG。升级后访问一次列表或搜索即可逐步积累本地缓存。selftest 583 assertions。
- **v0.19.0**：对抗性审计剩余 P2/P3 批次修复。OTA 自动策略严格遵守关闭/闲时窗口，状态轮询只读不联网；应用、就绪与重启闸门可靠落盘并支持写前日志回滚，应用前复核空闲状态，观察窗内崩溃不误清待确认补丁；下载限额按解压后大小计算。JS 源增加并发、超时与响应体额度，安装失败原子回滚并保留旧版。上游错误统一固定文案与安全 errorId，指标不再透传上游原文；官方视频模型严格校验 vid 与结构；Range 缓存上限 16 MiB，CDN 忽略 Range 时只取所需字节并立即断开。访问日志节流为 O(1) 且桶有硬上限；解密缓存按实际清晰度落盘、别名共享与淘汰；下载分集锁、串行保存、损坏任务文件备份恢复、合并前逐集校验与合并后探测，外部单集链接使用稳定原始集号；SDK 队列与转码支持总期限、取消、失败清理和关停回收，HEAD 不触发转码；设备身份原子写、主文件损坏回退备份，轮换成功后才更新节流。前端预取/降级按代次隔离，PWA 更新不打断播放；OTA 设置区分检查/写入/恢复失败，时段与检查间隔可精确编辑。供应链固定 Node 基础镜像 digest、Python 传递依赖哈希与 CI Actions 提交 SHA（apt 系统包仍由基础发行版更新，未独立锁版本）。含离线自测 528 断言与 9 套专项回归。
- **v0.18.0**：安全与稳定性加固（对抗性审计 P0/P1 全量修复）。OTA 清单强制 Ed25519 验签、公共加速默认关闭；JS 源从线程改为最小权限子进程并隔离宿主内建对象；未设置 TOKEN 时管理写与指标接口一律拒绝，写接口强制 JSON 且校验同源；XFF 只由显式受信代理链解析并限制限流桶数量；媒体代理对 SVG/XML 等活跃内容强制作废为附件并统一 nosniff/严格 CSP；HLS 转码按同 key 原子占位、唯一目录和槽位幂等释放，准备/转码阶段取消与总超时在子进程退出后回收；官方取址按缓存代次隔离，失效/清缓存不再被旧在途结果回填。升级后请在部署中设置 `TOKEN` 才能使用管理功能；反向代理部署需配置 `TRUSTED_PROXIES`。
- **v0.17.4**：修复 GitHub 官方线路被限流/网络不通时 OTA 无法下载的问题。官方网页与 API 都失败后，「自动优选」不再直接放弃，而是依次尝试内置公共镜像（gh-proxy.com、gh-proxy.org、ghproxy.imciel.com）获取更新清单，再下载补丁并照常校验大小、SHA-256 与文件白名单；也可显式选择「镜像加速」。支持用 `UPDATE_MIRROR_URL` 的 `{url}` 模板优先走自建代理，`UPDATE_PUBLIC_MIRRORS=0` 可关闭内置公共镜像，「GitHub 直连」始终只走官方且不会回退代理。修复自定义模板含 `{asset}` 时资产名被重复拼接的问题；403/429 提示只在 api.github.com 时误报为 GitHub 限流。公共代理不在本项目控制之下，可能替换清单，严格要求官方来源的部署请保持直连；旧镜像不含新更新器，首次需拉取本镜像。selftest 503 assertions。
- **v0.17.3**：修复 OTA 更新成功后在健康确认窗口内再次重启（NAS 看门狗/编排器拉起、手动重启等）被误判为启动失败、自动回滚到补丁前版本（0.15.0 镜像上即每次都要重新从 0.15.0 更新）的问题。补丁进程监听成功后立即持久化 `readyAt`；观察窗口内再次启动时直接确认上一条补丁生效，不再回滚；只有补丁进程在监听成功前崩溃退出才还原备份。该修复兼容旧镜像的引导层：运行层监听成功后若发现引导仍是不支持 `readyAt` 的旧版，会调用旧版公开的 `markHealthy()` 立即确认生效，并在监听后强制复查一次清除旧版残留的“可更新同一版本”提示，所以从旧镜像经 OTA 升级到本版也能一次修复（无需先重新拉镜像）；重新拉取 v0.17.3 镜像后则由新引导持久化 `readyAt`。同时修正生效/回滚/恢复出厂后更新可用状态未重算：已是最新版本时不再提示可更新，回滚后又能正常检测到新版。selftest 484 assertions。
- **v0.17.2**：修复整站口令下刷新页面又要求输入、多个标签页要分别输入的问题（#26 #29）。页面访问口令会同步写入仅用于页面文档的 `hg_access` Cookie（`SameSite=Lax`，HTTPS 下加 `Secure`），刷新、新开标签页或重启浏览器后保持登录；`/api/*` 仍不认 Cookie，只认 `Authorization: Bearer` 或 `?at=`，清除或更换口令时同步删除/更新 Cookie。停在登录页的其它标签页会在口令登录成功后切回时自动重载进入，无需重复输入。升级后首次访问需重新输入一次口令以写入 Cookie。selftest 417 assertions。
- **v0.17.1**：修复 v0.17.0 整站口令的回归——升级后页面无样式、一直卡在「加载中」（#23）。登录页提交口令只给文档带上 `?at=`，`style.css` / `app.js` 这些子请求并不带，旧实现一律 401，于是浏览器拿到一张没有样式、脚本也没加载的裸 HTML。现在公开静态资源（`.css`、`.js`、`.mjs`、`.map`、图标、字体、`.webmanifest`）不设口令，且不匹配 `/api/`，`index.html` 与数据接口仍要口令，口令错误提示与 IP 限流不变。selftest 408 assertions。
- **v0.17.0**：下载目录、手机倍速与访问口令三处修复。#20 同一部剧的下载任务共用目录（按「剧名-剧 id 后缀」命名，重名才加 `-2/-3`），目录不再随任务变动；同剧已有任务在下载时再点其它集会**追加**进该任务（不再提示「该剧集已有视频下载中」），合并仍按集号顺序；需要恢复旧的随机后缀目录可设 `DOWNLOAD_FOLDER_SUFFIX=1`。#21 修复手机端（iOS Safari 无 MSE）倍速失效：服务端转码的 HLS 是 EVENT 清单，原生播放器按直播处理、忽略 `playbackRate`；现在识别这种情形，改倍速时自动切到 360P 兼容直链并提示，起播、全屏、拖动后都会自动补写倍速；能直连高清档时起播优先直连，桌面 hls.js 逻辑不变。#19 `TOKEN` 升级为整站口令：未带口令的页面请求只返回一张极简登录页（不加载前端脚本、不泄露数据），输入一次后以 `?at=` 记住；猜错口令按 IP 限流（10 次/60 秒），`/health` 仍对健康检查放行；未设置 `TOKEN` 时行为不变。selftest 400 assertions。
- **v0.16.2**：修复「检查更新 / 应用更新」偶发 `下载失败：HTTP 403`。GitHub 未认证 API 按出口 IP 限 60 次/小时，共享出口 IP 很容易被打满，而旧版检查更新只走 api.github.com。现在优先请求 github.com 的 Releases 页面，用 302 Location 取最新 tag 后按约定下载清单与补丁（不消耗 API 配额），API 仅作兜底；两条线路都失败时错误信息会同时给出原因，403/429 会提示配置 Token。实测网页线路解析 1.6 秒、46 个文件补丁下载并校验通过。selftest 365 assertions。
- **v0.16.1**：下载入口更短 + 自定义 NAS 目录。选集里每集新增「⬇」角标，点一下就把这一集加入下载（不必先开下载弹窗），沿用上次选择的清晰度；下载任务面板新增「保存目录」，可填 `DATA_DIR` 下的相对子路径（支持多级如 `短剧/红果`），实际绝对路径实时显示并持久化到 `DATA_DIR/downloads/settings.json`，也可用 `DOWNLOAD_DIR` 设默认值；改目录只影响新任务，历史任务照旧可播放。目录名拒绝 `..` 越界与空值。selftest 357 assertions。
- **v0.16.0**：下载到 NAS。详情页新增「⬇ 下载」：服务端后台把整部剧解密 / 取流后落盘到 `DATA_DIR/downloads`（Docker 部署时即 NAS 挂载目录），支持选清晰度、下全集或仅当前集、取消 / 重试 / 删除与直接播放成品；可把多集无损合并为一个长视频。内置红果按档位直解落盘，遇到 H.266(VVC) 分集自动改下 360P 兼容版；第三方 JS 源让 ffmpeg 读本站代理，复用 SSRF 防护与 HLS 重写。合并前用 ffprobe 校验编码 / 分辨率一致，合并后校验时长，异常只保留分集、不产出坏文件。任务状态持久化，重启后未完成任务标为「已中断」可重试；下载期间 OTA 自动更新会等待。selftest 347 assertions。
- **v0.15.3**：修复「自动连播下一集时丢掉开头几秒」。服务端转码的 HLS 是 EVENT 清单（转码结束前没有 ENDLIST），hls.js 会把它当直播、从末尾前 3 个分片起播；而下一集在临近片尾时已预取并预热出分片，切集便从中间开始。现在对「从 0 起播」的服务端转码流显式设置 `startPosition=0`；续播与切档维持原逻辑，避免深续播时等转码从 0 追进度。实测：预热 16 秒清单后切集，修复前 0.27 秒时已跳到 10.07 秒，修复后从 0 起播（缓冲 0–16.07 秒）；真实自动连播路径同样从 0 起播。
- **v0.15.2**：修复「OTA 更新失败：EROFS 只读文件系统」。当容器用 `node server/index.mjs` 直接启动（旧 compose 的 `command:` 覆盖、NAS「执行命令」等）时，会绕过 `start.mjs` 准备可写运行层，补丁写入只读的 `/app` 后失败回滚。现在 `index.mjs` 检测到自身是主模块且镜像带出厂基线时自动转交 `start.mjs`，正常物化 `DATA_DIR/runtime` 后再应用补丁。selftest 331 assertions。
- **v0.15.1**：首页更新提醒。启动、每 30 分钟、回到前台时检查 GitHub Releases：有可用新版本或补丁待重启时，首页顶部出现细横幅（可直接进入系统设置），账号菜单按钮显示小红点；手机端红点在 ☰ 菜单按钮。横幅可关闭，关闭只记住当前版本，红点保留。检查失败（未配置更新源、需要口令、离线）不打扰用户。
- **v0.15.0**：轻量热更新（OTA）。新增「系统设置 → 轻量热更新」页面：在线检查 GitHub Releases 补丁、SHA-256 校验、写入 DATA_DIR 运行层、重启生效，20 秒健康确认失败自动回滚，支持手动回滚与恢复镜像出厂版本；可选更新线路（自动优选 / 国内直连 / 全球加速）与自动策略（仅通知 / 闲时静默 / 实时自动），默认仅通知不自动更新。运行层方案兼容容器只读根文件系统；镜像升级会自动重建运行层。selftest 330 assertions。
- **v0.14.41**：播放器交互与换集修复。新增「上一集」按钮与 B 快捷键；控制条淡出后右下角常显集数 / 时长 / 播放状态；空格、单击播放、双击全屏统一接管，避免原生控制条重复触发，并隐藏原生全屏按钮。修复换集时沿用上一集续播点导致新集从 40 多秒起播的问题：续播点现在带「源 + 剧 + 线路 + 集」归属，只在同集元数据就绪时生效。
- **v0.14.40**：4 路 1080P 并发与 QSV 运行时。compose 预置 `MAX_STREAMS=8`、`TRANSCODE_MAX_CONCURRENT=4`，新增 `TRANSCODE_THREADS=1`（仅 x264）；Dockerfile 在 amd64 条件安装 `intel-media-va-driver` + `libmfx-gen1.2`，修复只有 libvpl 调度库导致 QSV/VAAPI 初始化失败回退 x264 的问题。selftest 270 assertions。
- **v0.14.39**：播放稳定性与上游成本优化。新增「解密后落盘」缓存与下一集预热；新增 `POST /api/prewarm` 与 `metrics.episodeCache`；`/api/media`、`/api/hls` 增加按上游 origin 的 403/429/5xx 熔断；访问日志按 30 秒窗口节流。
- **v0.14.38**：详情页视觉升级。模糊封面背景 + 倾斜海报 + 来源 kicker + 大标题 + 集数/标签胶囊；简介 5 行可展开；收藏、追更改玻璃按钮；季表、线路、续播面板统一玻璃质感。
- **v0.14.37**：首页与列表页视觉升级。首页「今日精选」Hero（6 部轮播）、列表头、单行横向频道 chips、透明卡片 + 圆角海报 + 渐变遮罩；分类、搜索、推荐、猜你喜欢分别显示标题。
- **v0.14.36**：播放器界面重做。顶部剧名/集数/线路/分辨率与关闭，中央播放键，底部完整控制条；2.6 秒无操作淡出；播放中可拉出选集抽屉；手机端整屏显示。
- **v0.14.35**：修复「内置红果只有 720P」。新增 currentApp video_tab GET，在 SDK 之后、单集 POST 之前取 360P–1080P 全档。

更早的版本记录见 [Releases](https://github.com/kid941005/hongguo-web/releases)。

## 开发与自测

改密钥派生、分块解密、播放签名这类「改一行就可能让所有播放失效」的代码前后，先跑离线自测（不联网、不读 data/）：

```bash
docker run --rm -v "$PWD":/w -w /w node:22-trixie-slim sh -c "corepack enable && pnpm --prefix server install --prod --frozen-lockfile && node server/selftest.mjs"
```

本机有 Node 22.13+ 时也可以：

```bash
pnpm --prefix server install --prod --frozen-lockfile
node server/selftest.mjs
```

黄金向量钉住的是「当前已验证行为」：上游 vendor 换算法时它会失败，这是预期——先人工确认新算法，再更新向量。

发布冒烟：

```bash
BASE=http://127.0.0.1:8787 node server/scripts/smoke.mjs
```

## 许可与致谢

- 本项目代码：[GPL-3.0-only](LICENSE)。
- `server/vendor/hongguo.cjs` 派生自 [drpys](https://github.com/drpys) 的实现，遵循 GPL；详见 `server/vendor/LICENSE.drpys`、`LICENSE.template-tv`、`NOTICE.md`。
- 上游调研与可行性验证过程见 [docs/research.md](docs/research.md)。
- 感谢糖葫芦（THLRedGuo / CatPaw）的 JS 源格式，以及所有上游开源实现。
