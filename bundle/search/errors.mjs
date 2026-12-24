export class SearchError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'SearchError';
    this.code = code;
    Object.assign(this, extra);
  }
}
export class ProviderBlockedError extends SearchError {
  constructor(provider, message, extra) {
    super('provider_blocked', `${provider}: ${message}`, { provider, ...extra });
    this.name = 'ProviderBlockedError';
  }
}
export class NoResultsError extends SearchError {
  constructor(provider, message, extra) {
    super('no_results', `${provider}: ${message}`, { provider, ...extra });
    this.name = 'NoResultsError';
  }
}
