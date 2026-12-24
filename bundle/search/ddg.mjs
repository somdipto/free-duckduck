// DuckDuckGo HTML endpoint provider.
// The Instant Answer API (api.duckduckgo.com) is free and keyless but only returns
// instant answers/abstracts, not general web results, so it cannot back an agent.
// This uses html.duckduckgo.com/html/, the endpoint that returns real results,
// and fails loudly when DuckDuckGo serves its anti-bot challenge instead.
import { ProviderBlockedError, NoResultsError } from './errors.mjs';

const ENDPOINT = 'https://html.duckduckgo.com/html/';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'", nbsp: ' ' };
function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, k) => {
    if (k[0] === '#') {
      const n = k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[k.toLowerCase()] ?? m;
  });
}
const stripTags = (s) => decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

function realTarget(href) {
  if (!href) return null;
  const abs = href.startsWith('//') ? `https:${href}` : href.startsWith('/') ? `https://duckduckgo.com${href}` : href;
  try {
    const u = new URL(abs);
    if (u.hostname.endsWith('duckduckgo.com') && u.pathname.startsWith('/l/')) {
      const uddg = u.searchParams.get('uddg');
      return uddg ? decodeURIComponent(uddg) : null;
    }
    if (u.hostname.endsWith('duckduckgo.com') && u.pathname.startsWith('/y.js')) return null; // ad
    return abs;
  } catch { return null; }
}

function looksLikeChallenge(status, body) {
  if (status === 202 || status === 403 || status === 429) return true;
  return /anomaly-modal|challenge-form|bots use DuckDuckGo too|Please complete the following challenge/i.test(body);
}

export async function ddgSearch(query, { limit = 8, timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res, body;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'en-US,en;q=0.9',
        referer: 'https://html.duckduckgo.com/',
      },
      body: new URLSearchParams({ q: query, b: '', kl: 'wt-wt' }).toString(),
    });
    body = await res.text();
  } finally {
    clearTimeout(timer);
  }

  if (looksLikeChallenge(res.status, body)) {
    throw new ProviderBlockedError('ddg', `DuckDuckGo served its bot challenge (HTTP ${res.status}) instead of results`, {
      status: res.status,
      hint: 'html.duckduckgo.com is unreachable from this network. A browser session or another network may pass; a server will not.',
    });
  }
  if (!res.ok) {
    throw new ProviderBlockedError('ddg', `HTTP ${res.status}`, { status: res.status });
  }

  return parseDdgHtml(body, limit, res.status);
}

// Exported so the parser can be tested against real DuckDuckGo markup offline.
export function parseDdgHtml(body, limit = 8, status = 200) {
  const out = [];
  const anchorRe = /<a\b([^>]*class="[^"]*result__a[^"]*"[^>]*)>([\s\S]*?)<\/a>/g;
  const snippets = [];
  const snippetRe = /<a\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of body.matchAll(snippetRe)) snippets.push(stripTags(m[1]));

  let i = 0;
  for (const m of body.matchAll(anchorRe)) {
    const attrs = m[1];
    const href = (attrs.match(/href="([^"]*)"/) || [])[1];
    const url = realTarget(href);
    const title = stripTags(m[2]);
    if (!url || !title) { i++; continue; }
    out.push({ title, url, snippet: snippets[i] || '', provider: 'ddg' });
    i++;
    if (out.length >= limit) break;
  }

  if (out.length === 0) {
    throw new NoResultsError('ddg', `HTTP ${res.status} with 0 parseable results for ${JSON.stringify(query)}`, {
      status: res.status,
      bodyBytes: body.length,
      note: 'A 200 with no results is a failure, never an empty success.',
    });
  }
  return out;
}
