declare const __FIREFOX__: boolean;
export const isFirefox = __FIREFOX__;

/** Turns what the user typed into an origin. https only, except on this computer. */
export function vaultOrigin(text: string): string {
  const s = text.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    throw new Error("That is not a web address");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("The vault address must start with https://");
  }
  return url.origin;
}

/** The permission to ask for. Firefox does not accept a port here, so it covers every port of the host. */
export function originPattern(origin: string): string {
  const url = new URL(origin);
  return `${url.protocol}//${isFirefox ? url.hostname : url.host}/*`;
}
