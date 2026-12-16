# 启动手册

本机（macOS）上红果/黄果短剧环境的**标准启动动作**。
用户说「**启动**」时，只做本文档列的事情 —— **不要重跑排查**（见文末「不要重跑」清单）。

## 一句话版本

```bash
# 四个 launchd 托管项都是 RunAtLoad + KeepAlive，登录后一般已在跑；
# 只需要确认，不在跑才拉起。
launchctl list | grep -E "hongguo|hghub|cdp9222"
curl -s -m 5 http://127.0.0.1:8787/health    # 红果
```

## 服务清单（全部由 launchd 托管）

| 用途 | launchd label | 端口 | 托管 plist |
|---|---|---|---|
| 红果网页版 | `com.hongguo.web` | 8787 | `~/Library/LaunchAgents/com.hongguo.web.plist` |
| 黄果网页版 | `com.hghub.web` | 8081 | `~/Library/LaunchAgents/com.hghub.web.plist` |
| 黄果代理 | `com.hghub.proxy` | 8080 | `~/Library/LaunchAgents/com.hghub.proxy.plist` |
| 可见 Chrome（CDP） | `com.zhangsugang.chrome.cdp9222` | 9222 | `~/Library/LaunchAgents/com.zhangsugang.chrome.cdp9222.plist` |

启动 / 重启单个服务：

```bash
launchctl kickstart -k "gui/$(id -u)/com.hongguo.web"
launchctl kickstart -k "gui/$(id -u)/com.hghub.web"
launchctl kickstart -k "gui/$(id -u)/com.hghub.proxy"
launchctl kickstart -k "gui/$(id -u)/com.zhangsugang.chrome.cdp9222"
```

Chrome 用的是**可见窗口**（不是 headless），用户数据目录
`~/Library/Application Support/Google/Chrome-CDP-9222`，里面保存着 slack / javbus / javdb / fanbox / xunlei 的登录态 —— **不要删这个目录**。

## 打开页面

```bash
# 红果
curl -s -X PUT "http://127.0.0.1:9222/json/new?http%3A%2F%2F127.0.0.1%3A8787%2F"
# 黄果
curl -s -X PUT "http://127.0.0.1:9222/json/new?http%3A%2F%2F127.0.0.1%3A8081%2F"
```

`/json/new` **必须用 PUT**，用 GET 会返回 `Using unsafe HTTP verb GET`。
激活 / 关闭标签需要**完整 target id**（前 12 位无效）：

```bash
curl -s "http://127.0.0.1:9222/json/activate/<完整id>"
curl -s "http://127.0.0.1:9222/json/close/<完整id>"
```

## 轻量自检（够用就行，别做成大排查）

```bash
curl -s -m 5 http://127.0.0.1:8787/health
# 红果单集档位（分集 id，不是剧集 id）
curl -s -m 30 "http://127.0.0.1:8787/api/play?id=<分集id>" | head -c 400
cd <仓库根> && node server/selftest.mjs      # 期望 PASS 241 assertions
```

## 「不要重跑」清单

用户说「启动」时，下面这些**一律不要做**（除非用户明确要求）：

- ❌ 不要重新克隆 / 稀疏克隆上游仓库（`jackotom/hongguo-drama`）来「对比一下」—— 上游结论已写进 `docs/app-protocol.md` 与记忆。
- ❌ 不要重新安装 Python 依赖、重建 venv、重下 SDK 素材（`libmetasec_ml.so` 等，已在 `hongguo-data/sdk-cache/`）。
- ❌ 不要重跑播放问题的完整排查链路（逐个接口试、逐档位试、多标签 MSE 实验）。播放故障要查时，从 `/api/play` + `/api/tc` + `logs/launchd.out.log` 三处入手即可。
- ❌ 不要新建标签做 MSE 实验去「验证」用户的播放页 —— 在用户正看的标签上反复挂 hls 实例会永久污染该标签的 MSE 状态（之后永远黑屏）。要用就开一次性新标签，且必须 `Page.bringToFront`（页面 hidden 时 Chrome 挂起媒体管道，`sourceopen` 永不触发）。
- ❌ 不要改服务对外监听地址（红果固定 `127.0.0.1` + 无 TOKEN），除非用户明确要求对外开放。

## 已知坑（避免重复踩）

- 9222 端口：旧的 `cdp9222proxy`（launchd `com.zhangsugang.cdp9222proxy`）会抢占，已用 `launchctl disable gui/$(id -u)/com.zhangsugang.cdp9222proxy` 持久让位。恢复直连用 `enable`。
- 官网 `hongguoduanju.com` 已 jsvm 加壳，服务端 curl 拿不到 SSR 数据；要取官网分集 token 必须借 CDP 打开页面读 `window._ROUTER_DATA`（见 `server/webtokens.mjs`）。
- 官方 SDK 播放 POST 目前被上游闸住（回 200 空正文），高清档由**旧签名链 GET video_tab** 提供（见 `docs/app-protocol.md`）。别再花时间重试 SDK。
- 上游对**设备身份**是一次性的：取址回空正文 = 这份身份废了，换新身份重试即可，**不要**把整条通道冷却掉。
