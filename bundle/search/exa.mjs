// Keyless fallback: Exa's public MCP endpoint (mcp.exa.ai/mcp) answers web_search_exa
// with no key. This is the same keyless route OpenCode and Kilo already use.
// It returns real web results (title, url, published, highlights), not instant answers.
import { ProviderBlockedError, NoResultsError } from './errors.mjs';

const ENDPOINT = 'https://mcp.exa.ai/mcp';

function parseSse(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const raw = t.slice(5).trim();
    if (!raw || raw === '[DONE]') continue;
    try { out.push(JSON.parse(raw)); } catch { /* ignore keep-alive noise */ }
  }
  return out;
}

function parseBlocks(markdown) {
  const results = [];
  for (const chunk of markdown.split(/\n-{3,}\n/)) {
    const title = (chunk.match(/^Title:\s*(.+)$/m) || [])[1];
    const url = (chunk.match(/^URL:\s*(\S+)$/m) || [])[1];
    if (!title || !url) continue;
    const published = (chunk.match(/^Published:\s*(.+)$/m) || [])[1] || null;
    const author = (chunk.match(/^Author:\s*(.+)$/m) || [])[1] || null;
    const hi = chunk.split(/^Highlights:\s*$/m)[1] || '';
    const snippet = hi.replace(/^\s*-\s*/gm, '').replace(/\s+/g, ' ').trim().slice(0, 400);
    results.push({ title: title.trim(), url: url.trim(), snippet, published, author, provider: 'exa' });
  }
  return results;
}

export async function exaSearch(query, { limit = 8, timeoutMs = 30000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res, text;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'web_search_exa', arguments: { query, numResults: Math.min(limit, 10) } },
      }),
    });
    text = await res.text();
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new ProviderBlockedError('exa', `HTTP ${res.status}`, { status: res.status });

  const frames = parseSse(text);
  const payload = frames.find((f) => f?.result?.content) || frames.find((f) => f?.error) || null;
  if (!payload) throw new ProviderBlockedError('exa', 'no JSON-RPC payload in response', { bytes: text.length });
  if (payload.error) throw new ProviderBlockedError('exa', payload.error.message || 'JSON-RPC error', { error: payload.error });

  const markdown = (payload.result.content || []).map((c) => c.text || '').join('\n');
  const results = parseBlocks(markdown).slice(0, limit);
  if (results.length === 0) {
    throw new NoResultsError('exa', `0 parseable results for ${JSON.stringify(query)}`, { bytes: text.length });
  }
  return results;
}
