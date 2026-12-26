import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertKdf, decryptAll, defaultGenerator, deriveUnlockKeys, emptyVault, formatSecretKey, fromBase64, generatePassword,
  generateSecretKey, type ItemRecord, matchUrl, mergeFull, mergeSync, fetchChanges, mergeWrites, newKdf, newVaultKey, parseSecretKey, RollbackError, toBase64,
  Api, unwrapVaultKey, utf8, VaultCrypto, wrapVaultKey, type Kdf, type VaultItem,
} from "../src/index.ts";
import v from "./vectors.json" with { type: "json" };

const kdf = v.kdf as Kdf;
const env = (e: unknown) => e as ItemRecord["envelope"] & object;
const item = v.item.plaintext as VaultItem;
const vc = () => VaultCrypto.create(fromBase64(v.vaultKey), v.vaultId);

describe("vectors", () => {
  it("derives the pinned keys and opens the pinned data", async () => {
    const k = await deriveUnlockKeys(v.masterPassword, await parseSecretKey(v.secretKey), kdf);
    expect(toBase64(k.authKey)).toBe(v.authKey);
    expect(toBase64(k.wrapKey)).toBe(v.wrapKey);
    expect(toBase64(await unwrapVaultKey(env(v.wrappedVaultKey), k.wrapKey, v.vaultId, kdf))).toBe(v.vaultKey);
    expect(await (await vc()).decrypt(v.item.id, 3, env(v.item.envelope))).toEqual(item);
    const { id, revision, envelope } = v.deletion;
    expect(await (await vc()).isSignedDeletion({ id, revision, envelope: env(envelope), seq: 1, deleted: true, updatedAt: "" })).toBe(true);
  });
});

describe("item encryption", () => {
  it("rejects a changed id, revision, vault or ciphertext", async () => {
    const c = await vc();
    const e = env(v.item.envelope);
    await expect(c.decrypt(crypto.randomUUID(), 3, e)).rejects.toThrow();
    await expect(c.decrypt(v.item.id, 2, e)).rejects.toThrow();
    await expect((await VaultCrypto.create(fromBase64(v.vaultKey), "other")).decrypt(v.item.id, 3, e)).rejects.toThrow();
    const ct = fromBase64(e.ct);
    ct[0]! ^= 1;
    await expect(c.decrypt(v.item.id, 3, { ...e, ct: toBase64(ct) })).rejects.toThrow();
  });
  it("uses a fresh nonce and hides small length differences", async () => {
    const c = await vc();
    const a = await c.encrypt(v.item.id, 1, { ...item, password: "a" });
    const b = await c.encrypt(v.item.id, 1, { ...item, password: "a".repeat(9) });
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.ct.length).toBe(b.ct.length);
  });
});

describe("unlock", () => {
  it("fails on a wrong Secret Key or on swapped KDF settings", async () => {
    const wrapKey = fromBase64(v.wrapKey);
    await expect(unwrapVaultKey(env(v.wrappedVaultKey), newVaultKey(), v.vaultId, kdf)).rejects.toThrow("Wrong master");
    await expect(unwrapVaultKey(env(v.wrappedVaultKey), wrapKey, v.vaultId, newKdf())).rejects.toThrow("Wrong master");
    const k = newVaultKey();
    const fresh = newKdf();
    expect(await unwrapVaultKey(await wrapVaultKey(k, wrapKey, "x", fresh), wrapKey, "x", fresh)).toEqual(k);
  });
  it("refuses weak or huge KDF settings from the server", () => {
    expect(() => assertKdf(kdf)).not.toThrow();
    for (const bad of [{ memoryKiB: 8 }, { iterations: 1 }, { memoryKiB: 1 << 24 }, { iterations: 1e6 }, { salt: "AA==" }])
      expect(() => assertKdf({ ...kdf, ...bad })).toThrow("unsafe");
  });
});

describe("Secret Key text", () => {
  it("round trips, tolerates formatting and catches single-character typos", async () => {
    for (let i = 0; i < 50; i++) {
      const k = generateSecretKey();
      const s = await formatSecretKey(k);
      expect(s).toMatch(/^KW1(-[0-9A-Z]{4}){7}$/);
      expect(await parseSecretKey(` ${s.toLowerCase().replaceAll("-", " ")} `)).toEqual(k);
    }
    const s = v.secretKey;
    let caught = 0;
    for (let i = 4; i < s.length; i++) {
      if (s[i] === "-") continue;
      const bad = s.slice(0, i) + (s[i] === "7" ? "8" : "7") + s.slice(i + 1);
      await parseSecretKey(bad).catch(() => caught++);
    }
    expect(caught).toBe(28);
    await expect(parseSecretKey("nope")).rejects.toThrow("KW1");
  });
});

describe("generator", () => {
  it("honours options and includes every chosen kind", () => {
    for (let i = 0; i < 200; i++) {
      const p = generatePassword({ ...defaultGenerator, length: 8 });
      expect(p).toHaveLength(8);
      expect(p).toMatch(/[a-z]/);
      expect(p).toMatch(/[A-Z]/);
      expect(p).toMatch(/[2-9]/);
      expect(p).toMatch(/[^A-Za-z0-9]/);
      expect(p).not.toMatch(/[Il1O0o]/);
    }
    expect(() => generatePassword({ ...defaultGenerator, length: 4 })).toThrow();
  });
});

describe("URL matching", () => {
  it.each([
    ["https://example.com/login", "https://example.com/other", "exact"],
    ["example.com", "https://example.com", "exact"],
    ["https://example.com", "https://login.example.com", "site"],
    ["https://example.com", "http://example.com", null],
    ["http://nas.local", "https://nas.local", "exact"],
    ["http://10.0.0.1:8080", "http://10.0.0.1:8080/login", "exact"],
    ["http://10.0.0.1:8080", "https://10.0.0.1:9443", "site"],
    ["http://10.0.0.1:8080", "https://10.0.0.1", "site"],
    ["http://10.0.0.1:8443", "https://10.0.0.1:8443", "site"],
    ["http://10.0.0.1", "https://10.0.0.1:9443", "site"],
    ["https://example.com", "https://example.com.evil.net", null],
    ["https://example.com", "https://evilexample.com", null],
    ["https://alice.github.io", "https://mallory.github.io", null],
    ["https://a.co.uk", "https://b.co.uk", null],
    ["https://10.0.0.1:8443", "https://10.0.0.1:9443", "site"],
    ["https://10.0.0.1", "https://10.0.0.2", null],
    ["javascript:alert(1)", "https://example.com", null],
    ["https://example.com@evil.net", "https://example.com", null],
    ["", "https://example.com", null],
  ])("%s on %s is %s", (saved, page, want) => expect(matchUrl(saved, page)).toBe(want));
});

describe("sync", async () => {
  const c = await vc();
  const envelopes = new Map(await Promise.all([1, 2, 3].map(async (r) => [r, await c.encrypt(v.item.id, r, item)] as const)));
  const rec = (revision: number, seq: number, ct?: string): ItemRecord => ({
    id: v.item.id, revision, seq, deleted: false, envelope: { ...envelopes.get(revision)!, ...(ct && { ct }) }, updatedAt: "",
  });
  const refused = (merge: Promise<unknown>) => expect(merge).rejects.toThrow(RollbackError);
  const start = () => mergeSync(emptyVault(), { seq: 5, items: [rec(2, 5)] }, c);

  it("merges forward and refuses to go back", async () => {
    const one = await start();
    expect((await mergeSync(one, { seq: 6, items: [rec(3, 6)] }, c)).records[v.item.id]!.revision).toBe(3);
    await refused(mergeSync(one, { seq: 4, items: [] }, c));
    await refused(mergeSync(one, { seq: 7, items: [rec(1, 7)] }, c));
    await refused(mergeSync(one, { seq: 7, items: [rec(2, 7, "changed")] }, c));
  });
  it("still fetches another device's change after an own write", async () => {
    const other = { ...rec(1, 6), id: crypto.randomUUID() };
    let mine = await mergeWrites(await start(), [rec(3, 7)], c); // seq 6 was the other device
    expect(mine.seq).toBe(5);
    mine = await mergeSync(mine, { seq: 7, items: [other, rec(3, 7)] }, c);
    expect(Object.keys(mine.records)).toHaveLength(2);
    await refused(mergeWrites(mine, [rec(1, 8)], c));
  });
  it("notices when only our latest write was lost", async () => {
    await refused(mergeSync(await mergeWrites(await start(), [rec(3, 6)], c), { seq: 5, items: [] }, c));
  });
  it("notices a restore even when the counter has passed ours", async () => {
    const other = (seq: number) => ({ ...rec(1, seq), id: crypto.randomUUID() });
    const mine = await start();
    // Restored to before our item existed, then used until the counter reached 9.
    await refused(mergeFull(mine, { seq: 9, items: [other(8), other(9)] }, c));
    // Restored to an older revision of our item.
    await refused(mergeFull(mine, { seq: 9, items: [rec(1, 3), other(9)] }, c));
    expect((await mergeFull(mine, { seq: 9, items: [rec(2, 5), other(9)] }, c)).seq).toBe(9);
  });
  it("compares everything again after the server was restarted", async () => {
    const asked: number[] = [];
    const api = { sync: async (since: number) => (asked.push(since), { seq: 7, run: "b", items: [] }) } as unknown as Api;
    const local = { ...emptyVault(), seq: 5, run: "b" };
    expect((await fetchChanges(api, local, false)).all).toBe(false);
    expect((await fetchChanges(api, { ...local, run: "a" }, false)).all).toBe(true);
    expect((await fetchChanges(api, { ...emptyVault(), seq: 5 }, false)).all, "a copy from before this existed").toBe(true);
    expect((await fetchChanges(api, local, true)).all).toBe(true);
    expect(asked).toEqual([5, 5, 0, 5, 0, 0]);
  });
  it("lets a deletion take away an item only with proof for that item and revision", async () => {
    const gone = (envelope: ItemRecord["envelope"], id = v.item.id): ItemRecord => ({ ...rec(3, 6), id, deleted: true, envelope });
    const mine = await start();
    const merge = (r: ItemRecord) => mergeSync(mine, { seq: 6, items: [r] }, c);
    expect((await merge(gone(await c.signDeletion(v.item.id, 3)))).records[v.item.id]!.deleted).toBe(true);
    const otherVault = await VaultCrypto.create(newVaultKey(), v.vaultId);
    for (const forged of [
      null,
      await c.signDeletion(v.item.id, 2),
      await c.signDeletion(crypto.randomUUID(), 3),
      await otherVault.signDeletion(v.item.id, 3),
      await c.encrypt(v.item.id, 3, item), // a real envelope for this revision, but not for a deletion
    ]) await refused(merge(gone(forged)));
    // This device never had the item, so an old deletion without proof takes nothing from it.
    expect((await merge(gone(null, crypto.randomUUID()))).seq).toBe(6);
  });
  it("keeps an item that it can read when the newer version is damaged", async () => {
    const mine = await start();
    for (const envelope of [null, { v: 1, nonce: "AAAAAAAAAAAAAAAA", ct: "AAAA" } as const, envelopes.get(2)!]) {
      const damaged = { ...rec(3, 6), envelope };
      await refused(mergeSync(mine, { seq: 6, items: [damaged] }, c));
      await refused(mergeFull(mine, { seq: 6, items: [damaged] }, c));
      await refused(mergeWrites(mine, [damaged], c));
      // A device that never had a good copy reports it.
      const fresh = await mergeSync(emptyVault(), { seq: 6, items: [damaged] }, c);
      expect(await decryptAll(fresh, c)).toEqual({ items: [], unreadable: [v.item.id] });
    }
  });
  it("refuses any other record under a revision that it knows", async () => {
    const mine = await start();
    const same = mine.records[v.item.id]!;
    expect(await mergeSync(mine, { seq: 6, items: [{ ...same, seq: 6 }] }, c)).toMatchObject({ seq: 6 });
    for (const other of [{ deleted: true }, { envelope: null }, { envelope: { ...same.envelope!, nonce: "AAAAAAAAAAAAAAAA" } }]) {
      await refused(mergeSync(mine, { seq: 6, items: [{ ...same, ...other, seq: 6 }] }, c));
      await refused(mergeWrites(mine, [{ ...same, ...other, seq: 6 }], c));
    }
  });
  it("does not read a deletion as an item", async () => {
    await expect(c.decrypt(v.item.id, 3, await c.signDeletion(v.item.id, 3))).rejects.toThrow();
  });
  it("reports unreadable items instead of dropping them", async () => {
    const good = { ...rec(3, 1), envelope: env(v.item.envelope) };
    const bad = { ...rec(1, 2, "AAAA"), id: crypto.randomUUID() };
    const out = await decryptAll({ seq: 2, records: { [good.id]: good, [bad.id]: bad } }, c);
    expect(out.items.map((i) => i.item.name)).toEqual(["Example"]);
    expect(out.unreadable).toEqual([bad.id]);
  });
});

describe("Api", () => {
  const answer = (body: BodyInit, status = 200) => {
    vi.stubGlobal("fetch", async () => new Response(body, { status }));
    return new Api("").status();
  };
  afterEach(() => vi.unstubAllGlobals());
  it("never takes half a reply for a whole one", async () => {
    const cut = new ReadableStream({
      start(out) { out.enqueue(utf8('{"version":')); out.error(new TypeError("network error")); },
    });
    await expect(answer(cut)).rejects.toMatchObject({ code: "network", refused: false });
    await expect(answer('{"version":')).rejects.toMatchObject({ code: "bad_reply", refused: false });
    await expect(answer("null")).rejects.toMatchObject({ code: "bad_reply", refused: false });
    await expect(answer("<h1>Bad gateway</h1>", 502)).rejects.toMatchObject({ code: "unknown", status: 502, refused: false });
    await expect(answer("{}", 409)).rejects.toMatchObject({ refused: true });
  });
});
