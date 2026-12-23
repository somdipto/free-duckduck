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

## Add a provider key

```bash
duck add --name kado --base https://api.kado.so/v1 --model kado \
  --key-file ~/kado.key --priority 30 --replace
```

`duck add` sends one 1-token completion and refuses to save a lane that does not answer 200. It copies
the key into `~/.free-duckduck/keys/` (mode 600) and stores only the path. `duck onboard` does the same
thing interactively with a hidden prompt.

Never put a key in a message, a repo file or `lanes.json`.

## Verify

```bash
duck status
duck probe                       # all lanes
duck probe --only kado           # one lane
curl -fsS http://127.0.0.1:4191/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Reply with exactly ok"}],"max_tokens":160}'
```

You want HTTP 200, a non-empty answer, and the `x-fd-lane` / `x-fd-model` headers naming the lane and
the upstream model that answered. `/health` or `/v1/models` only proves the process is up; send a real
completion before you trust a lane. For coding use, also check a streamed tool call.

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
