#!/usr/bin/env node
/**
 * Free DuckDuck API — local multi-protocol router.
 *
 * Keeps one stable base URL (http://127.0.0.1:4191) in front of N upstream
 * "lanes". A lane is any OpenAI-compatible endpoint that can serve the model,
 * plus the credential file that unlocks it. The router:
 *   - fails over on 401/402/403/404/408/429/5xx and network errors,
 *   - cools a failing lane down (60s -> 5m -> 15m -> 1h),
 *   - deprioritises a lane whose remaining quota (quota.json, written by
 *     probe.mjs) is under FD_MIN_REMAINING_PCT (default 20),
 *   - passes response bytes through untouched (streaming included).
 *
 * Client endpoints:
 *   POST /v1/chat/completions   OpenAI Chat Completions (OMP, Pi, any OpenAI client)
 *   POST /v1/responses          OpenAI Responses API (Codex CLI) — translated
 *   POST /v1/messages           Anthropic Messages API (Claude Code) — translated
 *   POST /v1/messages/count_tokens
 *   GET  /v1/models, GET /health
 *
 * Every lane speaks Chat Completions; the router translates the Anthropic and
 * Responses protocols to it and streams the translated events back.
 *
 * It never invents a completion: if every lane fails, the client gets the
 * upstream errors. It never creates accounts or mints credentials.
 *
 * Transport is node:http/https, not fetch: the WHATWG bad-port list blocks
 * port 4190 (the local dani-free lane) and fetch ignores the system CA bundle.
 *
 * Env: FD_PORT (4191), FD_HOST (127.0.0.1), FD_LANE_TIMEOUT_MS (180000),
 *      FD_MIN_REMAINING_PCT (20).
 */
import http from 'node:http';
import { Readable } from 'node:stream';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WEB_SEARCH_TOOL, searchMode, hasWebSearchTool, looksLikeItNeedsSearch, runWebSearch, searchContextMessage, lastUserText } from './websearch.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.FD_PORT || 4191);
const HOST = '127.0.0.1';
const LANES_PATH = path.join(ROOT, 'lanes.json');
const STATE_PATH = path.join(ROOT, 'state.json');
const QUOTA_PATH = path.join(ROOT, 'quota.json');
const TIMEOUT_MS = Number(process.env.FD_LANE_TIMEOUT_MS || 180_000);
// 4190 belongs to the local Dani Free / OpenCode proxy. The two cooperate:
// the router reaches that proxy as the `dani-free` lane, and the proxy can
// reach the router at 4191. Binding 4190 here would make them fight for it.
const PEER_PORTS = new Set([4190, 4187]);
const MIN_REMAINING = Number(process.env.FD_MIN_REMAINING_PCT || 20);
const MAX_BODY = 32 * 1024 * 1024;
const COOLDOWNS = [60_000, 300_000, 900_000, 3_600_000];
// Statuses that mean "this lane is unusable right now", not "your request is bad".
const FAIL_STATUS = new Set([401, 402, 403, 404, 408, 409, 425, 429, 500, 502, 503, 504, 529]);

// The machine's TLS roots (the ones curl uses). Node's bundled store can lag.
const CA_BUNDLE = ['/etc/ssl/cert.pem', '/opt/homebrew/etc/ca-certificates/cert.pem']
  .find((p) => { try { return fs.statSync(p).size > 0; } catch { return false; } });
const CA = CA_BUNDLE ? fs.readFileSync(CA_BUNDLE, 'utf8') : undefined;

const readJson = (p, fallback) => {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
};
const writeJson = (p, value) => {
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, p);
};
const newId = (prefix) => `${prefix}_${randomUUID().replace(/-/g, '')}`;

let lanesCache = { mtime: 0, lanes: [] };
function lanes() {
  let st;
  try { st = fs.statSync(LANES_PATH); } catch { return []; }
  if (st.mtimeMs !== lanesCache.mtime) {
    const doc = readJson(LANES_PATH, { lanes: [] });
    lanesCache = { mtime: st.mtimeMs, lanes: (doc.lanes || []).filter((l) => l.enabled !== false) };
  }
  // A lane that needs a key it does not have is not "unavailable right now":
  // it is not configured. Skipping it keeps failover from burning a cooldown
  // on it and keeps "all lanes failed" honest on a fresh install.
  return lanesCache.lanes.filter((l) => {
    if (!(l.auth === 'none' || !!laneKey(l))) return false;
    // A lane pointing back at this router would recurse; treat it as misconfigured.
    try {
      const u = new URL(l.baseUrl);
      const local = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname);
      if (local && Number(u.port || 80) === PORT) return false;
    } catch { return false; }
    return true;
  });
}

let quotaCache = { mtime: 0, doc: {} };
function quotaDoc() {
  let st;
  try { st = fs.statSync(QUOTA_PATH); } catch { return {}; }
  if (st.mtimeMs !== quotaCache.mtime) quotaCache = { mtime: st.mtimeMs, doc: readJson(QUOTA_PATH, {}) };
  return quotaCache.doc;
}
const remainingPct = (name) => {
  const value = quotaDoc()?.lanes?.[name]?.remainingPct;
  return typeof value === 'number' ? value : null;
};
// Metered lanes are excluded unless explicitly allowed: the default promise is
// "this router does not spend money".
const allowBillable = () => process.env.FD_ALLOW_BILLABLE === '1';

let state = readJson(STATE_PATH, { lanes: {} });
let stateMtime = (() => { try { return fs.statSync(STATE_PATH).mtimeMs; } catch { return 0; } })();
function saveState() {
  writeJson(STATE_PATH, state);
  try { stateMtime = fs.statSync(STATE_PATH).mtimeMs; } catch { stateMtime = 0; }
}
/** Pick up an external reset (`duck reset`) without a restart. */
function reloadState() {
  try {
    const m = fs.statSync(STATE_PATH).mtimeMs;
    if (m !== stateMtime) { state = readJson(STATE_PATH, { lanes: {} }); stateMtime = m; }
  } catch { /* missing file: keep memory */ }
}
const laneState = (name) => (state.lanes[name] ||= { fails: 0, cooldownUntil: 0 });
function markOk(name) {
  const s = laneState(name);
  s.fails = 0;
  s.cooldownUntil = 0;
  s.lastOkAt = Date.now();
  s.lastError = null;
  saveState();
}
function markFail(name, reason) {
  const s = laneState(name);
  s.fails = (s.fails || 0) + 1;
  s.lastError = String(reason).slice(0, 300);
  s.lastFailAt = Date.now();
  s.cooldownUntil = Date.now() + COOLDOWNS[Math.min(s.fails - 1, COOLDOWNS.length - 1)];
  saveState();
}

function laneKeyPath(lane) {
  const raw = String(lane.apiKeyFile || '').replace(/^~/, process.env.HOME || '');
  return path.isAbsolute(raw) ? raw : path.join(ROOT, raw);
}
function laneKey(lane) {
  if (lane.apiKey) return lane.apiKey;
  if (lane.apiKeyFile) {
    try { return fs.readFileSync(laneKeyPath(lane), 'utf8').trim(); } catch { return ''; }
  }
  return '';
}

/** Lowest rank wins: healthy + enough quota first, then lower priority number. */
function rank(list) {
  const now = Date.now();
  return list
    .map((lane) => {
      const s = state.lanes[lane.name] || {};
      let score = 0;
      if ((s.cooldownUntil || 0) > now) score += 2;
      const rem = remainingPct(lane.name);
      if (rem !== null && rem < MIN_REMAINING) score += 1;
      return { lane, score };
    })
    .sort((a, b) => a.score - b.score || (a.lane.priority ?? 100) - (b.lane.priority ?? 100))
    .map((x) => x.lane);
}

function pickModel(lane, requested) {
  const wanted = String(requested || '').replace(/^duckduck\//, '');
  if (!wanted || wanted === 'auto') return lane.defaultModel || lane.models?.[0];
  const models = lane.models || [];
  if (models.includes(wanted)) return wanted;
  const base = wanted.replace(/-(free|uncensored|1214|1017)$/, '');
  const hit = models.find(id => id === `${wanted}:free` || id === `${wanted}-free`)
    || models.find((id) => id === base || id.includes(base) || base.includes(id));
  return hit || lane.defaultModel || models[0];
}

const isPeerLane = (lane) => {
  try {
    const u = new URL(lane.baseUrl);
    const local = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname);
    return local && PEER_PORTS.has(Number(u.port || 80));
  } catch { return false; }
};
const hopOf = (headers) => Number(headers['x-fd-hop'] || 0) || 0;

function laneHeaders(lane, clientHeaders) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'free-duckduck/1.0' };
  headers['x-fd-hop'] = String(hopOf(clientHeaders) + 1);
  headers.accept = clientHeaders.accept === 'text/event-stream' ? 'text/event-stream' : 'application/json';
  const key = laneKey(lane);
  if (lane.auth !== 'none' && key) headers.authorization = `Bearer ${key}`;
  if (lane.headers) Object.assign(headers, lane.headers);
  return headers;
}

/** POST through node:http(s); resolves with the IncomingMessage (status + stream). */
function post(url, headers, payload, onAbort) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const secure = target.protocol === 'https:';
    const options = {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (secure ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: { ...headers, 'content-length': Buffer.byteLength(payload) },
      ...(secure && CA ? { ca: CA } : {}),
    };
    const req = (secure ? https : http).request(options, resolve);
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('ETIMEOUT')));
    req.on('error', reject);
    if (onAbort) onAbort(() => req.destroy(new Error('ECLIENTCLOSED')));
    req.end(payload);
  });
}

const readText = (stream, cap = 4096) =>
  new Promise((resolve) => {
    let text = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { if (text.length < cap) text += chunk; });
    stream.on('end', () => resolve(text.slice(0, cap)));
    stream.on('error', () => resolve(text.slice(0, cap)));
  });

const readAll = (stream) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });

/** Line-oriented SSE reader for an OpenAI-style upstream stream (`data: ...`). */
function sseDataLines() {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      const out = [];
      let i;
      while ((i = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, i).replace(/\r$/, '');
        buffer = buffer.slice(i + 1);
        if (line.startsWith('data:')) out.push(line.slice(5).trim());
      }
      return out;
    },
    flush() {
      const rest = buffer.trim();
      buffer = '';
      return rest.startsWith('data:') ? [rest.slice(5).trim()] : [];
    },
  };
}

function send(res, status, body, type = 'application/json') {
  if (res.headersSent) return;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(text);
}

function sendError(res, style, status, message, type = 'api_error', hint) {
  if (style === 'anthropic') {
    return send(res, status, { type: 'error', error: { type, message } });
  }
  return send(res, status, { error: { message, type, ...(hint ? { hint } : {}) } });
}

function readBody(req, res, onBody, style = 'openai') {
  let size = 0;
  const chunks = [];
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY) { req.destroy(); return; }
    chunks.push(chunk);
  });
  req.on('end', async () => {
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(raw);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError();
      await onBody(raw);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      const bad = error instanceof SyntaxError || error instanceof TypeError;
      sendError(res, style, bad ? 400 : 502, bad ? 'invalid request body' : 'upstream failed', bad ? 'invalid_request_error' : 'api_error');
    }
  });
  req.on('error', () => sendError(res, style, 400, 'request read error', 'invalid_request_error'));
}

// A proxy can send a role-only preamble, then an error in a 200 stream.
async function* checkedStream(source) {
  source.setEncoding('utf8');
  const reader = sseDataLines();
  let pending = '';
  let committed = false;
  let finished = false;
  for await (const chunk of source) {
    for (const data of reader.push(chunk)) {
      if (!data) continue;
      if (data === '[DONE]') {
        if (!committed) throw new Error('empty upstream stream');
        yield 'data: [DONE]\n\n';
        return;
      }
      const frame = JSON.parse(data);
      if (frame.error || frame.type === 'error') throw new Error('upstream stream error');
      const choice = frame.choices?.[0];
      const delta = choice?.delta;
      if (choice?.finish_reason) finished = true;
      const line = `data: ${data}\n\n`;
      if (!committed) {
        pending += line;
        if (pending.length > MAX_BODY) throw new Error('oversized stream preamble');
        if (!delta?.content && !delta?.tool_calls?.length && !delta?.function_call && !delta?.refusal && !finished) continue;
        committed = true;
        yield pending;
        pending = '';
      } else yield line;
    }
  }
  if (!finished) throw new Error('truncated upstream stream');
}

async function handleChat(req, res, raw) {
  const body = JSON.parse(raw);
  if (searchMode(req.headers) === 'off') return handleChatPlain(req, res, body);
  return handleChatWithSearch(req, res, body);
}

/**
 * Web search for lanes that do not ship it.
 *
 * Two shapes, chosen by what the client sent:
 *
 * - The client already declares tools, so it speaks the tool protocol: the router adds
 *   web_search, runs it when the model asks, feeds the result back, and returns the final
 *   answer with x-fd-search: <n> naming how many searches ran. Non-streaming only, because
 *   a tool call arriving mid-stream cannot be answered without breaking the client's turn.
 * - The client sends no tools (a plain chat, or the phone brain whose contract is its own
 *   action format): the router runs the search up front and injects the results as a system
 *   message. Works identically for stream and non-stream, and needs no tool support in the
 *   model at all, which is the whole point on a free DeepSeek lane.
 */
async function handleChatWithSearch(req, res, body) {
  const mode = searchMode(req.headers);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const query = lastUserText(messages);
  const want = mode === 'force' || (mode === 'auto' && looksLikeItNeedsSearch(query));
  if (!want || hasWebSearchTool(body)) return handleChatPlain(req, res, body);

  const clientSpeaksTools = Array.isArray(body.tools) && body.tools.length > 0;
  if (!clientSpeaksTools || body.stream) {
    const result = await runWebSearch(query);
    return handleChatPlain(req, res, { ...body, messages: [searchContextMessage(result), ...messages] }, [result]);
  }

  const tools = [...body.tools, WEB_SEARCH_TOOL];
  const performed = [];
  let msgs = messages;
  for (let round = 0; round <= 2; round++) {
    const build = (model) => ({ ...body, model, messages: msgs, tools, stream: false });
    const meta = await openUpstream(req, res, String(body.model || 'auto'), build, { stream: false });
    if (!meta) return;
    let text;
    try { text = await readAll(meta.upstream); } catch { if (!res.destroyed) sendError(res, 'openai', 502, 'upstream read failed'); return; }
    let json = null;
    try { json = JSON.parse(text); } catch { /* fall through, return it untouched */ }
    const message = json?.choices?.[0]?.message;
    const rawCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const calls = rawCalls
      .map((c, i) => ({
        id: c.id || `call_${i}`,
        name: c.function?.name || c.name || '',
        args: c.function?.arguments ?? c.arguments ?? '{}',
      }))
      .filter((c) => c.name === 'web_search');

    if (!calls.length || round === 2) {
      if (!res.headersSent) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'x-fd-lane': meta.lane.name,
          'x-fd-model': meta.upstreamModel,
          'x-fd-ms': String(Date.now() - meta.started),
          'x-fd-search': String(performed.length),
        });
      }
      res.end(text);
      return;
    }

    msgs = [...msgs, {
      role: 'assistant',
      content: message.content || '',
      tool_calls: rawCalls.map((c, i) => ({
        id: c.id || `call_${i}`,
        type: 'function',
        function: { name: c.function?.name || c.name || '', arguments: typeof (c.function?.arguments ?? c.arguments) === 'string' ? (c.function?.arguments ?? c.arguments) : JSON.stringify(c.function?.arguments ?? c.arguments ?? {}) },
      })),
    }];
    for (const call of calls) {
      let args = {};
      try { args = typeof call.args === 'string' ? JSON.parse(call.args) : call.args; } catch { args = {}; }
      const result = await runWebSearch(args?.query, args?.limit);
      performed.push({ query: args?.query, ok: result.ok, provider: result.provider, attempts: result.attempts });
      msgs = [...msgs, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) }];
    }
  }
}

async function handleChatPlain(req, res, body, performed) {
  const stream = Boolean(body.stream);
  const meta = await openUpstream(req, res, String(body.model || 'auto'), model => ({ ...body, model }), { stream });
  if (!meta) return;
  const { upstream, lane, upstreamModel, started } = meta;
  res.writeHead(200, {
    'content-type': stream ? 'text/event-stream' : 'application/json',
    'cache-control': 'no-store',
    'x-fd-lane': lane.name,
    'x-fd-model': upstreamModel,
    'x-fd-ms': String(Date.now() - started),
    ...(performed ? { 'x-fd-search': String(performed.length) } : {}),
  });
  upstream.on('error', () => {
    if (!res.destroyed) res.end('data: {"error":{"message":"upstream stream interrupted"}}\n\ndata: [DONE]\n\n');
  });
  upstream.pipe(res);
}

/**
 * Shared lane selection + failover for all endpoints.
 * `buildChatBody(upstreamModel)` returns the OpenAI chat-completions body.
 * Resolves with { lane, upstream, upstreamModel, started } or null after
 * writing the error response.
 */
async function openUpstream(req, res, requested, buildChatBody, { stream, style = 'openai' }) {
  reloadState();
  const allLanes = lanes();
  if (!allLanes.length) { sendError(res, style, 503, 'no lanes in lanes.json'); return null; }
  const pinName = requested.includes('/') ? requested.split('/')[0] : null;
  const pin = pinName ? allLanes.find((l) => l.name === pinName) : null;
  let order;
  let wanted = requested;
  if (pin) {
    if (pin.billable && !allowBillable()) {
      sendError(res, style, 403, `lane ${pin.name} is metered (billable) and FD_ALLOW_BILLABLE is not 1`, 'billing_error');
      return null;
    }
    order = [pin];
    wanted = requested.slice(pinName.length + 1);
  } else {
    const now = Date.now();
    const hasTools = buildChatBody(requested).tools?.length;
    const explicitDeepSeek = /(^|\/)deepseek-/i.test(requested);
    // A request that already passed through the local proxy must not be sent
    // back to it: proxy -> router -> proxy would recurse until timeouts.
    const fromPeer = hopOf(req.headers) >= 1;
    const usable = allLanes.filter(l => (!fromPeer || !isPeerLane(l))
      && (!l.billable || allowBillable())
      && !(state.lanes[l.name]?.cooldownUntil > now)
      && !(l.textOnly && hasTools)
      && (!explicitDeepSeek || l.aliases?.includes(requested)
        || l.models?.some(id => id === requested || id === `${requested}:free` || id === `${requested}-free`)));
    if (!usable.length) {
      sendError(res, style, 503, `No available provider for ${requested}. Check duck status for quota and cooldowns; auto may use a different model.`);
      return null;
    }
    order = rank(usable);
  }
  const failures = [];
  const laneReqHeaders = { ...req.headers, accept: stream ? 'text/event-stream' : 'application/json' };
  for (const lane of order) {
    const upstreamModel = pickModel(lane, wanted === 'auto' ? '' : wanted);
    const chatBody = buildChatBody(upstreamModel);
    if (lane.safetyIdentifier) chatBody.safety_identifier = lane.safetyIdentifier;
    if (lane.extraBody && typeof lane.extraBody === 'object') Object.assign(chatBody, lane.extraBody);
    const payload = JSON.stringify(chatBody);
    const started = Date.now();
    let abort;
    const cancel = () => abort?.();
    res.once('close', cancel);
    try {
      const upstream = await post(
        `${lane.baseUrl.replace(/\/+$/, '')}/chat/completions`,
        laneHeaders(lane, laneReqHeaders),
        payload, fn => { abort = fn; },
      );
      if (upstream.statusCode >= 300) {
        const text = await readText(upstream, 2048);
        failures.push(`${lane.name}:${upstream.statusCode}`);
        const retryable = FAIL_STATUS.has(upstream.statusCode) || /quota|balance|credit|exhaust|limit/i.test(text);
        if (retryable) { markFail(lane.name, `${upstream.statusCode} ${text.slice(0, 200)}`); continue; }
        const ct = upstream.headers['content-type'] || 'application/json';
        if (style === 'anthropic') {
          let message = text;
          try { message = JSON.parse(text)?.error?.message || text; } catch {}
          sendError(res, style, upstream.statusCode, message.slice(0, 500), 'api_error');
        } else {
          send(res, upstream.statusCode, text, ct);
        }
        return null;
      }
      let output;
      if (stream) {
        const events = checkedStream(upstream);
        const first = await events.next();
        output = Readable.from((async function* () {
          yield first.value;
          yield* events;
        })(), { objectMode: false });
        output.once('error', () => {
          if (!res.destroyed) markFail(lane.name, 'stream interrupted after output');
        });
      } else {
        const raw = await readAll(upstream);
        const json = JSON.parse(raw);
        if (json.error || !json.choices?.[0]?.message) throw new Error('invalid completion');
        output = Readable.from([raw], { objectMode: false });
      }
      res.once('close', () => { output.destroy(); upstream.destroy(); });
      markOk(lane.name);
      return { lane, upstream: output, upstreamModel, started };
    } catch (err) {
      abort?.();
      if (res.destroyed) return null;
      failures.push(`${lane.name}:${err.code || err.name || 'error'}`);
      markFail(lane.name, err instanceof SyntaxError ? 'malformed upstream data' : String(err.message || err));
    } finally {
      res.off('close', cancel);
    }
  }
  // A fresh install has no keys: the only ready lanes are the local proxies,
  // and on a machine that does not run one every request ends in ECONNREFUSED.
  // Say that plainly instead of reporting a broken router.
  const ready = lanes();
  if (!ready.some((l) => !isPeerLane(l)) && failures.length && failures.every((f) => /:(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEOUT)$/.test(f))) {
    sendError(res, style, 503, 'no provider key configured: no lane has a key yet and no local model proxy is listening', 'no_provider',
      'add one: duck add --name kado --base https://api.kado.so/v1 --model kado --key-file ~/kado.key  (README: Where each key comes from)');
    return null;
  }
  const excluded = lanes().filter((l) => l.billable && !allowBillable()).map((l) => l.name);
  sendError(res, style, 502, `all lanes failed: ${failures.join(', ') || 'none usable'}`, 'upstream_error', excluded.length
    ? `run duck probe; metered lanes excluded: ${excluded.join(', ')} (FD_ALLOW_BILLABLE=1 to allow)`
    : 'run: duck probe');
  return null;
}

/* ============================ Anthropic Messages API ============================ */

function anthropicToChat(body) {
  const messages = [];
  if (body.system != null) {
    const sys = Array.isArray(body.system)
      ? body.system.map((b) => (typeof b === 'string' ? b : b.text || '')).join('\n')
      : String(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }
  for (const m of body.messages || []) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const blocks = typeof m.content === 'string'
      ? [{ type: 'text', text: m.content }]
      : Array.isArray(m.content) ? m.content : [];
    if (role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
      const toolCalls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({
        id: String(b.id || newId('call')),
        type: 'function',
        function: { name: b.name || 'tool', arguments: JSON.stringify(b.input ?? {}) },
      }));
      if (text || toolCalls.length) {
        const msg = { role: 'assistant', content: text || null };
        if (toolCalls.length) msg.tool_calls = toolCalls;
        if (msg.content === null && !toolCalls.length) msg.content = '';
        messages.push(msg);
      }
    } else {
      const parts = [];
      for (const b of blocks) {
        if (!b) continue;
        if (b.type === 'text') parts.push({ type: 'text', text: b.text || '' });
        else if (b.type === 'image' && b.source?.type === 'base64') {
          parts.push({ type: 'image_url', image_url: { url: `data:${b.source.media_type || 'image/png'};base64,${b.source.data || ''}` } });
        } else if (b.type === 'image' && b.source?.type === 'url') {
          parts.push({ type: 'image_url', image_url: { url: b.source.url || '' } });
        } else if (b.type === 'tool_result') {
          let out = b.content;
          if (Array.isArray(out)) out = out.map((x) => (typeof x === 'string' ? x : x.text || '')).join('\n');
          if (typeof out !== 'string') out = JSON.stringify(out ?? '');
          messages.push({ role: 'tool', tool_call_id: b.tool_use_id, content: out });
        }
      }
      if (parts.length === 1 && parts[0].type === 'text') messages.push({ role: 'user', content: parts[0].text });
      else if (parts.length) messages.push({ role: 'user', content: parts });
    }
  }
  const chat = { messages, stream: Boolean(body.stream) };
  if (body.max_tokens != null) chat.max_tokens = body.max_tokens;
  if (body.temperature != null) chat.temperature = body.temperature;
  if (body.top_p != null) chat.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) chat.stop = body.stop_sequences;
  if (Array.isArray(body.tools)) {
    const tools = body.tools.filter((t) => t && t.name).map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description || '', parameters: t.input_schema || { type: 'object', properties: {} } },
    }));
    if (tools.length) chat.tools = tools;
  }
  if (body.tool_choice) {
    const tc = body.tool_choice;
    if (tc.type === 'auto') chat.tool_choice = 'auto';
    else if (tc.type === 'any') chat.tool_choice = 'required';
    else if (tc.type === 'none') chat.tool_choice = 'none';
    else if (tc.type === 'tool' && tc.name) chat.tool_choice = { type: 'function', function: { name: tc.name } };
  }
  return chat;
}

function stopReasonFromFinish(finish, hasTools) {
  if (hasTools || finish === 'tool_calls' || finish === 'function_call') return 'tool_use';
  if (finish === 'length') return 'max_tokens';
  return 'end_turn';
}

function sanitizeToolId(id) {
  return String(id || newId('toolu')).replace(/[^a-zA-Z0-9_-]/g, '');
}

function chatToAnthropic(json, requestedModel) {
  const choice = json.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];
  if (typeof msg.content === 'string' && msg.content.length) content.push({ type: 'text', text: msg.content });
  for (const tc of msg.tool_calls || []) {
    let input = {};
    try { input = JSON.parse(tc.function?.arguments || '{}'); } catch {}
    content.push({
      type: 'tool_use',
      id: sanitizeToolId(tc.id),
      name: tc.function?.name || 'tool',
      input,
    });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    id: json.id ? `msg_${String(json.id).replace(/[^a-zA-Z0-9_-]/g, '')}` : newId('msg'),
    type: 'message',
    role: 'assistant',
    model: requestedModel || json.model || 'auto',
    content,
    stop_reason: stopReasonFromFinish(choice.finish_reason, (msg.tool_calls || []).length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: json.usage?.prompt_tokens ?? 0,
      output_tokens: json.usage?.completion_tokens ?? 0,
    },
  };
}

function anthropicStream(res, upstream, requestedModel, meta) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-fd-lane': meta.lane,
    'x-fd-model': meta.upstreamModel,
    'x-fd-ms': String(Date.now() - meta.started),
    ...(meta.search ? { 'x-fd-search': String(meta.search) } : {}),
  });
  res.flushHeaders?.();
  const messageId = newId('msg');
  const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  let started = false;
  let blockIndex = -1;
  let textBlockIndex = null;
  const openBlocks = new Set();
  const toolBlocks = new Map(); // openai tool index -> content block index
  let finishReason = null;
  let sawUsage = null;
  let outputChars = 0;
  let closed = false;

  const ensureStart = () => {
    if (started) return;
    started = true;
    emit('message_start', {
      type: 'message_start',
      message: {
        id: messageId, type: 'message', role: 'assistant', model: requestedModel,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: sawUsage?.prompt_tokens ?? 0, output_tokens: 0 },
      },
    });
  };
  const closeBlock = (index) => {
    if (openBlocks.delete(index)) emit('content_block_stop', { type: 'content_block_stop', index });
    if (textBlockIndex === index) textBlockIndex = null;
  };
  const closeAll = () => { for (const index of [...openBlocks]) closeBlock(index); };
  const openText = () => {
    if (textBlockIndex !== null && openBlocks.has(textBlockIndex)) return;
    closeAll();
    blockIndex += 1;
    textBlockIndex = blockIndex;
    openBlocks.add(blockIndex);
    emit('content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } });
  };
  const handleChunk = (json) => {
    if (json.usage) sawUsage = json.usage;
    ensureStart();
    const choice = json.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};
    const text = delta.content;
    if (typeof text === 'string' && text) {
      openText();
      outputChars += text.length;
      emit('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text } });
    }
    for (const tc of delta.tool_calls || []) {
      const ti = tc.index ?? 0;
      if (!toolBlocks.has(ti)) {
        closeAll();
        blockIndex += 1;
        toolBlocks.set(ti, blockIndex);
        const id = sanitizeToolId(tc.id);
        openBlocks.add(blockIndex);
        emit('content_block_start', {
          type: 'content_block_start', index: blockIndex,
          content_block: { type: 'tool_use', id, name: tc.function?.name || 'tool', input: {} },
        });
      }
      const cbIndex = toolBlocks.get(ti);
      const partial = tc.function?.arguments;
      if (partial) {
        outputChars += partial.length;
        emit('content_block_delta', { type: 'content_block_delta', index: cbIndex, delta: { type: 'input_json_delta', partial_json: partial } });
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    ensureStart();
    closeAll();
    const hasTools = toolBlocks.size > 0;
    emit('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReasonFromFinish(finishReason, hasTools), stop_sequence: null },
      usage: { output_tokens: sawUsage?.completion_tokens ?? Math.ceil(outputChars / 4) },
    });
    emit('message_stop', { type: 'message_stop' });
    res.end();
  };

  const reader = sseDataLines();
  upstream.setEncoding('utf8');
  res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
  upstream.on('data', (chunk) => {
    for (const data of reader.push(chunk)) {
      if (data === '[DONE]') { finish(); return; }
      try { handleChunk(JSON.parse(data)); } catch { /* skip malformed chunk */ }
    }
  });
  upstream.on('end', () => {
    for (const data of reader.flush()) {
      if (data === '[DONE]') continue;
      try { handleChunk(JSON.parse(data)); } catch {}
    }
    finish();
  });
  upstream.on('error', (err) => {
    if (closed) return;
    closed = true;
    emit('error', { type: 'error', error: { type: 'api_error', message: String(err.message || err) } });
    res.end();
  });
}

/**
 * Search up front and hand the results over as a system message.
 *
 * Used by the translated endpoints (/v1/messages, /v1/responses) and by any client that does not
 * speak the tool protocol. Nothing is added when the search is off, unwanted, or the client brought
 * its own web_search tool.
 */
async function withSearch(req, chat) {
  const mode = searchMode(req.headers);
  if (mode === 'off' || hasWebSearchTool(chat)) return { chat, performed: null };
  const query = lastUserText(chat.messages || []);
  const want = mode === 'force' || (mode === 'auto' && looksLikeItNeedsSearch(query));
  if (!want) return { chat, performed: null };
  const result = await runWebSearch(query);
  return { chat: { ...chat, messages: [searchContextMessage(result), ...(chat.messages || [])] }, performed: [result] };
}

async function handleAnthropic(req, res, raw) {
  let body;
  try { body = JSON.parse(raw); } catch { return sendError(res, 'anthropic', 400, 'invalid JSON body', 'invalid_request_error'); }
  const requested = String(body.model || 'auto');
  const { chat, performed } = await withSearch(req, anthropicToChat(body));
  const stream = Boolean(body.stream);
  const meta = await openUpstream(req, res, requested, (model) => ({ ...chat, model, stream }), { stream, style: 'anthropic' });
  if (!meta) return;
  if (!stream) {
    try {
      const text = await readAll(meta.upstream);
      let json;
      try { json = JSON.parse(text); } catch {
        return sendError(res, 'anthropic', 502, `upstream returned non-JSON: ${text.slice(0, 200)}`, 'api_error');
      }
      const out = chatToAnthropic(json, requested);
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-fd-lane': meta.lane.name,
        'x-fd-model': meta.upstreamModel,
        'x-fd-ms': String(Date.now() - meta.started),
        ...(performed ? { 'x-fd-search': String(performed.length) } : {}),
      });
      res.end(JSON.stringify(out));
    } catch (err) {
      sendError(res, 'anthropic', 502, String(err.message || err), 'api_error');
    }
    return;
  }
  anthropicStream(res, meta.upstream, requested, { lane: meta.lane.name, upstreamModel: meta.upstreamModel, started: meta.started, search: performed?.length ?? 0 });
}

function handleCountTokens(req, res, raw) {
  let body;
  try { body = JSON.parse(raw); } catch { return sendError(res, 'anthropic', 400, 'invalid JSON body', 'invalid_request_error'); }
  const text = `${JSON.stringify(body.system ?? '')}${JSON.stringify(body.messages ?? [])}${JSON.stringify(body.tools ?? [])}`;
  send(res, 200, { input_tokens: Math.max(1, Math.ceil(text.length / 4)) });
}

/* ============================ OpenAI Responses API (Codex) ============================ */

function textFromResponsesContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => {
    if (typeof p === 'string') return p;
    if (p && (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text' || p.type === 'refusal')) {
      return p.text ?? p.refusal ?? '';
    }
    return '';
  }).join('');
}

function responsesToChat(body) {
  const messages = [];
  if (typeof body.instructions === 'string' && body.instructions) {
    messages.push({ role: 'system', content: body.instructions });
  }
  const items = typeof body.input === 'string'
    ? [{ role: 'user', content: body.input }]
    : Array.isArray(body.input) ? body.input : [];
  for (const item of items) {
    if (typeof item === 'string') { messages.push({ role: 'user', content: item }); continue; }
    if (!item) continue;
    const type = item.type;
    if (type === 'function_call') {
      const call = {
        id: String(item.call_id || item.id || newId('call')),
        type: 'function',
        function: {
          name: item.name || 'tool',
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
        },
      };
      const last = messages[messages.length - 1];
      if (last && last.role === 'assistant' && Array.isArray(last.tool_calls)) last.tool_calls.push(call);
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
    } else if (type === 'custom_tool_call') {
      const call = {
        id: String(item.call_id || item.id || newId('call')),
        type: 'function',
        function: { name: item.name || 'tool', arguments: JSON.stringify({ input: item.input ?? '' }) },
      };
      const last = messages[messages.length - 1];
      if (last && last.role === 'assistant' && Array.isArray(last.tool_calls)) last.tool_calls.push(call);
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      let out = item.output;
      if (Array.isArray(out)) out = textFromResponsesContent(out);
      else if (typeof out !== 'string') out = JSON.stringify(out ?? '');
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: out });
    } else if (type === 'reasoning') {
      // thoughts are not replayed to chat-completions upstreams
    } else if (type === 'message' || item.role) {
      const role = item.role === 'developer' ? 'system' : item.role === 'assistant' ? 'assistant' : item.role === 'system' ? 'system' : 'user';
      const content = item.content;
      if (typeof content === 'string') { messages.push({ role, content }); continue; }
      if (Array.isArray(content)) {
        const parts = [];
        for (const p of content) {
          if (typeof p === 'string') parts.push({ type: 'text', text: p });
          else if (!p) continue;
          else if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') parts.push({ type: 'text', text: p.text || '' });
          else if (p.type === 'input_image') parts.push({ type: 'image_url', image_url: { url: p.image_url || p.url || '' } });
          else if (p.type === 'refusal') parts.push({ type: 'text', text: p.refusal || '' });
        }
        if (parts.length && parts.every((p) => p.type === 'text')) messages.push({ role, content: parts.map((p) => p.text).join('') });
        else if (parts.length) messages.push({ role, content: parts });
      }
    }
  }
  const chat = { messages, stream: Boolean(body.stream) };
  if (body.max_output_tokens != null) chat.max_tokens = body.max_output_tokens;
  if (body.temperature != null) chat.temperature = body.temperature;
  if (body.top_p != null) chat.top_p = body.top_p;
  if (Array.isArray(body.tools)) {
    const tools = [];
    for (const t of body.tools) {
      if (!t) continue;
      if (t.type === 'function') {
        const fn = t.function || t;
        if (!fn.name) continue;
        tools.push({
          type: 'function',
          function: {
            name: fn.name,
            description: fn.description || '',
            parameters: fn.parameters || { type: 'object', properties: {} },
          },
        });
      } else if (t.type === 'namespace' && Array.isArray(t.tools)) {
        for (const sub of t.tools) {
          const fn = sub?.function || sub;
          if (!fn?.name) continue;
          const name = `${t.name}__${fn.name}`;
          tools.push({
            type: 'function',
            function: { name, description: fn.description || '', parameters: fn.parameters || { type: 'object', properties: {} } },
          });
        }
      } else if (t.type === 'custom' && t.name) {
        // Freeform custom tools (e.g. apply_patch) are exposed as a single-string function.
        tools.push({
          type: 'function',
          function: {
            name: t.name,
            description: t.description || '',
            parameters: {
              type: 'object',
              properties: { input: { type: 'string' } },
              required: ['input'],
            },
          },
        });
      }
    }
    if (tools.length) chat.tools = tools;
  }
  if (body.tool_choice != null) {
    const tc = body.tool_choice;
    if (tc === 'auto' || tc === 'none' || tc === 'required') chat.tool_choice = tc;
    else if (typeof tc === 'object') {
      if (tc.type === 'function' && tc.name) chat.tool_choice = { type: 'function', function: { name: tc.name } };
      else if (tc.type === 'function' && tc.function?.name) chat.tool_choice = { type: 'function', function: { name: tc.function.name } };
    }
  }
  if (body.parallel_tool_calls != null) chat.parallel_tool_calls = body.parallel_tool_calls;
  return { chat, customTools: new Set((body.tools || []).filter((t) => t?.type === 'custom' && t.name).map((t) => t.name)) };
}

function responsesUsage(usage, outputChars = 0) {
  const input = usage?.prompt_tokens ?? 0;
  const output = usage?.completion_tokens ?? Math.ceil(outputChars / 4);
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: usage?.prompt_tokens_details?.cached_tokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: usage?.completion_tokens_details?.reasoning_tokens ?? 0 },
    total_tokens: input + output,
  };
}

function chatToolToResponseItem(tc, customTools) {
  let input = {};
  try { input = JSON.parse(tc.function?.arguments || '{}'); } catch {}
  if (customTools.has(tc.function?.name)) {
    return {
      id: newId('ctc'),
      type: 'custom_tool_call',
      status: 'completed',
      call_id: String(tc.id || newId('call')),
      name: tc.function.name,
      input: typeof input?.input === 'string' ? input.input : JSON.stringify(input),
    };
  }
  return {
    id: newId('fc'),
    type: 'function_call',
    status: 'completed',
    call_id: String(tc.id || newId('call')),
    name: tc.function?.name || 'tool',
    arguments: tc.function?.arguments || '{}',
  };
}

function chatToResponses(json, requestedModel, customTools) {
  const choice = json.choices?.[0] || {};
  const msg = choice.message || {};
  const output = [];
  if (typeof msg.content === 'string' && msg.content.length) {
    output.push({
      id: newId('msg'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: msg.content, annotations: [] }],
    });
  }
  for (const tc of msg.tool_calls || []) output.push(chatToolToResponseItem(tc, customTools));
  if (!output.length) {
    output.push({ id: newId('msg'), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: '', annotations: [] }] });
  }
  return {
    id: newId('resp'),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: requestedModel || json.model || 'auto',
    output,
    parallel_tool_calls: true,
    usage: responsesUsage(json.usage, msg.content?.length || 0),
  };
}

function responsesStream(res, upstream, requestedModel, meta, customTools) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-fd-lane': meta.lane,
    'x-fd-model': meta.upstreamModel,
    'x-fd-ms': String(Date.now() - meta.started),
    ...(meta.search ? { 'x-fd-search': String(meta.search) } : {}),
  });
  res.flushHeaders?.();
  const responseId = newId('resp');
  const createdAt = Math.floor(Date.now() / 1000);
  const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  let created = false;
  const outputItems = []; // { output_index, kind, item, ... }
  let messageItem = null; // { item_id, output_index, text }
  const toolItems = new Map(); // openai tool index -> { item_id, output_index, call_id, name, arguments, custom }
  let nextOutputIndex = 0;
  let finishReason = null;
  let sawUsage = null;
  let outputChars = 0;
  let closed = false;

  const ensureCreated = () => {
    if (created) return;
    created = true;
    emit('response.created', {
      response: {
        id: responseId, object: 'response', created_at: createdAt, status: 'in_progress',
        model: requestedModel, output: [], parallel_tool_calls: true,
      },
    });
  };
  const ensureMessage = () => {
    if (messageItem) return messageItem;
    ensureCreated();
    const outputIndex = nextOutputIndex++;
    const itemId = newId('msg');
    messageItem = { item_id: itemId, output_index: outputIndex, text: '' };
    emit('response.output_item.added', {
      output_index: outputIndex,
      item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    });
    emit('response.content_part.added', {
      item_id: itemId, output_index: outputIndex, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    return messageItem;
  };
  const closeMessage = () => {
    if (!messageItem || messageItem.done) return;
    messageItem.done = true;
    const { item_id: itemId, output_index: outputIndex, text } = messageItem;
    emit('response.output_text.done', { item_id: itemId, output_index: outputIndex, content_index: 0, text });
    emit('response.content_part.done', {
      item_id: itemId, output_index: outputIndex, content_index: 0,
      part: { type: 'output_text', text, annotations: [] },
    });
    const item = {
      id: itemId, type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    };
    emit('response.output_item.done', { output_index: outputIndex, item });
    outputItems.push(item);
  };
  const openTool = (ti, tc) => {
    ensureCreated();
    closeMessage();
    const custom = customTools.has(tc.function?.name);
    const outputIndex = nextOutputIndex++;
    const itemId = newId(custom ? 'ctc' : 'fc');
    const callId = String(tc.id || newId('call'));
    const name = tc.function?.name || 'tool';
    const entry = { item_id: itemId, output_index: outputIndex, call_id: callId, name, arguments: '', custom, done: false };
    toolItems.set(ti, entry);
    emit('response.output_item.added', {
      output_index: outputIndex,
      item: {
        id: itemId, type: custom ? 'custom_tool_call' : 'function_call', status: 'in_progress',
        call_id: callId, name, ...(custom ? { input: '' } : { arguments: '' }),
      },
    });
    return entry;
  };
  const handleChunk = (json) => {
    if (json.usage) sawUsage = json.usage;
    ensureCreated();
    const choice = json.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      const m = ensureMessage();
      m.text += delta.content;
      outputChars += delta.content.length;
      emit('response.output_text.delta', {
        item_id: m.item_id, output_index: m.output_index, content_index: 0, delta: delta.content,
      });
    }
    for (const tc of delta.tool_calls || []) {
      const ti = tc.index ?? 0;
      let entry = toolItems.get(ti);
      if (!entry) entry = openTool(ti, tc);
      const partial = tc.function?.arguments;
      if (partial) {
        entry.arguments += partial;
        outputChars += partial.length;
        if (entry.custom) {
          let text = partial;
          try { const p = JSON.parse(partial); if (typeof p?.input === 'string') text = p.input; } catch {}
          emit('response.custom_tool_call_input.delta', {
            item_id: entry.item_id, output_index: entry.output_index, delta: text,
          });
        } else {
          emit('response.function_call_arguments.delta', {
            item_id: entry.item_id, output_index: entry.output_index, delta: partial,
          });
        }
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    ensureCreated();
    closeMessage();
    for (const entry of toolItems.values()) {
      if (entry.done) continue;
      entry.done = true;
      let item;
      if (entry.custom) {
        let input = entry.arguments;
        try { const p = JSON.parse(entry.arguments); if (typeof p?.input === 'string') input = p.input; } catch {}
        emit('response.custom_tool_call_input.done', {
          item_id: entry.item_id, output_index: entry.output_index, input,
        });
        item = {
          id: entry.item_id, type: 'custom_tool_call', status: 'completed',
          call_id: entry.call_id, name: entry.name, input,
        };
      } else {
        emit('response.function_call_arguments.done', {
          item_id: entry.item_id, output_index: entry.output_index, arguments: entry.arguments,
        });
        item = {
          id: entry.item_id, type: 'function_call', status: 'completed',
          call_id: entry.call_id, name: entry.name, arguments: entry.arguments || '{}',
        };
      }
      emit('response.output_item.done', { output_index: entry.output_index, item });
      outputItems.push(item);
    }
    emit('response.completed', {
      response: {
        id: responseId,
        object: 'response',
        created_at: createdAt,
        status: 'completed',
        model: requestedModel,
        output: outputItems,
        parallel_tool_calls: true,
        usage: responsesUsage(sawUsage, outputChars),
      },
    });
    res.end();
  };

  const reader = sseDataLines();
  upstream.setEncoding('utf8');
  res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
  upstream.on('data', (chunk) => {
    for (const data of reader.push(chunk)) {
      if (data === '[DONE]') { finish(); return; }
      try { handleChunk(JSON.parse(data)); } catch {}
    }
  });
  upstream.on('end', () => {
    for (const data of reader.flush()) {
      if (data === '[DONE]') continue;
      try { handleChunk(JSON.parse(data)); } catch {}
    }
    finish();
  });
  upstream.on('error', (err) => {
    if (closed) return;
    closed = true;
    emit('response.failed', {
      response: { id: responseId, object: 'response', created_at: createdAt, status: 'failed', error: { code: 'server_error', message: String(err.message || err) }, output: [] },
    });
    res.end();
  });
}

async function handleResponses(req, res, raw) {
  let body;
  try { body = JSON.parse(raw); } catch { return sendError(res, 'openai', 400, 'invalid JSON body', 'invalid_request_error'); }
  const requested = String(body.model || 'auto');
  const translated = responsesToChat(body);
  const customTools = translated.customTools;
  const { chat, performed } = await withSearch(req, translated.chat);
  const stream = Boolean(body.stream);
  const meta = await openUpstream(req, res, requested, (model) => ({ ...chat, model, stream }), { stream, style: 'openai' });
  if (!meta) return;
  if (!stream) {
    try {
      const text = await readAll(meta.upstream);
      let json;
      try { json = JSON.parse(text); } catch {
        return sendError(res, 'openai', 502, `upstream returned non-JSON: ${text.slice(0, 200)}`, 'api_error');
      }
      const out = chatToResponses(json, requested, customTools);
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-fd-lane': meta.lane.name,
        'x-fd-model': meta.upstreamModel,
        'x-fd-ms': String(Date.now() - meta.started),
        ...(performed ? { 'x-fd-search': String(performed.length) } : {}),
      });
      res.end(JSON.stringify(out));
    } catch (err) {
      sendError(res, 'openai', 502, String(err.message || err), 'api_error');
    }
    return;
  }
  responsesStream(res, meta.upstream, requested, { lane: meta.lane.name, upstreamModel: meta.upstreamModel, started: meta.started, search: performed?.length ?? 0 }, customTools);
}

/* ============================ server ============================ */

function describe() {
  reloadState();
  const now = Date.now();
  const doc = quotaDoc();
  return {
    name: 'Free DuckDuck API',
    baseUrl: `http://${HOST}:${PORT}/v1`,
    endpoints: ['/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/messages/count_tokens', '/v1/models'],
    minRemainingPct: MIN_REMAINING,
    allowBillable: allowBillable(),
    probedAt: doc.checkedAt || null,
    caBundle: CA_BUNDLE || 'node-default',
    lanes: lanes().map((lane) => {
      const s = state.lanes[lane.name] || {};
      return {
        name: lane.name,
        baseUrl: lane.baseUrl,
        models: lane.models || [],
        priority: lane.priority ?? 100,
        billable: Boolean(lane.billable),
        excluded: Boolean(lane.billable) && !allowBillable(),
        cooling: (s.cooldownUntil || 0) > now,
        cooldownUntil: (s.cooldownUntil || 0) > now ? new Date(s.cooldownUntil).toISOString() : null,
        remainingPct: remainingPct(lane.name),
        fails: s.fails || 0,
        lastOkAt: s.lastOkAt ? new Date(s.lastOkAt).toISOString() : null,
        lastError: s.lastError || null,
      };
    }),
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    return send(res, 200, describe());
  }
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    const ids = new Set(['auto']);
    for (const lane of lanes()) for (const id of [...(lane.models || []), ...(lane.aliases || [])]) ids.add(id);
    return send(res, 200, {
      object: 'list',
      data: [...ids].map((id) => ({ id, object: 'model', owned_by: 'free-duckduck' })),
    });
  }
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    readBody(req, res, (raw) => handleChat(req, res, raw));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/messages') {
    readBody(req, res, (raw) => handleAnthropic(req, res, raw), 'anthropic');
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
    readBody(req, res, (raw) => handleCountTokens(req, res, raw), 'anthropic');
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/responses') {
    readBody(req, res, (raw) => handleResponses(req, res, raw));
    return;
  }
  send(res, 404, { error: { message: `no route for ${req.method} ${url.pathname}` } });
});

server.listen(PORT, HOST, () => {
  if (PEER_PORTS.has(PORT)) {
  console.error(`Refusing to listen on ${PORT}: that port belongs to the local model proxy (dani-free/opencode).`);
  console.error(`Keep the router on FD_PORT=${4191} and reach the proxy as the dani-free lane instead.`);
  process.exit(1);
}
console.log(`[free-duckduck] http://${HOST}:${PORT}/v1  lanes=${lanes().length}  minRemaining=${MIN_REMAINING}%  ca=${CA_BUNDLE || 'node-default'}`);
});
