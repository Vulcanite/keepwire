import { argon2idAsync } from "@noble/hashes/argon2.js";
import { type Bytes, fromBase64, randomBytes, toBase64, utf8 } from "./bytes.ts";
import type { Envelope, ItemRecord, Kdf, VaultItem } from "./types.ts";

// The format is specified in docs/SPEC.md and pinned by test/vectors.json.
// server/backend/internal/vaultcrypto reads the same format in Go, so any change
// here needs a new version label, not an edit.

const KDF_FLOOR = { memoryKiB: 65536, iterations: 3 };
const KDF_CEILING = { memoryKiB: 1048576, iterations: 20 };
const PAD_BLOCK = 256;

export const newKdf = (): Kdf => ({
  alg: "argon2id",
  ...KDF_FLOOR,
  parallelism: 1,
  salt: toBase64(randomBytes(16)),
});

/** The server supplies these values, so refuse weak ones and ones that would hang the browser. */
export function assertKdf(kdf: Kdf): void {
  const ok =
    kdf.alg === "argon2id" &&
    kdf.parallelism === 1 &&
    Number.isInteger(kdf.memoryKiB) &&
    Number.isInteger(kdf.iterations) &&
    kdf.memoryKiB >= KDF_FLOOR.memoryKiB &&
    kdf.memoryKiB <= KDF_CEILING.memoryKiB &&
    kdf.iterations >= KDF_FLOOR.iterations &&
    kdf.iterations <= KDF_CEILING.iterations &&
    fromBase64(kdf.salt).length === 16;
  if (!ok) throw new Error("The server sent unsafe key settings. Unlock was stopped");
}

export interface UnlockKeys {
  /** Sent to the server to log in. Reveals neither the password nor wrapKey. */
  authKey: Bytes;
  /** Never leaves the device. Decrypts the vault key. */
  wrapKey: Bytes;
}

async function hkdf(ikm: Bytes, salt: Bytes, info: string): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: utf8(info) }, key, 256),
  );
}

export async function deriveUnlockKeys(masterPassword: string, secretKey: Bytes, kdf: Kdf): Promise<UnlockKeys> {
  assertKdf(kdf);
  if (secretKey.length !== 16) throw new Error("Secret Key must be 16 bytes");
  const stretched = new Uint8Array(
    await argon2idAsync(utf8(masterPassword.normalize("NFKC")), fromBase64(kdf.salt), {
      m: kdf.memoryKiB,
      t: kdf.iterations,
      p: kdf.parallelism,
      dkLen: 32,
    }),
  );
  const [authKey, wrapKey] = await Promise.all([
    hkdf(stretched, secretKey, "keepwire/v1/auth"),
    hkdf(stretched, secretKey, "keepwire/v1/wrap"),
  ]);
  stretched.fill(0);
  return { authKey, wrapKey };
}

async function seal(key: Bytes, plaintext: Bytes, aad: string, nonce = randomBytes(12)): Promise<Envelope> {
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: utf8(aad) }, k, plaintext);
  return { v: 1, nonce: toBase64(nonce), ct: toBase64(new Uint8Array(ct)) };
}

async function open(key: Bytes, env: Envelope, aad: string): Promise<Bytes> {
  if (env.v !== 1) throw new Error("This data was written by a newer KeepWire");
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(env.nonce), additionalData: utf8(aad) },
      k,
      fromBase64(env.ct),
    ),
  );
}

const vaultKeyAad = (vaultId: string, k: Kdf) =>
  `keepwire/v1/vault-key|${vaultId}|${k.alg}|${k.memoryKiB}|${k.iterations}|${k.parallelism}|${k.salt}`;
const itemAad = (vaultId: string, itemId: string, revision: number) =>
  `keepwire/v1/item|${vaultId}|${itemId}|${revision}`;
const deletionAad = (vaultId: string, itemId: string, revision: number) =>
  `keepwire/v1/deleted|${vaultId}|${itemId}|${revision}`;

export const newVaultKey = (): Bytes => randomBytes(32);

export const wrapVaultKey = (vaultKey: Bytes, wrapKey: Bytes, vaultId: string, kdf: Kdf, nonce?: Bytes) =>
  seal(wrapKey, vaultKey, vaultKeyAad(vaultId, kdf), nonce);

/** Throws if the master password or Secret Key is wrong. */
export async function unwrapVaultKey(env: Envelope, wrapKey: Bytes, vaultId: string, kdf: Kdf): Promise<Bytes> {
  try {
    return await open(wrapKey, env, vaultKeyAad(vaultId, kdf));
  } catch {
    throw new Error("Wrong master password or Secret Key");
  }
}

/** JSON padded with trailing spaces to 256-byte blocks, so ciphertext size hides password length. */
function padJson(value: unknown): Bytes {
  const raw = utf8(JSON.stringify(value));
  const out = new Uint8Array(Math.ceil(raw.length / PAD_BLOCK) * PAD_BLOCK).fill(0x20);
  out.set(raw);
  return out;
}

/** Encrypts and decrypts items. The item id and revision are authenticated, so the server cannot swap them. */
export class VaultCrypto {
  private readonly itemKey: Bytes;
  readonly vaultId: string;
  private constructor(itemKey: Bytes, vaultId: string) {
    this.itemKey = itemKey;
    this.vaultId = vaultId;
  }

  static async create(vaultKey: Bytes, vaultId: string): Promise<VaultCrypto> {
    return new VaultCrypto(await hkdf(vaultKey, new Uint8Array(0), "keepwire/v1/items"), vaultId);
  }

  /** revision is the one this write will become: baseRevision + 1. */
  encrypt(itemId: string, revision: number, item: VaultItem, nonce?: Bytes): Promise<Envelope> {
    return seal(this.itemKey, padJson(item), itemAad(this.vaultId, itemId, revision), nonce);
  }

  async decrypt(itemId: string, revision: number, env: Envelope): Promise<VaultItem> {
    const raw = await open(this.itemKey, env, itemAad(this.vaultId, itemId, revision));
    // Items written before one-time codes and the other item types lack these two.
    const item = JSON.parse(new TextDecoder().decode(raw)) as Partial<VaultItem>;
    return { totp: "", fields: {}, ...item } as VaultItem;
  }

  /** Proof that a device with the vault key deleted the item. It encrypts nothing, so only the tag matters. */
  signDeletion(itemId: string, revision: number, nonce?: Bytes): Promise<Envelope> {
    return seal(this.itemKey, new Uint8Array(0), deletionAad(this.vaultId, itemId, revision), nonce);
  }

  async isSignedDeletion({ id, revision, deleted, envelope }: ItemRecord): Promise<boolean> {
    if (!deleted || !envelope) return false;
    return open(this.itemKey, envelope, deletionAad(this.vaultId, id, revision)).then(
      (empty) => empty.length === 0,
      () => false,
    );
  }
}
