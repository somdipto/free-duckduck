#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const QUOTA = path.join(ROOT, 'quota.json');
const MIN_REMAINING = Number(process.env.FD_MIN_REMAINING_PCT || 20);

export function writeJson(file, data) {
  const tmp = `${file}.${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function endpoint(base) {
  const url = new URL(base);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Use HTTPS (HTTP only on loopback), without credentials, query or fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

async function accountQuota(lane, headers, timeout) {
  const q = lane.quota;
  if (!q?.url) return {};
  try {
    const response = await fetch(endpoint(q.url), { headers, redirect: 'error', signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new Error();
    const body = await response.json();
    if (q.kind === 'openrouter-key') {
      const { limit, usage } = body.data;
      if (limit > 0 && Number.isFinite(usage)) {
        return { remainingPct: Math.max(0, Math.round(((limit - usage) / limit) * 1000) / 10) };
      }
    } else if (q.kind === 'deepseek-balance') {
      return { balance: body.balance_infos.reduce((sum, i) => sum + Number(i.total_balance || 0), 0) };
    }
    return {};
  } catch { return { quotaError: 'quota unavailable' }; }
}

export async function probeLane(lane, timeout = 20000) {
  const model = lane.defaultModel || lane.models?.[0];
  const started = Date.now();
  const result = { name: lane.name, model, status: null, ok: false, remainingPct: null };
  try {
    const headers = { 'content-type': 'application/json', ...lane.headers };
    if (lane.auth !== 'none') {
      const raw = String(lane.apiKeyFile || '').replace(/^~/, process.env.HOME || '');
      const key = lane.apiKey || fs.readFileSync(path.isAbsolute(raw) ? raw : path.join(ROOT, raw), 'utf8').trim();
      if (!key) throw new Error();
      headers.authorization = `Bearer ${key}`;
    }
    const body = { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false };
    if (lane.safetyIdentifier) body.safety_identifier = lane.safetyIdentifier;
    if (lane.extraBody && typeof lane.extraBody === 'object') Object.assign(body, lane.extraBody);
    const response = await fetch(`${endpoint(lane.baseUrl)}/chat/completions`, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(timeout),
      body: JSON.stringify(body),
    });
    result.status = response.status;
    if (response.status === 200) {
      const body = await response.json();
      result.ok = !!body?.choices?.[0]?.message && !body.error;
      if (!result.ok) result.error = 'invalid completion';
    } else {
      // 400/422 are request-shape errors and their body names the missing field
      // (Kado: "requires a stable safety_identifier"). Never echo 401/403 bodies:
      // providers sometimes repeat the credential there.
      if (response.status === 400 || response.status === 422) {
        const text = await response.text().catch(() => '');
        let detail = '';
        try { detail = JSON.parse(text)?.error?.message || ''; } catch { detail = text; }
        result.error = `HTTP ${response.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`;
      } else {
        result.error = `HTTP ${response.status}`;
        await response.body?.cancel();
      }
    }
    if (result.ok) Object.assign(result, await accountQuota(lane, headers, timeout));
  } catch (error) {
    // Provider bodies and exception messages may echo the credential.
    result.error = error.name === 'TimeoutError' ? 'timeout' : 'check endpoint, key and completion format';
  }
  result.ms = Date.now() - started;
  if (result.remainingPct !== null && result.remainingPct < MIN_REMAINING) result.low = true;
  result.checkedAt = new Date().toISOString();
  return result;
}

export function saveResults(results) {
  const previous = fs.existsSync(QUOTA) ? JSON.parse(fs.readFileSync(QUOTA, 'utf8')).lanes : {};
  const out = {
    checkedAt: new Date().toISOString(), minRemainingPct: MIN_REMAINING,
    lanes: { ...previous, ...Object.fromEntries(results.map(r => [r.name, r])) },
  };
  writeJson(QUOTA, out);
}

async function main() {
  const bool = { type: 'boolean' };
  const { values } = parseArgs({ options: {
    json: bool, 'include-disabled': bool, 'include-billable': bool,
    only: { type: 'string' }, 'timeout-ms': { type: 'string', default: '20000' },
  } });
  const only = values.only?.split(',');
  const timeout = Number(values['timeout-ms']);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2147483647) throw new Error();
  const { lanes } = JSON.parse(fs.readFileSync(path.join(ROOT, 'lanes.json'), 'utf8'));
  const results = [];
  const skipped = [];
  for (const lane of lanes) {
    if (only && !only.includes(lane.name)) continue;
    if (lane.enabled === false && !values['include-disabled']) continue;
    if (lane.billable && !values['include-billable']) continue;
    const keyPath = (() => { const raw = String(lane.apiKeyFile || '').replace(/^~/, process.env.HOME || ''); return path.isAbsolute(raw) ? raw : path.join(ROOT, raw); })();
    if (lane.auth !== 'none' && !lane.apiKey && !fs.existsSync(keyPath)) {
      skipped.push(lane.name);
      continue;
    }
    results.push(await probeLane(lane, timeout));
  }
  if (skipped.length) console.error(`No key yet, skipped: ${skipped.join(', ')} (duck add --replace once you have one).`);
  if (results.length) saveResults(results);
  if (values.json) console.log(JSON.stringify({ lanes: Object.fromEntries(results.map(r => [r.name, r])) }, null, 2));
  else for (const r of results) {
    console.log(`${r.name}: ${r.status ?? '-'} ${r.ms}ms ${r.ok ? r.model : r.error} ${r.remainingPct === null ? '' : `${r.remainingPct}% remaining`}`);
  }
  if (!results.length) console.error('No matching lanes. Routine probes skip disabled and billable lanes.');
  if (!results.some(r => r.ok)) process.exitCode = 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error('Check lanes.json, quota.json and arguments: duck probe [--only NAME,...] [--include-disabled] [--include-billable] [--json] [--timeout-ms N]');
    process.exitCode = 2;
  });
}
