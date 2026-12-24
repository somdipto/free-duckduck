#!/usr/bin/env bash
# Exercises the router's web_search bridge against a real free DeepSeek lane.
# Usage: bash test-websearch.sh <lane-key-file>
set -u
KEY_FILE="${1:?path to the lane key file}"
cd "$(dirname "$0")/bundle"
cat > lanes.json <<JSON
{"lanes":[{"name":"tokenharbor","baseUrl":"https://tokenharbor.ai/v1","defaultModel":"deepseek-v4.1-flash:free","models":["deepseek-v4.1-flash:free"],"priority":30,"enabled":true,"apiKeyFile":"$KEY_FILE"}]}
JSON
rm -f state.json quota.json
FD_PORT=4199 node server.mjs > /tmp/fd.log 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT
sleep 1.5
ask() {
  local label="$1" hdr="$2" body="$3"
  echo "===== $label"
  curl -s -m 90 -D /tmp/h.txt -o /tmp/r.out -X POST http://127.0.0.1:4199/v1/chat/completions \
    -H 'content-type: application/json' ${hdr:+-H "$hdr"} -d "$body"
  grep -i 'x-fd-' /tmp/h.txt | tr -d '\r'
  if head -c 1 /tmp/r.out | grep -q '{'; then jq -r '.choices[0].message.content // .error' /tmp/r.out | head -8
  else head -c 600 /tmp/r.out; fi
  echo
}
ask "1 non-stream, auto (tool round trip)" "" \
  '{"model":"auto","messages":[{"role":"user","content":"What is the newest Python release right now and when was it published?"}]}'
ask "2 stream, auto (context injection)" "" \
  '{"model":"auto","stream":true,"messages":[{"role":"user","content":"Which team won the 2026 F1 constructors championship and how many points?"}]}'
ask "3 search off" "x-fd-search: off" \
  '{"model":"auto","messages":[{"role":"user","content":"What is the newest Python release right now?"}]}'
ask "4 forced on a non-question" "x-fd-search: force" \
  '{"model":"auto","messages":[{"role":"user","content":"In one line, what is Dani Lab working on?"}]}'
