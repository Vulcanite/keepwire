import type { Bytes } from "./bytes.ts";

/** Settings for time-based one-time codes (RFC 6238). */
export interface Totp {
  secret: Bytes;
  hash: "SHA-1" | "SHA-256" | "SHA-512";
  digits: number;
  period: number; // seconds
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function fromBase32(text: string): Bytes {
  const clean = text.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    const value = ALPHABET.indexOf(char);
    if (value < 0) throw new Error("A setup key has only the letters A to Z and the digits 2 to 7");
    buffer = ((buffer << 5) | value) & 0xfff;
    bits += 5;
    if (bits >= 8) out.push((buffer >> (bits -= 8)) & 0xff);
  }
  if (out.length < 5) throw new Error("This setup key is too short");
  return Uint8Array.from(out);
}

const HASHES = { SHA1: "SHA-1", SHA256: "SHA-256", SHA512: "SHA-512" } as const;

/** Reads what a site shows next to its QR code: a base32 key, or the otpauth:// link inside the QR code. */
export function parseTotp(text: string): Totp {
  if (!/^\s*otpauth:/i.test(text)) return { secret: fromBase32(text), hash: "SHA-1", digits: 6, period: 30 };
  const link = /^\s*otpauth:\/\/([^/?]+)[^?]*\?([^#]*)/i.exec(text);
  if (link?.[1]?.toLowerCase() !== "totp") throw new Error("Only time-based codes (otpauth://totp) are supported");
  const params = new URLSearchParams(link[2]!.trim());
  const name = (params.get("algorithm") ?? "SHA1").toUpperCase().replace("-", "");
  const hash = Object.hasOwn(HASHES, name) ? HASHES[name as keyof typeof HASHES] : null;
  const digits = Number(params.get("digits") ?? 6);
  const period = Number(params.get("period") ?? 30);
  if (!hash || ![6, 7, 8].includes(digits) || !Number.isInteger(period) || period < 5 || period > 300) {
    throw new Error("This link asks for a kind of code that KeepWire cannot make");
  }
  return { secret: fromBase32(params.get("secret") ?? ""), hash, digits, period };
}

export async function totpCode({ secret, hash, digits, period }: Totp, now = Date.now()): Promise<string> {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(Math.floor(now / 1000 / period)));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash }, false, ["sign"]);
  const mac = new DataView(await crypto.subtle.sign("HMAC", key, counter.buffer));
  const offset = mac.getUint8(mac.byteLength - 1) & 0xf;
  return String((mac.getUint32(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, "0");
}
