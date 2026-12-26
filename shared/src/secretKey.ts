import { type Bytes, randomBytes, utf8 } from "./bytes.ts";

// Crockford base32: no I, L, O or U, so a printed key is hard to misread.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PREFIX = "KW1";
const KEY_BYTES = 16;
const KEY_CHARS = 26; // 128 bits, zero-padded to 130
const CHECK_CHARS = 2;

export const generateSecretKey = (): Bytes => randomBytes(KEY_BYTES);

async function checksum(key: Bytes): Promise<string> {
  const label = utf8("keepwire/v1/secret-key-checksum");
  const input = new Uint8Array(label.length + key.length);
  input.set(label);
  input.set(key, label.length);
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  const ten = (h[0]! << 2) | (h[1]! >> 6);
  return ALPHABET[ten >> 5]! + ALPHABET[ten & 31]!;
}

/** Format for display and printing: KW1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX */
export async function formatSecretKey(key: Bytes): Promise<string> {
  if (key.length !== KEY_BYTES) throw new Error("Secret Key must be 16 bytes");
  let n = 0n;
  for (const b of key) n = (n << 8n) | BigInt(b);
  n <<= 2n;
  let chars = "";
  for (let i = KEY_CHARS - 1; i >= 0; i--) chars += ALPHABET[Number((n >> BigInt(i * 5)) & 31n)]!;
  chars += await checksum(key);
  return `${PREFIX}-${chars.match(/.{4}/g)!.join("-")}`;
}

/** Accepts any case, spacing and dashes. Throws a readable error for a typo. */
export async function parseSecretKey(text: string): Promise<Bytes> {
  let s = text.toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (!s.startsWith(PREFIX)) throw new Error("A Secret Key starts with KW1");
  s = s.slice(PREFIX.length).replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length !== KEY_CHARS + CHECK_CHARS) throw new Error("The Secret Key is incomplete or too long");
  let n = 0n;
  for (const c of s.slice(0, KEY_CHARS)) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new Error("The Secret Key contains an invalid character");
    n = (n << 5n) | BigInt(v);
  }
  const typo = new Error("The Secret Key has a typo. Check it against your emergency kit");
  if ((n & 3n) !== 0n) throw typo;
  n >>= 2n;
  const key = new Uint8Array(KEY_BYTES);
  for (let i = KEY_BYTES - 1; i >= 0; i--) {
    key[i] = Number(n & 255n);
    n >>= 8n;
  }
  if ((await checksum(key)) !== s.slice(KEY_CHARS)) throw typo;
  return key;
}
