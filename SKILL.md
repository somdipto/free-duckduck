---
name: free-duckduck
description: Install, wire, verify, and troubleshoot the local Free DuckDuck router for Claude Code, Codex, OMP, Pi, or another API client. Use for provider quota failures and user-owned key onboarding.
---

# Free DuckDuck

A loopback router for providers the user is authorized to use. `auto` can change upstream models. It does not guarantee DeepSeek, infinite quota, uptime, or zero charges from an upstream configured incorrectly. Never create accounts, use disposable email or headless signup, accept terms for users, scrape credentials, or rotate accounts to bypass limits.

## First setup: ask which harnesses to configure

Present these as **checkboxes** if your harness has a multi-select tool. Otherwise ask in chat for one or more numbers. Accept any combination, including all five. If more than one is chosen, also ask which is primary for the first smoke test; don't change its existing default. If Other is selected, ask for the client's name and expected API protocol. Reuse answers the user already gave.

1. Claude Code (`claude`)
2. Codex (`codex`)
3. OMP / oh-my-pi (`omp`)
4. Pi (`pi`)
5. Other (`other`)

## Install and verify

1. Use the **entire** skill directory, not just `SKILL.md`. Put it in a permanent location; the installer links it into the chosen harnesses. Use Bash, curl and Node.js ≥18.3 on macOS or Linux (including WSL when the client runs inside WSL). On native Windows, don't claim service setup; use WSL.
2. From this directory, run `bash bundle/setup.sh --harnesses claude,codex,omp,pi,other` with only the chosen IDs. The script prints the exact launch commands. Preserve existing providers and defaults. If setup detects an older unmanaged runtime, retain it and its keys; don't overwrite it or claim an upgrade. `--no-start` only configures files.
3. The router ships a seeded route table ([Providers](references/providers.md)): local proxy lanes first, then the free DeepSeek lanes in the order they were last seen working. A lane with no key file is skipped, not failed, so a fresh install routes on whatever keys exist and never hardcodes one. Add the user's own keys, one per lane, from their provider's dashboard: `duck add --name kado --base https://api.kado.so/v1 --model kado --key-file ~/kado.key --priority 30 --replace` (the probe must answer 200 before it saves). `duck onboard` does the same thing interactively with a hidden prompt. Never put a key in a message, a repo file or `lanes.json`. Before probing, confirm the exact model ID, quota, data policy, tool support and a vendor-side spending cap (or a free-only endpoint). For an existing private key file or authorized local server, see [Operations](references/operations.md).
4. Run `duck status` and `duck probe --only <lane>` (use `~/.local/bin/duck` if not on PATH). Require HTTP 200. Then send a live completion through the selected client using the command below. Use a harmless prompt; don't send workspace data to a new vendor during verification. Verify an assistant answer, not merely `/health` or `/v1/models`, and report the answering model. For coding use, also verify a streamed tool call on an authorized tool-capable lane. If a check fails, report it; don't swap to a different model without saying so.

| Harness | Launch command / settings |
|---|---|
| Claude Code | `claude --settings ~/.claude/free-duckduck.settings.json` (Messages API) |
| Codex | `codex --profile free-duckduck` (Responses API, current named config-file profiles) |
| OMP | `omp --model free-duckduck/auto` |
| Pi | `pi --provider free-duckduck --model auto` |
| Other | `source ~/.free-duckduck/env.sh` in a dedicated shell for Chat Completions. API base `http://127.0.0.1:4191/v1`, placeholder `duckduck`, model `auto`. Use the documented provider settings of the chosen client. |

Runs beside a local model proxy without fighting it: the router stays on 4191, reaches the proxy as the `dani-free` lane, refuses to bind 4190 or 4187, and a proxy that points back at 4191 cannot loop. See [Operations](references/operations.md#living-next-to-the-local-proxy-4190).

For login persistence on a supported platform, use `duck agent install`, then `duck agent status`. Keep the unauthenticated listener on `127.0.0.1`; don't expose it over a LAN or tunnel. Vendor keys stay in the router, not harness configs. Share only the skill folder, never the runtime directory or its logs, keys, or state.

## Quota or request failure

Run `duck status` and check `probedAt`; if older than 30 minutes run `duck probe` (or `--only` for the affected lane). HTTP 402/429 can mean quota rather than bad credentials. Failed streams before output can fall back; an interrupted stream after text or a tool call has started is not replayed. Explicit unpinned `deepseek-*` routes require that exact model or its free alias; dated IDs are not interchangeable. If all authorized routes fail, stop and report the provider status. To restore capacity, wait for reset or onboard another provider with the user's own key.
