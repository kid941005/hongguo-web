# 设备注册代码来源与许可声明

`server/account-device.mjs` 的匿名设备注册报文格式派生自本仓库 `server/vendor/hongguo.cjs` 中的 `registerPayload()` 与 `registerPlaybackDevice()`：

- 来源项目：`woshishiq1/drpys`（GPL-3.0），经由 `server/vendor/hongguo.cjs` 引入；详见根目录 [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) 与 `server/vendor/` 下的许可文件。
- 许可：GPL-3.0-only（与整个 hongguo-web 项目一致）。
- 复用内容：设备注册的固定设备参数与请求头（`aid`、`version_code`、`cdid`、`clientudid`、`sig_hash` 等）、`ss_app_log` gzip JSON 负载结构、SHA-512 + AES-128-CBC 的请求体封装方式、注册地址 `log5-applog-lf.fqnovel.com/service/2/device_register/` 与 `REGISTER_SALT`。
- 本项目改动：拆出纯函数 `buildRegisterRequest({now})` 以便离线测试；生成并保留 `openudid` 作为账号协议参数（上游注册体同样携带）；新增响应体大小上限、超时、固定域名请求、不自动重试的一次性注册；把设备身份（`deviceId/iid/cdid/openudid/createdAt`）以 0600 原子写入 `DATA_DIR/account-device.json` 并按路径 single-flight 缓存。未引入任何 Go 可执行文件或新的第三方依赖；请求签名由独立的 `server/account-sign.cjs` 提供（见 `server/NOTICE-ACCOUNT-SIGN.md`）。

该设备注册接口是红果 App 的私有接口，本项目不保证其长期可用，也不提供绕过上游风控的机制。
