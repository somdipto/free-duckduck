#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { endpoint, probeLane, saveResults, writeJson } from './probe.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(root, 'lanes.json');
const usage = 'duck add --name NAME --base URL --model ID (--key-file PATH | --auth none) [--priority N] [--billable] [--replace]';
function fail(message) { console.error(message); process.exit(1); }

async function main() {
  const str = { type: 'string' }, bool = { type: 'boolean' };
  const { values: args } = parseArgs({ options: {
    name: str, base: str, model: str, priority: str, auth: str, 'key-file': str,
    'key-stdin': bool, billable: bool, replace: bool,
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
  if (doc.lanes.some(l => l.name !== name && l.baseUrl.replace(/\/+$/, '') === baseUrl)) fail('Base URL already registered. Replace the existing lane by name.');
  if (doc.lanes[index]?.billable && !args.billable) fail('Replacing a metered lane requires --billable.');
  const lane = { name, baseUrl, defaultModel: model, models: [model], priority, enabled: true, billable: !!args.billable };
  if (auth === 'none') lane.auth = auth;
  else {
    const input = args['key-stdin'] ? 0 : args['key-file'];
    lane.apiKey = fs.readFileSync(input, 'utf8').trim();
    if (!lane.apiKey || /\s/.test(lane.apiKey)) fail('Expected one nonempty API key.');
  }
  console.error(`Testing ${name} with one 1-token completion${lane.billable ? ' (billable)' : ''}...`);
  const result = await probeLane(lane);
  if (!result.ok) fail(`Probe failed: ${result.error}. Lane configuration unchanged.`);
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
  console.log(`${name}: HTTP 200, enabled${lane.billable ? ' (routing requires FD_ALLOW_BILLABLE=1)' : ''}.`);
}

main().catch(() => fail(`Check local files and arguments. Usage: ${usage}`));
