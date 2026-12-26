// The query string as page state (ADR-0028 §3): filters, grouping and layout live in the URL, so reload, back and a pasted
// link all show the same screen. Pure helpers are separate from the hook so they can be tested without a browser.
import { useCallback, useEffect, useState } from 'react';

export const NAV_EVENT = 'cc:navigate';

/** Tell every listener (the router, useSearch) that the address changed without a page load. */
export function navigate(url: string, replace = false): void {
  if (replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
  window.dispatchEvent(new Event(NAV_EVENT));
}

/** `next` merged into `current`: null, '' or [] removes a key; an array repeats the key. Keys keep a stable order. */
export function mergeSearch(current: string, next: Record<string, string | string[] | null | undefined>): string {
  const p = new URLSearchParams(current);
  for (const [k, v] of Object.entries(next)) {
    p.delete(k);
    if (Array.isArray(v)) v.filter((x) => x !== '').forEach((x) => p.append(k, x));
    else if (v !== null && v !== undefined && v !== '') p.set(k, v);
  }
  p.sort();
  return p.toString();
}

/** The current query and a setter. `replace` is for typing (one history entry per search, not per keystroke). */
export function useSearch(): [URLSearchParams, (next: Record<string, string | string[] | null | undefined>, replace?: boolean) => void] {
  const [search, setSearch] = useState(window.location.search);
  useEffect(() => {
    const on = () => setSearch(window.location.search);
    window.addEventListener('popstate', on);
    window.addEventListener(NAV_EVENT, on);
    return () => { window.removeEventListener('popstate', on); window.removeEventListener(NAV_EVENT, on); };
  }, []);
  const set = useCallback((next: Record<string, string | string[] | null | undefined>, replace = false) => {
    const q = mergeSearch(window.location.search, next);
    navigate(window.location.pathname + (q ? `?${q}` : ''), replace);
  }, []);
  return [new URLSearchParams(search), set];
}
