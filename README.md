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

<p align="center"><b>把红果短剧搬进浏览器。</b><br>一个 Docker 容器，内置红果源开箱即用，也兼容糖葫芦（THLRedGuo / CatPaw）格式的单文件 JS 源。</p>

> 仅供个人学习与自用。内容版权归各平台所有，请勿用于商业分发。

---

## 为什么是它

红果网页端几乎没法直接看：播放地址要现场签名，视频是 CENC 加密，清晰度还混用 HEVC / VVC / H.264。本项目把这些麻烦全部收进服务端，浏览器面对的只是一个普通网站。

- **开箱即用。** 一个容器、一个端口，内置红果源，不需要额外配置播放器或代理。
- **服务端兜底。** 签名取址、CENC 分块解密、Range 转发、HLS 清单重写、VVC / HEVC 转码都在容器里完成，前端拿到标准 HLS / MP4。
- **第三方源可扩展。** 糖葫芦格式的 JS 源直接导入；播放线路支持「直连优先 / 代理优先」，源站 CORS 或防盗链失败时自动回退本站代理。
- **一个站点看全部。** 首页、分类、搜索、推荐、猜你喜欢、详情、选集、播放、账号、历史、收藏、追更在同一套界面里，桌面与手机共用。
- **自托管、可加固。** 数据存 SQLite，落在宿主机目录；容器默认非 root、只读根文件系统、丢弃全部 capability。

## 功能

| 模块 | 能力 |
| --- | --- |
| 内置红果 | V5 签名取址（SM3 + x-helios / x-medusa / x-ss-stub）+ CENC 分块解密 + Range 转发；360P H.264、720P VVC、1080P HEVC 由服务端按需转成 H.264 HLS；系列剧季表切换 |
| JS 源 | 单文件 spider，独立 worker 线程沙箱；网页内导入 / 自检 / 删除 / 自动更新；多源聚合搜索；播放失败自动换源；直连 / 代理线路一键切换 |
| 发现 | 首页、分类分页、搜索、推荐（多榜单真实评分合并）、猜你喜欢（协同过滤 + 相似题材 + 热门兜底）、无限滚动 |
| 播放 | HLS 多码率切档、当前分辨率徽标、0.5×–2× 倍速、全屏、上一集 / 下一集、常显进度、单击暂停 / 双击全屏、失败诊断、替代源 |
| 下载 | 详情页一键下载到 NAS（服务端后台执行，关页面不中断）；选集里每集带 ⬇ 角标可单集直下；完结剧下载全集，可合并为一个长视频；保存目录可自定义；任务列表看进度、取消、重试、删除、直接播放成品 |
| 个人数据 | 账号登录、观看历史 / 续播、收藏、追剧提醒、倍速偏好，SQLite 跨设备同步 |
| 界面 | 深色 / 浅色 / 跟随设备、响应式、手机端菜单抽屉、PWA、深链 |
| 运维 | /health、/api/metrics、/api/alerts、缓存清理、下一集预热、访问日志、Webhook 告警、播放通道探针、在线热更新（OTA） |
| 质量 | server/selftest.mjs 离线自测（715 断言）+ P2/P3 专项回归，CI 构建镜像前先跑 |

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
docker compose up -d
```

首次启动会拉取镜像并创建两样东西：

- 容器：`hongguo-web`
- 数据目录：`./hongguo-data`（账号、历史、收藏、导入的源都在这里，可直接备份）

浏览器打开 <http://localhost:8787> 即可。换端口不必改文件：

```bash
PORT=9000 docker compose up -d
# 打开 http://localhost:9000
```

### 确认部署成功

```bash
docker compose ps                 # STATUS 列应显示 healthy
docker compose logs -f            # 实时日志，Ctrl+C 退出
curl -s http://localhost:8787/health
```

正常返回：

```json
{"service":"hongguo-web","ok":true,"version":"0.19.3","active":"hongguo","sources":5,"accounts":true,"tokenRequired":false,"update":{"available":false,"version":""}}
```

也可以跑仓库自带的冒烟脚本（健康、源列表、首页、猜你喜欢、通道探针）：

```bash
BASE=http://127.0.0.1:8787 node server/scripts/smoke.mjs
```

### 升级与卸载

```bash
docker compose pull && docker compose up -d   # 有新镜像时重建，./hongguo-data 保留
docker compose down                           # 停止并删除容器，./hongguo-data 保留
rm -rf ./hongguo-data                         # 彻底清空数据（账号/历史/源全部丢失）
```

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

仓库根目录的 [compose.yaml](compose.yaml) 默认使用 `ghcr.io/kid941005/hongguo-web:latest`（bridge 网络 + 端口映射），已写好 read_only、tmpfs /tmp、cap_drop ALL、no-new-privileges、非 root 等加固选项，以及常用环境变量注释。

同一份镜像同步推送到 Docker Hub：`docker.io/kid941005/hongguo-web:latest`，标签与 GHCR 一一对应。

| 触发 | 产出标签 |
| --- | --- |
| push main | `:edge` |
| 打 v* 标签 | `:版本号` 与 `:latest` |
| 手动 workflow_dispatch | `:edge` |

镜像为 linux/amd64 + linux/arm64 多架构；构建前会先跑离线自测。

### 不克隆代码

任意空目录新建 `compose.yaml`：

```yaml
services:
  hongguo-web:
    image: ghcr.io/kid941005/hongguo-web:latest
    container_name: hongguo-web
    ports: ["8787:8787"]
    environment:
      PORT: "8787"
      TOKEN: ""
    volumes: ["./hongguo-data:/app/data"]
    restart: unless-stopped
```

然后 `docker compose up -d`；换端口、改数据目录都改这个文件。

### host 网络模式

某些 NAS / Linux 主机希望容器直接占用宿主机网络，用 [compose.host.yaml](compose.host.yaml)：

```bash
PORT=9000 docker compose -f compose.host.yaml up -d
# 浏览器打开 http://<宿主机IP>:9000
```

- 没有 `ports` 段，监听端口完全由 `PORT` 决定（默认 8787）。
- `HOST` 保持 `0.0.0.0` 才能被局域网访问。
- 同一端口只能有一个进程占用，host 模式与默认 bridge 模式不要同时启动。
- Docker Desktop（Windows/macOS）的 host 网络能力受版本与平台限制，这类系统建议用默认 compose。

### 从源码构建

把 compose.yaml 里的 `image:` 注释掉、取消 `build: .` 的注释，然后：

```bash
docker compose up -d --build
```

完全不用 compose 时：

```bash
docker build -t hongguo-web .
docker run -d --name hongguo-web -p 8787:8787 -e PORT=8787 -e HOST=0.0.0.0 -e DATA_DIR=/app/data -e SOURCES_DIR=/app/sources/builtin -e TZ=Asia/Shanghai -e TOKEN= -e MAX_STREAMS=8 -e ALLOW_PRIVATE_MEDIA=0 -e ALLOW_PRIVATE_FETCH=0 -v "$PWD/hongguo-data:/app/data" --restart unless-stopped --read-only --tmpfs /tmp --security-opt no-new-privileges --cap-drop ALL hongguo-web
```

## 轻量热更新（OTA）

镜像发布之后，网页端和 server 端代码还能继续在线小版本更新，不用等新镜像：设置页检查 GitHub Releases 上的补丁包，校验后写入可写的运行层，重启进程生效。镜像层与出厂基线保持只读，失败自动回滚，也能一键恢复出厂。

### 怎么用

1. 打开「账号 → ⚙ 系统设置」（手机端在 ☰ 菜单 → 账号）；
2. 「检查在线更新」→ 有新版时「立即更新」；
3. 更新写入完成后提示需要重启：`docker compose restart`（compose 默认带 `restart: unless-stopped`，容器重启后会自己起来）；
4. 「恢复为镜像出厂版本」会删除所有补丁并重启，回到镜像自带版本。

自动检查失败、或当前实例无法访问更新源时，可在同一设置页的「手动离线更新」中，从 [Releases](https://github.com/kid941005/hongguo-web/releases/latest) 下载同一版本的 `update-manifest.json` 与 `hongguo-web-patch-<版本>.tar.gz` 后一起选择并上传。手动更新只校验本地文件，不需要配置 `UPDATE_REPO`；它沿用在线更新的发布者验签、清单/文件哈希与大小、路径白名单、语法校验、备份和失败回滚链路。

设置页同时显示：当前生效版本、镜像出厂版本、本次启动是否加载了补丁、上次检查时间、补丁大小与更新历史；下方是更新线路与自动策略。

### 工作方式

- **运行层**：容器根文件系统是只读的。补丁不写 `/app`，而是写 `DATA_DIR/runtime`；启动时由 `server/start.mjs` 用镜像内 `/app/.factory` 的出厂基线物化运行层，再从运行层加载 `server/index.mjs`。
- **补丁内容**：`web/` 与 `server/` 下的运行文件（`server/updater.mjs`、`server/start.mjs` 属引导层，永不参与热更）。补丁是全量文件包而非 diff，几十万字节，天然可重复应用。
- **校验**：manifest 限定 schema / app / 版本格式 / 文件白名单 / 路径穿越；默认要求 manifest 带内置公钥验证通过的 Ed25519 发布者签名（签名覆盖除 `signature` 外的全部字段），然后才信任清单里的摘要；下载包与每个文件都核对 SHA-256 和大小；`.js/.mjs/.cjs` 先 `node --check`，`.json` 先 `JSON.parse`，通过后才原子写入。仅自建源可显式设 `UPDATE_ALLOW_UNSIGNED=1` 关闭验签，不应在公网部署使用。
- **回滚**：应用前备份被覆盖文件并写 `pending`；补丁进程监听成功后立即在 `pending.json` 记下 `readyAt`，观察窗口（默认 20 秒）到期记为生效。观察窗口内被看门狗、编排器或手动再次重启只确认生效、不回滚；只有补丁进程在监听成功前就崩溃退出，下次启动才自动恢复备份。也可在设置页手动「回滚到上一版本」。
- **镜像升级**：`docker compose pull && up -d` 后出厂指纹变化，运行层自动重建，旧补丁丢弃，不会盖住新镜像。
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

### 发布补丁（维护者）

CI 在 push `v*` 标签时自动完成：构建镜像（注入 `APP_VERSION`、`UPDATE_REPO`）→ 生成 `dist/hongguo-web-patch-<版本>.tar.gz` 与 `update-manifest.json` → 上传到同名 GitHub Release。手动发布：

```bash
node scripts/make-update-manifest.mjs --version 0.16.0 --out dist
gh release upload v0.16.0 dist/hongguo-web-patch-0.16.0.tar.gz dist/update-manifest.json --clobber
```

约束：版本号用纯 `x.y.z`（不要预发布后缀），Release tag 为 `v<版本>`，manifest 内的 SHA-256 必须与实际包一致。

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| UPDATE_REPO | 镜像内写入的 `owner/repo` | 从 GitHub Releases 取最新补丁；置空则只认 `UPDATE_MANIFEST_URL` |
| UPDATE_MANIFEST_URL | 空 | 直接指定 `update-manifest.json`（自建源 / 内网） |
| UPDATE_MIRROR_URL | 空 | 自建/第三方加速线路。含 `{url}` 时把目标官方地址整段拼在其后（可代理清单与补丁）；否则按 `{tag}` / `{asset}`（或 `base/{tag}/{asset}`）替换，只用于加速补丁归档，清单仍需官方线路可达 |
| UPDATE_PUBLIC_MIRRORS | 1 | `0` 关闭内置公共镜像，只保留官方或你配置的 `UPDATE_MIRROR_URL`；「GitHub 直连」始终只用官方 |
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

**检查更新 / 应用更新失败：`下载失败：HTTP 403`，或 `网页线路也失败：下载失败：fetch failed`**
GitHub 未认证 API 按出口 IP 限 60 次/小时；即使走不消耗 API 配额、优先取 Releases 页面的网页线路，github.com 或 release 资产也可能被当前网络出口拦截/超时。v0.17.4 起「自动优选」在官方网页与 API 都失败后，会依次尝试带 `{url}` 的自建镜像与内置公共镜像读取清单、下载补丁；也可以直接选「镜像加速」。若仍失败，可换时段重试、设置 `UPDATE_GITHUB_TOKEN` 提高 GitHub API 配额，或把 `UPDATE_MIRROR_URL` 指向你信任且支持 `{url}` 的加速服务。

**v0.18.0 起公共加速默认关闭并强制验签。** 引导层不随 OTA 补丁下发，旧镜像须先拉取一次新镜像（`docker compose pull && docker compose up -d`，NAS 用对应的「拉取镜像并重建容器」）才能得到签名校验与安全修复。临时直连困难可配置 `UPDATE_GITHUB_TOKEN` 让官方 API 兜底通过（v0.16.2+ 才有 API 兜底，v0.15.x 请直接换新镜像）。

### 边界

- 只热更 `web/` 与 `server/` 运行代码，**不更新镜像、Node、ffmpeg、原生依赖或 `package.json`**；这类变更仍要发新镜像。
- 引导层（`server/updater.mjs`、`server/start.mjs`）不可热更，保证任何坏补丁都能启动并回滚；更新器自身的修复只能通过拉取新镜像交付，不能靠 OTA 修改旧镜像。
- 发布清单用 Ed25519 签名，镜像内置受信公钥（key id `hongguo-ota-2026-12`），默认所有来源（包括自建镜像和公共加速）都必须验签；缺少签名、算法/密钥不匹配、签名失败或任何清单字段被改都会拒绝更新。SHA-256 仍用于校验传输完整性与文件内容。私钥只存在 CI Secret `OTA_SIGNING_KEY`，不进入镜像或仓库。`UPDATE_ALLOW_UNSIGNED=1` 只供自建发布者明确选择无签名信任，公网部署不应开启。
- 应用补丁后必须重启进程才会生效；`/health` 的 `update.available` 可用于外部监控。

## 配置

所有变量都能写在 [compose.yaml](compose.yaml) 的 `environment` 里，也可以用同名环境变量覆盖；改完 `docker compose up -d` 生效。

### 常见定制

| 需求 | 做法 |
| --- | --- |
| 换端口（bridge） | `PORT=9000 docker compose up -d` |
| 换端口（host） | `PORT=9000 docker compose -f compose.host.yaml up -d` |
| 改数据目录 | volumes 左边改成目标路径，如 `/volume1/docker/hongguo-data:/app/data` |
| 加访问口令 | `TOKEN` 填口令：整站都要口令，未带口令时只显示登录页（界面外壳也不给），也可用 `?at=<口令>` 打开一次；输入后浏览器会记住（刷新/新标签页无需重输） |
| 放大并发播放 | `MAX_STREAMS: "12"` |
| 低配机器省 CPU | `HONGGUO_HEVC_TRANSCODE: "0"`（关闭 1080P 转码） |
| 关闭官方 SDK 取址 | `HONGGUO_SDK_PLAYBACK: "0"` |
| 允许代理内网媒体 | `ALLOW_PRIVATE_MEDIA: "1"`（默认拒绝，防 SSRF） |
| 改时区 | `TZ: "Asia/Shanghai"` |
| 固定版本 | 镜像改成 `:0.19.3` |
| 开启在线热更新 | 设置 → 系统设置；补丁源默认取镜像内 `UPDATE_REPO` 指向的 GitHub Releases |

<details>
<summary><b>完整环境变量</b>（点击展开）</summary>

### 基础与访问

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| PORT | 8787 | 容器内监听端口 |
| HOST | 0.0.0.0 | 监听地址 |
| DATA_DIR | /app/data | 配置、用户源、缓存、账号库目录；必须可写并挂到宿主机 |
| SOURCES_DIR | /app/sources/builtin | 内置源目录，镜像自带 |
| TOKEN | 空 | 访问口令。设置后整站（页面与所有 /api/*）都需 `Authorization: Bearer <TOKEN>` 或 `?at=<TOKEN>`，未带口令的页面请求只返回一张登录页；浏览器输入口令后会同步 `hg_access` Cookie 记住页面访问（仅整页 GET/HEAD 文档，刷新/新标签页不用重输；`/api/*` 仍只认 Authorization 头或 `?at=`，不认 Cookie）。未设置时只读浏览仍公开，但所有管理写接口与 /api/metrics 一律返回 PROTECTED，不再因来源是回环/私网而放行；需要使用源管理、缓存、更新等管理功能必须设置 TOKEN |
| TRUST_PROXY | 空 | 仅设为 1/true/yes 时，且 TCP 对端命中显式 `TRUSTED_PROXIES`，才从 `X-Forwarded-For` 从右往左解析真实客户端。未配置受信代理时始终使用 TCP 对端地址，不默认信任私网，也不取 XFF 最左项 |
| TRUSTED_PROXIES | 空 | 逗号分隔的可信反向代理 IP 或 CIDR（如 `172.18.0.0/16,127.0.0.1`）；仅在 `TRUST_PROXY=1` 时生效。应只列出你的实际代理地址，并让代理覆盖而非追加不可信的 XFF |
| RATE_BUCKETS_MAX | 10000 | 登录/敏感接口限流键的桶容量上限；桶满时淘汰最旧的过期/空闲键，避免伪造大量地址使内存增长 |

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
| ALLOW_PRIVATE_MEDIA | 空 | 1 允许 /api/media、/api/hls 代理内网地址 |
| ALLOW_PRIVATE_FETCH | 空 | 1 允许 JS 源 fetch 与按 URL 导入源访问内网 |
| HONGGUO_DEVICE_ID | 空 | 钉死红果播放通道匿名设备号（10–20 位数字） |
| HONGGUO_INSTALL_ID | 空 | 配合 HONGGUO_DEVICE_ID 的 install id |
| HONGGUO_OFFICIAL_UNSIGNED | 空 | 1 改用旧的「无签名 + 注册身份」取址；仅上游确已关闭签名校验时使用 |
| HONGGUO_CURRENT_APP | 1 | currentApp 协议通道：preload → SDK → video_tab → 单集 video_model → 旧链；`first` 优先单集，`0` 关闭 video_tab 与单集 |
| HONGGUO_HEVC_TRANSCODE | 1 | 0 关闭 1080P HEVC 服务端转码，1080P 只给原始 HEVC 直连 |
| HONGGUO_MODEL_CACHE_MAX | 512 | 官方播放模型缓存条目上限（最小 16） |
| HONGGUO_SDK_PLAYBACK | 1 | 官方 SDK v5 取址开关 |
| HONGGUO_SDK_TIMEOUT_MS | 45000 | 单次 SDK 取址超时（毫秒） |
| HONGGUO_SDK_CONCURRENCY | 2 | SDK 取址并发上限 |
| HONGGUO_PYTHON | python3 | SDK 子进程使用的 Python 解释器 |
| SDK_CACHE_DIR | DATA_DIR/sdk-cache | SDK 素材与设备身份缓存目录 |

### 服务端转码

浏览器没有 VVC（H.266）解码器；1080P 是 HEVC、中间档是 VVC、360P 是 H.264。默认用 libx264 软编；有 Intel/AMD 核显的 NAS 可用 QSV / VAAPI，明显降低 CPU 占用。启动时会做极小样本试编，编码器不可用或没有 `/dev/dri` 时自动回退 x264。`/health` 的 `transcodeEncoder` 显示实际编码器。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| FFMPEG_PATH | ffmpeg | 服务端转码用 ffmpeg；官方镜像已装 |
| TRANSCODE_ENCODER | x264 | `x264` / `qsv` / `vaapi` / `auto`（qsv→vaapi→x264） |
| VAAPI_DEVICE | /dev/dri/renderD128 | VAAPI 渲染节点；节点不同时改这里 |
| TRANSCODE_PRESET | superfast | x264 预设；追求画质可设 veryfast，极低配可设 ultrafast |
| TRANSCODE_THREADS | 0 | x264 每路线程数；0=自动。4 路 1080P 建议设 1，仅 x264 生效 |
| TRANSCODE_MAX_INPUT_BYTES | 100663296 | 单集转码输入上限（96MB） |
| TRANSCODE_MAX_CONCURRENT | 2 | 同时转码任务上限；compose 预置 4 |
| TRANSCODE_QUEUE_WAIT_MS | 8000 | 槽位排满时最长排队等待毫秒；0 立即返回 503 |
| TRANSCODE_READ_TIMEOUT_MS | 60000 | 单次读取上游停滞超时 |
| TRANSCODE_JOB_TIMEOUT_MS | 600000 | 单个转码任务硬超时（最小 60000） |
| HLS_TC_TTL_MS | 1800000 | 转码产物保留时长（30 分钟） |
| HLS_TC_IDLE_MS | 60000 | 无人观看自动取消阈值（最小 20000） |

### 下载到 NAS

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| DOWNLOAD_DIR | downloads | 默认保存子目录（相对 DATA_DIR）；也可在下载面板里随时改，支持多级如 `短剧/红果` |
| DOWNLOAD_CONCURRENCY | 1 | 同时下载的任务数；NAS 性能富余可调大 |
| DOWNLOAD_MAX_EPISODES | 500 | 单个任务最多下载多少集 |
| DOWNLOAD_FOLDER_SUFFIX | 空（关） | 设为 `1` 恢复旧版目录命名：每个任务一个 `<剧名>-<随机后缀>` 目录；默认同一部剧共用一个 `<剧名>` 目录 |
| FFMPEG_PATH | ffmpeg | 合并长视频与第三方源取流使用的 ffmpeg |
| FFPROBE_PATH | 与 ffmpeg 同目录 | 校验分集编码 / 分辨率 / 时长；缺失时跳过合并 |
| DOWNLOAD_BASE_URL | 空（用 `http://127.0.0.1:<PORT>`） | 下载第三方 JS 源时 ffmpeg 访问本站代理的地址；容器内一般不用改 |

### JS 源沙箱与监控

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| SOURCE_WORKER_MAX_OLD_MB | 64 | 每个源线程 V8 老生代上限（MB，最小 32） |
| SOURCE_WORKER_MAX_YOUNG_MB | 16 | V8 新生代上限（MB，最小 8） |
| SOURCE_WORKER_STACK_MB | 4 | 栈上限（MB，最小 2） |
| SOURCE_AUTO_UPDATE | 1 | 启动后自动检查 JS 源上游更新；0 关闭 |
| SOURCE_UPDATE_INTERVAL_HOURS | 6 | 自动检查间隔（小时，最小 1） |
| SOURCE_UPDATE_START_DELAY_SECONDS | 15 | 启动后首次检查延迟（秒） |
| PLAYBACK_MONITOR | 1 | 定时探针检测内置红果通道；0 关闭 |
| PLAYBACK_MONITOR_INTERVAL_MINUTES | 10 | 探针间隔（分钟，最小 1） |
| PLAYBACK_ALERT_THRESHOLD | 3 | 连续失败多少次判定不可用并告警 |
| ALERT_WEBHOOK_URL | 空 | 状态翻转时 POST JSON，可接钉钉 / 飞书 / Slack |

</details>

## 使用指南

### 浏览与搜索

- **顶栏**：桌面端是「外观 / 账号 / 历史 / 源」四组下拉；手机端收进右上角「☰ 菜单」抽屉，一格一点即达。
- **首页 / 分类**：首页含今日精选 Hero（6 部轮播）与热播片单；分类页分页浏览，支持无限滚动。
- **推荐**：把内置红果四个榜单（热播 / 真人 / 漫剧 / AI）按真实评分合并排序，卡片显示评分。
- **猜你喜欢**：协同过滤、相似题材、热门兜底三路信号合并；登录后跨设备一致。
- **搜索**：红果内置源按「官网索引 → App 签名通道 → 首页推荐池」三级降级；源下拉选「全部源」可并发聚合，卡片带源名徽标。
- **多源聚合**：各源并发、先回先展示；顶部提示条显示已返回源数、总条数与失败原因。

### 播放

- **控制层**：顶部剧名 / 集数 / 线路 / 分辨率徽标与关闭；中央播放键；底部进度条、播放暂停、±10 秒、音量、倍速、清晰度、选集、连播、上一集、下一集、全屏；2.6 秒无操作自动淡出。控制条淡出后右下角仍常显集数、当前 / 总时长与播放状态。自然播完自动续播下一集时沿用已淡出的状态，不会重新弹出；点按、移动鼠标/触摸或按播放器按键才唤出。
- **操作**：单击画面播放 / 暂停（避开底部控制条区域），双击全屏；空格在 document capture 阶段接管，不会同时触发浏览器滚动。
- **选集**：点卡片 → 详情页选集；播放中可开右侧（手机底部）选集抽屉直接切集；多线路先选线路。支持 HLS（m3u8）与 MP4 直链；flv 能识别但没有播放器。
- **全量分集**：短剧的分集列表来自官方 App 的分集接口（见 [docs/app-protocol.md](docs/app-protocol.md)），一部 150 集的剧在详情页能选到全部 150 集，不再只给官网开放的前几集；每集用官方数字 id，因此官方 1080P 档位对每一集都可用。分集数与标题始终一致（拿不到全量时会如实显示「可看 N 集 · 共 M 集」）。
- **多季**：内置红果系列剧在详情页显示「季」选择条，观看进度按季独立记录。
- **清晰度**：控制条常显当前解码分辨率徽标。点「清晰度」可查看档位；HLS master 多码率源支持自动 / 各档切换并尽量保持播放位置；单码率 HLS 与 MP4 直链只显示「该源仅此一种清晰度」，不伪造选项。
- **倍速**：0.5×–2× 首尾循环（点 1.0× 前进，逗号键反向），刷新和换集保持。iOS Safari 没有 MSE，服务端转码是边转边追加分片的 HLS，原生播放器会当直播流忽略 playbackRate：此时改倍速会自动切到「360P 兼容」直连线路（H.264 完整文件，倍速与拖动都正常），并提示已切换；起播、全屏进出、seek 之后还会自动把倍速重新设回去。桌面端 hls.js 可用时不切档。
- **全屏**：按钮 / 双击画面 / F。
- **下一集预取**：接近结尾时后台预取下一集首段，点「下一集」更快。
- **跨集自动连播**：默认开启，可点「连播 开 / 连播 关」关闭；关闭后播完停在当前集并落盘进度。服务端转码是边转边追加分片的 HLS，只有清单出现结束标记才算真的播完；「假结束」只会续播当前集，不会误跳下一集。
- **播放失败排查**：浮层会区分「内容源暂时不可用 / 设备不支持 VVC / 解不了这一档画面 / 地址可用但播放异常」，并给出重试、切 360P 兼容或换源的对应操作。加载慢先提示「网络较慢，正在加载，请稍候…」，真正超时才报错，不会把「慢」误判成「坏」。转码排队时提示「转码排队中，正在重试…」，保持原清晰度重试，不降档。

### 下载到 NAS

- **入口**：详情页标题下的「⬇ 下载」（完结剧显示「下载全集」，连载剧显示「下载」）；选集里每一集右上角的「⬇」角标可直接下载这一集（沿用上次在弹窗里选的清晰度，默认自动）；「历史」菜单里有「⬇ 下载」可打开任务列表。
- **范围**：默认下载当前线路的全部集数；也可只下「仅当前集」。下载在服务端后台进行，关闭页面、关电脑都不影响。
- **清晰度**：内置红果可选自动 / 1080p / 720p / 540p / 480p / 360p / 兼容（H.264）。同一部剧不同分集可能混 HEVC 与 H.266（VVC），VVC 档会自动改下 360P 兼容版，任务里会写明原因。
- **追加**：同一部剧已经有任务在下载时，再点其它集不会报「该剧已有视频下载中」，而是把这一集追加进正在跑的任务（已经在队列里/已下完的集会自动跳过）。
- **合并**：勾选「合并为一个长视频」时，全部集下载完成后用 ffmpeg 无损拼接成 `<剧名>.mp4`；分集编码或分辨率不一致时跳过合并并保留每集文件（不会产出坏文件）。
- **文件位置**：`DATA_DIR/<保存目录>/<剧名>/`，每集 `NNN-<集名>.mp4`；同一部剧后续再下载都写回这个目录（不再出现多个带随机后缀的目录），只有同名不同剧才追加 `-2`、`-3`。默认保存目录是 `downloads`，可在下载任务面板的「保存目录」里改成任意相对子路径（如 `短剧/红果`），实际绝对路径会实时显示；改目录只影响新任务，已有任务仍指向各自原目录。Docker 部署时 `DATA_DIR` 就是挂载出来的 NAS 目录，所以下载直接落在 NAS 上。
- **任务面板**：显示进度、体积、失败原因与绝对路径；进行中可取消，失败 / 中断可重试，完成后可删除或点「▶ 长视频」直接在网页里播放。
- **注意**：下载与转码共用 CPU / 带宽，默认一次跑 1 个任务（`DOWNLOAD_CONCURRENCY`）；下载期间自动更新会等待任务结束。

### 账号、收藏与追剧

- 顶栏「账号」→ 登录 / 注册（用户名 3–20 位中英文数字下划线，密码 6–64 位）；不登录也能正常看剧。
- 观看进度每 5 秒、暂停、关闭播放器时落盘（上限 100 条）；详情页显示续播条，已看过的集变暗。
- 收藏 / 追更在详情页操作；追更定时检查集数变化，有新集时显示角标。
- 历史、收藏、追更、倍速偏好存服务端 SQLite；本地与服务端按时间戳取新合并，旧进度不会覆盖新进度。

### 源管理

- 顶栏「源」→「目前数据源」切换；管理面板可查看版本 / 类型 / 是否使用中，一键启用。
- 「自检」做连通性检查；Shift 点击内置红果会真实取流校验首块 ftyp。
- 「＋ 新增」粘贴 HTTPS 源地址或 JS 源码；导入后先跑一次 home 自检，失败不保存。
- 有上游地址的 JS 源可开自动更新；更新失败保留旧版本并记录原因。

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
| Esc | 先关菜单 / 退出全屏，再按一次关闭播放器 |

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

源是单个 `.js` 文件，声明一个全局 `spider` 对象。每个源跑在独立的 `worker_threads` 线程里（默认 64MB 内存上限），只通过消息通道拿到 `fetch`，碰不到 `require` / `process` / 文件系统等 Node API。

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
| GET/PUT | /api/me/prefs | 个人偏好（播放倍速） |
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
| GET | /api/recommend?page= | 推荐页：四榜单按真实评分合并排序 |
| POST | /api/for-you | 猜你喜欢：`{ seeds?, refresh? }` |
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
| GET/POST | /api/downloads | 下载任务列表 / 新建：`{ source, id, mode: "all" / "episodes", episodes: [0,1], merge, quality }` |
| GET | /api/downloads/:id | 单个任务详情（进度、分集状态、合并结果、绝对路径） |
| POST | /api/downloads/:id/cancel | 取消进行中的任务 |
| POST | /api/downloads/:id/retry | 重试失败 / 中断 / 已取消的任务 |
| DELETE | /api/downloads/:id | 删除任务及其文件 |
| GET/HEAD | /api/downloads/:id/file | 合并后的长视频（支持 Range） |
| GET/HEAD | /api/downloads/:id/episodes/:index | 单集文件（支持 Range，index 为该集的稳定原始序号，不是当前任务数组下标） |
| GET/POST | /api/downloads/settings | 读取 / 保存下载目录：`{ subdir: "短剧/红果" }`（相对 DATA_DIR，禁止 `..` 逃逸） |

常见错误码：BAD_INPUT / BAD_JSON / BAD_URL（400）、UNAUTHORIZED / TOKEN_REQUIRED（401）、PROTECTED（403）、NOT_FOUND（404）、USER_EXISTS（409）、CODEC_UNSUPPORTED（415）、RATE_LIMITED（429）、BUSY / UPSTREAM_COOLDOWN / UPSTREAM_EMPTY（503）、TIMEOUT（504），其余上游问题 502。OTA 相关：UPDATE_NOT_CONFIGURED（503）、UPDATE_BUSY / UPDATE_NO_UPDATE（409）、UPDATE_BAD_MANIFEST / UPDATE_BAD_PATCH / UPDATE_DOWNLOAD（502）。凡「过一会儿再来」的码都带 Retry-After。

访问日志：每个 /api/* 请求与失败的静态请求写一条 `{"event":"access",method,path,status,ms}`；静态资源 200 不记。

## 架构与目录

```text
hongguo-web/
├─ Dockerfile / compose.yaml / compose.host.yaml / .dockerignore
├─ LICENSE / THIRD-PARTY-NOTICES.md
├─ .github/workflows/docker.yml     # 构建并推送 GHCR + Docker Hub：main→:edge，tag→:版本号+:latest
├─ docs/                            # research.md（上游调研）+ app-protocol.md（官方 App 协议逆向）+ screenshots/
├─ server/
│  ├─ start.mjs                     # 引导：物化运行层 → 加载 index（OTA 的可写层）
│  ├─ updater.mjs                   # 轻量热更新：检查 / 校验 / 应用 / 回滚 / 恢复出厂
│  ├─ index.mjs                     # 入口：装配 provider + 源管理 + HTTP + 监控
│  ├─ provider.mjs                  # 内置红果取流编排 + 熔断
│  ├─ official.mjs                  # V5 签名取址、设备身份、档位解析
│  ├─ vendor/hongguo.cjs            # 红果解析核心（drpys 派生，GPL）
│  ├─ catalog.mjs                   # 内置源与 JS 源归一成同一套 API
│  ├─ card-meta.mjs                 # 卡片元数据缓存、详情回填与 HEIC 封面规范化
│  ├─ media.mjs                     # /api/media 透传 + /api/hls 重写
│  ├─ stream.mjs                    # /api/stream 解密流（Range、并发、去重）
│  ├─ transcode.mjs / hls-tc.mjs    # VVC / HEVC → H.264 转码与 HLS 任务
│  ├─ monitor.mjs                   # 通道探针与告警
│  ├─ recommend.mjs                 # 推荐 / 猜你喜欢排序
│  ├─ db.mjs / users.mjs            # SQLite 与用户数据
│  ├─ http.mjs                      # 路由、鉴权、访问日志
│  ├─ selftest.mjs                  # 离线自测（715 断言）
│  ├─ tests/                        # P2/P3 专项回归（9 套）
│  └─ scripts/smoke.mjs             # 发布冒烟
├─ scripts/                         # make-update-manifest.mjs / make-factory.mjs（补丁包 / 出厂基线）
├─ sources/builtin/                 # qimao / xifan / xingya / niuniu
└─ web/                             # 前端静态页 + hls.js + PWA
```

技术栈：前端原生 JS + hls.js；后端 Node.js ESM（Node ≥ 22.13，用到 node:sqlite）；数据 SQLite；容器 node:22-trixie-slim + ffmpeg 7.1。

## 安全说明

- **公网 / NAS 部署务必设置 TOKEN。** 设置后整站都要口令：未带口令的浏览器只会拿到一张登录页（不加载 app.js，连界面外壳和数据都不给），输入一次口令后写进 localStorage，并同步写一份 `hg_access` Cookie 供整页导航使用（`SameSite=Lax`，HTTPS 下加 `Secure`；仅用于页面文档，数据接口不认 Cookie），刷新、新标签页、重启浏览器都不必重输，多个标签页里其它页登录后切回会自动恢复；也可用 `?at=<口令>` 打开一次。升级 v0.17.2 后首次访问需重新输入一次口令以写入 Cookie。口令改错了入口在「账号 → 🔑 口令」，可改可清（会同步更新或删除 Cookie）。界面必需的静态资源（`style.css`、`app.js`、`vendor/hls.light.min.js`、图标、`manifest.webmanifest`）不受口令限制，只放行这些公开文件，`index.html` 与数据接口仍然要口令。
- **未设 TOKEN 时**：只读浏览与播放公开；源导入 / 删除 / 更新 / 自检 / 日志、清缓存、告警检查、下载管理、更新应用/回滚/设置与 /api/metrics 一律拒绝（`PROTECTED`），回环、私网、Docker 网桥或伪造 XFF 都不能绕过；「切换当前源」是普通操作，不受此限制。
- **管理写与 CSRF**：所有 `/api/*` 的 POST/PUT/PATCH/DELETE（包括不读请求体的动作与 `DELETE`）都要求 `Content-Type: application/json`；带 `Origin` 或 `Referer` 时必须与站点 Host 同源，`Sec-Fetch-Site: cross-site` 一律拒绝。命令行客户端须持有口令并设置 JSON Content-Type；浏览器界面已同步适配。
- **反代与限流**：只在确认前面是受信反向代理时才设 `TRUST_PROXY=1`，并且必须用 `TRUSTED_PROXIES` 明确列出代理 IP/CIDR。解析从右往左跳过多层受信代理，遇到第一个非受信地址即为客户端，最左侧自报值不能改写真实限流键。
- **SSRF**：默认禁止代理内网媒体、禁止 JS 源访问内网；确有需要再分别打开 `ALLOW_PRIVATE_MEDIA` / `ALLOW_PRIVATE_FETCH`。
- **JS 源沙箱**：每源独立受限子进程（最小环境变量，不继承服务端口令；Node Permission Model 只读源目录并禁止子进程/Worker），另有 V8 堆上限、调用超时与原生内建捕获隔离；但源代码仍由你导入，请只安装可信来源。
- **媒体代理**：上游返回 SVG / HTML / XHTML / XML 等可执行文档时，统一降级为 `application/octet-stream` + `Content-Disposition: attachment`、移除 CORS；全部代理响应带 `X-Content-Type-Options: nosniff` 和严格 CSP（`default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; sandbox`）。视频/音频/位图白名单与内置无脚本占位图仍正常显示。
- **容器加固**：官方 compose 默认 read_only、tmpfs /tmp、cap_drop ALL、no-new-privileges、非 root。
- **OTA 信任链**：更新清单必须带有效的 Ed25519 发布者签名，内置公钥验签后才信任摘要；归档、逐文件 SHA-256、大小、路径白名单和语法校验继续保留。默认只走官方 GitHub，不再自动回退第三方镜像；`UPDATE_PUBLIC_MIRRORS=1` 才启用公共加速，且它们只转发已签名官方资产、不能伪造受信清单。更新签名密钥由 CI Secret 管理，公开仓库只含公钥。

## 已知限制

- **内置红果搜索**：主通道是官网搜索 JSON 接口；失败才降级首页推荐池检索（fallback:true、结果不全）。
- **直连不是万能**：第三方 HLS 需要源站 CORS；MP4 可能遇到 Referer/UA 防盗链、签名过期或 HTTPS 页面遇 HTTP 源。任一失败都会自动回退本站代理。内置红果始终走服务端。
- **需要 webview 嗅探的源（parse: 1）不可用**：本服务没有浏览器内核。
- **同时播放上限**：内置红果解密流默认 6 路并发（MAX_STREAMS 可调，compose 预置 8）；同一集同一档位多人同时点开只取址一次。
- **红果档位与编码**：官方 1080P/720P/540P/480P/360P 档位实测多为 HEVC（`h265_hvc1`）；部分内容中间档是 H.266/VVC，浏览器都没有解码器，只有服务端装了 ffmpeg 7.1+ 才转成 H.264 HLS（1080P 转码可用 `HONGGUO_HEVC_TRANSCODE=0` 关闭，关闭后 1080P 只给 HEVC 直连，设备不支持则回落低档）。转码约 12× 实时（单核），并发多了会排队；排队等不到会返回 503 并让前端原档重试。 1080P 25fps 实测：6C/12T 上 4 路 x264 约 4.1 核 / 3.1GB；4 核机器设 `TRANSCODE_THREADS=1` 后 4 路约 3.95 核 / 1.2GB、约 1.6× 实时。4 路以上或 N100 这类低功耗 4 核建议用 QSV。
- **官网 360P 兼容线路只覆盖前几集**：官网 web 端只认它自己那套 `v1_` 分集 token（官方 App 通道给的是数字 id），所以「360P 兼容」这一档只在官网开放的那几集存在；其余集在官方通道失效时没有可播线路（界面会隐藏该选项，不给点不开的死选项）。
- **红果加密格式**：只支持 CENC（AES-128-CTR）、每样本 8 字节 IV、无 subsample、moov 前置的非分片 MP4；上游若改格式会返回 CENC_UNSUPPORTED，而不是花屏。
- **上游接口会变，取址顺序按实测排**：2026-11 起部分纯 HTTP 签名链路对匿名设备返回 200 空正文；2026-12-19 实测上游**拒绝 video_tab 的 V5/Medusa 签名**（回 200 空正文），而 **player 签名（x-argus/x-ladon）的同一个 GET 正常**（22KB 正文、360P–1080P 全档）。本服务因此按 **player 签名 GET video_tab → V5/旧签名链 → 免签 preload → 官方 SDK v5 → currentApp 的 video_tab / 单集** 取址，前面的通道拿不到时才用后面的兜底。SDK 首次取址需下载约 5.4MB 素材，约多花 3–5 秒。
- **空正文不等于被限流**：上游对「已用过的设备身份」回空正文时，只丢身份换新的重试，**不写全局冷却** —— 否则会把唯一还能用的 player 签名通道一起冻住 90 秒。只有 403 / 429 才进冷却。
- **Windows Docker Desktop**：部分 WSL2 NAT 环境无法完成到 `log.snssdk.com` 的 TLS 握手；v0.14.35 起会自动改走 currentApp video_tab，仍可拿 1080P。- **替代源依赖同名剧**：按标题相似度跨源匹配；红果独播剧、译名差异大的剧通常找不到候选。
- **解密缓存**：只缓存内置红果完整分集，第三方 JS 源与转码产物不进入；默认最多 30 集 / 2GB / 24 小时。
- **账号数据库**：`DATA_DIR/hongguo.db`；备份直接拷这个文件（建议先停容器）。
- **剧集元数据缓存**：列表/搜索/推荐的卡片标题、封面、简介等按 id 缓存在 `DATA_DIR/card-meta.json`（最多 3000 条，按最近使用淘汰）；详情接口缺元数据时回填。fqnovelpic 的 HEIC 封面统一转为 `p3-novel.byteimg.com` 的可渲染 JPEG。
- **PWA**：Service Worker 只在 https:// 或 http://localhost 启用；局域网纯 HTTP 可用但没有离线缓存、不能安装。
- **推荐页首次加载慢**：需抓四个榜单约 20 页（约 10 秒），结果缓存 10 分钟。
- **聚合搜索耗时**：各源并发、先回先展示；单源上限 12 秒（内置红果 30 秒），超时只丢该源并注明。
- **JS 源沙箱**：默认 64MB 内存上限；死循环 / 超时 / 内存超限自动终止该源子进程，下次调用自动重启。
- **源自动更新**：只对 HTTPS 上游的用户 JS 源生效；内置源随镜像升级，不参与自动更新。
- **OTA 不覆盖镜像**：只更新 web/server 运行代码；Node、ffmpeg、Node 原生模块、Dockerfile 变更必须发新镜像。补丁需写入 `DATA_DIR`，数据目录不可写时热更新不可用（设置页会提示）。
- **OTA 需要重启**：应用补丁后进程必须重启才生效；默认 20 秒确认窗口内再次重启不会丢补丁，只有新版本进程在监听成功前就启动失败，才会在下次启动自动回滚。
- **OTA 下载线路**：官方网页与 API 都可能被出口 IP 限制；公共镜像依赖第三方服务可用性，可能临时超时或限流。内置兜底只存在于 v0.17.4 及之后的更新器代码，旧版本首次升级需先拉新镜像或配置可用线路。

## 版本说明

最新发布见 [Releases](https://github.com/kid941005/hongguo-web/releases)。main 对应 `:edge`；正式版本打 v* 标签并同时推 `:版本号` 与 `:latest`。
- **v0.14.24**：修复「某些集反复提示清晰度无法解码、然后 manifestLoadError 完全看不了」。① 旧签名链（`video_tab(v5)` / `player(v5)`）自 2026-11-20 起被上游关闭、一律回空正文，SDK 通道失败后回退旧链只会白等 5×12s，还会让人误判「官方通道不可用」而拉闸熔断器 —— 把唯一还能用的 SDK 通道一起封死（熔断期 `/api/tc` 转码线路全线 502）。本版：SDK 失败直接抛出、不再回退旧链；熔断器只管旧签名链（省掉每次 12s 空等），**不再短路官方通道**，SDK 的瞬态失败也不进熔断统计。② 前端 HLS 致命错误按类型分流：解码类才降清晰度，清单/网络类（`manifestLoadError`）判为「上游暂时不可用，请稍后重试」—— 每一档都要从同一上游取流，上游挂了时降清晰度只会白降一档后仍然失败。实测连测 8 集冷路径 8/8 拿到 1080P 全档位，熔断器保持 closed。
- **v0.14.23**：修复「偶发只有 360P / 点不动」。官方 SDK 通道在非 Windows 上无法复用会话（会话文件走 Windows DPAPI），每解析一集都要重新做一次会话交换，连续看新集时会被上游按频率拒绝（`sdk-response-empty` / `sdk-exchange-refused:-11`）。叠加两个放大器：失败被缓存 10 秒（用户再点一次直接吃旧错误，表现为「怎么都看不了」），以及「数字 vid 打官网 web 通道必然失败」把 compat 熔断器拉闸，连有 token、能走 360P 的那几集也一起熔断。本版：① SDK 瞬态失败隔 300ms 自动重试一次；② 失败缓存按性质区分（瞬态 2 秒 / 确定性 10 秒）；③ 官网 web 通道只在有 token 时才试，不再污染熔断；④ 清晰度查询预算 6s → 10s（SDK 冷启动 1.5–3.6s 且要重试一次，6s 会把重试掐断）。实测连测 6 集冷路径 6/6 拿到 1080P 全档位，官方指标 failed/skip 归零。
- **v0.14.22**：短剧「全量分集 + 官方高清档」。① 分集列表改走官方 App 的分集接口 `GET /reading/bookapi/video_tab/multi_video_detail/v?video_series_id=..&vs_id_type=1`（逆向自官方 APK 番茄小说 7.4.3.32，证据与参数见 [docs/app-protocol.md](docs/app-protocol.md)）：一部 150 集的剧现在能选到全部 150 集，不再只给官网开放的前 3 集。② 官网 SSR 的分集 id 是 `v1_<base64url>` token，官方播放接口只认数字 vid；改用 App 通道的数字 id 后，**每一集**都能走官方 SDK v5 取址拿到 1080P/720P/540P/480P/360P 全档（此前只有第 1 集可用），监控通道状态由 `degraded` 回到 `ok`。③ 详情页集数与徽标保持一致：拿不到全量时如实显示「可看 N 集 · 共 M 集」。④ 官网 360P 兼容线路只认 token，按集序对齐后仍保留给官网开放的那几集；其余集不再下发点不开的「360P 兼容」死选项。
- **v0.14.21**：修复官方高清取流。上游把 App 取址接口（video_tab / multi_video_model）对匿名设备一律返回 HTTP 200 空正文，导致官方通道熔断、整站回落到 360P 兼容通道。本版新增**官方 SDK v5 取址通道**：匿名设备注册 → 下载并校验官方 SDK 素材（首次约 5.4MB，缓存到 `DATA_DIR/sdk-cache`）→ 本地模拟 SDK 计算签名 → 换取 token → 调播放接口拿 1080P/720P 的 HEVC 流与内容密钥，再由现有解密/转码链路输出。实测 1080P/720P/540P/480P/360P 全部恢复；首次播放需下载素材，起播约 6–8 秒，之后每集起播约 3–4 秒。可用 `HONGGUO_SDK_PLAYBACK=0` 关闭。
- **v0.14.20**：数据目录改为本地 bind 挂载。默认 compose 的 `volumes` 从命名卷 `hongguo-data:/app/data` 改为 `./hongguo-data:/app/data`，账号库/历史/收藏/导入的源直接落在宿主机当前目录，方便查看与备份（README 升级章节已附旧卷迁移命令）；`compose.host.yaml` 同步改为 `./hongguo-data:/app/data`。 本机 8787 容器已升级到该版本（数据已从旧命名卷 `app_hongguo-data` 迁移到 `app/hongguo-data`，`/health` 报 `0.14.20`，状态 healthy）。
- **v0.14.19**：部署方式增强。① 端口改为环境变量驱动：`PORT=9000 docker compose up -d` 即可换端口（bridge 模式下 ports 两侧同步跟随 `PORT`），无需改文件。② 新增 [compose.host.yaml](compose.host.yaml)：`network_mode: host`，不写 ports，监听端口只由 `PORT` 决定，适合 NAS / Linux 主机直连宿主机网络；健康检查同样按 `PORT` 探测。 本机 8787 容器已升级到该版本（`docker compose up -d` 后 `/health` 报 `0.14.19`，状态 healthy）。
- **v0.14.18**：清晰度默认值修正。取消 v0.14.17 的「默认档位自适应」——不再按手机/核数/网络把默认清晰度降到 720P/540P，默认始终是「自动（最高，1080P）」，仅在最高档本机无法解码时才退到本机可播的最高档；自动降档只在解码失败时发生。v0.14.17 的边下边转（P0-1）与空闲自动取消（P0-2）保持不变。 本机 8787 容器已升级到该版本（`docker compose up -d` 后 `/health` 报 `0.14.18`，状态 healthy）。
- **v0.14.17**：起播与卡顿优化（P0-1/P0-2/P0-3）。① **边下边转**：以前要先把整集（1080P 7–10 MB）下载完才开始转码，冷启动首帧动辄 8 秒；现在只预读 moov（约 1 MB）就启动 ffmpeg，剩下的 mdat 边下边喂给它，实测 1080P 首个分片 8.0s → 2.0s、720P 2.7s → 2.0s。② **空闲自动取消**：播放端 60 秒不再取清单/分片就自动杀掉转码（`HLS_TC_IDLE_MS`），修复「页面关了 ffmpeg 还在空转、把并发槽位占满」。③ ~~默认档位自适应~~：曾按设备限制默认档（手机 720P、≤4 核 540P），该行为已在 **v0.14.18 取消**，默认始终最高档。 本机 8787 容器已升级到该版本（`docker compose up -d` 后 `/health` 报 `0.14.17`，状态 healthy）。
- **v0.14.16**：文档版。整份重写 README：章节重组、配置拆成「基础 / 播放与清晰度 / 服务端转码 / JS 源沙箱 / 通道监控与告警」六组，修正内置源清单位置与 HEVC / VVC 转码说明，版本说明恢复时间倒序并对齐 GHCR + Docker Hub 双仓库发布。功能与 v0.14.15 完全一致。 本机 8787 容器已升级到该版本（`docker compose up -d` 后 `/health` 报 `0.14.16`，状态 healthy）。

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

### 本仓库修复线（自分叉点起的本地改动）

- **v0.14.24**：修复「某些集反复提示清晰度无法解码、然后 manifestLoadError 完全看不了」。① 旧签名链（`video_tab(v5)` / `player(v5)`）自 2026-11-20 起被上游关闭、一律回空正文，SDK 通道失败后回退旧链只会白等 5×12s，还会让人误判「官方通道不可用」而拉闸熔断器 —— 把唯一还能用的 SDK 通道一起封死（熔断期 `/api/tc` 转码线路全线 502）。本版：SDK 失败直接抛出、不再回退旧链；熔断器只管旧签名链（省掉每次 12s 空等），**不再短路官方通道**，SDK 的瞬态失败也不进熔断统计。② 前端 HLS 致命错误按类型分流：解码类才降清晰度，清单/网络类（`manifestLoadError`）判为「上游暂时不可用，请稍后重试」—— 每一档都要从同一上游取流，上游挂了时降清晰度只会白降一档后仍然失败。实测连测 8 集冷路径 8/8 拿到 1080P 全档位，熔断器保持 closed。
- **v0.14.23**：修复「偶发只有 360P / 点不动」。官方 SDK 通道在非 Windows 上无法复用会话（会话文件走 Windows DPAPI），每解析一集都要重新做一次会话交换，连续看新集时会被上游按频率拒绝（`sdk-response-empty` / `sdk-exchange-refused:-11`）。叠加两个放大器：失败被缓存 10 秒（用户再点一次直接吃旧错误，表现为「怎么都看不了」），以及「数字 vid 打官网 web 通道必然失败」把 compat 熔断器拉闸，连有 token、能走 360P 的那几集也一起熔断。本版：① SDK 瞬态失败隔 300ms 自动重试一次；② 失败缓存按性质区分（瞬态 2 秒 / 确定性 10 秒）；③ 官网 web 通道只在有 token 时才试，不再污染熔断；④ 清晰度查询预算 6s → 10s（SDK 冷启动 1.5–3.6s 且要重试一次，6s 会把重试掐断）。实测连测 6 集冷路径 6/6 拿到 1080P 全档位，官方指标 failed/skip 归零。
- **v0.14.22**：短剧「全量分集 + 官方高清档」。① 分集列表改走官方 App 的分集接口 `GET /reading/bookapi/video_tab/multi_video_detail/v?video_series_id=..&vs_id_type=1`（逆向自官方 APK 番茄小说 7.4.3.32，证据与参数见 [docs/app-protocol.md](docs/app-protocol.md)）：一部 150 集的剧现在能选到全部 150 集，不再只给官网开放的前 3 集。② 官网 SSR 的分集 id 是 `v1_<base64url>` token，官方播放接口只认数字 vid；改用 App 通道的数字 id 后，**每一集**都能走官方 SDK v5 取址拿到 1080P/720P/540P/480P/360P 全档（此前只有第 1 集可用），监控通道状态由 `degraded` 回到 `ok`。③ 详情页集数与徽标保持一致：拿不到全量时如实显示「可看 N 集 · 共 M 集」。④ 官网 360P 兼容线路只认 token，按集序对齐后仍保留给官网开放的那几集；其余集不再下发点不开的「360P 兼容」死选项。
- **v0.14.21**：修复官方高清取流。上游把 App 取址接口（video_tab / multi_video_model）对匿名设备一律返回 HTTP 200 空正文，导致官方通道熔断、整站回落到 360P 兼容通道。本版新增**官方 SDK v5 取址通道**：匿名设备注册 → 下载并校验官方 SDK 素材（首次约 5.4MB，缓存到 `DATA_DIR/sdk-cache`）→ 本地模拟 SDK 计算签名 → 换取 token → 调播放接口拿 1080P/720P 的 HEVC 流与内容密钥，再由现有解密/转码链路输出。实测 1080P/720P/540P/480P/360P 全部恢复；首次播放需下载素材，起播约 6–8 秒，之后每集起播约 3–4 秒。可用 `HONGGUO_SDK_PLAYBACK=0` 关闭。
- **v0.14.20**：数据目录改为本地 bind 挂载。默认 compose 的 `volumes` 从命名卷 `hongguo-data:/app/data` 改为 `./hongguo-data:/app/data`，账号库/历史/收藏/导入的源直接落在宿主机当前目录，方便查看与备份（README 升级章节已附旧卷迁移命令）；`compose.host.yaml` 同步改为 `./hongguo-data:/app/data`。 本机 8787 容器已升级到该版本（数据已从旧命名卷 `app_hongguo-data` 迁移到 `app/hongguo-data`，`/health` 报 `0.14.20`，状态 healthy）。
- **v0.14.19**：部署方式增强。① 端口改为环境变量驱动：`PORT=9000 docker compose up -d` 即可换端口（bridge 模式下 ports 两侧同步跟随 `PORT`），无需改文件。② 新增 [compose.host.yaml](compose.host.yaml)：`network_mode: host`，不写 ports，监听端口只由 `PORT` 决定，适合 NAS / Linux 主机直连宿主机网络；健康检查同样按 `PORT` 探测。 本机 8787 容器已升级到该版本（`docker compose up -d` 后 `/health` 报 `0.14.19`，状态 healthy）。
- **v0.14.18**：清晰度默认值修正。取消 v0.14.17 的「默认档位自适应」——不再按手机/核数/网络把默认清晰度降到 720P/540P，默认始终是「自动（最高，1080P）」，仅在最高档本机无法解码时才退到本机可播的最高档；自动降档只在解码失败时发生。v0.14.17 的边下边转（P0-1）与空闲自动取消（P0-2）保持不变。 本机 8787 容器已升级到该版本（`docker compose up -d` 后 `/health` 报 `0.14.18`，状态 healthy）。
- **v0.14.17**：起播与卡顿优化（P0-1/P0-2/P0-3）。① **边下边转**：以前要先把整集（1080P 7–10 MB）下载完才开始转码，冷启动首帧动辄 8 秒；现在只预读 moov（约 1 MB）就启动 ffmpeg，剩下的 mdat 边下边喂给它，实测 1080P 首个分片 8.0s → 2.0s、720P 2.7s → 2.0s。② **空闲自动取消**：播放端 60 秒不再取清单/分片就自动杀掉转码（`HLS_TC_IDLE_MS`），修复「页面关了 ffmpeg 还在空转、把并发槽位占满」。③ ~~默认档位自适应~~：曾按设备限制默认档（手机 720P、≤4 核 540P），该行为已在 **v0.14.18 取消**，默认始终最高档。 本机 8787 容器已升级到该版本（`docker compose up -d` 后 `/health` 报 `0.14.17`，状态 healthy）。
- **v0.14.16**：文档版。整份重写 README：章节重组、配置拆成「基础 / 播放与清晰度 / 服务端转码 / JS 源沙箱 / 通道监控与告警」六组，修正内置源清单位置与 HEVC / VVC 转码说明，版本说明恢复时间倒序并对齐 GHCR + Docker Hub 双仓库发布。功能与 v0.14.15 完全一致。 本机 8787 容器已升级到该版本（`docker compose up -d` 后 `/health` 报 `0.14.16`，状态 healthy）。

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
- 官方 App 协议逆向记录（分集接口、参数、实测证据）见 [docs/app-protocol.md](docs/app-protocol.md)。
- 感谢糖葫芦（THLRedGuo / CatPaw）的 JS 源格式，以及所有上游开源实现。
