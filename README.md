# Free DuckDuck

A loopback router that gives Claude Code, Codex, OMP, Pi or any OpenAI-compatible client a single
local endpoint (`http://127.0.0.1:4191/v1`) and sends each request to whichever free lane you have a
key for. You bring the keys; it never ships one.

```
client ──► 127.0.0.1:4191 ──► kado (DeepSeek V4.1 Flash) ──► dahl (DeepSeek V4 Flash / GLM 5.3 / MiniMax M2.7)
                             └► local (Ollama / vLLM), if you run it
```

- **One endpoint, many lanes.** `auto` picks the highest-priority lane that has a key and is healthy.
  A lane with no key file is skipped, not failed, so a fresh install works with whatever keys exist.
- **Loopback only.** The listener stays on `127.0.0.1`. Keys live in `~/.free-duckduck/keys/`, mode
  600, never in `lanes.json`, never in harness config.
- **Honest about failure.** A lane that does not answer HTTP 200 on probe is not saved. If every
  authorized lane fails, the router reports it instead of inventing an answer.

## What this is not

It does not grant quota, guarantee DeepSeek, promise uptime, or make a paid upstream free. If you
configure a metered provider, it can bill you. Free tiers rotate in days: the route table is a dated
snapshot, not a promise. See [references/providers.md](references/providers.md) for the date and the
per-provider evidence.

It also does not create accounts, use disposable email, sign up headlessly, accept terms for you,
scrape credentials or rotate accounts to get around limits. You register your own keys.

## Web search (new 24 Dec)

Free lanes are plain chat completions: no `web_search`, so an agent on them answers "I cannot reach
the internet" or makes something up. The router now searches for them.

- **Chain:** DuckDuckGo's HTML endpoint first, keyless Exa second. Every attempt is kept and handed
  to the model, so a blocked provider shows up instead of being swallowed. DuckDuckGo's HTML endpoint
  currently answers servers with its bot challenge (HTTP 403), so Exa is what answers in practice.
- **Client declares tools:** the router adds `web_search`, runs it when the model asks, feeds the
  result back and returns the final answer. `x-fd-search: <n>` says how many searches ran.
- **Client declares no tools** (a plain chat, or a phone agent whose contract is its own action
  format): the router runs the search up front and injects the results as a system message. Works
  streaming or not, and needs no tool support from the model.
- **Control:** `x-fd-search: off` per request, `force` to search even when the text does not look
  like a question, `FD_WEB_SEARCH=0` to turn it off entirely. `auto` (default) searches when the
  message looks like it needs live facts.
- **All four client endpoints are covered:** `/v1/chat/completions`, `/v1/messages` (Claude Code),
  `/v1/responses` (Codex) and their streaming forms. The translated endpoints use the context
  injection shape, since their bodies are translated before the upstream call.

Test it against one real lane: `bash test-websearch.sh <path-to-lane-key-file>`.

## Requirements

- macOS, Linux, or WSL (native Windows: run it inside WSL)
- Bash, `curl`, Node.js >= 18.3
- At least one provider key you are authorized to use

## Install

Use the whole directory, not just `SKILL.md`. Put it somewhere permanent; the installer links it into
the harnesses you pick.

```bash
git clone https://github.com/somdipto/free-duckduck.git
cd free-duckduck
bash bundle/setup.sh --harnesses claude,codex,omp,pi,other
```

Pass only the harnesses you actually use. The script prints the exact launch commands and leaves
existing providers and defaults alone. `--no-start` writes the config without starting the service.

| Harness | Launch |
|---|---|
| Claude Code | `claude --settings ~/.claude/free-duckduck.settings.json` (Messages API) |
| Codex | `codex --profile free-duckduck` (Responses API) |
| OMP / oh-my-pi | `omp --model free-duckduck/auto` |
| Pi | `pi --provider free-duckduck --model auto` |
| Anything else | `source ~/.free-duckduck/env.sh`, base `http://127.0.0.1:4191/v1`, model `auto`, any placeholder key |

## Where each key comes from

Every lane below needs a key you obtain yourself, from the provider's own site. This is the exact page,
what the signup asks for, and where the key appears afterwards.

| Lane | Signup page | What it asks for | Where the key is |
|---|---|---|---|
| `kado` | https://kado.so/sign-up | Google or GitHub only. No email/password, no card. Then create an app. | https://kado.so/dashboard/keys → "Issue API key" (shown once) |
| `dahl` | https://inference.dahl.global/account → **Create account** | A username and nothing else. It issues a 32-character **fingerprint** that is the only credential; save it. No email, no card. | https://inference.dahl.global/account → API keys → **Reveal**. A new key starts at **0 tokens**: press **ALLOCATE** to move pool tokens onto it. |
| `freeinference` | https://freeinference.org/signup | Email and password, 18+ confirmation, and reading their Terms to the end. This is a research study, so signing up is agreeing to take part. | Dashboard after signup |
| `bazaarlink` | https://bazaarlink.ai/login → **Sign up** tab | Name, email, password. It **rejects disposable email domains**, so use an address you own. | https://bazaarlink.ai/keys |
| `tokenharbor` | https://tokenharbor.ai | Account, no card. Free plan is a rolling 7-day allowance including DeepSeek V4.1 Flash; free routes stay off until you enable them. | Dashboard → API keys |
| `zro` | https://zro.moonmath.ai | Account, no card. Free daily allowance on DeepSeek V4.1 Flash with 256K context; free-tier requests may be retained. | Dashboard |
| `100milionseek` | https://100milionseek.top | Signup. One account per person; their page says automated signups and account farms are detected and blocked. | Dashboard |
| `freeai` | https://www.freeai.com/connect | A token from Settings → API, or their "Connect your agent" device flow, which needs you to open a link and approve it. | Settings → API |
| `minima` | https://mnma.ai | Account, $20 one-time credit, then paid per token. Billable, so the router ignores it unless `FD_ALLOW_BILLABLE=1`. | Dashboard → API key |

Every row was checked against the provider's own page on 2026-12-24; Kado and Dahl were also taken end to end
that day. [references/providers.md](references/providers.md) carries the per-row detail, the quotas and any
claim carried over from an earlier measurement.

## Add a provider key

Save the key to a file first, then register it. `duck` is `~/.local/bin/duck` if the installer's path is not
on your `PATH` (the installer prints it).

```bash
printf '%s\n' 'PASTE_THE_KEY_HERE' > ~/kado.key && chmod 600 ~/kado.key
~/.local/bin/duck add --name kado --base https://api.kado.so/v1 --model kado \
  --key-file ~/kado.key --priority 30 --replace
rm ~/kado.key
```

`duck add` sends one 1-token completion and refuses to save a lane that does not answer 200. It copies the
key into `~/.free-duckduck/keys/` (mode 600) and stores only the path. `duck onboard` does the same thing
interactively with a hidden prompt. Never put a key in a message, a repo file or `lanes.json`.

Lane flags you may need:

- `--auth none` for a local server that takes no key (Ollama, vLLM, SGLang).
- `--billable` for anything metered. The router will not route to it unless `FD_ALLOW_BILLABLE=1`.
- `--replace` to re-register an existing lane after a probe passes.

## Verify

```bash
~/.local/bin/duck status
~/.local/bin/duck probe            # every lane that has a key
~/.local/bin/duck probe --only kado
curl -fsS http://127.0.0.1:4191/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Reply with exactly ok"}],"max_tokens":160}'
```

You want HTTP 200, a non-empty answer, and the `x-fd-lane` / `x-fd-model` headers naming the lane and the
upstream model that answered. `/health` or `/v1/models` only proves the process is up; send a real
completion before you trust a lane. For coding use, also check a streamed tool call.

Before you add any key, the same curl returns **503 `no provider key configured`**. That is the expected
first-run state, not a broken install: nothing has a key yet and no local proxy is listening. Add one key
from the table above and run it again.

## The route table

Full table with dates, quotas and signup gates: [references/providers.md](references/providers.md).
Snapshot 2026-12-24:

| Lane | Upstream | Free tier | Gate |
|---|---|---|---|
| `kado` | DeepSeek V4.1 Flash on Azure AI Foundry | permanent $0, 60 rpm, 1k requests and 2M tokens per UTC day | Google or GitHub signup, no card |
| `dahl` | DeepSeek V4 Flash 0731 | 100M tokens as a one-time pool, burns after 7 idle days | username + fingerprint, no email or card |
| `dahl-glm` | GLM 5.3 Flash on the same Dahl key | same pool; `auto` fallback when Dahl's DeepSeek lane is at concurrency | same as `dahl` |
| `local` | your Ollama / vLLM / SGLang | yours | disabled by default |

Dahl's free queue is account-wide best-effort at busy times, not per model, so Kado sits ahead of it.

## When a request fails

```bash
duck status          # lane health and probedAt
duck probe           # if probedAt is older than 30 minutes
duck logs 50         # upstream errors; redact before sharing
duck restart         # after replacing server code
duck reset           # clear cooldowns after a real repair, not as a retry loop
```

- HTTP 402/429 usually means quota or concurrency, not bad credentials.
- A failed stream before any output can fall back to the next lane. A stream that dies after text or a
  tool call has started is not replayed.
- Explicit `deepseek-*` requests require that exact model or its alias. Dated IDs are not
  interchangeable.
- If every authorized lane fails, stop and report the provider status.

## Layout

```
SKILL.md                 agent-facing instructions (install, verify, troubleshoot)
bundle/setup.sh          installer: links the skill into each harness
bundle/duck              CLI: add, onboard, probe, status, logs, up, restart, reset, agent
bundle/server.mjs        the router (Messages + Responses + Chat Completions adapters)
bundle/lanes.template.json  seeded route table, no keys
bundle/agent.sh          launchd / systemd service install and status
references/providers.md  dated route table with per-provider evidence
references/operations.md runtime, verification and diagnosis detail
```

## License

No license file yet. Ask the author before redistributing.
