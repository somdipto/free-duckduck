# Free DuckDuck operations

The installer keeps its runtime in `~/.free-duckduck`, installs the `~/.local/bin/duck` link when vacant, and keeps harness defaults unchanged. Rerun setup from the same durable skill directory to update a bundle-managed runtime. Restart it with `duck restart` after replacing server code. Keep `lanes.json` and `keys/` private when backing up an installation.

## Register an authorized route

`duck onboard` prompts for a provider endpoint, model and user-owned key. On a failed probe the candidate is not activated. Use a provider-specific free-only URL/model or spending cap; the router cannot know what a remote provider will charge. For an authorized local model server:

```bash
duck add --name local --base http://127.0.0.1:11434/v1 --model installed-model-id --auth none
duck probe --only local
```

`duck add` also accepts `--key-file` for a provider and credential you've already verified.

Never put provider secrets in harness JSON, CLI arguments, logs, or chat. `duck status` and `duck logs 50` may carry upstream error text: redact before sharing.

## Verify and diagnose

```bash
duck status
duck probe
curl -fsS -i http://127.0.0.1:4191/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Reply with exactly ok"}],"max_tokens":160}'
```

Expect HTTP 200, a non-empty answer, and `x-fd-lane` / `x-fd-model` identifying the chosen route and upstream selector. The completion body may identify a more specific model. A health response or model listing proves only that the local server is running. Judge capability with the actual client: the Messages and Responses adapters cover basic text generation and function tools, not full vendor parity (e.g. native hosted tools, remote compaction or server-side continuity). Don't use a text-only upstream for coding tool traffic.

If the router is down, use `duck up`. If an upstream key or configuration was repaired, run `duck probe --only <lane>` and `duck reset` to clear cooldowns. Do not use reset as a quota retry loop. On a fresh install, `duck agent install` sets up a user launchd or systemd service where supported. Check `duck agent status`; do not report persistent startup if unavailable on the target.
