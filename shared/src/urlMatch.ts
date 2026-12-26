import { getDomain } from "tldts";

export type UrlMatch = "exact" | "site" | null;

function parse(url: string): URL | null {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

/**
 * Decides whether a saved URL belongs to the page being filled.
 * exact: same host and port, or the same host's move from http to https on their usual ports.
 * site: same registrable domain or another port, so the user should see the address first.
 * A login saved for https never matches an http page.
 */
export function matchUrl(saved: string, page: string): UrlMatch {
  const s = parse(saved);
  const p = parse(page);
  if (!s || !p) return null;
  if (p.protocol === "http:" && s.protocol === "https:") return null;
  // A port that is usual for its protocol reads as "".
  if (s.hostname === p.hostname) return s.port === p.port && (s.protocol === p.protocol || s.port === "") ? "exact" : "site";
  // Private suffixes count, so alice.github.io and mallory.github.io are different sites.
  const opt = { allowPrivateDomains: true };
  const d = getDomain(s.hostname, opt);
  return d !== null && d === getDomain(p.hostname, opt) ? "site" : null;
}
