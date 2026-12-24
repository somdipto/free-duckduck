#!/usr/bin/env node
// Opt-in harness configuration. Never change a default model or retry policy.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({ options: {
  harnesses: { type: 'string' }, 'skill-dir': { type: 'string' }, 'dry-run': { type: 'boolean' },
} });
const home = process.env.HOME;
const root = process.env.FD_HOME || path.join(home, '.free-duckduck');
const skill = path.resolve(args['skill-dir'] || path.join(root, 'skill'));
const selected = new Set((args.harnesses || '').split(',').map(s => s.trim()));
const dry = args['dry-run'];
const say = message => console.log(`${dry ? '[dry] ' : ''}${message}`);
const name = 'free-duckduck';
const host = 'http://127.0.0.1:4191';
const baseUrl = `${host}/v1`;
// Only names that resolve with any key set. `auto` always maps to the chosen
// lane's own model; explicit ids depend on which lanes have keys, so they are
// advertised by the router at /v1/models instead of being frozen here.
const models = [{ id: 'auto', name: 'DuckDuck Auto' }];
const skillDirs = { claude: '.claude', codex: '.agents', omp: '.omp/agent', pi: '.pi/agent' };

function linkSkill(dir) {
  const link = path.join(home, dir, 'skills', name);
  const existing = fs.lstatSync(link, { throwIfNoEntry: false });
  if (existing) {
    if (fs.existsSync(link) && fs.realpathSync(link) === fs.realpathSync(skill)) return;
    say(`keeping existing skill at ${link}; not replacing it with ${skill}`);
    return;
  }
  if (!dry) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(skill, link, 'dir');
  }
  say(`linked ${link} -> ${skill}`);
}

function update(file, transform) {
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error(`Refusing to replace non-regular file ${file}`);
  const prev = existing ? fs.readFileSync(file, 'utf8') : '';
  const next = transform(prev);
  if (prev === next) return;
  if (!dry) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const suffix = `${Date.now()}-${process.pid}`;
    if (existing) {
      const backup = `${file}.bak-fd-${suffix}`;
      fs.writeFileSync(backup, prev, { flag: 'wx', mode: 0o600 });
      say(`backup ${backup}`);
    }
    const temp = `${file}.tmp-${suffix}`;
    fs.writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  }
  say(`wrote ${file}`);
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected an object in ${label}`);
  return value;
}
function updateJson(file, change) {
  update(file, text => {
    let doc;
    try { doc = JSON.parse(text.trim() || '{}'); }
    catch { throw new Error(`Invalid JSON in ${file}; file left untouched`); }
    change(object(doc, file));
    return JSON.stringify(doc, null, 2) + '\n';
  });
}

const codexProfile = `# Managed by Free DuckDuck
model_provider = "free-duckduck"
model = "auto"

[model_providers.free-duckduck]
name = "Free DuckDuck"
base_url = "${baseUrl}"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
`;

// Insert inside the providers mapping, not after an unrelated top-level key.
function ompConfig(text) {
  const lines = text.split(/\r?\n/);
  const header = /^(["']?providers["']?\s*:)[ \t]*(?:\{\s*\})?[ \t]*(#.*)?$/;
  let at = lines.findIndex(line => header.test(line));
  if (at < 0) {
    if (/^["']?providers["']?\s*:|^\s*\{|^\.\.\./m.test(text) && text.trim() !== '{}') {
      throw new Error('Use a block-style providers mapping in ~/.omp/agent/models.yml');
    }
    if (text.trim() === '{}') lines.length = 0;
    if (lines.at(-1) === '') lines.pop();
    at = lines.push('providers:') - 1;
  }
  let indent = '';
  for (const line of lines.slice(at + 1)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    if (!line.startsWith(' ')) break;
    indent ||= line.match(/^ +/)[0];
    if (line.startsWith(indent) && /^["']?free-duckduck["']?\s*:/.test(line.slice(indent.length))) return text;
    if (/^\s*[-{[]/.test(line) && line.indexOf(line.trimStart()) === indent.length) {
      throw new Error('Expected a provider mapping in ~/.omp/agent/models.yml');
    }
  }
  lines[at] = lines[at].replace(header, (_, key, comment) => key + (comment ? ` ${comment}` : ''));
  const provider = [
    'free-duckduck:', `  baseUrl: ${baseUrl}`, '  auth: none', '  api: openai-completions', '  models:',
    ...models.flatMap(model => [
      `    - id: ${model.id}`, `      name: ${model.name}`, '      reasoning: true', '      input: [text]',
      '      contextWindow: 1048576', '      maxTokens: 32768',
      '      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }',
    ]),
  ];
  lines.splice(at + 1, 0, ...provider.map(line => (indent || '  ') + line));
  if (lines.at(-1) !== '') lines.push('');
  return lines.join(text.includes('\r\n') ? '\r\n' : '\n');
}

function wire() {
  for (const id of selected) {
    if (id !== 'other' && !Object.hasOwn(skillDirs, id)) throw new Error('Use --harnesses with a comma-separated selection of claude,codex,omp,pi,other');
  }
  if ((selected.size > 1 || !selected.has('other')) && !fs.existsSync(path.join(skill, 'SKILL.md'))) {
    throw new Error(`Missing SKILL.md in ${skill}`);
  }
  for (const id of selected) {
    switch (id) {
      case 'claude':
        updateJson(path.join(home, '.claude/free-duckduck.settings.json'), doc => {
          doc.env ??= {};
          Object.assign(object(doc.env, 'Claude settings env'), {
            ANTHROPIC_BASE_URL: host, ANTHROPIC_AUTH_TOKEN: 'duckduck', ANTHROPIC_MODEL: 'auto',
          });
          doc.model = 'auto';
        });
        say('claude --settings ~/.claude/free-duckduck.settings.json');
        break;
      case 'codex':
        update(path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'free-duckduck.config.toml'), text => {
          if (text && !text.startsWith('# Managed by Free DuckDuck\n')) throw new Error('Keeping existing unmanaged Codex profile');
          return codexProfile;
        });
        say('codex --profile free-duckduck');
        break;
      case 'omp':
        update(path.join(home, '.omp/agent/models.yml'), ompConfig);
        say('omp --model free-duckduck/auto');
        break;
      case 'pi':
        updateJson(path.join(home, '.pi/agent/models.json'), doc => {
          doc.providers ??= {};
          object(doc.providers, 'Pi providers')[name] = {
            name: 'Free DuckDuck API', baseUrl, api: 'openai-completions', apiKey: 'duckduck', models,
          };
        });
        say('pi --provider free-duckduck --model auto');
        break;
      case 'other':
        update(path.join(root, 'env.sh'), () => `export OPENAI_BASE_URL=${baseUrl}\nexport OPENAI_API_KEY=duckduck\nexport OPENAI_MODEL=auto\n`);
        say('source "${FD_HOME:-$HOME/.free-duckduck}/env.sh"  # model: auto');
        break;
    }
    if (skillDirs[id]) linkSkill(skillDirs[id]);
  }
}
try { wire(); }
catch (error) { console.error(`wire: ${error.message}`); process.exitCode = 1; }
