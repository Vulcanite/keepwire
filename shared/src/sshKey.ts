import { type Bytes, fromBase64, toBase64 } from "./bytes.ts";

export interface SshFingerprint {
  /** As `ssh-keygen -l` prints it, for example "ssh-ed25519" and "SHA256:…". */
  algorithm: string;
  text: string;
  /** The picture `ssh-keygen -lv` draws, one string per row. */
  art: string[];
}

/** null when the text is not one line of an OpenSSH public key. */
export async function sshFingerprint(publicKey: string): Promise<SshFingerprint | null> {
  const [algorithm = "", body = ""] = publicKey.trim().split(/\s+/);
  if (!/^(ssh|ecdsa|sk)-/.test(algorithm) || !/^[A-Za-z0-9+/]+=*$/.test(body)) return null;
  try {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64(body)));
    return { algorithm, text: `SHA256:${toBase64(hash).replace(/=+$/, "")}`, art: randomArt(hash) };
  } catch {
    return null;
  }
}

/** The "drunken bishop" walk of OpenSSH. */
function randomArt(hash: Bytes): string[] {
  const [width, height, symbols] = [17, 9, " .o+=*BOX@%&#/^"];
  const visits = Array.from({ length: height }, () => new Array<number>(width).fill(0));
  let x = 8;
  let y = 4;
  for (const byte of hash) {
    for (let shift = 0; shift < 8; shift += 2) {
      const step = byte >> shift;
      x = Math.min(Math.max(x + (step & 1 ? 1 : -1), 0), width - 1);
      y = Math.min(Math.max(y + (step & 2 ? 1 : -1), 0), height - 1);
      visits[y]![x]!++;
    }
  }
  const art = visits.map((row) => row.map((n) => symbols[Math.min(n, symbols.length - 1)]!));
  art[4]![8] = "S";
  art[y]![x] = "E";
  return art.map((row) => row.join(""));
}
