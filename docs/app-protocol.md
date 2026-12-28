# 官方 App 协议逆向记录（2026-11-28）

本文记录红果短剧「全量分集 + 官方高清档」是怎么拿到的：静态证据、运行时实测、实现位置与已知边界。
所有结论都标注了证据来源与验证方式，便于上游变更时快速复核。

## 一、要解决的问题

2026-11-28 用户反馈两个问题：

1. 详情页标「全150集」，但只能选 3 集（点其它集报「红果播放通道不可用：分集数据异常」）。
2. 只能看 360P 兼容画质。

根因是两件事叠在一起：

| 现象 | 原因 |
| --- | --- |
| 只给 3 集 | 官网 SSR 的 `seriesDetail.vid_list` 被官方前端裁剪过，只保留 `accessible_episode_cnt` 集 |
| 分集 id 是 `v1_` token | 2026-11 起官网分集 id 改成 `v1_<base64url>`（实测 `v1_OrVn8y1MeMEceiaS9W_vEwgRLqA`），旧代码按 `^\d+$` 校验 → 全部抛「分集数据异常」 |
| 只有 360P | 官方播放接口（`novel/player/multi_video_model/player/v1`）**只认数字 vid**，不认官网那套 token |

关键结论：**官网 web 端在结构上就拿不到全量分集**，必须走 App 的接口。

## 二、静态证据（官方 APK）

官方 APK（番茄小说业务包，红果短剧就跑在这个 App 里）：

```
https://lf9-apk.ugapk.cn/package/apk/novelread/12267_74532/
  novelread_69321526a_v12267_74532_46e0_1794485793.apk?v=1794485793
```

（该地址来自 `server/sdk-playback/phone_account/phone_sdk_assets_v5.py` 的 `APK` 常量，本项目本来就用它拉 SDK 素材。）

分析手段：`strings` 抽 dex 字符串 → `jadx 1.5.7` 反编译（`--no-res`，只反编译命中的 dex）。

### 1. 路由表

dex 里的 `$GET/$POST <path>:version/` 字符串是 RPC 路由定义。短剧相关的一批：

```
$GET  /reading/bookapi/video_tab/multi_video_detail/v:version/
$GET  /reading/bookapi/video_tab/multi_video_model/v:version/
$GET  /reading/bookapi/video_tab/video_detail/v:version/
$GET  /reading/bookapi/video_tab/video_model/v:version/
$POST /novel/player/multi_video_detail/:dr_scene/v1/
$POST /novel/player/multi_video_detail/dynamic_data/v1/
$POST /novel/player/multi_video_model/:dr_scene/v1/
$POST /novel/player/multi_video_model/v1/
$POST /reading/bookapi/multi_video_data/get/v:version/
$GET  /reading/bookapi/plan/v:version/          # 季表（本项目已在用）
```

### 2. 请求对象（`com.dragon.read.rpc`）

`classes9.dex` → `com/dragon/read/rpc/rpc/c.java`：

```java
@RpcOperation("$GET /reading/bookapi/video_tab/multi_video_detail/v:version/")
@RpcParams(true)
@RpcSerializer(SerializeType.JSON)
Observable<MGetVideoDetailResponse> mGetVideoDetailRxJava(VideoDetailRequest videoDetailRequest);
```

`com/dragon/read/rpc/model/VideoDetailRequest.java` 的字段（= query 参数名）：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `vs_id_type` | `VideoSeriesIdType` | id 类型：`VideoId(0)` / `SeriesId(1)` / `PostId(2)` |
| `video_series_id` | String | 剧集 id（`SeriesId` 时用剧 id） |
| `source` | int | 来源标记 |
| `query` / `from_video_id` / `image_shrink_datas_str` / `screen_width_px` / `is_horizontal_screen` | — | 播放器上下文，非必需 |

`com/dragon/read/rpc/xianning/model/VideoSeriesIdType.java`：

```java
public enum VideoSeriesIdType { VideoId(0), SeriesId(1), PostId(2); }
```

> 踩坑记录：最初用 `book_id` / `series_id` / `vid` 等猜参数名，服务端一律回 `{"code":100103,"message":"PARAM_INVALID"}`；换成 `video_series_id` + `vs_id_type=1` 才拿到数据。

### 3. 短剧业务包

- `com.dragon.read.component.shortvideo.*`（8497 个类）——短剧业务模块。
- `com/dragon/read/component/shortvideo/api/config/ssconfig/d4.java` → 字段 `video_player_api_dr_scene`：短剧的 `dr_scene` 取值（实测 `1004`，与 SDK 取址请求体 `mixed_video_id_map: {"1004": [vid]}` 的键一致）。

## 三、运行时实测（2026-11-28）

### 1. 全量分集

```
GET https://reading.snssdk.com/reading/bookapi/video_tab/multi_video_detail/v
    ?video_series_id=<series_id>&vs_id_type=1&source=0
    &<App 设备参数>&ts=&_rticket=
签名头：x-gorgon / x-argus / x-ladon / x-helios / x-medusa（复用 vendor/hongguo.cjs 里的原语）
```

响应（实测《重生高三，请停止你的魅力输出》，150 集）：

```json
{"code":0,"message":"SUCCESS","data":{"video_detail_data":{"7709153171259542553":{
  "video_data":{
    "series_title":"…","episode_cnt":150,"episode_right_text":"共150集",
    "video_list":[
      {"vid":"7709153182684826686","vid_index":1,"duration":61,"cover":"…","episode_cnt":150},
      {"vid":"7709153182718364734","vid_index":2,"duration":67, …},
      …
      {"vid":"7709153246937353278","vid_index":150,"duration":79, …}
    ]}}}}}
```

要点：

- 每集的 `vid` 是**纯数字**，正是官方播放接口唯一接受的 id 形态。
- `vid_index` 是集号（1..N）；实测连续无缺口，代码里据此做「集号不连续即拒绝」的校验。
- 单次响应约 100 KB，150 集一次取全，不需要翻页。
- `vs_id_type=0`（VideoId）传剧级 vid 会返回 `video_detail_data: null`。

### 2. 官方高清档

拿到数字 vid 后，官方 SDK v5 通道（`server/sdk-playback/`，Python）可解析任意一集：

```bash
server/.venv/bin/python server/sdk-playback/resolve_cli.py \
  --video 7709153225282178072 --cache hongguo-data/sdk-cache
```

实测第 100 集返回 5 档（360p / 480p / 540p / 720p / 1080p），全部 `bytevc1`（HEVC，gear key 明确 `h265_hvc1`）+ CENC-AES-CTR，`video_duration` 与分集列表里的时长一致。

### 3. 官网 web 通道只认 token

```
POST https://hongguoduanju.com/api/video/protected/fallback-play-info  {"item_id":"<数字vid>"}
  → {"error":"public_fallback_unavailable"}
POST https://hongguoduanju.com/api/video/protected/fallback-play-info  {"item_id":"v1_<token>"}
  → {"main_url":"https://v3-hgweb.qznovelvod.com/…"}      # 明文 mp4，H.264
```

补 `series_id` 也一样失败。结论：官网 360P 线路只能用于「官网自己开放的那几集」（`accessible_episode_cnt`，实测 3 集）。

### 4. 纯 HTTP 取播放模型已死

`GET /reading/bookapi/video_tab/multi_video_model/v`（及 `/v1/`、`api5-normal-sinfonlineb` 同名路径）
一律 **HTTP 200 + 0 字节正文**（风控）。与代码里既有的注释一致：播放模型必须走官方 SDK v5。

## 四、实现位置

| 文件 | 改动 |
| --- | --- |
| `server/vendor/hongguo.series.patch.js` | 新增 `appSeriesEpisodes()`：调 `multi_video_detail/v`，解析 `video_list`，校验集号连续 |
| `server/provider.mjs` | 新增 `seriesEpisodes()`（带缓存 + 设备身份轮换）、`toEpisodeList()`（归一 + 校验）、`hasWebFallback()`；`detail()` 改为「官网 SSR 取元信息 + App 通道取全量分集」并行 |
| `server/catalog.mjs` | 清晰度菜单里，没有官网回落实力的集不再下发「360P 兼容」死选项 |
| `web/app.js` | 选集标题显示真实集数；降档逻辑改用 `compatOption()`（原来 `optionByKey('compat')` 会回落到「自动」，等于拿同一路重试） |
| `web/style.css` | `.eps` 限高滚动（150 集不再把详情页顶出屏幕） |

设备身份：`seriesEpisodes()` 与既有 App 搜索、季表通道**共用同一份身份仓库**（`server/device.mjs`），空正文（风控）时同样换身份重试一次。

官网 token 对齐：`provider.detail()` 每次都会拿官网 SSR 的 `vid_list`（官网开放的那几集的 token），与 App 分集列表同序（第 1 集起），据此把 token 对齐记下来 —— 官方通道失效时，这几集仍能退到 360P 兼容线路。

## 五、验证记录（2026-11-28）

```
node server/selftest.mjs                    → PASS selftest: 214 assertions
GET /api/detail?id=<剧id>                    → episodes: 150, remarks: "全150集"
GET /api/play?id=<第100集数字vid>             → auto/1080p/720p/540p/480p/360p
GET /api/tc/<第100集vid>/1080p/index.m3u8    → HLS 清单（EXT-X-MAP + 4s 分片）
GET /api/tc/<第100集vid>/1080p/seg_00000.m4s → 200, 669739 字节, fMP4
GET /api/stream/<第1集vid>?q=compat          → 206, Content-Range bytes 0-31/4390870, ftyp isom
POST /api/alerts/check                       → status "ok", channel "official", fails 0
```

真实浏览器（Chrome）：详情页「选集（150 集）」，第 1 集与第 100 集均起播成功，
`videoWidth=1924 / videoHeight=1080`、`readyState=4`、`currentTime` 递增、无 console 报错。

## 六、已知边界

- 全量分集只对**短剧类**作品有效；其它形态（漫画、有声书等）App 通道可能返回空，此时自动回落官网 SSR 的少量分集。
- 播放模型目前**只能**通过官方 SDK v5 取，纯 HTTP 取址已被上游风控关闭；SDK 依赖 `server/.venv` 与已缓存的 `libmetasec_ml.so`。
- 官网 360P 兼容线路只覆盖官网自己开放的那几集（实测 3 集）；其余集在官方通道失效时无可用线路（界面已如实隐藏该选项）。
- App 通道返回的 `video_list` 里 `title` 是剧集简介而非分集标题（实测每集相同），故分集名统一用「第 N 集」。
- 上游随时可能改路由/参数名。改动点集中在 `server/vendor/hongguo.series.patch.js` 的 `appSeriesEpisodes()`，改坏时该剧集会自动回落官网 SSR 的少量分集，不会整体报错。

## 七、官方 SDK 通道的间歇性失败与自愈（2026-12-01）

现象：同一批集里偶发「只有 360P 兼容」，而再点一次就正常（首次 `/api/play` 只花 1ms 就返回空档位）。

### 证据链

1. SDK 直连同一集时好时坏，连续 3 次里有 1 次失败，错误有两种：
   - `SdkSessionError: sdk-response-empty`（`mssdk.zijieapi.com/sdi/get_token` 回 200 空正文）
   - `ValueError: sdk-exchange-refused:-11`（上游回业务错误码 -11，无 ciphertext）
   成功时耗时 1.5–3.6s（子进程冷启动）。
2. `official` 指标显示 `sdkFailed: 3`、`lastSdkError: sdk-response-empty`、`officialSkipped: 35` —— 官方通道被大面积跳过。
3. `stream.lastError` 为 `video_tab 取址失败: 两次注册后仍未返回片源`，`breaker.fails: 5` 且 compat 熔断器 `open: true` —— 连 360P 回落都被熔断了，所以表现为「完全看不了」。
4. 第一次 `/api/play` 耗时 `ms=1` —— 说明**没有真正打上游**，直接吃了缓存里的错误。

### 根因（三层叠加）

1. **会话无法复用**：上游参考实现用 `SessionStore` 持久化 SDK 会话（一次 exchange、多次使用），但会话文件走 Windows DPAPI 加密（`phone_account_device.py` 的 `dpapi` 在 `os.name != "nt"` 时直接抛 `windows-protection-required`）。非 Windows 上这条路走不通，于是 `resolve_cli.py` **每次解析都重新做一次完整会话交换** —— 连续解析不同集时就是连续高频 exchange，正好撞上上游对该交换接口的频率限制。
2. **失败被缓存 10 秒**：`official.mjs` 的 `MODEL_FAIL_TTL = 10s` 不区分失败性质。风控类失败缓存 10 秒，意味着用户「再点一次」根本打不到上游，必然继续失败。
3. **熔断器把两类失败混为一谈**：数字 vid 打官网 web 通道必然 `public_fallback_unavailable`（web 只认 token），这类**必然失败**被当成「上游拒绝」记进 compat 熔断器，直接把有 token、能正常走 web 通道的那几集也一起熔断掉。

### 已实施的修复

| 位置 | 改动 |
| --- | --- |
| `server/official.mjs` | SDK 通道失败且属瞬态（空正文 / `-11` / 限流 / 网络抖动）时，间隔 300ms **自动重试一次**；`isTransientUpstreamError()` 导出供自测 |
| `server/official.mjs` | 失败缓存按性质区分：瞬态失败只缓存 2s（`MODEL_FAIL_TTL_TRANSIENT`），确定性失败（集不存在、参数错误）仍缓存 10s |
| `server/provider.mjs` | 官网 web 通道只在「这一集有 token」时才试（`webTokenFor(id)` 或 id 本身就是 token 形态）；没有 token 直接给出明确错误，**不再**用必然失败的请求污染 compat 熔断器 |
| `server/provider.mjs` | 清晰度查询预算 6s → 10s（总 deadline 9s → 15s）：SDK 是子进程冷启动（1.5–3.6s/次）且现在会重试一次，6s 窗口会把那次重试掐断 |
| `server/util.mjs` | 新增 `isTokenEpisodeId()`：区分「官网 token 形态」与「官方数字 vid」 |

### 修复后实测

```
连测 6 个不同集（每次都是冷路径）：6/6 拿到 auto+1080p/720p/540p/480p/360p，耗时 1.0–3.3s
《大明：我真不是万寿帝君第二季》第 108 集：冷路径 2.3s 拿到全档位
/api/tc/<vid>/1080p/seg_00000.m4s：200, 865624 字节（fMP4）
官方指标：requests 0 / ok 9 / failed 0 / sdkFailed 0；officialSkipped 0
两个熔断器：state=closed, fails=0
浏览器：第 108 集 1920×1080 实播，选集 127 集，无 console 报错
```

### 仍未根治的部分

会话复用（修复第 1 层）在 macOS/Linux 上仍缺实现：需要给非 Windows 平台一个等价于 DPAPI 的会话存储（0600 权限的本地文件即可，与既有的明文 `device.json` 同级）。在那之前，SDK 通道仍是「每次解析一次会话交换」，高频连续看新集时依然可能触发上游限流——重试与短失败缓存只是让这种限流**变得透明**（最多多等一次），而不是消除它。

## 八、旧签名链失败会把唯一可用的 SDK 通道一起封死（2026-12-12）

现象：某些集反复出现「该清晰度无法解码，已切换到『480P』」，紧接着又是
「HLS 流播放失败：manifestLoadError」「转码线路播放失败：manifestLoadError」——完全看不了。

### 证据链

1. 服务端访问日志里同一个集的三条请求：
   `GET /api/tc/<vid>/480p/index.m3u8 → 502`，**每次都只花 ~122ms**（不是超时，是立即失败）。
2. 同一时间段的熔断日志：
   `{"breaker":"official","state":"open","error":"player(v5) 空响应（上游限流）"}`
   —— 注意错误来自**旧签名链**（`video_tab(v5)` / `player(v5)`），不是 SDK。
3. `/api/metrics` 里 `official.skipped` 累积到 35、`breakers.official.suppressed=28`，
   `compat` 熔断器同时 `open: true`。
4. 复现：该 vid 的转码清单在熔断窗口外请求是 **200 + 正常 m3u8**，窗口内才是 502。

### 根因

```
SDK 瞬态失败（会话交换被限流）
  → 回退旧签名链（v5TabFetch / v5Fetch / signedFetch）
    → 旧链自 2026-11-20 起被上游关闭，一律 200 空正文
      → 抛「video_tab(v5) 空响应（上游限流）」
        → provider 判为「上游拒绝」→ reportReject(official) → 熔断拉闸
          → 熔断期 provider.stream 整个跳过官方通道（连 SDK 都不试）
            → 转码取流失败 → /api/tc 502 → manifestLoadError
              → 前端把它当成「解码失败」→ 白降一档到 480P → 仍然失败
```

最后一环是「越降越错」的放大器：**每一档都要从同一上游取流**，上游挂了的时候降清晰度毫无帮助。

### 已实施的修复

| 位置 | 改动 |
| --- | --- |
| `server/official.mjs` | SDK 通道失败后**不再回退旧链**：旧链必然空正文，回退只是白等 5×12s，还会让人误判「官方通道不可用」。SDK 失败直接抛出（带 `sdkChannel` 标记） |
| `server/official.mjs` | `info()` / `stream()` 接受 `skipLegacy` 选项：只有「SDK 通道不可用（未装 Python）」且调用方告知旧链已熔断时才跳过旧链 |
| `server/provider.mjs` | 熔断器**不再短路官方通道**：旧签名链才是熔断该管的（每次白等 12s），SDK 是唯一可用路径，熔断它等于让用户几十秒看不了。熔断状态改为只统计旧链失败（`error.sdkChannel` 为真时不进熔断统计） |
| `web/app.js` | HLS 致命错误按类型分流：**解码类**（`MEDIA_ERROR` / `decode` / `buffer`）才降清晰度；**清单/网络类**（`manifestLoadError`）判为「上游暂时不可用，请稍后重试」，不再误报「该清晰度无法解码」并白降一档 |

### 修复后实测

```
连测 8 个不同集（冷路径）：8/8 拿到 auto+1080p/720p/540p/480p/360p，耗时 0.9–7.5s
熔断器：official state=closed fails=0；compat state=closed fails=0
official：ok=13 failed=0 sdkFailed=None
《退婚当日我天家的身份被曝光了》（series_id 7694580722647960600，全125集）第 50 集
  → /api/play 全档位；/api/tc/<vid>/1080p/index.m3u8 → 200
  → 浏览器实播 1920×1080、readyState 4、无错误浮层、选集 125 集
```

> 顺带一提：排查时一度以为「本地搜索坏了」，其实是自己把参数名写成了 `keyword`；
> 正确的是 `q`（`GET /api/search?q=…`）。

---

## 八、2026-12-17：上游闸住 SDK 播放 POST，高清档改由旧签名链提供

### 现象

- 官方 SDK 通道取址稳定失败：会话交换（`mssdk.zijieapi.com/sdi/get_token`）**成功**，
  但随后的播放 POST（`api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_model/player/v1`）
  回 **HTTP 200 + 0 字节**（`sdk-response-empty`）。
- 排查结论：**不是本地实现问题，也不是协议被封锁** ——
  - 本地 `phone_sdk_session_v5` / `phone_playback_request_v5` / `phone_account_device` /
    `phone_sdk_bootstrap_v5` / `phone_sdk_exchange_v5` / `phone_playback_medusa_v5`
    与上游 `jackotom/hongguo-drama` HEAD **逐字节一致**（`diff --strip-trailing-cr` 差异行数 0）；
  - 直接跑**上游自己的** `scripts/sdk-playback/resolve_cli.py`（9.9.3）同样回
    `sdk-response-empty`（阶段 `playback-send`）。
- 旧签名链 `GET /reading/bookapi/video_tab/multi_video_model/v1/`（`api5-normal-sinfonlineb.fqnovel.com`）
  **仍然可用**，一次返回 5 档：360p/480p/540p/720p（`bytevc2` = H.266/VVC）+ 1080p（`bytevc1` = HEVC）。

### 结论与落地

1. **取址顺序改为「SDK 试一次 → 立刻回落旧链 → 两条都失败再回头重试 SDK」。**
   原先 SDK 固定退避 1+3+8s（共 12s），会把 `/api/play` 的 10s 预算整个吃掉，
   旧链根本没机会跑 → 菜单只剩「360P 兼容」。改后 `/api/play` 延迟 13s → **0.9s**。
2. **SDK 限流拉 60s 冷却**（`SDK_QUIET_MS`），冷却期内直接走旧链。
3. **`resolve_cli.py` 改用参考实现的会话模型**：设备身份落盘复用、会话（token+ladon）落盘复用、
   播放请求支持一次取多集（`mixed_video_id_map`，上限 8 集）。
   原先「每解析一集就换新设备 + 重新交换一次会话」= 每集一次 `get_token`，正好踩在限流上。
   **只有会话被上游明确拒绝时才换身份；IP 限流一律不换**（一次限流被放大成持续撞限流是最贵的错误）。
4. **空正文 = 身份废了，不 = 全局限流。** 上游对设备身份是一次性的：同一份身份再取址回 0 字节。
   旧逻辑把空正文当成「上游限流」→ 置 90 秒全局冷却 + 熔断 30s → 一次抖动让**所有集** 502
   （2026-12-17《躲开男女主，专心苟住保平安》第 11 集卡死就是这个）。
   现在：空正文 → 丢弃当前身份 → 链子里换新身份再打一次 GET video_tab（实测能救回）→ 最多试两发。
   90 秒全局冷却只保留给真正的风控（403/429）。

### 实测（2026-12-17）

```
/api/play?id=7708320015652506648（第 11 集）
  → auto/1080p/720p/540p/480p/360p 全档，0.9s
/api/stream/<同一集>?q=auto → 200 video/mp4
/api/tc/<同一集>/1080p/index.m3u8 → 200，init+seg ffprobe = h264 1080x1920 + aac
浏览器实测：1080×1920、readyState=4、播放中（时长 155s）
selftest：PASS 241 assertions
```

### 顺带确认的事实

- 旧链给的模型**没有 `spade_a`**（无 CENC），但编码是 HEVC/VVC → 必须服务端转码成 H.264 才能播
  （`/api/tc/.../index.m3u8`，ffmpeg 7.1+）。
- SDK 播放 POST 的目标主机被 `sign_prepared_v5` 限死为 `sinfonlineb`（`sinfonlinea/c` 会抛
  `unsupported-v5-experiment-route`），所以「换 CDN 节点绕限流」这条路在 SDK 通道上不存在。

### 2026-12-19：video_tab 必须用 **player 签名**，V5/Medusa 签名会被空正文拒绝

12-18/19 上游把官方高清的两条路都堵了：SDK 播放 POST 回 200 空正文，
**V5/Medusa 签名的 GET video_tab 也回 200 空正文**（a/c/b 三个节点、
缓存身份与新身份都一样空）。

但上游参考实现（jackotom/hongguo-drama）当天就换了做法，源码注释写得很清楚：

> video_tab belongs to the player family; offline V5/Medusa signing is rejected
> with an empty body.

并且把该路由的 `auth` 从 `v5` **降级成 `player`**（x-argus / x-ladon 签名）。

照着做就通了 —— **player 签名的同一个 GET video_tab** 实测返回 22KB 正文，
`data.video_model_data[vid].video_model` 里是 1080P 全档：

```
360p 360x640 / 480p 480x854 / 540p 540x960 / 720p 720x1280 / 1080p 1080x1920
（全部 bytevc1 = HEVC，CDN 节点 v26-reading-videocdn302.qznovelvod.com）
```

**教训（本项目栽过两次）**

1. 同一路径的**签名家族**比路径本身更要紧：`video_tab` 用 V5/Medusa 签 → 空正文，
   换 player 签 → 立刻有数据。空正文不等于「IP 被限流」，更可能是
   「这条路由现在只认另一种签名」。
2. 取址链里**必须有能用的兜底签名**，而且兜底不能被前面的空正文挡死：
   之前空正文会置 90 秒全局冷却 / 提前 break，链子永远走不到 player 签名那一档，
   于是「明明有 1080P，菜单只剩 360P」。
3. 上游实现变了要**直接读它的源码**（`src/native/app-source.js` 的 route 表 +
   `source-packs/*.payload.json` 的路由清单），比猜参数快得多 —— 路由表里
   还列着我们完全没有的 `preload/v1`（7.4.5.32 档案）与
   `video_model/v1/`（sinfonlinea/c）两条路由，可作为后续备选。
