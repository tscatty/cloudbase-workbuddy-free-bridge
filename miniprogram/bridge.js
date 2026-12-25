const cfg = require('./config');
const ENV_ID = cfg.ENV_ID;
const BASE_URL = cfg.BASE_URL;
const POLL_TIMEOUT = cfg.POLL_TIMEOUT;
const SLOT_COUNT = cfg.SLOT_COUNT;

const state = {
  enabled: false,
  connected: false,
  lastPollAt: 0,
  lastPollAgoMs: -1,
  lastError: '',
  runningTasks: 0,
  completed: 0,
  failed: 0,
  lastResult: '',
  logs: [],
};

let appIdCache = '';
let workersStarted = false;
let aiModel = null;
const listeners = new Set();

function nowTime() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function notify() {
  state.lastPollAgoMs = state.lastPollAt ? Date.now() - state.lastPollAt : -1;
  listeners.forEach((fn) => {
    try { fn(state); } catch (e) { /* ignore UI listener errors */ }
  });
}

function pushLog(line) {
  state.logs = [`${nowTime()} ${line}`, ...state.logs].slice(0, 30);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errText(e) {
  if (!e) return 'unknown error';
  const msg = e.message || e.errMsg || String(e);
  const code = e.code || e.errCode || '';
  return code ? `${msg} (code=${code})` : String(msg);
}

function httpJson(method, path, data, timeout) {
  return new Promise((resolve, reject) => {
    const opts = {
      url: BASE_URL + path,
      method,
      timeout: timeout || 30000,
      header: { 'content-type': 'application/json' },
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(res.data || {});
        else reject(new Error(`HTTP ${res.statusCode}: ${JSON.stringify(res.data).slice(0, 200)}`));
      },
      fail: (e) => reject(new Error(e.errMsg || String(e))),
    };
    if (data !== null && data !== undefined) opts.data = data;
    wx.request(opts);
  });
}

function getAiModel() {
  if (!aiModel) {
    wx.cloud.init({ env: ENV_ID, traceUser: false });
    aiModel = wx.cloud.extend.AI.createModel('cloudbase');
  }
  return aiModel;
}

function sanitizeContent(content) {
  if (typeof content === 'string' || content === null || content === undefined) return content;
  if (Array.isArray(content)) {
    const allText = content.every((x) => x && (x.type === 'text' || typeof x.text === 'string') && !x.image_url);
    if (allText) return content.map((x) => x.text || '').join('\n');
  }
  return content;
}

function buildPayload(body) {
  const payload = {};
  const keys = [
    'model', 'temperature', 'top_p', 'max_tokens', 'tools', 'tool_choice',
    'response_format', 'stop', 'presence_penalty', 'frequency_penalty', 'user',
  ];
  keys.forEach((k) => {
    if (body[k] !== undefined && body[k] !== null) payload[k] = body[k];
  });
  if (!payload.model) payload.model = 'hy4-flash';
  if (!payload.max_tokens && body.max_completion_tokens) payload.max_tokens = body.max_completion_tokens;
  payload.messages = (Array.isArray(body.messages) ? body.messages : []).map((m) => {
    const clean = { role: m.role === 'developer' ? 'system' : m.role };
    clean.content = sanitizeContent(m.content);
    if (m.tool_calls && m.tool_calls.length) clean.tool_calls = m.tool_calls;
    if (m.tool_call_id) clean.tool_call_id = m.tool_call_id;
    if (m.name) clean.name = m.name;
    return clean;
  });
  return payload;
}

function extractEventData(ev) {
  if (ev === null || ev === undefined) return '';
  if (typeof ev === 'string') return ev;
  if (typeof ev.data === 'string') return ev.data;
  if (ev.json) return JSON.stringify(ev.json);
  try { return JSON.stringify(ev); } catch (e) { return String(ev); }
}

// 超时/网络类错误才值得重试；业务错误（如额度耗尽、参数错）直接抛
function isRetryableErr(msg) {
  const s = String(msg || '').toLowerCase();
  if (s.indexOf('timeout') >= 0 || s.indexOf('timed out') >= 0) return true;
  if (s.indexOf('request:fail') >= 0 && (s.indexOf('abort') >= 0 || s.indexOf('fail') >= 0) && s.indexOf('http') < 0) return true;
  return false;
}

// generateText 底层是原生 wx.request，默认 60s 超时；
// 传 timeout 参数可放宽该限制（实测有效，非流式任务能跑超 60 秒），并对超时自动重试。
async function genWithRetry(model, payload, maxTries) {
  const tries = maxTries || 3;
  let lastErr = null;
  for (let i = 1; i <= tries; i++) {
    try {
      return await model.generateText(Object.assign({}, payload, { timeout: 180000 }));
    } catch (e) {
      lastErr = e;
      const msg = errText(e);
      const retryable = isRetryableErr(msg);
      pushLog('generateText 第 ' + i + '/' + tries + ' 次失败: ' + msg + (retryable && i < tries ? '，准备重试' : ''));
      if (!retryable || i === tries) throw e;
      await sleep(2000 * i);
    }
  }
  throw lastErr;
}

async function runTask(task) {
  state.runningTasks += 1;
  const tag = `${task.id.slice(-6)} (${(task.body && task.body.model) || ''})`;
  pushLog(`开始任务 ${tag}`);
  notify();
  try {
    const payload = buildPayload(task.body || {});
    const model = getAiModel();
    const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
    if (task.stream && !hasTools) {
      const sres = await model.streamText({ data: payload });
      const stream = sres && sres.eventStream;
      if (!stream || !stream[Symbol.asyncIterator]) throw new Error('streamText 未返回 eventStream');
      const it = stream[Symbol.asyncIterator]();
      let buf = [];
      let lastFlush = Date.now();
      let chain = Promise.resolve();
      let postError = null;

      const flush = () => {
        if (!buf.length) return Promise.resolve();
        const batch = buf;
        buf = [];
        lastFlush = Date.now();
        chain = chain.then(() => httpJson('POST', '/__bridge/chunk', { taskId: task.id, events: batch }, 30000))
          .catch((e) => { postError = e; });
        return chain;
      };

      while (true) {
        const next = await Promise.race([
          it.next(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('流式读取单步超时(120s)')), 120000)),
        ]);
        if (next.done) break;
        const d = extractEventData(next.value);
        if (!d || d === '[DONE]') continue;
        buf.push(d);
        if (buf.length >= 6 || Date.now() - lastFlush > 200) await flush();
      }
      await flush();
      await chain;
      if (postError) throw postError;
      await httpJson('POST', '/__bridge/done', { taskId: task.id, ok: true }, 30000);
    } else {
      const result = await genWithRetry(model, payload, 3);
      await httpJson('POST', '/__bridge/done', { taskId: task.id, ok: true, result }, 30000);
    }
    state.completed += 1;
    pushLog(`完成任务 ${tag}`);
  } catch (e) {
    state.failed += 1;
    const msg = errText(e);
    pushLog(`任务失败 ${tag}: ${msg}`);
    try {
      await httpJson('POST', '/__bridge/done', { taskId: task.id, ok: false, error: msg, status: 502 }, 15000);
    } catch (postErr) {
      pushLog(`回传失败结果异常: ${errText(postErr)}`);
    }
  } finally {
    state.runningTasks -= 1;
    notify();
  }
}

async function workerLoop(slot) {
  const appId = (wx.getAccountInfoSync().miniProgram || {}).appId || appIdCache || 'mp';
  const workerId = `${appId}-s${slot}`;
  while (state.enabled) {
    try {
      const resp = await httpJson('GET', `/__bridge/poll?workerId=${encodeURIComponent(workerId)}`, null, POLL_TIMEOUT);
      state.connected = true;
      state.lastPollAt = Date.now();
      state.lastError = '';
      notify();
      if (resp && resp.task && resp.task.id) {
        await runTask(resp.task);
      }
    } catch (e) {
      state.connected = false;
      state.lastError = errText(e);
      pushLog(`轮询异常(slot ${slot}): ${state.lastError}`);
      notify();
      await sleep(2000);
    }
  }
}

function startBridge() {
  state.enabled = true;
  appIdCache = (wx.getAccountInfoSync().miniProgram || {}).appId || '';
  if (!workersStarted) {
    workersStarted = true;
    for (let i = 0; i < SLOT_COUNT; i += 1) {
      workerLoop(i);
    }
  }
  pushLog(`桥接已启动，worker 并发槽 ${SLOT_COUNT} 个`);
  notify();
}

function stopBridge() {
  state.enabled = false;
  state.connected = false;
  pushLog('桥接已停止（进行中的轮询最多 20 秒自然结束）');
  notify();
}

async function selfTest() {
  const model = getAiModel();
  const r = await model.generateText({
    model: 'hy4-flash',
    messages: [{ role: 'user', content: '只回复四个字：桥接正常' }],
  });
  const content = r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content;
  return { content: content || '', usage: r && r.usage };
}

function onChange(fn) {
  listeners.add(fn);
  fn(state);
  return () => listeners.delete(fn);
}

module.exports = { state, startBridge, stopBridge, selfTest, onChange };
