/** The query after `#/path?` of the page URL; empty without one. The fake bridge also calls it in node tests, which have no location. */
export function hashQuery(): URLSearchParams {
  const hash = globalThis.location?.hash ?? '';
  const i = hash.indexOf('?');
  return new URLSearchParams(i < 0 ? '' : hash.slice(i + 1));
}

/** `key` in `page`'s address; null while another page is open. */
export const pageAsks = (page: string, key: 'state' | 'demo'): string | null =>
  globalThis.location?.hash.startsWith(`#/${page}?`) ? hashQuery().get(key) : null;

/** hashQuery, or the search string when the hash has no query: the desktop stack's pages and screenshots pass either. */
export function pageQuery(): URLSearchParams {
  return window.location.hash.includes('?') ? hashQuery() : new URLSearchParams(window.location.search);
}
