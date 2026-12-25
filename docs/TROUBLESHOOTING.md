# 常见问题排查（TROUBLESHOOTING）

## 一、链路总览与断点定位

```
WorkBuddy → 8788 队列 → 小程序 worker → wx.cloud.extend.AI → 回传 8788 → WorkBuddy
             ①            ②              ③                    ④
```

`python proxy/start_free_bridge.py --doctor` 会把每段都体检一遍。
按下面顺序定位：

| 断点 | doctor 里的表现 | 处理 |
|---|---|---|
| ① 8788 没起 | `[FAIL] 8788 端口 未监听` | 看 `proxy/proxy-bg.log` 的报错 |
| ② 小程序没轮询 | `[FAIL] 小程序 worker 在线 0/2` | 打开小程序窗口 / 重新登录开发者工具 |
| ③ 小程序内 AI 报错 | 小程序状态页「直连测试」失败 | 检查 ENV_ID 是否正确、模型是否已在控制台开启 |
| ④ 回传失败 | 日志里 `回传失败结果异常` | 检查 `BASE_URL` 与服务器端口是否一致 |

---

## 二、403 AI_CHANNEL_NOT_ALLOWED

**含义**：这次请求被网关判定为「非允许来源」，不能扣成长计划免费额度。
**不是** Key 失效，**不是** 反代代码坏了。

**原因**：请求没走桥接，走了直连。

排查：

1. `proxy/config.json` 里 `"bridge": true`？
2. 请求确实打到了 8788 吗？（`proxy/proxy.log` 里应有 `[bridge] 入队 ...` 的行）
3. 是不是客户端里配成了别的端口（比如旧的 8787）？

> 注意：伪装 `User-Agent`、换模型、换 Key **都无法绕过**来源治理，别在这上面浪费时间。

---

## 三、429 EXCEED_TOKEN_QUOTA_LIMIT

**含义**：该环境的免费额度已耗尽（Key 本身没过期）。

- 确认是否真的耗尽：`python proxy/probe-key.py --from-config proxy/config.json`
- 处理：换一个还有额度的环境；或等成长计划额度周期重置。

---

## 四、BRIDGE_TIMEOUT（请求排队到超时）

默认 240 秒还没被小程序取走执行，就判定超时。

**原因排序**：

1. 桥接小程序窗口关了 / 没在运行
2. 微信开发者工具登录态掉了
3. `ENV_ID` 填错，小程序 `wx.cloud.init` 失败，worker 起不来
4. `8788` 被防火墙 / 别的进程占了

处理：跑 `--doctor`，看 worker 是否在线。

---

## 五、小程序端 API 踩坑（改 bridge.js 时注意）

### streamText 必须包 `{ data }`

```js
// ❌ 错误：eventStream 为空
const res = await model.streamText({ model, messages });

// ✅ 正确
const res = await model.streamText({ data: { model, messages } });
for await (const ev of res.eventStream) {
  const data = ev.data;   // 这是标准 OpenAI SSE chunk 的 JSON 字符串
}
```

### 带 tools 的请求不能用 streamText

`streamText` 不会把工具调用解析成 `delta.tool_calls`。所以：

```js
const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
if (task.stream && !hasTools) {
  // 用 streamText
} else {
  // 用 generateText，拿结构化 tool_calls，由服务端合成 SSE
}
```

### generateText 返回的是标准结构

```js
const r = await model.generateText({ model: 'hy4-flash', messages: [...] });
// r.choices[0].message.content / .reasoning_content / .tool_calls
// r.usage
```

### finish_reason 偶发被标成 "stop"

网关有时把带 `tool_calls` 的响应标成 `finish_reason: "stop"`。
`server.js` 里已做了纠正（检测到 `tool_calls` 强制改回 `"tool_calls"`）。

---

## 六、开发者工具相关

**CLI 服务端口没开**：`设置 → 安全设置 → 服务端口` 打开。
`doctor` 会读 `User Data/*/*/.ide` 文件确认端口。

**登录态掉了**：重新在开发者工具里扫码登录。`doctor` 里 worker 掉线通常就是它。

---

## 七、端口冲突

默认 `8788`。改端口要同时改两处：

- `proxy/config.json` 的 `"port"`
- `miniprogram/config.js` 的 `BASE_URL`

改完重启反代与小程序。


---

## 八、`request:fail timeout`（60 秒整失败）

**现象**：请求精确在 60 秒后失败，报错 `request:fail timeout`。

**根因**：
- 小程序 SDK 的 `streamText` **不会把 `tools` 传给上游**（实测原始流式 chunk 里没有 `tool_calls`，模型会回答"没有该工具"）。
- 所以带工具调用的请求只能走非流式 `generateText`。
- 而 `generateText` 底层是原生 `wx.request`，**默认 60 秒超时**。长输出任务（写长代码/长文档）很容易超 60 秒被掐断。

**解决（本仓库已内置）**：
1. 给 `generateText` 传 `timeout: 180000` 参数 —— 实测**原生层支持**，非流式任务能跑超过 60 秒（实测 103 秒长输出正常返回）。
2. 对超时类错误自动重试（最多 3 次，2s/4s/6s 退避），业务错误不重试。

> 如果你是从旧版本拉的代码，把 `miniprogram/bridge.js` 里的 `generateText` 调用换成带 `timeout` 参数的版本即可。

**附：`deepseek-v4.1-flash` 思考 token 占比高**，`max_tokens` 给太小（如 64）会导致 `content` 为空（token 全花在 `reasoning_content` 里了），不是故障，调大即可。
