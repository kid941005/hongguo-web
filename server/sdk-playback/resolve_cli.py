"""Resolve one Hongguo episode through the official SDK digest path.

The build script supplies the protocol modules and verified SDK materials
from the pinned reference source archive.

会话策略（2026-12-17 重写）
--------------------------
上游 jackotom/hongguo-drama 的协议模块与我们**逐字节一致**（2026-12-17 比对
phone_sdk_session_v5 / phone_playback_request_v5 / phone_account_device /
phone_sdk_bootstrap_v5 / phone_sdk_exchange_v5 / phone_playback_medusa_v5，
差异行数均为 0），所以「取不到地址」不是协议被封锁，而是**编排**问题。

参考实现的编排是：
  1. 设备身份注册一次并落盘复用（register 命中缓存即返回，不换身份）；
  2. 一次会话交换（bootstrap / get_token），此后所有播放请求复用同一个 token；
  3. 播放请求支持一次取多集（mixed_video_id_map，上限 8 集）。

上游对 mssdk 的会话交换按 IP 限流。之前这里每解析一集就换一份新设备身份 +
重新交换一次会话（= 每集一次 get_token），请求量是参考实现的数倍，正好撞在
限流上，于是「官方通道」长期不可用，只能退到 360P 兼容线。

本模块照参考实现的模型实现，并补上它没有的两点：
  * 会话（token + ladon）也落盘，服务重启后不必重新交换；
  * 只有在会话被上游**明确拒绝**时才换设备身份，IP 限流一律不换 ——
    「一次限流」被放大成「持续撞限流」是之前最大的浪费。

协议模块（phone_*.py）保持与上游一致，不要在这里改签名算法。
"""

import argparse
import gzip
import json
import os
import re
import secrets
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote, urlencode

try:
    import fcntl
except ImportError:  # Windows 本地开发：用 msvcrt 兼容 flock（Docker 生产走 Linux fcntl）
    import msvcrt

    class _FcntlShim:
        LOCK_EX = 1
        LOCK_UN = 2

        @staticmethod
        def flock(fd, flags):
            msvcrt.locking(fd, msvcrt.LK_LOCK if flags & 1 else msvcrt.LK_UNLCK, 1)

    fcntl = _FcntlShim()
import requests

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "phone_account"))

from phone_account_device import parse_identity, prepare_registration, registration_cookies
from phone_playback_request_v5 import HOST as PLAYBACK_HOST, PATH as PLAYBACK_PATH, prepare_playback_v5
from phone_sdk_assets_v5 import load_assets
from phone_sdk_bootstrap_v5 import prepare_bootstrap, sign_prepared_v5
from phone_sdk_core_v5 import SdkDigestCore
from phone_sdk_exchange_v5 import exchange_response
from phone_sdk_materials_v5 import decode_app_config, read_sdk_image
from phone_sdk_session_v5 import send_prepared
from playback_session_store import load as load_session, save as save_session, clear as clear_session


# 一次播放请求最多带几集（与上游 mixed_video_id_map 的批量上限一致）。
MAX_BATCH_VIDEOS = 8
VIDEO_ID_PATTERN = re.compile(r"[1-9][0-9]{7,23}")


class RateLimited(RuntimeError):
    """上游按 IP 限流（回空正文）。换身份没有用，只能退避。"""


class SessionInvalid(RuntimeError):
    """会话失效：换一份新身份重新交换即可恢复。"""


class DeviceRefused(RuntimeError):
    """设备身份被明确拒绝：该换一份身份。"""


def load_device(cache):
    path = cache / "device.json"
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 128 * 1024:
            return None
        value = json.loads(path.read_text(encoding="utf8"))
        params = value.get("params")
        if not isinstance(params, dict) or params.get("aid") != "8662":
            return None
        if not str(params.get("device_id", "")).isdigit() or not str(params.get("iid", "")).isdigit():
            return None
        return {
            "params": params,
            "cookies": value.get("cookies", {}),
            # 上次注册时间（毫秒）：设备被上游明确拒绝后要换身份，但换得太勤会
            # 自己制造 churn、更快撞风控，所以拿它做节流。
            "registeredAt": int(value.get("registeredAt") or 0),
        }
    except (OSError, ValueError, TypeError):
        return None


def save_device(cache, context):
    path = cache / "device.json"
    temporary = path.with_suffix(".tmp")
    if path.is_symlink() or temporary.is_symlink():
        raise RuntimeError("invalid device state path")
    data = json.dumps(context, separators=(",", ":")).encode("utf8")
    with temporary.open("wb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)


@contextmanager
def cache_lock(cache):
    if not cache.is_absolute() or cache.is_symlink():
        raise RuntimeError("invalid cache path")
    cache.mkdir(parents=True, exist_ok=True)
    for parent in cache.parents:
        if parent.is_symlink():
            raise RuntimeError("invalid cache path")
    path = cache / "init.lock"
    if path.is_symlink():
        raise RuntimeError("invalid cache lock path")
    with path.open("a+") as stream:
        fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def register(cache, force=False):
    """取（或注册）这台机器的设备身份。

    force=True 时重新注册一份新身份 —— 只在上游**明确拒绝**当前身份时用。
    """
    cached = load_device(cache)
    if cached is not None and not force:
        return cached
    if force and cached is not None:
        # 旧身份已被上游拒绝：先留一份备份，重注册失败时还能退回。
        previous = cache / "device.prev.json"
        try:
            previous.write_bytes((cache / "device.json").read_bytes())
            os.chmod(previous, 0o600)
        except OSError:
            previous = None
    else:
        previous = None
    url, body, headers, params = prepare_registration()
    with requests.Session() as client:
        client.trust_env = False
        response = client.post(
            url,
            data=body,
            headers=headers,
            timeout=(10, 25),
            allow_redirects=False,
            stream=True,
        )
        with response:
            if response.status_code != 200:
                raise RuntimeError(f"registration HTTP {response.status_code}")
            payload = bytearray()
            for chunk in response.iter_content(65536):
                payload.extend(chunk)
                if len(payload) > 2 * 1024 * 1024:
                    raise RuntimeError("registration response too large")
            identity = parse_identity(bytes(payload))
            cookies = registration_cookies(response, client)
    context = {
        "params": {
            **params,
            "device_id": identity["device_id"],
            "iid": identity["iid"],
        },
        "cookies": cookies,
        "registeredAt": int(time.time() * 1000),
    }
    save_device(cache, context)
    return context


# 换身份的最小间隔：太勤等于自己制造 churn，只会让风控来得更快。
# 只有「上游明确拒绝」才走这条路，IP 限流永远不走。
ROTATE_COOLDOWN_MS = 30 * 1000


def is_rate_limited(error):
    """是否是「上游按 IP 限流」——这种失败换身份没有用，只能退避。"""
    text = f"{type(error).__name__}: {error}"
    return "sdk-response-empty" in text or "空正文" in text


def is_device_refused(error):
    """是否是「设备/会话被上游明确拒绝」——这种失败换一份身份就能恢复。"""
    text = f"{type(error).__name__}: {error}"
    return "sdk-exchange-refused" in text or "sdk-session-status" in text


def is_empty_payload(payload):
    """响应正文是否「实质为空」——这是上游限流的典型形态。

    区分要点：有正文的业务错误（例如 101000「这一集没有」）说明会话是好的，
    只是这一集不存在；只有空正文/空壳 JSON 才是限流，处置方式完全不同
    （前者可以重新 exchange，后者只能留着会话等退避）。
    """
    if not isinstance(payload, dict) or not payload:
        return True
    if payload.get("code") == 101000:
        return False  # 明确的业务错误，不算限流
    return not payload.get("data")


def rotate_device(cache):
    """设备身份被上游明确拒绝时换一份新的。返回是否换成功。"""
    with cache_lock(cache):
        current = load_device(cache)
        if current is None:
            return False
        registered_at = int(current.get("registeredAt") or 0)
        if registered_at and int(time.time() * 1000) - registered_at < ROTATE_COOLDOWN_MS:
            return False  # 刚注册过，别 churn
        try:
            register(cache, force=True)
        except Exception:
            # 注册失败时旧身份仍在（register 成功前不会覆盖 device.json）。
            return False
        return True


def normalize_videos(videos):
    items = videos.split(",") if isinstance(videos, str) else videos
    ordered = []
    seen = set()
    for part in items:
        video = str(part).strip()
        if not VIDEO_ID_PATTERN.fullmatch(video):
            raise ValueError("invalid-video-identity")
        if video not in seen:
            seen.add(video)
            ordered.append(video)
    if not ordered or len(ordered) > MAX_BATCH_VIDEOS:
        raise ValueError("invalid-video-batch-size")
    return ordered


def prepare_playback_batch(context, videos, milliseconds, *, token, previous_ladon, materials, image, core):
    """一次请求取多集的播放模型。

    协议与上游一致：mixed_video_id_map 的值是分集 id 数组（单集时就是长度为
    1 的数组）。请求数因此从「每集一次」降到「每批一次」。
    """
    ordered = normalize_videos(videos)
    if len(ordered) == 1:
        return prepare_playback_v5(
            context,
            ordered[0],
            milliseconds,
            token=token,
            previous_ladon=previous_ladon,
            materials=materials,
            image=image,
            core=core,
        )
    cookies = context.get("cookies", {})
    if not isinstance(cookies, dict) or cookies.get("store-region-src") == "uid":
        raise ValueError("anonymous-playback-required")
    params = dict(context["params"])
    if params.get("aid") != "8662":
        raise ValueError("invalid-playback-application")
    for name in ("device_id", "iid"):
        if not isinstance(params.get(name), str) or not re.fullmatch(r"[1-9][0-9]{4,29}", params[name]):
            raise ValueError("invalid-playback-identity")
    for name in ("cdid", "device_type", "device_brand", "os_version", "os_api", "dpi", "resolution"):
        value = params.get(name)
        if not isinstance(value, str) or not value or len(value) > 256 or any(
            ord(char) < 32 or ord(char) > 126 for char in value
        ):
            raise ValueError("invalid-playback-profile")
    params.update(
        version_code="74332",
        version_name="7.4.3.32",
        update_version_code="74332",
        manifest_version_code="74332",
        device_platform="android",
        os="android",
        _rticket=str(milliseconds),
    )
    names = (
        "device_platform os ssmix _rticket cdid channel aid app_name version_code version_name "
        "manifest_version_code update_version_code resolution dpi device_type device_brand "
        "language os_api os_version ac host_abi dragon_device_type pv_player compliance_status "
        "need_personal_recommend player_so_load is_android_pad_screen rom_version device_id iid klink_egdi"
    ).split()
    query = urlencode(
        [(name, params[name]) for name in names if params.get(name)],
        quote_via=quote,
        safe="*",
    ).encode("ascii")
    payload = {
        "dr_scene": "player",
        "mixed_video_id_map": {"1004": ordered},
        "biz_param": {
            "detail_page_version": 0,
            "device_level": 4,
            "disable_digg_stat": False,
            "need_all_video_definition": True,
            "need_mp4_align": False,
            "use_os_player": False,
            "use_server_dns": False,
            "video_platform": 1024,
        },
    }
    body = gzip.compress(json.dumps(payload, separators=(",", ":")).encode(), mtime=0)
    request = sign_prepared_v5(
        params,
        cookies,
        query,
        body,
        milliseconds,
        token=token,
        previous_ladon=previous_ladon,
        materials=materials,
        image=image,
        core=core,
        origin="https://" + PLAYBACK_HOST,
        path=PLAYBACK_PATH,
    )
    request.headers.update(
        {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Encoding": "gzip",
            "Accept": "application/json",
            "X-Reading-Request": f"{milliseconds}-{100000000 + secrets.randbelow(900000000)}",
            "X-TT-Store-Region": cookies.get("store-region") or "cn",
            "X-TT-Store-Region-Src": "did",
            "X-SS-REQ-TICKET": str(milliseconds),
        }
    )
    return request


def extract_models(payload, videos):
    """从播放响应里取出这几集的 video_model。

    Returns a dict video -> model；取不到的那几集不会出现在结果里。
    """
    if not isinstance(payload, dict):
        return {}
    data = payload.get("data", {})
    if not isinstance(data, dict):
        return {}
    entries = data.get("1004", data)
    if not isinstance(entries, dict):
        return {}
    models = {}
    for video in videos:
        entry = entries.get(video)
        if not isinstance(entry, dict):
            continue
        model = entry.get("video_model")
        if isinstance(model, str):
            try:
                model = json.loads(model)
            except ValueError:
                continue
        if isinstance(model, dict):
            models[video] = model
    return models


def extract_model(payload, video):
    """Pull this episode's video_model out of a playback response.

    Returns None when the upstream answered without a usable model, so the
    caller can tell "not ready" apart from a hard failure.
    """
    return extract_models(payload, [video]).get(video)


def exchange(context, materials, image, core):
    """Exchange one fresh anonymous SDK session and return (token, ladon).

    The upstream exchange endpoint is rate limited, so this must stay rare:
    callers reuse the stored session for as long as it is valid.
    """
    prepared = prepare_bootstrap(
        context,
        int(time.time() * 1000),
        materials=materials,
        image=image,
        core=core,
    )
    result = exchange_response(
        send_prepared(prepared),
        common=materials.exchange_key,
        inner=image.exchange_inner_key,
    )
    ladon = prepared.next_ladon
    if result.status == 202:
        prepared = prepare_bootstrap(
            context,
            int(time.time() * 1000),
            materials=materials,
            image=image,
            core=core,
            token=result.token,
            previous_ladon=ladon,
        )
        result = exchange_response(
            send_prepared(prepared),
            common=materials.exchange_key,
            inner=image.exchange_inner_key,
        )
        ladon = prepared.next_ladon
    if result.status != 200:
        raise RuntimeError(f"SDK session status {result.status}")
    return result.token, ladon


def resolve(video, cache):
    """解析一集（单集入口）。返回 (model, userAgent)。"""
    models, user_agent = resolve_many([video], cache)
    return models[video], user_agent


def resolve_many(videos, cache):
    """解析一批集。返回 (models, userAgent)。

    流程与参考实现一致：
      1. 复用已保存的会话发播放请求（这是最常见的情况，零次会话交换）；
      2. 会话没了才交换一次，并把会话落盘；
      3. 只有上游**明确拒绝**身份时才换一份新身份重试一次。
    """
    ordered = normalize_videos(videos)
    with cache_lock(cache):
        context = register(cache)
        assets = load_assets(cache, allow_download=True)
    materials = decode_app_config(assets.configuration)
    image = read_sdk_image(assets.image)
    sdk_core = SdkDigestCore(assets.image)

    def core(payload, selector, seconds):
        return sdk_core.digest(payload, selector, seconds)[0][:16]

    session = load_session(cache, context)
    if session is not None:
        try:
            return _playback(ordered, context, session, materials, image, core, cache)
        except SessionInvalid:
            # 会话真失效了：丢掉它，重新交换一次。
            clear_session(cache)
        except RateLimited:
            # 限流：会话本身没问题，留着它，等退避后重试。
            raise
    context, token, ladon = _exchange(cache, context, materials, image, core, had_session=session is not None)
    try:
        save_session(cache, context, token, ladon)
    except Exception:
        pass
    return _playback(ordered, context, {"token": token, "ladon": ladon}, materials, image, core, cache)


def _exchange(cache, context, materials, image, core, had_session=False):
    """换一次会话；上游明确拒绝身份时换一份新身份再来一次。

    返回 (context, token, ladon)。
    """
    try:
        token, ladon = exchange(context, materials, image, core)
        return context, token, ladon
    except Exception as error:
        # 「这台身份已经用过、现在却被拒」和「上游明确拒绝」都意味着这份身份
        # 已经不能用了，换一份新身份即可恢复。
        # 纯 IP 限流（空正文）不换身份 —— 换了也没用，只会 churn。
        burned = is_device_refused(error) or (had_session and is_rate_limited(error))
        if burned and rotate_device(cache):
            fresh = load_device(cache)
            if fresh is not None:
                token, ladon = exchange(fresh, materials, image, core)
                return fresh, token, ladon
        raise


def _playback(ordered, context, session, materials, image, core, cache):
    """用已有会话发一次播放请求，取回这几集的模型。"""
    request = prepare_playback_batch(
        context,
        ordered,
        int(time.time() * 1000),
        token=session["token"],
        previous_ladon=session["ladon"],
        materials=materials,
        image=image,
        core=core,
    )
    try:
        payload = json.loads(send_prepared(request))
    except Exception as error:
        if is_rate_limited(error):
            raise RateLimited(f"SDK 播放请求被限流（空正文）：{error}")
        raise
    models = extract_models(payload, ordered)
    if models:
        # 会话确认可用：把 ladon 推进后落盘，下一次请求接着用这条链。
        try:
            save_session(cache, context, session["token"], request.next_ladon)
        except Exception:
            pass
        return models, request.headers["User-Agent"]
    code = payload.get("code") if isinstance(payload, dict) else None
    if code == 101000:
        raise RuntimeError("这一集不存在（上游返回 101000）")
    if is_empty_payload(payload):
        raise RateLimited("SDK playback model unavailable (empty response)")
    # 有正文但取不到模型：会话可能真失效了，丢掉它重新交换。
    raise SessionInvalid("SDK playback model unavailable")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--video")
    parser.add_argument("--videos", help="逗号分隔的分集 id，最多 %d 集" % MAX_BATCH_VIDEOS)
    parser.add_argument("--cache", required=True, type=Path)
    args = parser.parse_args()
    try:
        if args.videos:
            models, user_agent = resolve_many(args.videos, args.cache)
            print(json.dumps({
                "ok": True,
                "models": models,
                "userAgent": user_agent,
            }, separators=(",", ":")))
            return 0
        if not args.video:
            raise ValueError("invalid-video-identity")
        model, user_agent = resolve(args.video, args.cache)
        print(json.dumps({
            "ok": True,
            "model": model,
            "userAgent": user_agent,
        }, separators=(",", ":")))
        return 0
    except Exception as error:
        print(json.dumps({
            "ok": False,
            "error": f"{type(error).__name__}: {str(error)[:240]}",
        }, separators=(",", ":")))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
