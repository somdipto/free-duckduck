import { ddgSearch } from './ddg.mjs';
import { exaSearch } from './exa.mjs';
import { SearchError } from './errors.mjs';

export const PROVIDERS = { ddg: ddgSearch, exa: exaSearch };

// Ordered chain. ddg first because it is the endpoint asked for; exa because ddg
// is blocked from server networks. Every failure is recorded, never swallowed.
export async function search(query, { providers = ['ddg', 'exa'], limit = 8 } = {}) {
  const attempts = [];
  for (const name of providers) {
    const fn = PROVIDERS[name];
    if (!fn) { attempts.push({ provider: name, ok: false, code: 'unknown_provider' }); continue; }
    const started = Date.now();
    try {
      const results = await fn(query, { limit });
      attempts.push({ provider: name, ok: true, ms: Date.now() - started, count: results.length });
      return { query, provider: name, results, attempts };
    } catch (err) {
      attempts.push({
        provider: name, ok: false, ms: Date.now() - started,
        code: err.code || 'error', message: err.message,
      });
    }
  }
  throw new SearchError('all_providers_failed', `no provider returned results for ${JSON.stringify(query)}`, { attempts });
}

export { SearchError };
