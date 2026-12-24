# Web search bridge, 24 Dec 2026

What changed in this working copy (nothing pushed):

- `bundle/search/` — the provider chain, copied from the dani-search prototype: `ddg.mjs` (HTML
  endpoint, `uddg` decode, ad filter, throws on a 200 with zero results), `exa.mjs` (keyless MCP),
  `index.mjs` (chain, returns every attempt), `errors.mjs`.
- `bundle/websearch.mjs` — the `web_search` tool definition, the search runner, the context message
  used when the client does not speak tools, the `x-fd-search` mode, and the "does this need the
  web" heuristic.
- `bundle/server.mjs` — `handleChat` now dispatches to `handleChatWithSearch`; the old body is
  `handleChatPlain` and gained an optional `x-fd-search` response header. Two shapes: tool round
  trip for clients that declare tools, context injection for everyone else.
- `README.md` — a Web search section.
- `/v1/messages` and `/v1/responses` now search too, through one `withSearch` helper: search runs up
  front and the results go in as a system message, for stream and non-stream alike.
- `test-websearch.sh` — four cases against a real lane.

## Evidence (24 Dec, lane: tokenharbor / deepseek-v4.1-flash:free)

- non-stream, no tools, plain chat question: `x-fd-search: 2`, answered Python 3.15.3 / 8 Dec 2026.
- stream, no tools: `x-fd-search: 1`, real SSE, no tool_call deltas leaked, Mercedes 736 pts with
  formula1.com citations.
- `x-fd-search: off`: no search, model answered from an old cutoff (3.14.4, "as of May 2026").
- phone brain (Dandroid Sico contract, no tools): before the bridge it emitted `navigate_home` to go
  find a browser and answered "Python 3.13". Through the router: `x-fd-search: 1` and
  `{"action_type":"answer","text":"Python 3.15.3"}`.
- agent client declaring a `read_file` tool: tool round trip, `x-fd-search: 1`, current answer.
