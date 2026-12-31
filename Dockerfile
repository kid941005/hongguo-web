# syntax=docker/dockerfile:1
# trixie 而不是 bookworm：Debian 13 自带 ffmpeg 7.1.x，才有 H.266/VVC 解码器（红果 360P–720P 档），
# bookworm 的 ffmpeg 5.1 没有 VVC 解码，转码那几档会直接失败。
# 供应链：基础镜像固定到具体 Node 版本与多架构 index 摘要（2026-12-18 从官方镜像核对），
# 不再随 `22-trixie-slim` 标签漂移；升级 Node 时同步更新版本、摘要并跑容器烟测。
# 注意：FROM 只选官方 Node 构建基座，绝不 FROM 某个 hongguo-web 发布版本。应用镜像的版本由发布
# workflow 每次从 git tag 注入 APP_VERSION，不能在这里写死应用版本，否则后续发布只会叠 OTA 补丁。
FROM node:22.22.2-trixie-slim@sha256:55931e785da6feb47a9ed9ee54093b7710f3cbab9962708e5c4c9b5318c66451

# 镜像版本（CI 每次从 tag 传入；源码构建保持 dev）与默认更新源（GitHub Releases 的 owner/repo）。
# 这两项打进镜像，运行时无需再配置就能在「系统设置 → 轻量热更新」检查更新。
ARG APP_VERSION=dev
ARG UPDATE_REPO=""

# ffmpeg 只用于「VVC 档位服务端转码成 H.264」这一条链路，浏览器自己解不了 VVC。
# 硬编运行时：官方 ffmpeg 已编入 h264_qsv/h264_vaapi，但 slim 镜像只带 libvpl 调度库，
# 缺 Intel oneVPL GPU 实现（libmfx-gen1.2）和 VAAPI iHD 驱动（intel-media-va-driver），
# 缺了它们 qsv/vaapi 会初始化失败并回退 x264。两个包只有 amd64，arm64 构建时跳过。
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip \
 && if [ "$(dpkg --print-architecture)" = "amd64" ]; then \
      apt-get install -y --no-install-recommends intel-media-va-driver libmfx-gen1.2; \
    fi \
 && rm -rf /var/lib/apt/lists/*
# 官方 SDK v5 取址（1080P/720P）用 Python + Unicorn 模拟 ARM64 摘要核；requests 负责注册/换 token。
# Unicorn/pycryptodome 都有官方 manylinux 轮子（amd64/arm64），构建阶段装好即可，运行期只读。

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    SOURCES_DIR=/app/sources/builtin \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    HONGGUO_PYTHON=/usr/bin/python3 \
    SDK_CACHE_DIR=/app/data/sdk-cache \
    PYTHONDONTWRITEBYTECODE=1 \
    APP_VERSION=${APP_VERSION} \
    UPDATE_REPO=${UPDATE_REPO} \
    UPDATE_FACTORY_DIR=/app/.factory

WORKDIR /app

# 用 pnpm + lockfile 安装生产依赖，确保构建可复现（不要退回 npm install，会漂移传递依赖）
COPY server/package.json server/pnpm-lock.yaml server/requirements.txt ./server/
RUN corepack enable && cd server && pnpm install --prod --frozen-lockfile

# 直接与传递依赖全部锁版本+sha256（requirements.txt），只接受二进制轮子并强制校验哈希。
# 必须在 COPY 锁文件之后执行（之前放在 ENV 前导致找不到 server/requirements.txt）。
RUN python3 -m pip install --no-cache-dir --break-system-packages --disable-pip-version-check \
      --require-hashes --only-binary=:all: --no-deps -r server/requirements.txt \
    && python3 -c "import unicorn, Crypto, requests; print('sdk-python-deps-ok')"

# 再拷代码
COPY server ./server
COPY sources ./sources
COPY web ./web

# 出厂基线：把镜像内的 web/、server/ 与 sources/builtin/ 运行文件复制到只读的 /app/.factory。
# 在线补丁只覆盖运行层里的 web/、server/、sources/builtin/；「恢复为镜像出厂版本」时从这里还原。
# 必须在 chown 之前生成，运行时镜像根文件系统是只读的。
COPY scripts/make-factory.mjs /app/make-factory.mjs
RUN node /app/make-factory.mjs /app /app/.factory \
 && rm -f /app/make-factory.mjs

RUN mkdir -p /app/data/sources && chown -R node:node /app
USER node

EXPOSE 8787
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(function(r){process.exit(r.ok?0:1)}).catch(function(){process.exit(1)})"

# start.mjs 先做 OTA preflight：上次补丁若连续两次没通过健康确认，会先还原备份再加载旧代码。
CMD ["node", "server/start.mjs"]
