# Route table for the free DeepSeek lanes

Snapshot: **2026-12-24**, each row checked against the provider's own page and,
where a key existed, one live completion. Free tiers rotate in days: re-check
before trusting a row, and date anything you add.

The router ships this order in `bundle/lanes.template.json`. A lane with no key
file under `~/.free-duckduck/keys/` is skipped, not failed, so the table can list
more lanes than you have keys for.

## 1. Working, verified with a live call

| Lane | Base URL | Model id | What the free tier gives | Signup | Verified |
|---|---|---|---|---|---|
| `kado` | `https://api.kado.so/v1` | `kado` (DeepSeek-V4.1-Flash-1017 on Azure AI Foundry) | Permanent $0 "Managed Free", no paid tier. Per user: 60 rpm, 1,000 requests and 2M effective tokens per UTC day, 5 concurrent. Sandbox allows 5 distinct users per day. Commercial keys require a stable `safety_identifier`; the lane sends one. | Google or GitHub only (no email/password). No card. | 200, "pong", 0.57s on 2026-12-24. `GET /v1/models` → only `kado`. |
| `dahl` | `https://inference.dahl.global/v1` | `deepseek-ai/DeepSeek-V4-Flash-0731` (also `zai-org/GLM-5.3-Flash`, `MiniMaxAI/MiniMax-M2.7`) | 100M tokens as a one-time gift at signup, held in a pool; each key starts at 0 and tokens are allocated to it. The gift burns after 7 days with no request. | Username plus a 32-character fingerprint. No email, no card, no phone. | `GET /v1/models` 200. GLM-5.3-Flash 200 in 1.4s, MiniMax-M2.7 200 in 1.2s. **DeepSeek-V4-Flash-0731 returned 429 `model_concurrency` twice**: free accounts are admitted after paid ones. At 04:12 on 2026-12-24 every Dahl model (DeepSeek, GLM, MiniMax) was returning the same 429, so the congestion is account-wide at busy times, not per model. Keep it behind Kado. |

## 2. Free and real, needs a key this build does not have yet

| Lane | Base URL | Model id | What the free tier gives | Gate | Status |
|---|---|---|---|---|---|
| `dahl-glm` | `https://inference.dahl.global/v1` (same key as `dahl`) | `zai-org/GLM-5.3-Flash` | Same Dahl pool. A second lane on the same account so that when DeepSeek is at concurrency capacity the router answers with GLM 5.3 Flash instead of dropping to a slower provider. `auto` only: an explicit `deepseek-*` request never lands here. | Same as `dahl`. | 200 in 1.4s on 2026-12-24. |
| `freeinference` | `https://freeinference.org/v1` | `deepseek-v4-flash` (also `glm-5.3-flash`, `qwen3.6-35b`) | No charge. Each request draws on a daily quota in dollars at the model's rate; 429 until 00:00 UTC when it runs out. Experimental research service (Harvard SEAS). | Email account, 18+ and full ToS confirmation. No card. | `GET /v1/models` 200, public, with per-model pricing. No key minted yet. |
| `bazaarlink` | `https://api.bazaarlink.ai/v1` | `deepseek/deepseek-flash-free` | Free tier: 10 rpm and 60 weighted units per UTC day without credit (20/120 with credit), shared across 5 free models, plus an IP guard. Daily reset 00:00 UTC. Past quota it continues at the paid rate only if you enable fallback and hold credit. | Name + email + password at `https://bazaarlink.ai/login` (Sign up tab), or Google/GitHub. Rejects disposable email domains ("This email domain is not allowed for registration"), so it needs the user's own address. No card. | `GET /v1/models` 200, public. Signup attempted 2026-12-24 and refused at the email-domain check. |
| `tokenharbor` | `https://tokenharbor.ai/v1` | `deepseek-v4.1-flash:free` (the `:free` suffix is from 2026-12-19; read the callable id off their models page after signup) | Free plan $0: a free allowance that resets on a rolling 7-day period, including DeepSeek V4.1 Flash and MiMo V2.6 Flash, no card required. 60 rpm / 1,800 rph and a 4 MB request cap applied to free accounts on 2026-12-19. | Account, no card. Free routes must be opted in. | Re-checked 2026-12-24: pricing page still lists the $0 plan with the rolling 7-day allowance and DeepSeek V4.1 Flash. |
| `zro` | `https://zro.moonmath.ai/v1` | `deepseek-v4.1-flash` (1M context, 64K output, tools) | Free plan: daily free usage on DeepSeek V4.1 Flash with 256K context, resets every day; free-tier requests may be retained. Amount unpublished. The two-parallel-request cap was measured 2026-11-28, not stated on the page. | Account, no card. | Re-checked 2026-12-24: pricing page still lists the $0 daily-allowance plan on DeepSeek V4.1 Flash, and `/v1/models` still serves `deepseek-v4.1-flash`. |
| `100milionseek` | `https://100milionseek.top/v1` | `deepseek-v4.1-flash-free` | Third-party proxy. Its own docs say 100M tokens at signup and that they do not refill; treat any "daily" claim as unverified. 5 rpm per account. | Account plus a linked GitHub or Telegram identity. | Host alive (unauthenticated request → 401 asking for a key). Do not send secrets or private code through it. |
| `freeai` | `https://www.freeai.com/api/v1` | `auto/coding:free`, `auto/chat:free`, `auto/reasoning:free` | $0 input and output on the three Auto routes; routes across whichever free models are available, so the model that answers can change per request. | Token from Settings → API, or the "Connect your agent" device flow, which needs the account holder to approve a link. | `GET /v1/models` → 401 asking for a token. |
| `minima` | `https://direct.api.mnma.ai/v1` | `deepseek-v4.1-flash` | $20 of one-time free credit at signup, spent at normal rates ($0.255 in / $1.02 out per Mtok while the December discount runs). Paid after that. | Email account, no card. | Docs only. Marked `billable` in the template, so the router will not touch it unless `FD_ALLOW_BILLABLE=1`. |

## 3. Out — do not add without a fresh reason

| Provider | Why |
|---|---|
| **Inception Labs** (`api.inceptionlabs.ai/v1`) | The free tier is real (100M tokens once per account) but the models are Mercury, not DeepSeek, and the whole Mercury API is winding down: "remains fully available through December 28, 2026", then gone. Its own docs page. Four days of life is not a lane. |
| **Batchrate** (`https://api.batchrate.ai/v1`) | 10M free tokens after email verification, no card, but it is a **batch** API: JSONL jobs in, results inside a 24h window. Its catalog (Qwen, gpt-oss, Gemma, Whisper) has no DeepSeek. Useless to a live router. |
| **Groq** (`https://api.groq.com/openai/v1`) | Free tier exists, but it does not serve DeepSeek models. Not a DeepSeek lane. |
| **TryFlama** (`https://ai.tryflama.com/v1`) | Advertises "100+ AI models, 100% free & unlimited" including DeepSeek V4.1 Flash, but every request on 2026-12-24 returned **HTTP 530** (`error code: 1033`, Cloudflare origin down) from both `/v1/models` and `/v1/chat/completions`. Nothing to test. |

## Adding a lane

```bash
duck add --name NAME --base https://host/v1 --model MODEL_ID --key-file ~/key.txt --priority N
```

`duck add` probes with one 1-token completion and refuses to save a lane that
does not answer 200. Keep the key out of `lanes.json`: `duck add` copies it into
`~/.free-duckduck/keys/` with mode 600 and stores only the path.

Extra per-lane fields the router understands:

- `safetyIdentifier` — sent as `safety_identifier` in every request body (Kado).
- `extraBody` — an object merged into the request body.
- `aliases` — model ids this lane should answer for even though it sends its own
  `defaultModel` upstream. `kado` lists the DeepSeek V4.1 Flash ids this way, so
  a client that asks for `deepseek-v4.1-flash` still reaches it.
- `billable: true` — metered or credit-based; excluded unless `FD_ALLOW_BILLABLE=1`.
- `textOnly: true` — skipped when the request carries tools.

## Discovery sources

1. `https://mvalentsev.github.io/awesome-free-ai-coding/models/deepseek-v4.1-flash`
2. `https://raw.githubusercontent.com/mvalentsev/awesome-free-ai-coding/main/registry.yaml`
3. `https://naipi11.github.io/Free-LLM-API-Navigation/` and the per-provider pages it links
4. `https://orcarouter.ai/models/deepseek/deepseek-v4.1-flash-1214-free`

## The floor: self-hosted weights

DeepSeek V4.1 Flash ships MIT-licensed open weights. The `local` lane in the
template (`http://127.0.0.1:11434/v1` via Ollama, or vLLM/SGLang) is disabled by
default and is the only lane that cannot be revoked or rate-limited:

```bash
duck add --name local --base http://127.0.0.1:11434/v1 \
  --model deepseek-v4.1-flash --auth none --priority 120
```
