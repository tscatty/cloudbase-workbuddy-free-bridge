/**
 * CloudBase AI 本地反代（bridge 模式）
 *
 * 把「小程序成长计划」的免费 CloudBase AI 额度，通过本地 OpenAI 兼容接口暴露给
 * WorkBuddy / 任意 OpenAI 客户端。
 *
 * 关键背景（2026-12-24 起）：
 *   成长计划额度只认「被允许的调用来源」：小程序基础库 wx.cloud.extend.AI、
 *   小程序发起的云函数/云托管调用（带真实用户）、云开发控制台。
 *   WorkBuddy / 脚本 / 裸 HTTP 直连一律返回 403 AI_CHANNEL_NOT_ALLOWED，UA 伪装无效。
 *
 * 因此本反代默认走「bridge 桥接」：请求进本地队列后，由微信开发者工具里运行的真实
 * 小程序长轮询取走，在小程序内用 wx.cloud.extend.AI 执行，再回传结果。
 *
 * 用法：
 *   node server.js                 # 读同目录 config.json
 *   CB_API_KEY=<key> CB_ENV=<env> node server.js
 * 可选环境变量：
 *   PORT(默认8787) / CB_ENV(环境ID，默认从KEY的aud解析) / PROXY_KEY(给客户端发的统一密钥)
 *   CB_BRIDGE_MODE=1|0（桥接开关，默认读 config.json 的 bridge）
 *
 * 客户端：
 *   Base URL: http://127.0.0.1:8787/v1
 *   API Key:  PROXY_KEY 的值（未设置则任意）
 *   模型:     hy4 / hy4-flash / deepseek-v4.1-flash / deepseek-v4.1-flash-1017
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

// 落盘日志：窗口输出 + proxy.log 双写。
// 这样即便黑窗口被误关/闪退，也能事后查「到底起没起、报了什么」。
const LOG_FILE = path.join(__dirname, 'proxy.log');
function log(...args) {
  const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  const stamp = new Date().toISOString();
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, `[${stamp}] ${line}\n`); } catch (e) { /* ignore */ }
}
function logErr(...args) {
  const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  const stamp = new Date().toISOString();
  console.error(line);
  try { fs.appendFileSync(LOG_FILE, `[${stamp}] [ERR] ${line}\n`); } catch (e) { /* ignore */ }
}

// 优先环境变量，其次同目录 config.json（{"apiKey":"...","proxyKey":"...","port":8787}）
let fileCfg = {};
try { fileCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch (e) { /* ignore */ }

const PORT = parseInt(process.env.PORT || fileCfg.port || '8787', 10);
const API_KEY = process.env.CB_API_KEY || fileCfg.apiKey || '';
const PROXY_KEY = process.env.PROXY_KEY || fileCfg.proxyKey || '';
const SDK_UA = 'adapter-node/@cloudbase/js-sdk/3.10.4';

// 从 JWT 的 aud 字段解析环境 ID（形如 xxx.api.tcloudbasegateway.com 的 key，aud 即 envId）
function envFromKey(key) {
  try {
    const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'));
    if (payload.aud) return payload.aud;
  } catch (e) { /* ignore */ }
  return '';
}
const ENV_ID = process.env.CB_ENV || envFromKey(API_KEY);
if (!API_KEY || !ENV_ID) {
  logErr('缺少 CB_API_KEY（或其 aud 无法解析出环境 ID）。');
  process.exit(1);
}
const UPSTREAM = `https://${ENV_ID}.api.tcloudbasegateway.com`;
const USER_SESSION_FILE = process.env.CB_USER_SESSION || path.join(__dirname, 'user-session.json');
let refreshInFlight = null;

function jwtExp(token) {
  try { return Number(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).exp) || 0; }
  catch (e) { return 0; }
}

function writeSessionAtomic(session) {
  const tmp = USER_SESSION_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2) + '\n', { mode: 0o600, encoding: 'utf8' });
  fs.renameSync(tmp, USER_SESSION_FILE);
}

async function refreshUserSession(session) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const rt = session.refresh_token || session.refreshToken;
    if (!rt) throw new Error('user-session.json 已过期且缺少 refresh_token，请重新执行 exchange-user-token.js');
    const clientId = session.client_id || session.appId || ENV_ID;
    const r = await fetch(`${UPSTREAM}/auth/v1/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Basic ' + Buffer.from(`${clientId}:`).toString('base64'),
        'x-device-id': session.device_id || '0123456789abcdef0123456789abcdef',
      },
      body: JSON.stringify({ client_id: clientId, client_secret: '', grant_type: 'refresh_token', refresh_token: rt }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.access_token) {
      throw new Error(`用户 token 自动刷新失败 HTTP ${r.status}: ${data.error_description || data.message || '需重新登录换取 session'}`);
    }
    const next = { ...session, ...data, access_token: data.access_token, updatedAt: new Date().toISOString() };
    writeSessionAtomic(next);
    log(`用户 session 已自动续期（access_token 已更新）`);
    return next;
  })().finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

async function getUpstreamCredential() {
  const directToken = (process.env.CB_USER_TOKEN || '').trim();
  if (directToken) {
    return { token: directToken, userMode: true, headers: { 'User-Agent': 'tcb-node-sdk/3.19.1', 'X-SDK-Version': 'tcb-node-sdk/3.19.1', 'X-TCB-Region': 'ap-shanghai' } };
  }
  if (fs.existsSync(USER_SESSION_FILE)) {
    let session = JSON.parse(fs.readFileSync(USER_SESSION_FILE, 'utf8'));
    let token = session.access_token || session.accessToken || '';
    const exp = jwtExp(token);
    const hasRefresh = Boolean(session.refresh_token || session.refreshToken);
    const expSoon = hasRefresh && (!exp || exp - Math.floor(Date.now() / 1000) < 120);
    if (!token || expSoon) {
      session = await refreshUserSession(session);
      token = session.access_token;
    }
    const extra = session.upstreamHeaders && Object.keys(session.upstreamHeaders).length
      ? session.upstreamHeaders
      : { 'User-Agent': 'tcb-node-sdk/3.19.1', 'X-SDK-Version': 'tcb-node-sdk/3.19.1', 'X-TCB-Region': 'ap-shanghai' };
    return { token, userMode: true, headers: { ...extra } };
  }
  return {
    token: API_KEY,
    userMode: false,
    headers: { 'User-Agent': SDK_UA, 'X-SDK-Version': '@cloudbase/js-sdk/3.10.4', 'X-TCB-Region': 'ap-shanghai' },
  };
}

const MODELS = ['hy4', 'hy4-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017'];

const BRIDGE_MODE = process.env.CB_BRIDGE_MODE
  ? process.env.CB_BRIDGE_MODE === '1'
  : fileCfg.bridge !== false;
const BRIDGE_TIMEOUT_MS = parseInt(process.env.CB_BRIDGE_TIMEOUT_MS || '240000', 10);
const bridgeQueue = [];
const bridgeTasks = new Map();
const bridgeWaiters = new Set();
const bridgeWorkers = new Map();
const bridgeStats = { created: 0, completed: 0, failed: 0 };

function isLoopbackReq(req) {
  const addr = (req.socket && req.socket.remoteAddress) || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function cleanBridgeText(s) {
  return String(s == null ? '' : s).replace(/\u0000/g, '');
}

function bridgeErrorBody(message, code) {
  return { error: { message: cleanBridgeText(message), type: 'bridge_error', code: code || 'BRIDGE_ERROR' } };
}

function normalizeCompletion(result, fallbackModel) {
  if (!result || typeof result !== 'object') {
    return {
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: fallbackModel || 'hy4-flash',
      choices: [{ index: 0, message: { role: 'assistant', content: String(result || '') }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }
  if (!result.object) result.object = 'chat.completion';
  if (!result.created) result.created = Math.floor(Date.now() / 1000);
  if (!result.id) result.id = `chatcmpl-${Date.now()}`;
  if (!Array.isArray(result.choices)) result.choices = [];
  return result;
}

function taskPublicPayload(t) {
  return { id: t.id, stream: t.stream, body: t.body };
}

function markClaimed(t, workerId) {
  t.claimed = true;
  t.claimedAt = Date.now();
  t.workerId = workerId;
  const w = bridgeWorkers.get(workerId) || { lastSeen: Date.now(), claimed: 0 };
  w.lastSeen = Date.now();
  w.claimed += 1;
  bridgeWorkers.set(workerId, w);
}

function dispatchToWaiters() {
  while (bridgeQueue.length && bridgeWaiters.size) {
    const id = bridgeQueue.shift();
    const t = bridgeTasks.get(id);
    if (!t || t.claimed || t.cancelled || t.done) continue;
    const w = bridgeWaiters.values().next().value;
    bridgeWaiters.delete(w);
    clearTimeout(w.timer);
    markClaimed(t, w.workerId);
    try { sendJson(w.res, 200, { task: taskPublicPayload(t) }); } catch (e) { /* waiter gone */ }
  }
}

function handleBridgePoll(req, res, url) {
  const workerId = String(url.searchParams.get('workerId') || 'default').slice(0, 80);
  const w = bridgeWorkers.get(workerId) || { lastSeen: Date.now(), claimed: 0 };
  w.lastSeen = Date.now();
  bridgeWorkers.set(workerId, w);

  while (bridgeQueue.length) {
    const id = bridgeQueue.shift();
    const t = bridgeTasks.get(id);
    if (!t || t.claimed || t.cancelled || t.done) continue;
    markClaimed(t, workerId);
    return sendJson(res, 200, { task: taskPublicPayload(t) });
  }

  const waiter = { workerId, res, timer: null };
  waiter.timer = setTimeout(() => {
    bridgeWaiters.delete(waiter);
    if (!res.writableEnded) sendJson(res, 200, { task: null });
  }, 20000);
  bridgeWaiters.add(waiter);
  res.on('close', () => {
    clearTimeout(waiter.timer);
    bridgeWaiters.delete(waiter);
  });
}

function writeBridgeSseHeaders(res) {
  if (!res.headersSent) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
  }
}

async function handleBridgeControl(req, res, url, path) {
  if (!isLoopbackReq(req)) return sendJson(res, 403, { error: { message: 'bridge endpoints are local only' } });
  if (req.method === 'GET' && path === '/__bridge/status') {
    const now = Date.now();
    const workers = [];
    for (const [id, w] of bridgeWorkers) {
      workers.push({ id, lastSeenAgoMs: now - w.lastSeen, online: now - w.lastSeen < 35000, claimed: w.claimed || 0 });
    }
    return sendJson(res, 200, {
      ok: true,
      bridgeMode: BRIDGE_MODE,
      queued: bridgeQueue.length,
      activeTasks: Array.from(bridgeTasks.values()).filter(t => t.claimed && !t.done).length,
      workers,
      stats: bridgeStats,
    });
  }
  if (req.method === 'GET' && path === '/__bridge/poll') {
    return handleBridgePoll(req, res, url);
  }
  if (req.method === 'POST' && (path === '/__bridge/chunk' || path === '/__bridge/done')) {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, message: 'bad json' }); }
    const t = bridgeTasks.get(String(body.taskId || ''));
    if (!t) return sendJson(res, 200, { ok: true, ignored: 'task not found or already cleaned' });
    if (path === '/__bridge/chunk') {
      const events = Array.isArray(body.events) ? body.events : [];
      if (!t.stream || t.cancelled || t.done || !events.length) return sendJson(res, 200, { ok: true });
      const lines = [];
      for (const ev of events) {
        let data = typeof ev === 'string' ? ev : JSON.stringify(ev);
        if (data === '[DONE]') continue;
        try {
          const j = typeof ev === 'string' ? JSON.parse(ev) : ev;
          if (j && Array.isArray(j.choices)) {
            let touched = false;
            for (const c of j.choices) {
              if (c && c.delta && Array.isArray(c.delta.tool_calls) && c.delta.tool_calls.length) {
                t.sawToolCalls = true;
                touched = true;
              }
              if (c && t.sawToolCalls && (c.finish_reason === 'stop' || c.finish_reason == null) && c.delta) {
                if (c.finish_reason === 'stop') { c.finish_reason = 'tool_calls'; touched = true; }
              }
            }
            if (touched) data = JSON.stringify(j);
          }
        } catch (_) { /* keep raw data */ }
        lines.push(`data: ${data}\n\n`);
      }
      if (lines.length) {
        writeBridgeSseHeaders(t.res);
        t.res.write(lines.join(''));
      }
      return sendJson(res, 200, { ok: true });
    }
    if (t.done) return sendJson(res, 200, { ok: true });
    t.done = true;
    clearTimeout(t.timer);
    if (body.ok) {
      bridgeStats.completed += 1;
      if (t.stream) {
        if (!t.cancelled) {
          writeBridgeSseHeaders(t.res);
          if (body.result && typeof body.result === 'object' && Array.isArray(body.result.choices)) {
            const comp = normalizeCompletion(body.result, t.body.model);
            const base = { id: comp.id, object: 'chat.completion.chunk', created: comp.created, model: comp.model };
            for (const ch of comp.choices) {
              const msg = ch.message || {};
              const delta = { role: msg.role || 'assistant' };
              if (msg.content) delta.content = msg.content;
              if (msg.reasoning_content) delta.reasoning_content = msg.reasoning_content;
              if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
                delta.tool_calls = msg.tool_calls.map((tc, i) => ({ ...tc, index: typeof tc.index === 'number' ? tc.index : i }));
              }
              t.res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: ch.index || 0, delta, finish_reason: null }] })}\n\n`);
              const fin = ch.finish_reason || ((msg.tool_calls && msg.tool_calls.length) ? 'tool_calls' : 'stop');
              const tail = { ...base, choices: [{ index: ch.index || 0, delta: {}, finish_reason: fin }] };
              if (comp.usage) tail.usage = comp.usage;
              t.res.write(`data: ${JSON.stringify(tail)}\n\n`);
            }
          }
          t.res.write('data: [DONE]\n\n');
          t.res.end();
        }
      } else if (!t.cancelled) {
        sendJson(t.res, 200, normalizeCompletion(body.result, t.body.model));
      }
      log(`[bridge] 完成 task=${t.id} model=${t.body.model} worker=${t.workerId || ''}`);
      return sendJson(res, 200, { ok: true });
    }
    bridgeStats.failed += 1;
    const msg = String(body.error || '小程序桥接执行失败');
    logErr(`[bridge] 失败 task=${t.id} model=${t.body.model}: ${msg}`);
    if (t.stream) {
      if (!t.cancelled && !t.res.writableEnded) {
        if (!t.res.headersSent) {
          sendJson(t.res, Number(body.status) >= 400 ? Number(body.status) : 502, bridgeErrorBody(msg, body.code));
        } else {
          try { t.res.write(`data: ${JSON.stringify({ error: { message: msg } })}\n\n`); } catch (_) {}
          t.res.end();
        }
      }
    } else if (!t.cancelled) {
      sendJson(t.res, Number(body.status) >= 400 ? Number(body.status) : 502, bridgeErrorBody(msg, body.code));
    }
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 404, { ok: false, message: 'bridge endpoint not found' });
}

async function handleBridgeChat(req, res, body) {
  const id = `bt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const cleanBody = { ...body };
  delete cleanBody.stream;
  delete cleanBody.stream_options;
  const task = {
    id,
    body: cleanBody,
    stream: !!body.stream,
    res,
    claimed: false,
    done: false,
    cancelled: false,
    createdAt: Date.now(),
    timer: null,
  };
  bridgeTasks.set(id, task);
  bridgeQueue.push(id);
  bridgeStats.created += 1;
  log(`[bridge] 入队 task=${id} model=${cleanBody.model || ''} stream=${task.stream}`);

  task.timer = setTimeout(() => {
    if (task.done) return;
    task.done = true;
    bridgeTasks.delete(id);
    bridgeStats.failed += 1;
    logErr(`[bridge] 超时 task=${id}（${BRIDGE_TIMEOUT_MS}ms 未完成，请检查模拟器小程序是否在前台运行）`);
    if (!res.writableEnded) {
      if (task.stream && res.headersSent) { try { res.end(); } catch (_) {} }
      else if (!res.headersSent) sendJson(res, 504, bridgeErrorBody('小程序桥接超时：请确认微信开发者工具中的桥接小程序窗口处于打开运行状态。', 'BRIDGE_TIMEOUT'));
    }
  }, BRIDGE_TIMEOUT_MS);

  res.on('close', () => {
    if (!res.writableEnded) {
      task.cancelled = true;
      if (!task.done) { task.done = true; clearTimeout(task.timer); }
    }
  });

  dispatchToWaiters();
  if (task.claimed) {
    const qi = bridgeQueue.indexOf(id);
    if (qi >= 0) bridgeQueue.splice(qi, 1);
  }
}

setInterval(() => {
  const cutoff = Date.now() - 600000;
  for (const [id, t] of bridgeTasks) {
    if ((t.done || t.cancelled) && (t.createdAt || 0) < cutoff) bridgeTasks.delete(id);
  }
}, 60000).unref();

function clientAuthed(req) {
  if (!PROXY_KEY) return true;
  const h = req.headers['authorization'] || '';
  const k = req.headers['x-api-key'] || req.headers['x-cloudbase-key'] || '';
  return h === `Bearer ${PROXY_KEY}` || h === PROXY_KEY || k === PROXY_KEY;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// 上游网关请求：注入 SDK UA + Bearer，强制流式
async function upstreamChat(body, timeoutMs) {
  const payload = { ...body, stream: true };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 300000);
  try {
    const cred = await getUpstreamCredential();
    const resp = await fetch(`${UPSTREAM}/v1/ai/cloudbase/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        ...cred.headers,
        'Authorization': cred.token.startsWith('Bearer ') ? cred.token : `Bearer ${cred.token}`,
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      let detail = text;
      let code = '';
      try { const j = JSON.parse(text); detail = j.message || text; code = j.code || ''; } catch (e) { /* keep raw */ }
      if (code === 'AI_CHANNEL_NOT_ALLOWED') {
        detail += cred.userMode
          ? ' | 当前已使用用户 token，但网关仍未判定为允许来源（token 类型/登录身份或附带来源头不符合），请换 wx.login code 换取微信身份源用户会话或走小程序运行时桥接。'
          : ' | 原因：当前使用管理员 API Key 本地直连，属非允许来源（Key 未失效）。用 WorkBuddy 直连需资源点套餐+启用模型；吃成长计划免费额度可尝试 exchange-user-token.js 换小程序用户会话。';
      } else if (code === 'EXCEED_TOKEN_QUOTA_LIMIT') {
        detail += ' | 原因：额度已耗尽（Key 未过期），本地反代改扣套餐额度，请检查资源点套餐余量。';
      }
      const err = new Error(`上游 ${resp.status}: ${detail}`);
      err.status = resp.status;
      throw err;
    }
    return resp;
  } finally {
    clearTimeout(timer);
  }
}

// 把上游 SSE 流按事件拆开（data: 行，[DONE] 结束）
async function* sseEvents(bodyStream) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of bodyStream) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buf.startsWith('data:')) yield buf.slice(5).trim();
}

// 非流式：缓冲上游流式结果，合成标准 chat.completion
async function handleNonStream(res, body) {
  const resp = await upstreamChat(body);
  let id = '', created = 0, model = body.model || 'hy4';
  let content = '', reasoning = '';
  let finish_reason = null, usage = null;
  const toolCalls = [];
  for await (const data of sseEvents(resp.body)) {
    if (data === '[DONE]') break;
    let j; try { j = JSON.parse(data); } catch (e) { continue; }
    id = j.id || id; created = j.created || created; model = j.model || model;
    const ch = j.choices && j.choices[0];
    if (ch) {
      const d = ch.delta || {};
      if (d.content) content += d.content;
      if (d.reasoning_content) reasoning += d.reasoning_content;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const i = typeof tc.index === 'number' ? tc.index : 0;
          const acc = toolCalls[i] || (toolCalls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (tc.id) acc.id = tc.id;
          if (tc.type) acc.type = tc.type;
          if (tc.function) {
            if (tc.function.name) acc.function.name += tc.function.name;
            if (tc.function.arguments) acc.function.arguments += tc.function.arguments;
          }
        }
      }
      if (ch.finish_reason) finish_reason = ch.finish_reason;
    }
    if (j.usage) usage = j.usage;
  }
  const calls = toolCalls.filter(Boolean);
  const message = { role: 'assistant', content: calls.length && !content ? null : content };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.length) message.tool_calls = calls;
  sendJson(res, 200, {
    id: id || `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: created || Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finish_reason || 'stop' }],
    usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
}

// 流式：原样透传 SSE
async function handleStream(res, body) {
  const resp = await upstreamChat(body);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  for await (const chunk of resp.body) res.write(chunk);
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (req.method !== 'OPTIONS') {
    const ua = (req.headers['user-agent'] || '').slice(0, 40);
    log(`[req] ${req.method} ${path} ua=${JSON.stringify(ua)}`);
  }

  // CORS（本地网页客户端直接调用用）
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': '*',
    });
    return res.end();
  }
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (path.startsWith('/__bridge/')) {
    return handleBridgeControl(req, res, url, path);
  }

  if (!clientAuthed(req)) return sendJson(res, 401, { error: { message: 'invalid proxy key', type: 'auth_error' } });

  if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
    return sendJson(res, 200, {
      object: 'list',
      data: MODELS.map((m) => ({ id: m, object: 'model', owned_by: 'cloudbase' })),
    });
  }

  const isChat = req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions');
  if (!isChat) return sendJson(res, 404, { error: { message: `not found: ${req.method} ${path}`, type: 'invalid_request_error' } });

  let body;
  try { body = await readBody(req); } catch (e) {
    return sendJson(res, 400, { error: { message: 'invalid JSON body', type: 'invalid_request_error' } });
  }
  if (!Array.isArray(body.messages)) {
    return sendJson(res, 400, { error: { message: 'messages[] is required', type: 'invalid_request_error' } });
  }

  try {
    if (BRIDGE_MODE) {
      await handleBridgeChat(req, res, body);
      return;
    }
    if (body.stream) await handleStream(res, body);
    else await handleNonStream(res, body);
  } catch (e) {
    logErr(`[${new Date().toISOString()}] ${e.message}`);
    if (!res.headersSent) {
      sendJson(res, e.status || 502, { error: { message: e.message, type: 'upstream_error' } });
    } else {
      res.end();
    }
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    logErr(`端口 ${PORT} 已被占用。先关掉旧的反代窗口，或改 config.json 里的 port。`);
    logErr(`查占用: netstat -ano | findstr :${PORT}`);
  } else {
    logErr(`server error: ${e.message}`);
  }
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  log(`CloudBase AI 反代已启动 (bridgeMode=${BRIDGE_MODE ? 'ON' : 'OFF'})`);
  log(`  PID:     ${process.pid}`);
  log(`  上游:   ${UPSTREAM}/v1/ai/cloudbase (env: ${ENV_ID})`);
  log(`  接口:   http://127.0.0.1:${PORT}/v1/chat/completions`);
  log(`  模型:   ${MODELS.join(', ')}`);
  log(`  客户端Key: ${PROXY_KEY ? '已启用 PROXY_KEY 校验' : '未设置（任意Key可用）'}`);
  log(`  日志:   ${LOG_FILE}`);
});

process.on('SIGINT', () => { log('收到 Ctrl+C，退出。'); process.exit(0); });
process.on('SIGTERM', () => { log('收到 SIGTERM，退出。'); process.exit(0); });
