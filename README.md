# WorkBuddy × CloudBase 成长计划免费 Token 桥接

> 把 **腾讯云开发（CloudBase）小程序成长计划** 送的免费 AI Token，通过一条本地桥接链路，
> 喂给你任意 OpenAI 兼容客户端（WorkBuddy / ChatBox / 脚本 / SDK）。

**关键点：不吃资源点套餐额度，走的是官方允许的「小程序基础库」调用来源，因此能持续消耗成长计划免费额度。**

---

## 一、为什么需要「桥接」

CloudBase 的 AI 网关（`{envId}.api.tcloudbasegateway.com/v1/ai/cloudbase/chat/completions`）
会按**调用来源**判断这次请求能不能扣成长计划的免费额度：

| 调用来源 | 能否消耗免费额度 |
|---|---|
| 小程序基础库 `wx.cloud.extend.AI` | ✅ 允许 |
| 小程序发起的云函数 / 云托管（带真实小程序用户） | ✅ 允许 |
| 云开发控制台内直接用 AI | ✅ 允许 |
| WorkBuddy / 脚本 / 裸 HTTP / 第三方 SDK | ❌ 拒绝（改扣资源点套餐） |

非允许来源直连会直接返回：

```
403  AI_CHANNEL_NOT_ALLOWED
小程序成长计划仅支持小程序 SDK 和云开发 SDK 调用。
```

> 实测：换 `User-Agent`（伪装成 `@cloudbase/js-sdk`、`tcb-node-sdk` 等）、换模型、换 API Key 都无效。
> 判定依据是真实调用来源，不是请求头。

**所以本方案反过来走：** 本地反代不直接调上游，而是把请求塞进一个本地队列，
交给**微信开发者工具里真实运行的小程序**去执行——因为那份请求来自官方允许的小程序运行时。

---

## 二、架构

```
┌─────────────────┐   OpenAI 协议    ┌──────────────────────────┐
│  WorkBuddy /    │ ───────────────▶ │  本地反代 server.js       │
│  任意 OpenAI     │  http://127.0.   │  (127.0.0.1:8788)        │
│  客户端          │  0.0.1:8788/v1   │  ┌────────────────────┐  │
└─────────────────┘                  │  │ 内嵌任务队列        │  │
                                     │  └────────────────────┘  │
                                     └───────────┬──────────────┘
                                                 │ 长轮询 /__bridge/poll
                                                 ▼
                                     ┌──────────────────────────┐
                                     │  微信开发者工具            │
                                     │  ┌────────────────────┐  │
                                     │  │ 桥接小程序 (bridge) │  │
                                     │  │ 2 个 worker 常驻轮询 │  │
                                     │  └────────┬───────────┘  │
                                     └───────────┼──────────────┘
                                                 │ wx.cloud.extend.AI
                                                 ▼
                                     ┌──────────────────────────┐
                                     │  CloudBase AI 网关         │
                                     │  (官方允许来源 → 免费额度)  │
                                     └──────────────────────────┘
```

- 请求进了 `8788` 的队列后，由小程序长轮询取走执行，结果再回传给 `8788`，最后返回客户端。
- 流式请求：小程序用 `streamText` 产出的每个 chunk 实时回传，服务端透传为标准 SSE。
- 工具调用（tools）：小程序内用 `generateText` 拿结构化结果，服务端合成为标准
  `delta.tool_calls` + `finish_reason: "tool_calls"`，兼容 WorkBuddy 的 function call。

---

## 三、前置条件

| 需要什么 | 说明 |
|---|---|
| Node.js | 跑本地反代，建议 18+ |
| Python 3.8+ | 跑启动/体检/看门狗脚本（可选，手动跑也行） |
| 微信开发者工具 | **必须安装并登录**，桥接小程序在这里面运行 |
| 一个已开通云开发的小程序 | 需要它的 AppID + 云开发环境 ID |
| WorkBuddy（或任意 OpenAI 兼容客户端） | 作为最终使用入口 |

> ⚠️ **不要**在 GitHub 上提交你的 API Key、环境 ID、日志。仓库里的 `config.json` 已在 `.gitignore` 中。

---

## 四、部署步骤

### 1. 克隆 / 下载本项目

```bash
git clone https://github.com/<你的用户名>/cloudbase-workbuddy-free-bridge.git
cd cloudbase-workbuddy-free-bridge
```

### 2. 准备本地反代

```bash
cd proxy
cp config.example.json config.json    # Windows: copy config.example.json config.json
```

编辑 `config.json`，填入你自己的 CloudBase **管理员 API Key**：

```json
{
  "apiKey": "eyJhbGciOi...（你的 CloudBase API Key）",
  "port": 8788,
  "bridge": true,
  "proxyKey": ""
}
```

> API Key 从**云开发控制台 → 环境 → 设置 → API Key（`api_key` 类型，不是 `publish_key`）**获取。
> `bridge: true` 必须为 true —— 这是本方案的核心开关。

> 说明：桥接模式下其实**不会**用这个 Key 去直连上游（直连会被 403），
> 但 `server.js` 启动时要用它的 `aud` 字段解析环境 ID，所以仍需要一个有效 Key。

### 3. 配置桥接小程序

把 `miniprogram/` 目录用微信开发者工具打开：

```bash
# 用微信开发者工具「导入项目」，选择 miniprogram/ 目录
```

然后改两个地方：

1. **`miniprogram/project.config.json`** —— 把 `"appid": "touristappid"`
   换成你自己的小程序 AppID。

2. **`miniprogram/config.js`** —— 把 `ENV_ID` 换成你自己的云开发环境 ID：

   ```js
   module.exports = {
     ENV_ID: '你的云开发环境ID',   // 形如 xcx01-xxxxxxxx
     BASE_URL: 'http://127.0.0.1:8788',
     POLL_TIMEOUT: 35000,
     SLOT_COUNT: 2,
   };
   ```

   > AppID 和云环境必须属于同一个账号。环境 ID 在**云开发控制台首页**可以看到。
   > 小程序需已开通云开发，且在控制台里**开启你要用的 AI 模型**。

### 4. 启动

```bash
cd proxy
python start_free_bridge.py
```

这一条命令会：启动 `8788` 反代 → 尝试自动打开桥接小程序窗口 → 等待小程序开始轮询。
看到「桥接已就绪」就成功了。

> 如果没配置自动打开（`start_free_bridge.py` 需要 `MCP_CALL` 环境变量指向一个能自动化开窗的脚本），
> 就手动在微信开发者工具里打开 `miniprogram/` 项目，保持窗口开着（**最小化可以，别关**）。

体检随时可用：

```bash
python start_free_bridge.py --doctor
```

### 5. 接到 WorkBuddy

在 WorkBuddy 的自定义模型配置里加一条 OpenAI 兼容模型：

```json
{
  "id": "hy4-flash",
  "name": "hy4-flash",
  "vendor": "Custom",
  "url": "http://127.0.0.1:8788/v1",
  "apiKey": "任意（除非 config.json 设了 proxyKey）",
  "supportsToolCall": true,
  "supportsReasoning": true
}
```

可用模型（成长计划当前开放）：

```
hy4
hy4-flash
deepseek-v4.1-flash
deepseek-v4.1-flash-1017
```

---

## 五、运行条件（必须同时满足）

1. **`8788` 反代进程在线**（看门狗可守护）
2. **微信开发者工具保持登录**
3. **桥接小程序窗口处于打开运行状态**（可以最小化，但不能关闭 / 停止编译）

> 三者缺一，请求会在队列里排队直到超时（默认 240 秒），返回
> `BRIDGE_TIMEOUT`，提示你检查小程序窗口。

---

## 六、看门狗（可选）

盯着 `8788` 和小程序 worker，掉了自动拉起：

```bash
cd proxy
python bridge_watchdog.py            # 前台常驻，每 20 秒体检
python bridge_watchdog.py --once     # 单次检查
python bridge_watchdog.py --install  # 注册为登录自启（计划任务）
```

- `8788` 进程没了 → 自动重新拉起
- 小程序 worker 连续 3 次（约 60 秒）无心跳 → 弹 Windows 告警

---

## 七、目录结构

```
cloudbase-workbuddy-free-bridge/
├── README.md
├── LICENSE
├── .gitignore
├── proxy/                      # 本地反代 + 工具脚本
│   ├── server.js               # 反代本体（含桥接队列）
│   ├── config.example.json     # 配置模板（复制成 config.json 填 Key）
│   ├── start_free_bridge.py    # 一键启动 / 体检（--doctor）
│   ├── bridge_watchdog.py      # 看门狗（--once / --install）
│   └── probe-key.py            # API Key 体检：判断 Key 是否有效 / 什么状态
├── miniprogram/                # 桥接小程序（用微信开发者工具打开）
│   ├── app.js
│   ├── app.json
│   ├── bridge.js               # 常驻 worker + 长轮询 + AI 执行
│   ├── config.js               # ★ 改这里填你的环境 ID
│   ├── project.config.json     # ★ 改这里填你的 AppID
│   ├── sitemap.json
│   └── pages/index/            # 状态页：显示桥接状态、统计、直连测试
└── docs/
    └── TROUBLESHOOTING.md      # 常见问题排查
```

---

## 八、常见问题

**Q：请求一直超时 `BRIDGE_TIMEOUT`？**
→ 九成是桥接小程序窗口没开着，或用的是别的账号（登录态掉了）。
先跑 `python start_free_bridge.py --doctor`，看「小程序 worker 在线 0/2」就是这个问题。

**Q：还是拿到 `403 AI_CHANNEL_NOT_ALLOWED`？**
→ 说明这次请求没走桥接，走了直连。检查 `config.json` 里 `bridge` 是不是被改成了 `false`。

**Q：`429 EXCEED_TOKEN_QUOTA_LIMIT`？**
→ 该环境的免费额度耗尽（Key 本身没过期）。换个环境，或等额度重置。

**Q：小程序里报 `streamText` 为空 / 工具调用不生效？**
→ `streamText` 必须包一层 `{ data: payload }`；带 `tools` 的请求统一用 `generateText`。
（详见 `docs/TROUBLESHOOTING.md`）

**Q：能同时跑多个客户端吗？**
→ 可以。`SLOT_COUNT` 默认 2 个并发 worker，多路请求会自动排队/并行。

---

## 免责声明

本项目仅用于**你自有 CloudBase 环境**下的个人开发与额度利用。
请遵守腾讯云开发的服务条款；作者不对因使用本项目产生的任何后果负责。
