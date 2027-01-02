# 第三方组件与来源声明

本项目整体以 **GPL-3.0-only** 分发（见 [LICENSE](LICENSE)）。以下组件来自第三方，按原许可使用并保留署名。

## 1. server/vendor/hongguo.cjs

- 来源：`woshishiq1/drpys` 的 `spider/js/红果果[短].js`（GPL-3.0）。
- 本项目对其做了适配性修改（导出封装、Node 侧注入等），详见同目录 `LICENSE.drpys` / `LICENSE.template-tv` / `NOTICE.md`。
- 许可：GPL-3.0-only。

## 2. server/sdk-playback/

- 来源链：`woshishiq1/drpys` → `waligoraamodio288-rgb/hongguo-desktop-releases` v1.0.104 third-party sources → `jackotom/hongguo-drama` 8.1（commit `b20413b`）的 `scripts/sdk-playback/`。
- 本项目改动：增加 Windows 文件锁兼容、裁剪为最小取址闭包、由 Node 子进程调度；详见 `server/sdk-playback/NOTICE.md` 与 `SOURCE.md`。
- 其中 `phone_account/vendor/TTEncrypt.py` 为 MIT 许可的 TTEncrypt 实现，文件头保留原声明。
- 许可：GPL-3.0-only（TTEncrypt.py 除外，MIT）。

## 3. server/account-sign.cjs

- 来源：`margbug01/MyDouyin` 的 `internal/hg/hgsign`（请求签名部分）。
- 许可：Apache License 2.0；本项目新增了移植文件，保留原版权与许可声明，许可证全文见 `server/LICENSE-APACHE-2.0.txt`，来源与改动说明见 `server/NOTICE-ACCOUNT-SIGN.md`。
- 本项目改动：Go 同步签名代码改写为 CommonJS JavaScript，仅保留账号云 API 所需的 GET/POST 签名，不含网络、持久化或第三方运行时依赖。

## 4. server/account-device.mjs

- 来源：本仓库 `server/vendor/hongguo.cjs` 的匿名设备注册报文格式（原 `woshishiq1/drpys`，GPL-3.0）。
- 许可：GPL-3.0-only（与整个项目一致）。
- 本项目改动：拆出注册请求纯函数、补齐响应大小与超时限制、持久化账号同步所需的设备身份；详见 `server/NOTICE-ACCOUNT-DEVICE.md`。

## 5. 前端依赖

- `web/vendor/hls.light.min.js`：hls.js 1.5.x（Apache-2.0），文件头保留原版权声明。

## 6. web/vendor/anime4k-webgpu/（可选客户端超分）

- 来源：npm 发行包 `anime4k-webgpu@1.0.0`（仓库 `Anime4KWebBoost/Anime4K-WebGPU`，包元数据 `license: "MIT"`）。
- `web/vendor/anime4k-webgpu/index.js` 与 `LICENSE.md` 原样保留自该发行包；完整许可与版权声明见同目录 `LICENSE.md`。
- 许可：MIT。
- `web/enhance.js` 是本项目独立编写的浏览器适配层（按需加载、WebGPU 画布呈现、播放器叠加和错误回收），不包含 MoonTVPlus 的 CC BY-NC-SA 代码。发行包 `index.js` 未被改写；适配器调用其 presets/纹理输出接口，并改写、复用了 MIT 上游 renderer 的 WGSL 全屏呈现与逐帧渲染循环（文件头有来源注释）。上游 renderer 的 MIT 许可与发行包内 `LICENSE.md` 一并保留。
