// ===== 本地补丁：官方系列剧（多季）列表通道 =====
// 这个文件不属于上游 hongguo.cjs，由 server/provider.mjs 的 loadVendor() 追加到
// vendor 源的同一 vm 作用域内执行，因此可以直接复用上文的 signedAppGet / APP_DEVICE /
// str / cleanUrl 等内部实现，而 vendor 源本体保持与上游逐字节一致。
// 对齐上游 spider.seriesSeasons（/reading/bookapi/plan/v + bookmall/cell/change/v）。
const HG_SERIES_BASE = 'https://reading.snssdk.com';
const HG_DISCOVERY_PATHS = new Set([
    '/reading/bookapi/plan/v',
    '/reading/bookapi/bookmall/cell/change/v',
    // 短剧「全量分集列表」通道（2026-11-28 逆向番茄小说 7.4.3.32 确认，见下）。
    '/reading/bookapi/video_tab/multi_video_detail/v',
]);

function hgPositiveInt(value) {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

// 上游的 signedAppGet 把目标地址写死成 APP_SEARCH_API（搜索接口），无法复用去请求 plan/v。
// 这里在同一作用域内用同名的签名原语复刻一份「可指定地址」的签名 GET：
// 签名算法（x-gorgon/x-argus/x-ladon/x-helios/x-medusa）与 pythonUrlEncode 全部复用上文实现，
// 只在 vendor 本体之外新增，因此 vendor 源仍与上游逐字节一致。
async function hgSignedGet(apiUrl, values) {
    const khronos = Math.floor(Date.now() / 1000);
    const ticket = Date.now();
    const query = pythonUrlEncode({ ...values, ts: String(khronos), _rticket: String(ticket) });
    const url = apiUrl + '?' + query;
    const random = Math.floor(Math.random() * 65536);
    const body = null;
    const headers = {
        'User-Agent': APP_UA, Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(ticket), 'x-tt-request-tag': 't=0;n=0', 'sdk-version': '2',
        'passport-sdk-version': '50561', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, body, khronos, random), 'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, body, khronos), 'lc': '101', 'x-tt-dt': '',
    };
    const resp = await axios(url, { headers, timeout: 20000, responseType: 'text' });
    let data = null;
    try { data = JSON.parse(resp.data); } catch { data = null; }
    // 空正文 = 身份被风控：保持与 App 搜索一致的判据，交给 provider 换身份重试。
    if (resp.status !== 200 || !data) throw new Error('App search failed: ' + resp.status);
    return data;
}

// 只放行白名单路径，避免补丁被误用成任意官方接口代理（上游同款 SECURITY_BLOCKED 语义）。
async function hgDiscoveryGet(path, params) {
    if (!HG_DISCOVERY_PATHS.has(path)) throw new Error('不支持的官方接口：' + path);
    return hgSignedGet(HG_SERIES_BASE + path, { ...APP_DEVICE, ...params });
}

// 返回 { list: [{vod_id, vod_name, vod_pic, vod_content, vod_episodes, vod_remarks,
//               vod_release_status, season, playable, status}] }，按季号升序。
async function appSeriesSeasons(rawId) {
    const id = str(rawId).replace(/^hongguo:/, '');
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error('INVALID_SERIES_ID');
    let response;
    try {
        response = await hgDiscoveryGet('/reading/bookapi/plan/v', {
            scene: 10, from: 'single_col_same_ip_series', book_id: id, filter_ids: id,
        });
    } catch (error) {
        throw new Error('SERIES_REJECTED: ' + ((error && error.message) || error));
    }
    if (Number(response.code) !== 0) throw new Error('SERIES_REJECTED');
    let cell = (Array.isArray(response.data) ? response.data : []).find((value) =>
        Array.isArray(value.video_data) && value.video_data.some((video) => hgPositiveInt(video.season_index) > 0));
    if (!cell) return { list: [] };
    const rows = new Map();
    const cursors = new Set();
    for (let page = 0; page < 10; page += 1) {
        for (const video of cell.video_data || []) {
            const raw = video.series_id_str || video.series_id;
            const vid = typeof raw === 'string' ? raw : Number.isSafeInteger(raw) ? String(raw) : '';
            const season = hgPositiveInt(video.season_index);
            if (!/^[1-9]\d{9,29}$/.test(vid) || !season || season > 200 || !str(video.title)) continue;
            const episodes = hgPositiveInt(video.episode_cnt);
            const upcoming = !episodes && !!video.subscribe_item;
            const playable = video.disable_play !== true && (!upcoming || episodes > 0);
            const status = upcoming ? '待上线' : (video.disable_play === true ? '暂不可播放' : '');
            rows.set(vid, {
                vod_id: vid, vod_name: str(video.title), vod_pic: cleanUrl(str(video.cover)),
                vod_content: str(video.video_desc), vod_episodes: episodes,
                vod_remarks: episodes ? episodes + '集' : status,
                vod_release_status: upcoming ? 'upcoming' : '',
                season, playable, status,
            });
        }
        if (cell.has_more !== true) break;
        const cursor = {
            cell_id: str(cell.cell_id_str), offset: hgPositiveInt(cell.next_offset),
            session_id: str(cell.session_id), filter_ids: id,
        };
        const key = cursor.cell_id + ':' + cursor.offset;
        if (!cursor.cell_id || !cursor.offset || cursors.has(key) || page === 9) throw new Error('INVALID_SERIES_CURSOR');
        cursors.add(key);
        const next = await hgDiscoveryGet('/reading/bookapi/bookmall/cell/change/v', cursor);
        if (Number(next.code) !== 0 || !next.data || !next.data.cell_view) throw new Error('INVALID_RESPONSE');
        cell = next.data.cell_view;
    }
    return { list: [...rows.values()].sort((a, b) => a.season - b.season) };
}

// ===== 本地补丁：短剧「全量分集列表」通道 =====
//
// 来源（2026-11-28 逆向记录，官方 APK：番茄小说 novelread 7.4.3.32）：
//   https://lf9-apk.ugapk.cn/package/apk/novelread/12267_74532/
//   novelread_69321526a_v12267_74532_46e0_1794485793.apk
// 静态证据（jadx 反编译 classes9.dex → com/dragon/read/rpc/rpc/c.java）：
//   @RpcOperation("$GET /reading/bookapi/video_tab/multi_video_detail/v:version/")
//   Observable<MGetVideoDetailResponse> mGetVideoDetailRxJava(VideoDetailRequest r);
//   VideoDetailRequest 字段：vs_id_type / video_series_id / source / query /
//                            from_video_id / image_shrink_datas_str / screen_width_px /
//                            is_horizontal_screen
//   VideoSeriesIdType 枚举：VideoId(0) / SeriesId(1) / PostId(2)
// 运行时证据（2026-11-28 实测）：
//   GET reading.snssdk.com/reading/bookapi/video_tab/multi_video_detail/v
//       ?video_series_id=<series_id>&vs_id_type=1
//   → 200 {"code":0,"data":{"video_detail_data":{"<series_id>":{"video_data":{
//        "series_title":"…","episode_cnt":150,"episode_right_text":"共150集",
//        "video_list":[{"vid":"7709153182684826686","vid_index":1,"duration":61,…}, … 150 条]}}}}}
//
// 为什么必须走这条通道：官网 SSR（hongguoduanju.com/detail）只返回
// vid_list.slice(0, accessible_episode_cnt)——官方前端 JS 写死 pay_type===0 时只暴露
// 可看集数（实测 3 集）；而官方播放接口（novel/player/multi_video_model/player/v1）
// 只认「数字 vid」，不接受官网那套 v1_<base64url> 分集 token。全量分集只能从这里拿。
async function appSeriesEpisodes(rawId) {
    const id = str(rawId).replace(/^hongguo:/, '');
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error('INVALID_SERIES_ID');
    let response;
    try {
        response = await hgDiscoveryGet('/reading/bookapi/video_tab/multi_video_detail/v', {
            video_series_id: id, vs_id_type: 1, source: 0,
        });
    } catch (error) {
        throw new Error('EPISODE_REJECTED: ' + ((error && error.message) || error));
    }
    if (Number(response.code) !== 0) throw new Error('EPISODE_REJECTED');
    const map = response.data && response.data.video_detail_data;
    const entry = map && typeof map === 'object' ? map[id] : null;
    const videoData = entry && entry.video_data ? entry.video_data : null;
    if (!videoData) throw new Error('EPISODE_EMPTY');
    const list = Array.isArray(videoData.video_list) ? videoData.video_list : [];
    const rows = [];
    for (const item of list) {
        const vid = str(item && item.vid);
        // 分集 vid 是纯数字（官方播放接口的唯一合法输入形态）。
        if (!/^[1-9]\d{7,23}$/.test(vid)) continue;
        const index = hgPositiveInt(item.vid_index);
        if (!index) continue;
        rows.push({
            vid,
            index,
            duration: hgPositiveInt(item.duration),
            title: str(item.title),
            cover: cleanUrl(str(item.cover)),
        });
    }
    if (!rows.length) throw new Error('EPISODE_EMPTY');
    rows.sort((a, b) => a.index - b.index);
    // 集号必须连续（1..N）：官方偶尔会漏集，漏集的 id 拿去播放会 404。
    rows.forEach((row, position) => {
        if (row.index !== position + 1) throw new Error('EPISODE_INDEX_GAP');
    });
    return {
        seriesId: id,
        title: str(videoData.series_title),
        cover: cleanUrl(str(videoData.series_cover)),
        intro: str(videoData.series_intro),
        episodeCnt: hgPositiveInt(videoData.episode_cnt),
        episodes: rows,
    };
}
// ===== 本地补丁：App 端完整分集列表（video_detail/v1） =====
// 2026-11 起官网详情页对匿名访客只公开前 5 集，且分集 ID 换成不透明的 v1_ 字符串；
// 继续读官网 vid_list 会让所有剧详情报「分集数据异常」。App 的签名接口
// /novel/player/video_detail/v1/ 仍返回完整分集（纯数字 vid），这里复刻上游 openhongguo
// 的实现：注册匿名设备身份 → 签名 POST → 解析 data.video_data。
// 只读接口，不涉及解密；播放仍走既有 official / web 通道。
const HG_VIDEO_DETAIL_API = 'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/video_detail/v1/';
const HG_VIDEO_DETAIL_BIZ = {
    caller_scene: 'single_col', detail_page_version: 0, from_video_id: '',
    need_all_video_definition: false, need_mp4_align: false, source: 4, video_id_type: 1,
};

async function hgSignedPost(apiUrl, values, bodyText) {
    const khronos = Math.floor(Date.now() / 1000);
    const ticket = Date.now();
    const query = pythonUrlEncode({ ...values, ts: String(khronos), _rticket: String(ticket) });
    const url = apiUrl + '?' + query;
    const random = Math.floor(Math.random() * 65536);
    const bodyBuf = Buffer.from(bodyText);
    const headers = {
        'User-Agent': APP_UA, Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(ticket), 'x-tt-request-tag': 't=0;n=0', 'sdk-version': '2',
        'passport-sdk-version': '50561', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, bodyBuf, khronos, random), 'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, bodyBuf, khronos), 'x-tt-dt': '',
        'Content-Type': 'application/json; charset=UTF-8',
        'x-ss-stub': crypto.createHash('md5').update(bodyBuf).digest('hex').toUpperCase(),
    };
    const resp = await axios.post(url, bodyText, { headers, timeout: 20000, responseType: 'text', transformResponse: [(value) => value] });
    const text = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data);
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    // 空正文 = 身份被风控（与 App 搜索同判据），交给 provider 换身份重试。
    if (resp.status !== 200 || !data) throw new Error('App detail failed: ' + resp.status);
    return data;
}

// 返回 { series_id, title, cover, description, episode_count, pay_type, episodes:[{id,title,number,duration}] }。
async function appSeriesDetail(rawId, identityOverride) {
    const id = str(rawId).replace(/^hongguo:/, '');
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error('INVALID_SERIES_ID');
    const identity = identityOverride || await playbackIdentity();
    const device = {
        ...APP_DEVICE, ...identity,
        cdid: identity.cdid || crypto.randomUUID(),
        version_code: '73932', version_name: '7.3.9.32',
        manifest_version_code: '73932', update_version_code: '73932', pv_player: '73932',
    };
    const data = await hgSignedPost(HG_VIDEO_DETAIL_API, device, JSON.stringify({ series_id: id, biz_param: HG_VIDEO_DETAIL_BIZ }));
    if (Number(data.code) !== 0) throw new Error('DETAIL_REJECTED: ' + (data.message || data.code));
    const videoData = data && data.data && data.data.video_data;
    const rows = Array.isArray(videoData && videoData.video_list) ? videoData.video_list : [];
    const firstCover = cleanUrl(str(rows[0] && (rows[0].cover || rows[0].episode_cover)));
    const seriesCover = cleanUrl(str(videoData.series_cover));
    // App 的 series_cover 常是 HEIC（Chrome 不渲染），此时用首集封面兜底。
    const cover = /^https?:\/\//i.test(seriesCover) && !/\.heic(?:\?|$)/i.test(seriesCover) ? seriesCover : firstCover;
    const seen = new Set();
    const episodes = [];
    for (const video of rows) {
        const raw = video && (video.vid || video.vid_str);
        const vid = typeof raw === 'string' ? raw.trim() : Number.isSafeInteger(raw) ? String(raw) : '';
        if (!/^[1-9]\d{9,29}$/.test(vid) || seen.has(vid)) continue;
        seen.add(vid);
        const number = hgPositiveInt(video.vid_index) || episodes.length + 1;
        episodes.push({
            id: vid,
            title: '第 ' + number + ' 集',
            number,
            duration: hgPositiveInt(video.duration),
        });
    }
    if (!videoData || !episodes.length) throw new Error('DETAIL_EMPTY');
    return {
        series_id: str(videoData.series_id_str || videoData.series_id || id),
        title: str(videoData.series_title),
        cover,
        description: str(videoData.series_intro),
        episode_count: hgPositiveInt(videoData.episode_cnt) || episodes.length,
        pay_type: videoData.pay_info ? hgPositiveInt(videoData.pay_info.pay_type) : 0,
        episodes,
    };
}


// ===== 本地补丁：App 浏览态完整分集目录（directory/all_items） =====
// 2026-12 起官网详情只公开 3 条预览、video_detail/v1 对新匿名身份返回 200 空正文。
// 上游 hongguoTV 0.16.30 的 ContentRepository.directoryEpisodes 改用浏览态签名接口
// GET /reading/bookapi/directory/all_items/v/（普通 Signer，非播放设备身份）取得完整
// 纯数字分集。这里复用同作用域的 hgSignedGet 与 APP_DEVICE 实现同样的只读请求。
// Electron/部分本地 Node 构建的 OpenSSL 未编译 SM3；本补丁的浏览态签名需要 SM3，
// 因此用项目内置的纯 JS 实现覆盖 vendor 里的 crypto.createHash('sm3')（生产 Node 22 同样适用）。
function sm3(value) { return Buffer.from(sm3Fallback(value)); }

const HG_DIRECTORY_PATH = '/reading/bookapi/directory/all_items/v/';
const HG_DIRECTORY_HOSTS = ['api5-normal-sinfonlinea.fqnovel.com', 'api5-normal-sinfonlineb.fqnovel.com'];

async function appSeriesDirectory(rawId) {
    const id = str(rawId).replace(/^hongguo:/, '');
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error('INVALID_SERIES_ID');
    let last = null;
    for (const host of HG_DIRECTORY_HOSTS) {
        try {
            const data = await hgSignedGet('https://' + host + HG_DIRECTORY_PATH, {
                ...APP_DEVICE, book_id: id, need_version: 'true',
            });
            if (Number(data.code) !== 0) throw new Error('DIRECTORY_REJECTED: ' + (data.message || data.code));
            const rows = data && data.data && data.data.item_data_list;
            if (!Array.isArray(rows)) throw new Error('DIRECTORY_EMPTY');
            const seen = new Set();
            const ids = [];
            for (const row of rows) {
                const raw = row && (row.item_id || row.vid || row.video_id);
                const vid = typeof raw === 'string' ? raw.trim() : Number.isSafeInteger(raw) ? String(raw) : '';
                if (!/^[1-9]\d{9,29}$/.test(vid) || seen.has(vid)) continue;
                seen.add(vid);
                ids.push(vid);
            }
            if (!ids.length) throw new Error('DIRECTORY_EMPTY');
            return ids;
        } catch (error) {
            last = error;
        }
    }
    throw new Error('DIRECTORY_FAILED: ' + ((last && last.message) || last));
}


// ===== 本地补丁：官网公开播放地址（2026-12 起官网匿名态仅前 N 集公开 v1_ 播放 id） =====
// 背景：App 详情返回的纯数字 vid 不能用于官网 fallback-play-info（会 400），
// 但官网详情页的 seriesDetail.vid_list 里保存着前 accessible_episode_cnt 集的不透明 v1_ id，
// 用它请求 /api/video/protected/fallback-play-info 或直接拼 /video/public/<vid>/360p.mp4 都能拿到 360P 明文。
// 只读取官网公开页面，不涉及登录态；第 N 集之后官网不公开，因此只能覆盖前几集。
async function webSeriesDetail(seriesId) {
    const id = str(seriesId).replace(/^hongguo:/, '');
    if (!/^[1-9]\d{9,29}$/.test(id)) throw new Error('INVALID_SERIES_ID');
    const resp = await axios(SITE + '/detail?series_id=' + id, {
        headers: { 'User-Agent': WEB_UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
        timeout: 20000,
        responseType: 'text',
    });
    if (resp.status !== 200) throw new Error('web 详情页 HTTP ' + resp.status);
    const data = extractAssignedJson(String(resp.data || ''));
    return (data && data.loaderData && data.loaderData.detail_page && data.loaderData.detail_page.seriesDetail) || null;
}

// 返回 { vidList: [v1_...], episodeCount, accessible }；vidList 与第 1..N 集一一对应。
async function webSeriesVidList(seriesId) {
    const series = await webSeriesDetail(seriesId);
    if (!series) throw new Error('web 详情页缺少剧集数据');
    const list = Array.isArray(series.vid_list) ? series.vid_list.map((v) => str(v).trim()).filter((v) => /^v1_[A-Za-z0-9_-]{20,40}$/.test(v)) : [];
    return {
        vidList: list,
        episodeCount: hgPositiveInt(series.episode_cnt),
        accessible: hgPositiveInt(series.accessible_episode_cnt) || list.length,
    };
}

// 官网静态公开地址：只有 360p 存在（实测 720p 为 404）。仅作 fallback-play-info 的兜底。
function webPublicUrl(vid, quality) {
    const id = str(vid).trim();
    const q = /^(360|720|1080)p$/i.test(str(quality)) ? str(quality).toLowerCase() : '360p';
    return SITE + '/video/public/' + encodeURIComponent(id) + '/' + q + '.mp4';
}


