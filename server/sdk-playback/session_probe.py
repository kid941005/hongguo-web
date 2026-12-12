"""实验：一次 exchange 得到的 token+ladon，能否连续多次取 playback model。

如果成立 → 可以把会话持久化下来复用，避免每次解析都重做 exchange
（上游对 exchange 接口有频率限制，连续解析不同集会必然触发）。
"""
import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "phone_account"))

from phone_playback_request_v5 import prepare_playback_v5
from phone_sdk_assets_v5 import load_assets
from phone_sdk_bootstrap_v5 import prepare_bootstrap
from phone_sdk_core_v5 import SdkDigestCore
from phone_sdk_exchange_v5 import exchange_response
from phone_sdk_materials_v5 import decode_app_config, read_sdk_image
from phone_sdk_session_v5 import send_prepared

sys.path.insert(0, str(ROOT))
from resolve_cli import register  # noqa: E402

cache = Path(sys.argv[1]).resolve()
videos = sys.argv[2:]

context = register(cache)
assets = load_assets(cache, allow_download=True)
materials = decode_app_config(assets.configuration)
image = read_sdk_image(assets.image)
sdk_core = SdkDigestCore(assets.image)


def core(payload, selector, seconds):
    return sdk_core.digest(payload, selector, seconds)[0][:16]


# --- 一次 exchange ---
prepared = prepare_bootstrap(context, int(time.time() * 1000), materials=materials, image=image, core=core)
result = exchange_response(send_prepared(prepared), common=materials.exchange_key, inner=image.exchange_inner_key)
ladon = prepared.next_ladon
if result.status == 202:
    prepared = prepare_bootstrap(context, int(time.time() * 1000), materials=materials, image=image, core=core,
                                 token=result.token, previous_ladon=ladon)
    result = exchange_response(send_prepared(prepared), common=materials.exchange_key, inner=image.exchange_inner_key)
    ladon = prepared.next_ladon
print("exchange status=%s token_len=%s ladon=%s" % (result.status, len(result.token or ""), ladon))
if result.status != 200:
    raise SystemExit("exchange failed")

token = result.token

# --- 用同一 token+ladon 连续取多集 ---
for i, video in enumerate(videos):
    t0 = time.time()
    try:
        playback = prepare_playback_v5(context, video, int(time.time() * 1000), token=token, previous_ladon=ladon,
                                       materials=materials, image=image, core=core)
        payload = json.loads(send_prepared(playback))
        data = payload.get("data", {})
        entries = data.get("1004", data)
        model = entries.get(video, {}).get("video_model")
        if isinstance(model, str):
            model = json.loads(model)
        ok = payload.get("code") == 0 and isinstance(model, dict)
        print("  #%d %s -> code=%s model=%s ms=%d" % (i + 1, video, payload.get("code"), "OK" if ok else "MISS", int((time.time() - t0) * 1000)))
    except Exception as exc:
        print("  #%d %s -> EXC %s: %s" % (i + 1, video, type(exc).__name__, str(exc)[:120]))
    time.sleep(0.3)
