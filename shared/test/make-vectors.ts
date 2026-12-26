// Prints test vectors with fixed inputs. Run: node shared/test/make-vectors.ts > shared/test/vectors.json
import { deriveUnlockKeys, formatSecretKey, toBase64, VaultCrypto, wrapVaultKey, type Kdf, type VaultItem } from "../src/index.ts";

const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 255);
const masterPassword = "correct horse battery staple \u00e9\ufb01"; // the ligature checks NFKC
const secretKey = seq(0x10, 16);
const vaultKey = seq(0x40, 32);
const vaultId = "6f1c1c9e-3a5b-4c62-9d0e-5b8f3a2d7c11";
const itemId = "0b9e7a54-1f2d-4e3c-8a6b-9c0d1e2f3a4b";
const kdf: Kdf = { alg: "argon2id", memoryKiB: 65536, iterations: 3, parallelism: 1, salt: toBase64(seq(0, 16)) };
const item: VaultItem = {
  type: "login", name: "Example", username: "alice", password: "p\u00e4ss \"quoted\"", urls: ["https://example.com/login"],
  totp: "GEZDGNBVGY3TQOJQ", fields: {},
  notes: "line one\nline two", favorite: true, createdAt: "2026-12-26T00:00:00Z", updatedAt: "2026-12-26T00:00:00Z",
  passwordHistory: [{ password: "old", changedAt: "2026-12-25T00:00:00Z" }],
};
const { authKey, wrapKey } = await deriveUnlockKeys(masterPassword, secretKey, kdf);
const vc = await VaultCrypto.create(vaultKey, vaultId);
console.log(JSON.stringify({
  masterPassword, secretKey: await formatSecretKey(secretKey), secretKeyBytes: toBase64(secretKey), kdf, vaultId,
  authKey: toBase64(authKey), wrapKey: toBase64(wrapKey), vaultKey: toBase64(vaultKey),
  wrappedVaultKey: await wrapVaultKey(vaultKey, wrapKey, vaultId, kdf, seq(0x80, 12)),
  item: { id: itemId, revision: 3, plaintext: item, envelope: await vc.encrypt(itemId, 3, item, seq(0xa0, 12)) },
  deletion: { id: itemId, revision: 4, envelope: await vc.signDeletion(itemId, 4, seq(0xc0, 12)) },
}, null, 2));
