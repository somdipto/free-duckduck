/**
 * Web search for lanes that do not have it.
 *
 * Free DeepSeek endpoints are plain chat completions: no built-in web_search, so an
 * agent on them answers "I cannot reach the internet" or makes something up. This
 * module gives the router a real search it can run on the model's behalf.
 *
 * Chain: DuckDuckGo's HTML endpoint first, keyless Exa second. Every attempt is kept
 * and handed back, so a blocked provider shows up instead of being swallowed.
 */
import { search } from './search/index.mjs';

export const WEB_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_search',
    description: 'Search the live web. Use for anything current, factual, or outside your training data. Returns titles, URLs and snippets.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The search query.' },
        limit: { type: 'integer', description: 'How many results, 1-10. Default 8.' },
      },
      required: ['query'],
    },
  },
};

const MAX_RESULTS = 8;

/** Per-request control: header x-fd-search: off | force | auto. Env FD_WEB_SEARCH=0 disables it. */
export function searchMode(headers = {}) {
  if (String(process.env.FD_WEB_SEARCH || '1') === '0') return 'off';
  const h = String(headers['x-fd-search'] || '').toLowerCase();
  if (h === 'off' || h === '0' || h === 'false') return 'off';
  if (h === 'force' || h === '1' || h === 'true') return 'force';
  return 'auto';
}

export const hasWebSearchTool = (body) =>
  Boolean(body?.tools?.some((t) => t?.function?.name === 'web_search' || t?.name === 'web_search'));

/** True when a question plausibly needs the live web. Cheap and deliberately broad. */
export function looksLikeItNeedsSearch(text) {
  const t = String(text || '');
  if (t.trim().length < 3) return false;
  return /(\blatest\b|\bcurrent(ly)?\b|\btoday\b|\btonight\b|\bnow\b|\bnews\b|\bprice\b|\brelease[ds]?\b|\bversion\b|\bwho (is|won|are)\b|\bwhat (is|was|are)\b|\bwhen (is|was|did|does)\b|\bhow much\b|\bstock\b|\bweather\b|\bchangelog\b|\b202[6-9]\b|\bdownload\b|\bscore\b|\bdeadline\b|\bavailable\b)/i.test(t);
}

/** Run one search. Never throws: the failure is data the model and the logs both see. */
export async function runWebSearch(query, limit = MAX_RESULTS) {
  try {
    const out = await search(String(query || ''), { limit: Math.max(1, Math.min(Number(limit) || MAX_RESULTS, 10)) });
    return {
      ok: true,
      query: out.query,
      provider: out.provider,
      results: out.results.map((r) => ({ title: r.title, url: r.url, snippet: r.snippet })),
      attempts: out.attempts,
    };
  } catch (err) {
    return { ok: false, query, error: { code: err.code || 'search_failed', message: err.message }, attempts: err.attempts || [] };
  }
}

/** A context block for clients that stream and cannot be interrupted mid-turn. */
export function searchContextMessage(result) {
  const lines = [`Live web search for this request (provider: ${result.provider || 'none'}).`];
  if (result.ok) {
    result.results.forEach((r, i) => lines.push(`${i + 1}. ${r.title} - ${r.url}\n   ${r.snippet}`));
  } else {
    lines.push(`Search failed: ${result.error?.message || 'unknown error'}`);
  }
  const failed = (result.attempts || []).filter((a) => !a.ok);
  if (failed.length) lines.push(`Providers that failed: ${failed.map((a) => `${a.provider} (${a.code || a.message})`).join(', ')}`);
  lines.push('Use these results for anything current. Cite the URLs you use. If they do not answer the question, say so.');
  return { role: 'system', content: lines.join('\n') };
}

export const lastUserText = (messages = []) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) return m.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join(' ');
  }
  return '';
};
