#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { endpoint, probeLane, saveResults, writeJson } from './probe.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(root, 'lanes.json');
const usage = 'duck add --name NAME --base URL --model ID (--key-file PATH | --auth none) [--priority N] [--billable] [--safety-identifier ID] [--replace]';
function fail(message) { console.error(message); process.exit(1); }

async function main() {
  const str = { type: 'string' }, bool = { type: 'boolean' };
  const { values: args } = parseArgs({ options: {
    name: str, base: str, model: str, priority: str, auth: str, 'key-file': str,
    'key-stdin': bool, billable: bool, replace: bool, 'safety-identifier': str,
  } });
  const { name, model, auth } = args;
  const priority = Number(args.priority ?? 50);
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name) || Object.hasOwn(Object.prototype, name) ||
      !model || /[\s,]/.test(model) || !Number.isSafeInteger(priority) || priority < 0 ||
      (auth !== undefined && auth !== 'none') || [auth, args['key-file'], args['key-stdin']].filter(Boolean).length !== 1) fail(usage);
  let baseUrl;
  try { baseUrl = endpoint(args.base); }
  catch { fail('Enter the provider HTTPS API base URL without credentials, query or fragment. HTTP is loopback-only.'); }
  const original = fs.readFileSync(file, 'utf8');
  const doc = JSON.parse(original);
  const index = doc.lanes.findIndex(l => l.name === name);
  if (index !== -1 && !args.replace) fail('Lane exists. Use --replace to replace it after a successful probe.');
  const conflict = doc.lanes.find(l => l.name !== name && l.baseUrl.replace(/\/+$/, '') === baseUrl);
  // Several lanes may share one endpoint on purpose: `dahl` and `dahl-glm` are the
  // same account with different model ids. Replacing a named lane is explicit, so
  // only a brand-new name on an already-registered base is refused.
  if (conflict && !(args.replace && index !== -1)) fail(`Base URL already registered by lane "${conflict.name}". Replace that lane by name, or give this one a different --base.`);
  if (doc.lanes[index]?.billable && !args.billable) fail('Replacing a metered lane requires --billable.');
  const lane = { name, baseUrl, defaultModel: model, models: [model], priority, enabled: true, billable: !!args.billable };
  // Re-registering a lane from lanes.json keeps the per-lane extras the table
  // ships (Kado needs safety_identifier or every request is a 400).
  const previous = doc.lanes[index];
  if (previous) for (const key of ['safetyIdentifier', 'extraBody', 'headers', 'aliases', 'textOnly']) {
    if (previous[key] !== undefined) lane[key] = previous[key];
  }
  if (args['safety-identifier']) lane.safetyIdentifier = args['safety-identifier'];
  if (auth === 'none') lane.auth = auth;
  else {
    const input = args['key-stdin'] ? 0 : args['key-file'];
    try { lane.apiKey = fs.readFileSync(input, 'utf8').trim(); }
    catch (error) { fail(`Cannot read key file ${input}: ${error.code || error.message}`); }
    if (!lane.apiKey || /\s/.test(lane.apiKey)) fail('Expected one nonempty API key.');
  }
  console.error(`Testing ${name} with one 1-token completion${lane.billable ? ' (billable)' : ''}...`);
  const result = await probeLane(lane);
  // 402/429 mean the key was accepted and the provider has no capacity right now,
  // not that the key is wrong. Dahl's free queue is best-effort, so refusing to
  // save on 429 would make its lane impossible to register at busy times.
  const quotaOnly = !result.ok && [402, 429].includes(result.status);
  if (!result.ok && !quotaOnly) fail(`Probe failed: ${result.error}. Lane configuration unchanged.`);
  if (original !== fs.readFileSync(file, 'utf8')) fail('Configuration changed during probe; try again.');
  saveResults([result]);
  if (lane.apiKey) {
    lane.apiKeyFile = path.join(root, 'keys', `${name}-${randomUUID()}.key`);
    fs.writeFileSync(lane.apiKeyFile, lane.apiKey + '\n', { flag: 'wx', mode: 0o600 });
    delete lane.apiKey;
  }
  if (index === -1) doc.lanes.push(lane);
  else doc.lanes[index] = lane;
  try { writeJson(file, doc); }
  catch (error) {
    if (lane.apiKeyFile) fs.unlinkSync(lane.apiKeyFile);
    throw error;
  }
  if (quotaOnly) console.log(`${name}: saved. The provider answered HTTP ${result.status} (quota or concurrency, not a bad key); it will serve once that clears — run duck probe --only ${name}.`);
  else console.log(`${name}: HTTP 200, enabled${lane.billable ? ' (routing requires FD_ALLOW_BILLABLE=1)' : ''}.`);
}

main().catch((error) => fail(`${error?.code ? `${error.code}: ` : ''}${error?.message || 'Check local files and arguments.'} Usage: ${usage}`));
