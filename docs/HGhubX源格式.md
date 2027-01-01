# HGhubX v1 JSON 源兼容说明

hongguo-web 除了糖葫芦（THLRedGuo / CatPaw）风格的单个 `.js` 源，也可以直接导入 **HGhubX v1 单源 JSON 包**。本页说明包格式、支持范围、宿主 API、与 hongguo-web 目录层的映射以及当前边界。

## 怎么导入

- 网页「源管理」→「＋ 新增」：把完整的 JSON 包粘贴到源码框，或填一个返回该 JSON 的 HTTPS 直链（URL 以 `.json` 结尾时管理界面显示为 JSON 源）。
- 导入时先解析并校验包，再启动隔离运行时调用一次 `home` 自检；解析失败或自检抛错都不保存。
- 导入后的文件存放在数据卷 `DATA_DIR/sources/<manifest.id>.json`，管理列表类型为「HGhubX JSON 源」；重启不丢，可删除，也可像 JS 源一样配置 HTTPS 上游检查更新。
- 与 JS 源共用 `DATA_DIR/sources`，同一 `manifest.id` 不能同时存在两种类型；换类型需先移除旧源。

## 包格式

HGhubX v1 是一个 JSON 对象，顶层包含 `schemaVersion`、`manifest`、`code`，可选 `updateUrls`。`code` 是内联插件脚本，不是文件路径。

```json
{
  "schemaVersion": 1,
  "manifest": {
    "id": "com.example.source",
    "name": "示例源",
    "version": "1.0.0",
    "apiVersion": "1",
    "description": "可选说明",
    "author": "作者",
    "runtime": { "kind": "quickjs", "entry": "inline" },
    "capabilities": { "home": true, "search": true, "detail": { "episodes": true }, "playback": { "hls": true, "mp4": true } },
    "catalog": { "channels": [{ "id": "hot", "label": "热播", "kind": "list" }] },
    "network": {
      "origins": ["https://api.example.com"],
      "publishOrigins": ["https://*.example-cdn.com"],
      "mediaOrigins": ["https://media.example.com"]
    }
  },
  "code": "module.exports = { async home() { return { items: [], pagination: { page: 1, pages: 1 } }; } };",
  "updateUrls": ["https://example.com/source.json"]
}
```

校验规则（`server/sources/hghubx.mjs`）：

- 包文本 ≤ 2MB，必须是合法 JSON 对象；`schemaVersion` 必须为数字 `1`；必须有非空内联 `code`（≤ 2MB）。
- `manifest.id`：字母、数字、下划线、点、横线，1–64 位；`manifest.name` 非空；`manifest.version` 为 `x.y.z`（可带 `-`/`+` 后缀）。
- `manifest.apiVersion` 缺省按 `1`，只支持 `1`；`manifest.runtime` 必须存在，若写了 `kind` 只能是 `quickjs`，若写了 `entry` 只能是 `inline`。
- 能力表兼容两种真实写法：官方文档的 `manifest.capabilities` 与部分真实包的 `manifest.cap`；适配层只读取，不因能力表缺少某项而拒绝加载。
- `manifest.network.origins` 与 `publishOrigins` 至少有一个 HTTPS 来源；`mediaOrigins` 只作为元信息，不开放给 `host.fetch`。
- `updateUrls` 只取第一个 HTTPS 地址作为源的更新上游；**不校验包签名**，请只导入你信任的包。

## 运行方式与安全边界

1. `SourceRuntime` 为 HGhubX 源启动独立子进程 `server/sources/hghubx-worker.mjs`（Node Permission Model：只读 `server/sources`、只额外允许 Worker，以及仅限该源 `DATA_DIR/source-storage` 的读写；无子进程权限、最小环境变量）。
2. 子进程内的 `worker_threads` 线程 `hghubx-thread.mjs` 用 `vm` 执行内联 `code`。guest 只拿到冻结的 `host` 对象和空实现的 `console`，没有 `require` / `module` 的 Node 版本 / `process` / `fs` / 网络 API；`vm` 禁用动态代码生成与 WebAssembly。
3. 插件可以同步调用 `host.fetch`：guest 线程经 `SharedArrayBuffer` + `Atomics.wait` 阻塞，主线程通过 IPC 交给父进程 `SourceRuntime` 做真实请求，再唤醒 guest。异步 `host.fetchAsync` 走同一通道但不阻塞线程。
4. 子进程沿用源工作进程限制：V8 堆默认 64MB；调用超时、心跳看门狗（`SOURCE_WORKER_HEARTBEAT_MS` / `SOURCE_WORKER_STALL_TIMEOUT_MS`）与父进程的并发/流量配额仍然生效。插件死循环会表现为无心跳并被回收。
5. 源级 KV 持久化在 `DATA_DIR/source-storage/<manifest.id>.json`，重启保留、移除源时删除；自检阶段只用内存态，不写用户数据。

## 插件入口与调用约定

`code` 在沙箱里按下面的形式执行，可同步或返回 Promise：

```js
module.exports = {
  init(input, host) { return { ok: true }; },
  async home(input, host) {},
  async category(input, host) {},
  async search(input, host) {},
  async detail(input, host) {},
  async playback(input, host) {},
};
```

- `module.exports` 必须是对象（或函数）；为空时兼容回退到全局 `source`。
- 启动时若导出 `init`，会先调用一次；返回 `{ ok: false }` 视为加载失败。
- 其余方法由适配器调用，入参是对象，`this` 指向导出对象；全局 `host` 同样可用。
- 兼容的参考实现来自 HGhubX 公共源包：`duanju`、`ffzyapi`、`haijiao`、社区版 `huangguo` 的导出形状。

## host API（已实现）

### `host.info` / `host.auth`

- `host.info`（只读）：`sourceId`、`name`、`version`、`baseUrl`（`origins` 中第一个不含 `*` 的地址）、`origins`、`mediaOrigins`、`publishOrigins`、`networkMode: "http"`、`limits: { maxHtmlBytes: 2097152, maxResponseBytes: 2097152, timeoutMs: 12000 }`。
- `host.auth.token`：当前固定为 `null`。hongguo-web 没有实现 HGhubX 的账号登录/凭据注入，依赖登录态的方法（例如海角的部分播放）会按插件自身逻辑报错。

### `host.fetch(req)` / `host.fetchAsync(req)` / `host.browserFetch(req)`

- `req.url` 必填，仅允许 `https:`，且目标必须在 `manifest.network.origins + publishOrigins` 白名单内。精确 origin 匹配（含端口）；`https://*.example.com` 只匹配严格子域，不匹配基域、不接受显式端口。
- `method`：`GET` / `POST` / `PUT` / `DELETE` / `HEAD`，默认 `GET`；`browserFetch` 只做 HTTP `GET`，不启动浏览器。
- `headers`：最多 64 个；`host`、`connection`、`keep-alive`、`transfer-encoding`、`upgrade`、`proxy-authorization` 这 6 个逐跳/传输头按上游契约静默丢弃（不报错）；`headers.Cookie` 不按普通请求头发送，而是与 `cookies` 参数走同一 Cookie 管线。
- `cookies`：对象（`Record<string, string | null>`，`null`/空值忽略）或 `"k=v; ..."` 字符串，与 `headers.Cookie` 合并为请求 `Cookie`；非法 Cookie 名（仅允许 RFC 6265 token）、超过 128 字节的名、超过 4KB 的值忽略；最多 32 个 Cookie、请求 Cookie 头总长不超过 8KB（超出时靠后的 Cookie 被舍弃）。
- Cookie Jar：按 `manifest.network.origins`（**不含** `publishOrigins`）的精确 origin 隔离维护 host-only 内存 Jar，在源 worker 生命周期内跨请求保留，`init` 启动时重置。每次 fetch 把 `cookies` 参数与 `headers.Cookie` 合并（同名时 `cookies` 参数优先，其次 `headers.Cookie`），再与 Jar 合并发送（同名的显式值优先于 Jar 值）。
- `Set-Cookie`：仅在初始业务 origin 的响应及初始同源重定向的响应解析（`Max-Age` 优先于 `Expires`；`Max-Age<=0`、`Expires` 已过期或空值视为删除）；解析结果写入 Jar 并回填到返回对象的 `cookies` / `cookieHeader`；`cookies` 保留本次响应中解析到的全部项（被删除的键为 `""`，被 Jar 淘汰的旧项仍可见），`cookieHeader` 只汇总 Jar 中仍然生效且未超过 32 项/8KiB 限额的非空项，不会把已被淘汰的旧值当作当前值；同源重定向的后续请求立即携带更新后的 Cookie。一次 fetch 只要有一跳离开初始 origin，后续所有跳（包括跨到别的业务域、`publishOrigins`，以及再跳回初始 origin）都不再发送或采集 Cookie，初始响应和离开前已解析的 Cookie 仍保留在初始 origin 的 Jar；`publishOrigins` 本身不发 Cookie、不采集 `Set-Cookie`。
- 返回对象的 `headers` 仍不包含 `set-cookie`（只通过 `cookies` / `cookieHeader` 暴露），`headers` 键为小写。
- `body`（UTF-8 字符串）或 `bodyB64`（Base64，优先），仅 POST/PUT/DELETE，最大 256KB。
- `timeoutMs`：默认 10000，夹在 2000–20000ms；实际请求受父进程超时与配额约束。
- `redirect`：默认 `follow`，最多 5 跳；每一跳重新校验 HTTPS 与白名单，跨 origin 时去掉 `Authorization` / `Cookie` 等敏感头，且本次后续跳转不会重新注入显式 Cookie 或 Jar Cookie（跳回初始 origin 也不恢复）；303 或 301/302 的非 GET/HEAD 改 GET 并去请求体。`manual` 时返回 3xx 原响应（`headers.location` 可见）。
- `responseType`：`text`（默认）或 `base64`（返回 `bodyBase64` 且 `text` 为空串）。响应体最大 2MB。
- 返回 `{ ok, status, url, headers, cookies, cookieHeader, text, bodyBase64? }`：`ok` 表示 2xx，**非 2xx 不抛错**；`url` 是跟随重定向后的最终地址；`headers` 键为小写，已去掉 `set-cookie`。网络/策略错误抛异常，错误带 `code`。
- 同步 `host.fetch` 供同步风格插件使用；`host.fetchAsync` 返回 Promise。

### `host.storage`

- `host.storage.get(key)` → `string | null`；`set(key, value)` 写入字符串（`null` / `undefined` 删除该键）。
- 上限：key 1–256 字符；单值 128KB；最多 2000 个键；序列化后总计 4MB。超限抛错并回滚本次写入。
- 文件写入采用临时文件 + rename；每个源一个文件，按 `manifest.id` 隔离。

### `host.htmlQuery(html, selector)`

- 同步返回 `[{ text, html, attrs }]`，`text` 已 trim、`html` 为节点内部 HTML、`attrs` 为属性对象。
- 支持逗号分组、后代（空格）与子代（`>`）、`tag` / `*` / `#id` / `.class` / `[attr]` / `[attr=value]` 及 `^= $= *= ~= |=`、`:first-child` / `:last-child` / `:nth-child(n)`。
- 输入 HTML ≤ 2MB、selector ≤ 256 字节、结果最多 5000 条；不是完整浏览器 DOM（不执行脚本）。

### `host.crypto`

全部同步调用，基于 `node:crypto` / `node:zlib`：

- 哈希：`md5Hex`、`sha1Hex`、`sha256Hex`、`sha384Hex`、`sha512Hex`、`hash`、`hashHex`。
- HMAC：`hmacMd5`、`hmacSha1`、`hmacSha256`、`hmacSha512`、`hmac`。
- AES：`aesCbcEncrypt/Decrypt`、`aesEcbEncrypt/Decrypt`、`aesCtrEncrypt/Decrypt`、`aesGcmEncrypt/Decrypt`、`aes256GcmEncrypt/Decrypt`；支持 `keyB64` / `ivB64` / `nonceB64` / `plaintextUtf8` / `plaintextB64` / `aadUtf8` 等字段；GCM 密文输出为 `密文 || 16 字节 tag` 的 `ciphertextB64` / `ciphertextB64Url`。
- 派生与随机：`pbkdf2`、`hkdf`、`randomBytes`。
- 压缩：`gzipCompress`/`gzip`、`gzipDecompress`/`gunzip`、`zlibDeflate`/`zlibInflate`、`deflateRaw`/`inflateRaw`。
- 编码：`base64Encode` / `base64Decode` / `base64EncodeBytes` / `base64DecodeBytes`、`hexDecodeBytes` / `hexEncodeBytes`、`utf8ToBytes` / `bytesToUtf8`、`base64ToHex` / `hexToBase64`、`utf8ToHex` / `hexToUtf8`。字节类方法对 guest 暴露为 `Uint8Array`；哈希/输出对象的字节字段按上游规则优先 `B64Url → B64 → Hex → Utf8` 解析。
- ECDH P-256：`ecdhP256Create()` → `{ handle, publicKeyB64Url, publicKeyB64 }`；`ecdhP256Derive(handle, peerPubB64Url, saltB64Url, infos)` → 每个 info 一个标准 Base64 的 32 字节 HKDF-SHA256 派生密钥（句柄一次性，同时最多 16 个，infos 1–8 个）。这条链路已用双方派生一致性回归覆盖，适配社区黄果源所用的 ECDH + AES-GCM 边缘协议。

与官方宿主相比的差异：`host.auth.token` 无登录值；Cookie Jar 是仅限 `origins` 的 host-only 内存 Jar（不读取/不持久化磁盘 Cookie，不共享到 `publishOrigins`，同名 Cookie 不区分 Path/Domain），并非浏览器级 Cookie 存储；不执行 `browserFetch` 的真实浏览器渲染；不提供账号、发帖等非目录能力；`host.info.limits.timeoutMs` 为兼容保留的固定值 12000，实际 `fetch` 默认 10000、上限 20000ms。

## 与 hongguo-web 目录层的映射

插件不需要知道 hongguo-web 的旧协议。子进程把下列虚拟方法返回为糖葫芦目录层的形状，再交给现有 `catalog.mjs`：

| 目录层调用 | 适配器调用插件 | 返回给目录层 |
| --- | --- | --- |
| `home` | `home({ page: 1, size: 24 })`（无 `home` 但有 `category` 时取首频道） | `{ class:[{type_id,type_name}], list:[vod], page, pagecount, hasMore }` |
| `category(tid,page)` | `category({ cate:String(tid), page, size:24, ...可透传的 sort/order/year/area/lang/by/filter })` | `{ list, page, pagecount, hasMore }` |
| `search(keyword,page)` | `search({ q:keyword, page, size:24 })` | `{ keyword, list, page, pagecount, hasMore }` |
| `detail(id)` | `detail({ id })` | `{ list:[vod] }`，`vod_play_from` / `vod_play_url` 为线路与选集 |
| `play(flag, token)` | `playback({ id:videoId, ep, line? })` | `{ url, headers }`，由现有媒体代理输出 `/api/hls` 或 `/api/media` |

- 分类 chips 优先取 `manifest.catalog.channels`；没有时尝试插件的 `categories()` / `channels()` / `classes()`。
- 卡片兼容标准 HGhubX 字段（`id/title/cover/tags/update_label/score/hot/...`）及 `vod_*` 字段，统一归一成 `vod_id/vod_name/vod_pic/vod_remarks/vod_tag/vod_content` 等。
- 选集优先使用 `detail.lines[].episodes`，否则 `detail.episodes`。每集播放标识为 `hg1.` 前缀的不透明 Base64URL 令牌，内含 `[videoId, epKey, lineIndex]`，不直接暴露插件内部结构；`epKey` 取 `ep_num`/`ep`/`episode`/`number`/`episode_num`/`index`，缺省按集序号。`playback` 的 `ep` 即该 `epKey`，第二线路起额外传 `line: lineIndex + 1`（首线路省略）。
- `playback` 地址依次取 `video_url`、`url`、`play_url`、`playUrl`、`videoUrl`、`streams.main`、`streams.hevc`；`headers`/`header` 中的字符串请求头交给代理。`decrypt`、`playlist`、多清晰度协商等扩展字段当前不翻译；只支持插件返回可直接播放的 URL（m3u8/mp4 等，flv 能识别但播放器不支持）。
- 插件抛错时保留文案；文案含「不存在 / 无效 / 未找到 / not found / 404」映射为 `NOT_FOUND`，其余目录阶段多为 `EMPTY`，由现有前端显示。
- 目前只接入核心目录方法：首页、分类、搜索、详情、播放。插件额外导出的帖子、话题、作者、榜单、账号、线路探测等能力不在此适配层的界面范围内。

## 已验证范围（2026-01-01）

- `server/tests/hghubx-cookie.test.mjs`：本机 127.0.0.1 三个 HTTPS mock（业务 A/B、发布域 PUB）验证 Cookie 管线：`headers.Cookie` 与 `cookies` 对象/字符串合并、6 个传输头静默丢弃、多条 `Set-Cookie`（含 `Expires` 逗号、引号内逗号、`Max-Age` 清除）解析且不进 `res.headers`、Jar 跨调用续带与 HEAD 携带、同源 302 两跳续带与显式 Cookie 延续、清除型 Cookie 下一跳消失、32 个/8KB 上限与非法值忽略、跨 origin 重定向不携带不采集、`publishOrigins` 不发不收 Cookie。
- `server/tests/hghubx-runtime.test.mjs`：使用离线探针包验证插件执行、init、同步/异步 host 桥、crypto（哈希、AES、HMAC、PBKDF2、ECDH 双向派生）、htmlQuery、storage 落盘/隔离/删除、home/category/search/detail/play 映射、线路 1/2、来源白名单（含通配边界、publishOrigins、mediaOrigins 不开放）、6 个传输头静默丢弃（并走后续方法校验）、死循环看门狗回收、`SourceManager` 安装 `.json`/重扫/拒绝同 id 异型/移除清理。
- 真实公共源包 `ffzyapi-com-v1.0.0.json`（`com.url2src.apiffzyapicom`）经 `SourceManager.install` 与 `createCatalog` 在线走通：24 个分类、首页 20 条、分类/搜索有结果、详情 2 线路 22 集、`play` 生成代理播放地址、健康检查 `ok:true`。直接调用运行时也取得播放直链（`setup.ffzy-ting.com`）。
- 另外三个真实包（`duanju`、`haijiao-topic-video`、社区版 `huangguo`）在本机环境请求上游时超时，只完成了离线格式/导出形状核对，**未完成在线功能验证**；不能据此保证它们当前网络可达。
- 用户最初分享的 `com.zaka.huangguo` 1.3.9 原包分享链接直连被 Cloudflare 拦截、经文本提取代理得到的副本丢失 `<` 等字符而不可执行，因此该原包本身未被完整实测；兼容性实现依据其可读代码调用的 host 面与同协议社区包的形状完成。
- 2026-01-02 复核：分享链接不再回显/入库；可获得且通过官方 `pack-source.mjs --check-package` 的真实包仍是 `ffzyapi`、`duanju`、`haijiao`、社区版 `huangguo` 四个（均在 `source-format-research/acquired/`）。本机网络下 `huangguoai.com` 经代理 TLS 握手失败、直连超时，`huangguoai.ai` 仅返回 nginx 404 HTML，社区版黄果与 `ffzyapi`/`duanju` 上游不可达属于网络环境问题，不能归因于适配器；`haijiao` 在本机经 `SourceRuntime` + 旧目录协议可完成 home/search/category/detail/play 全链路（17/14/24 项）。`docs/HGhubX源格式.md` 中「ffzyapi 曾在线走通」为历史记录，本次复查其上游当前不可达、home 返回 0 项是插件吞掉网络错误。
- 2026-01-02 修复记录：`server/sources/runtime.mjs` 收集响应头时改用 `response.headers.getSetCookie()` 把多个 `Set-Cookie` 用 `", "` 合并保留到 `headers["set-cookie"]`（原 `forEach` 赋值只剩最后一条），否则适配层无法按上游契约同时看到多条 `Set-Cookie`；`server/sources/hghubx-worker.mjs` 补齐 Cookie 管线与 6 个传输头静默丢弃。
