import { applyEdit, emptyDraft, VaultCrypto, type VaultItem, generateSecretKey } from "@keepwire/shared";
import { beforeEach, expect, test, vi } from "vitest";
import { host } from "../src/host.ts";
import { ConflictError, Vault } from "../src/vault.ts";
import { FakeServer, error } from "./fakeServer.ts";

const PASSWORD = "correct horse battery";
const secretKey = generateSecretKey();
const ID = "11111111-1111-4111-8111-111111111111";
const item = (name: string, password = "p"): VaultItem =>
  applyEdit(null, { ...emptyDraft("login"), name, password });
const names = (v: Vault) => v.state.items.map((i) => i.item.name);

let server: FakeServer;
let a: Vault;
beforeEach(async () => {
  server = new FakeServer().install();
  a = await Vault.create("good-token", PASSWORD, secretKey);
});

test("a second device sees what the first one saved, and the server sees no plaintext", async () => {
  await a.save(ID, 0, item("Bank", "hunter2"));
  const b = await Vault.unlock(PASSWORD, secretKey);
  expect(names(b)).toEqual(["Bank"]);
  const sent = server.bodies.join("");
  for (const secret of ["Bank", "hunter2", PASSWORD]) expect(sent).not.toContain(secret);
});

test("a conflict reports the other version and changes nothing on the server", async () => {
  await a.save(ID, 0, item("Bank", "one"));
  const b = await Vault.unlock(PASSWORD, secretKey);
  await b.save(ID, 1, item("Bank", "from b"));

  const mine = item("Bank", "from a");
  const conflict: ConflictError = await a.save(ID, 1, mine).then(() => expect.fail(), (e) => e);
  expect(conflict).toBeInstanceOf(ConflictError);
  expect(conflict).toMatchObject({ revision: 2, deleted: false, item: { password: "from b" } });
  expect(server.items.get(ID)!.revision).toBe(2);
  expect(a.state.items[0]!.item.password).toBe("from b");

  await a.save(ID, conflict.revision, applyEdit(conflict.item, mine));
  expect(a.state.items[0]!.item).toMatchObject({ password: "from a", passwordHistory: [{ password: "from b" }] });
});

test("a conflict with a deleted item can bring it back", async () => {
  await a.save(ID, 0, item("Bank"));
  const b = await Vault.unlock(PASSWORD, secretKey);
  await b.remove(ID, 1);
  const conflict: ConflictError = await a.save(ID, 1, item("Bank 2")).then(() => expect.fail(), (e) => e);
  expect(conflict).toMatchObject({ revision: 2, deleted: true, item: null });
  expect(names(a)).toEqual([]);
  await a.save(ID, 2, item("Bank 2"));
  expect(names(a)).toEqual(["Bank 2"]);
});

test("saving again after a lost reply is not a conflict", async () => {
  server.loseReplyTo = "PUT";
  await expect(a.save(ID, 0, item("Bank"))).rejects.toThrow("Cannot reach");
  await a.save(ID, 0, item("Bank"));
  expect(server.items.get(ID)!.revision).toBe(1);
  expect(names(a)).toEqual(["Bank"]);
});

/** For what happens between the check before a write and the write itself. */
function beforeNextWrite(job: () => Promise<unknown>) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method !== "PUT") return real(url, init);
    globalThis.fetch = real;
    await job();
    return globalThis.fetch(url, init);
  };
}

test("a save or a deletion never replaces an edit that has the same revision after a restore", async () => {
  await a.save(ID, 0, item("Bank"));
  const old = { seq: server.seq, items: new Map(server.items) };
  await a.save(ID, 1, item("Mine"));
  await a.sync();
  Object.assign(server, old, { run: "second" }); // the whole disk, so the session goes on
  const b = await Vault.unlock(PASSWORD, secretKey).catch(() => null);
  expect(b!.state.rollback, "this browser knows more").toBe(true);
  const other = { v: 1 as const, nonce: "AAAAAAAAAAAAAAAA", ct: "BBBB" };
  server.write(ID, other, false);
  await expect(a.save(ID, 2, item("Mine again"))).rejects.toThrow("older data");
  expect(server.items.get(ID)).toMatchObject({ revision: 2, envelope: other });
  expect(a.state).toMatchObject({ rollback: true, items: [{ item: { name: "Mine" } }] });
});

test("our own write never moves the sync position past another device's write", async () => {
  const b = await Vault.unlock(PASSWORD, secretKey);
  for (let i = 1; i <= 5; i++) await a.save(ID, i - 1, item(`Bank ${i}`));
  await a.sync();
  await b.sync();

  // Drop the sync that follows a write, so that the position is what the write left behind.
  beforeNextWrite(async () => {
    await b.save(ID.replaceAll("1", "2"), 0, item("Seq 6"));
    server.intercept = (method, path) => (method === "GET" && path.startsWith("/items") ? error(500, "internal") : undefined);
  });
  await a.save(ID.replaceAll("1", "3"), 0, item("Seq 7"));
  await a.sync();
  expect(server.seq).toBe(7);
  expect(names(a)).toEqual(["Bank 5", "Seq 7"]);

  server.intercept = () => undefined;
  await a.sync();
  expect(server.requests.at(-1)).toBe("GET /items?since=5");
  expect(names(a)).toEqual(["Bank 5", "Seq 6", "Seq 7"]);
});

test("a conflict does not move the sync position either", async () => {
  await a.save(ID, 0, item("Bank"));
  const b = await Vault.unlock(PASSWORD, secretKey);
  await a.sync();
  beforeNextWrite(async () => {
    await b.save(ID.replaceAll("1", "2"), 0, item("Seq 2"));
    await b.save(ID, 1, item("Seq 3"));
    await b.sync();
  });
  await expect(a.save(ID, 1, item("Mine"))).rejects.toBeInstanceOf(ConflictError);
  await a.sync();
  expect(server.requests.at(-1)).toBe("GET /items?since=1");
  expect(names(a)).toEqual(["Seq 2", "Seq 3"]);
});

test("import uploads at most 500 at a time and can be repeated after a lost reply", async () => {
  const entries = Array.from({ length: 1100 }, (_, i) => ({ id: crypto.randomUUID(), item: item(`Item ${i}`) }));
  server.loseReplyTo = "POST /items/batch";
  await expect(a.importItems(entries, () => {})).rejects.toThrow("Cannot reach");
  expect(server.items.size).toBe(500);
  const progress = vi.fn();
  await a.importItems(entries, progress);
  expect(progress.mock.calls.flat()).toEqual([1000, 1100]);
  expect(server.items.size).toBe(1100);
  expect(a.state.items).toHaveLength(1100);
});

test("a rollback stops writes until it is accepted, also after a new unlock", async () => {
  await a.save(ID, 0, item("Bank"));
  const old = { seq: server.seq, items: new Map(server.items) };
  await a.save(ID, 1, item("Bank new"));
  Object.assign(server, old);

  await a.sync();
  expect(a.state.rollback).toBe(true);
  expect(names(a)).toEqual(["Bank new"]);
  await expect(a.save(ID, 2, item("x"))).rejects.toThrow("older data");

  const b = await Vault.unlock(PASSWORD, secretKey);
  expect(b.state).toMatchObject({ rollback: true, items: [] });
  await b.acceptRollback();
  expect(b.state.rollback).toBe(false);
  expect(names(b)).toEqual(["Bank"]);
  await b.save(ID, 1, item("Bank again"));
});

test("damaged items are listed, not hidden", async () => {
  await a.save(ID, 0, item("Bank"));
  await a.save(ID.replaceAll("1", "2"), 0, item("Mail"));
  const [first, second] = [...server.items.values()];
  first!.envelope = second!.envelope;
  const b = await Vault.unlock(PASSWORD, secretKey);
  expect(b.state.unreadable).toEqual([ID]);
  expect(names(b)).toEqual(["Mail"]);
});

test("changing the master password", async () => {
  await a.save(ID, 0, item("Bank"));
  await expect(a.changePassword("wrong password", "quiet lantern orbit")).rejects.toThrow("current master password is wrong");
  await a.changePassword(PASSWORD, "quiet lantern orbit");
  await expect(Vault.unlock(PASSWORD, secretKey)).rejects.toMatchObject({ code: "bad_credentials" });
  expect(names(await Vault.unlock("quiet lantern orbit", secretKey))).toEqual(["Bank"]);
  await a.changePassword("quiet lantern orbit", "mango ferry tuesday");
});

test("a deletion without proof is not believed", async () => {
  await a.save(ID, 0, item("Bank"));
  server.write(ID, null);
  await a.sync();
  expect(a.state.rollback).toBe(true);
  expect(names(a)).toEqual(["Bank"]);
});

test("in the extension: the first sync is compared with the copy from earlier sessions", async () => {
  await a.save(ID, 0, item("Bank"));
  const records = structuredClone(Object.fromEntries(server.items));
  const known = vi.spyOn(host.copy, "read").mockResolvedValue({ vault: { seq: 1, records }, decisions: 0 });
  expect((await Vault.unlock(PASSWORD, secretKey)).state).toMatchObject({ rollback: false, items: [{ id: ID }] });

  server.write(ID, null);
  const b = await Vault.unlock(PASSWORD, secretKey);
  expect(b.state, "our copy stays on screen").toMatchObject({ rollback: true, items: [{ id: ID }] });
  await expect(b.replaceSecretKey(PASSWORD, generateSecretKey())).rejects.toThrow("older data");
  expect(server.requests).not.toContain("POST /rekey");
  known.mockRestore();
  expect((await Vault.unlock(PASSWORD, secretKey)).state.rollback, "a web page keeps no copy to compare with").toBe(false);
});

test("a deletion by another device is believed", async () => {
  await a.save(ID, 0, item("Bank"));
  const b = await Vault.unlock(PASSWORD, secretKey);
  await b.remove(ID, 1);
  await a.sync();
  expect(a.state).toMatchObject({ rollback: false, items: [] });
});

test("replacing the Secret Key: the old key is useless, and every item is under new keys", async () => {
  const [GONE, FORGED] = [ID.replaceAll("1", "2"), ID.replaceAll("1", "3")];
  await a.save(ID, 0, item("Bank", "hunter2"));
  await a.save(GONE, 0, item("Gone"));
  await a.remove(GONE, 1);
  server.write(FORGED, null); // for an item this browser never saw
  await a.sync();
  const before = structuredClone(server.items);
  const newKey = generateSecretKey();
  await expect(a.replaceSecretKey("wrong password", newKey)).rejects.toThrow("current master password is wrong");
  expect(server.items).toEqual(before);

  await a.replaceSecretKey(PASSWORD, newKey);
  expect(server.items.get(ID)).toMatchObject({ revision: 2, deleted: false });
  expect(server.items.get(ID)!.envelope!.ct).not.toBe(before.get(ID)!.envelope!.ct);
  expect(server.items.get(GONE)).toMatchObject({ revision: 3, deleted: true });
  expect(server.items.get(FORGED), "never vouched for").toEqual(before.get(FORGED));
  await expect(Vault.unlock(PASSWORD, secretKey)).rejects.toMatchObject({ code: "bad_credentials" });

  // The same page carries on, and so does a new device.
  await a.save(ID, 2, item("Bank", "hunter3"));
  const b = await Vault.unlock(PASSWORD, newKey);
  expect(b.state).toMatchObject({ rollback: false, unreadable: [], items: [{ item: { name: "Bank", password: "hunter3" } }] });
  await b.changePassword(PASSWORD, "quiet lantern orbit");
  expect(names(await Vault.unlock("quiet lantern orbit", newKey))).toEqual(["Bank"]);
});

test("a vault too large to encrypt again in one request says so, and stays as it is", async () => {
  await a.save(ID, 0, item("Bank"));
  const before = structuredClone(server.items);
  const spy = vi.spyOn(VaultCrypto.prototype, "encrypt").mockResolvedValue({ v: 1, nonce: "", ct: "A".repeat(32 * 1024 * 1024) });
  await expect(a.replaceSecretKey(PASSWORD, generateSecretKey())).rejects.toThrow("too much to encrypt again");
  spy.mockRestore();
  expect(server.items).toEqual(before);
  await a.save(ID, 1, item("Bank 2"));
  expect(names(await Vault.unlock(PASSWORD, secretKey))).toEqual(["Bank 2"]);
});

test("replacing the Secret Key takes in what another device wrote just before", async () => {
  const b = await Vault.unlock(PASSWORD, secretKey);
  await b.save(ID, 0, item("From b"));
  const newKey = generateSecretKey();
  await a.replaceSecretKey(PASSWORD, newKey);
  expect(names(a)).toEqual(["From b"]);
  expect(names(await Vault.unlock(PASSWORD, newKey))).toEqual(["From b"]);
});

test("replacing the Secret Key survives a lost reply, and stops at an item it cannot read", async () => {
  await a.save(ID, 0, item("Bank"));
  server.loseReplyTo = "POST /rekey";
  const newKey = generateSecretKey();
  await a.replaceSecretKey(PASSWORD, newKey);
  expect(a.state).toMatchObject({ rollback: false, unreadable: [] });
  await a.save(ID, 2, item("Bank 2"));

  server.items.get(ID)!.envelope = { v: 1, nonce: "AAAAAAAAAAAAAAAA", ct: "AAAA" };
  const b = await Vault.unlock(PASSWORD, newKey);
  await expect(b.replaceSecretKey(PASSWORD, generateSecretKey())).rejects.toThrow("cannot be read");
});

test("replacing the Secret Key survives a reply that is cut off or garbled", async () => {
  await a.save(ID, 0, item("Bank"));
  const real = globalThis.fetch;
  for (const body of ['{"seq":', "", "null"]) {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const res = await real(url, init);
      return String(url).endsWith("/rekey") ? new Response(body) : res;
    });
    const newKey = generateSecretKey();
    await a.replaceSecretKey(PASSWORD, newKey);
    spy.mockRestore();
    expect(a.state).toMatchObject({ rollback: false, unreadable: [], items: [{ item: { name: "Bank" } }] });
    expect(names(await Vault.unlock(PASSWORD, newKey))).toEqual(["Bank"]);
  }
});

const offline = () => {
  throw new TypeError("offline");
};

test.each([
  ["the check for it fails too", "/prelogin"],
  ["the sync after the check fails", "/items"],
])("a replaced Secret Key whose reply is lost ends the session when %s", async (_, broken) => {
  await a.save(ID, 0, item("Bank"));
  await a.sync();
  a.onEnded = vi.fn();
  server.loseReplyTo = "POST /rekey";
  let asked = false;
  server.intercept = (method, path) => {
    asked ||= path === "/rekey";
    return asked && method === "GET" && path.startsWith(broken) ? offline() : undefined;
  };
  const newKey = generateSecretKey();
  const replacing = a.replaceSecretKey(PASSWORD, newKey);
  const queued = a.save(ID, 2, item("Written with the old key"));
  await expect(replacing).rejects.toThrow("Cannot reach");
  await expect(queued).rejects.toThrow("locked");
  server.intercept = () => undefined;
  await expect(a.save(ID, 2, item("Written with the old key"))).rejects.toThrow("locked");
  expect(a.onEnded).toHaveBeenCalledExactlyOnceWith("secretKeyUnsure");
  expect(server.requests.at(-1)).toBe("POST /logout");

  const b = await Vault.unlock(PASSWORD, newKey);
  expect(b.state).toMatchObject({ rollback: false, unreadable: [], items: [{ item: { name: "Bank" } }] });
});

test("a Secret Key change that may still arrive ends the session, and a refused one does not", async () => {
  await a.save(ID, 0, item("Bank"));
  a.onEnded = vi.fn();
  server.intercept = (_, path) => (path === "/rekey" ? error(409, "vault_changed") : undefined);
  await expect(a.replaceSecretKey(PASSWORD, generateSecretKey())).rejects.toMatchObject({ code: "vault_changed" });
  expect(a.onEnded).not.toHaveBeenCalled();
  await a.save(ID, 1, item("Bank 2"));
  await a.sync();

  server.intercept = (_, path) => (path === "/rekey" ? offline() : undefined);
  await expect(a.replaceSecretKey(PASSWORD, generateSecretKey())).rejects.toThrow("Cannot reach");
  expect(a.onEnded).toHaveBeenCalledExactlyOnceWith("secretKeyUnsure");
  expect(a.state.items).toEqual([]);
  expect(names(await Vault.unlock(PASSWORD, secretKey))).toEqual(["Bank 2"]);
});

test("a password change whose reply is lost ends the session", async () => {
  a.onEnded = vi.fn();
  server.loseReplyTo = "POST /password";
  await expect(a.changePassword(PASSWORD, "another good password")).rejects.toThrow("Cannot reach");
  expect(a.onEnded).toHaveBeenCalledExactlyOnceWith("passwordUnsure");
  await Vault.unlock("another good password", secretKey);
});

test("a slow answer in one tab does not undo what another tab has seen", async () => {
  await a.save(ID, 0, item("Old"));
  await a.sync();
  const backup = structuredClone({ items: server.items, seq: server.seq });
  const b = await Vault.unlock(PASSWORD, secretKey);

  // b's sync is answered now, but the answer arrives after a has saved.
  const real = globalThis.fetch;
  let arrive = () => {};
  const spy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (url, init) => {
    const res = await real(url, init);
    await new Promise<void>((done) => (arrive = done));
    return res;
  });
  const slow = b.sync();
  await vi.waitFor(() => expect(spy).toHaveBeenCalled());
  await a.save(ID, 1, item("New"));
  await a.sync();
  arrive();
  await slow;
  spy.mockRestore();

  server.items = structuredClone(backup.items);
  server.seq = backup.seq;
  // An open tab that had not seen the newer data itself, and a new one.
  await b.sync();
  expect(b.state.rollback).toBe(true);
  const c = await Vault.unlock(PASSWORD, secretKey);
  expect(c.state.rollback).toBe(true);
  // Only the user's yes lets the counter go back.
  await c.acceptRollback();
  expect((await Vault.unlock(PASSWORD, secretKey)).state).toMatchObject({ rollback: false, items: [{ item: { name: "Old" } }] });
});

test("a save that the server confirmed is not forgotten, even if the sync after it failed", async () => {
  await a.save(ID, 0, item("Old"));
  await a.sync();
  const backup = structuredClone({ items: server.items, seq: server.seq });
  let spy: { mockRestore(): void } | undefined;
  beforeNextWrite(async () => {
    const real = globalThis.fetch;
    spy = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) =>
      String(url).includes("/items?since") ? Promise.reject(new TypeError("offline")) : real(url, init),
    );
  });
  await a.save(ID, 1, item("New"));
  await a.sync();
  expect(a.state.offline).toBe(true);
  spy!.mockRestore();
  server.items = backup.items;
  server.seq = backup.seq;
  expect((await Vault.unlock(PASSWORD, secretKey)).state.rollback).toBe(true);
});

test("a damaged newer version does not replace the readable one", async () => {
  await a.save(ID, 0, item("Bank"));
  await a.sync();
  server.write(ID, { v: 1, nonce: "AAAAAAAAAAAAAAAA", ct: "AAAA" }, false);
  await a.sync();
  expect(a.state).toMatchObject({ rollback: true, unreadable: [], items: [{ item: { name: "Bank" } }] });
});

test("an expired token ends the session, and closing drops every item", async () => {
  await a.save(ID, 0, item("Bank"));
  a.onEnded = vi.fn(() => a.close());
  server.intercept = () => error(401, "unauthorized");
  await a.sync();
  expect(a.onEnded).toHaveBeenCalledExactlyOnceWith("expired");
  expect(a.state.items).toEqual([]);
  expect(JSON.stringify(a)).not.toContain("Bank");
});
