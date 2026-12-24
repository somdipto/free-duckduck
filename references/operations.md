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

## Living next to the local proxy (4190)

The router and a local model proxy run side by side without fighting for a port:

- The router listens on **4191** (`FD_PORT`). It **refuses to start** on 4190 or 4187, because those belong to the local proxy (`dani-free`, `opencode-free`).
- The router **reaches** the local proxy as a lane (`dani-free` → `http://127.0.0.1:4190/v1`, priority 10, `auth: none`). That direction is outbound only; the router never binds the proxy's port.
- The proxy can **reach the router** by adding an OpenAI-compatible provider in the proxy's own config: base `http://127.0.0.1:4191/v1`, model `auto`, any non-empty placeholder key (`duckduck`). Put it after the proxy's own free routes so it only takes overflow. The listener is loopback-only and unauthenticated, so the placeholder is not a secret.

Loop safety, so a mis-configuration cannot recurse:

- Every outbound request carries `x-fd-hop`. A request that arrives already carrying a hop of 1 or more came from the local proxy, and the router will not send it back to a proxy lane; it uses remote lanes or fails fast.
- A lane whose base URL points back at the router's own port is dropped from the lane list.
- A proxy → router → proxy cycle therefore ends in one extra hop with an honest error, not a timeout storm.

Prove both directions before trusting the pair:

```bash
curl -sS http://127.0.0.1:4190/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Reply with exactly ok"}]}' | head -c 200
curl -sS -i http://127.0.0.1:4191/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Reply with exactly ok"}]}' | head -20
```

The second response should carry `x-fd-lane: dani-free` when the proxy is the first healthy lane, and the answer should be the proxy's own.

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
