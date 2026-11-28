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
