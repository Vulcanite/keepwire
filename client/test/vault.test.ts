import { emptyDraft, formatSecretKey, type ItemDraft } from "@keepwire/shared";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { fakeChrome, FakeServer } from "./fakes.ts";
import { isIdle, lock, lockAll, lockIfIdle } from "../src/lock.ts";
import { disk, memory } from "../src/store.ts";
import * as vault from "../src/vault.ts";

const URL = "https://vault.test";
const PASSWORD = "correct horse battery";
const draft = (name: string, password = "hunter2"): ItemDraft => ({
  ...emptyDraft("login"),
  name,
  username: "sam",
  password,
  urls: ["https://example.com"],
});

let server: FakeServer;
const openView = async () => {
  const v = await vault.view();
  if (v.state !== "open") throw new Error(`state is ${v.state}`);
  return v;
};
const names = async () => (await openView()).items.map((i) => i.name);
/** Presses the button under the list that is on screen now. */
const resolve = async (choice: "mine" | "server") => vault.resolveRollback(choice, (await openView()).newer);
const add = async (name: string, password?: string) => {
  const id = crypto.randomUUID();
  expect(await vault.save(id, 0, draft(name, password))).toBeNull();
  return id;
};
/** What another device would write. */
const writeElsewhere = async (id: string, baseRevision: number, item: ItemDraft | null) => {
  const full = item && { ...item, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", passwordHistory: [] };
  const crypto = await server.crypto();
  const envelope = await (full ? crypto.encrypt(id, baseRevision + 1, full) : crypto.signDeletion(id, baseRevision + 1));
  expect(server.write({ id, baseRevision, deleted: !full, envelope })).not.toBeNull();
};

beforeEach(async () => {
  await Promise.all([fakeChrome.storage.local.clear(), fakeChrome.storage.session.clear()]);
  server = new FakeServer();
  globalThis.fetch = server.fetch;
  await server.setPassword(PASSWORD);
  await vault.connect(URL, await formatSecretKey(server.secretKey), PASSWORD);
});

test("nothing readable is written to disk", async () => {
  await add("Bank of Testing", "s3cret-pass");
  const onDisk = JSON.stringify(await fakeChrome.storage.local.get());
  for (const secret of ["Bank of Testing", "s3cret-pass", PASSWORD, (await memory.get()).vaultKey!]) {
    expect(onDisk).not.toContain(secret);
  }
});

test("setup keeps nothing when the password is wrong", async () => {
  await vault.disconnect();
  await expect(vault.connect(URL, await formatSecretKey(server.secretKey), "nope")).rejects.toThrow("Wrong master password");
  expect(await fakeChrome.storage.local.get()).toEqual({});
});

describe("auto-lock", () => {
  test("isIdle", () => {
    const min = 60_000;
    expect(isIdle(0, 15, 15 * min - 1)).toBe(false);
    expect(isIdle(0, 15, 15 * min)).toBe(true);
    expect(isIdle(10 * min, 15, 0)).toBe(true); // clock set back
  });

  test("locks after the limit and forgets the key", async () => {
    await lockIfIdle();
    expect((await vault.view()).state).toBe("open");
    await memory.set({ lastActive: Date.now() - 16 * 60_000 });
    await lockIfIdle();
    expect((await vault.view()).state).toBe("locked");
    expect(await fakeChrome.storage.session.get()).not.toHaveProperty("vaultKey");
  });

  test("a sync that finishes after locking leaves it locked", async () => {
    const syncing = vault.sync();
    await lock();
    await syncing.catch(() => {});
    expect((await vault.view()).state).toBe("locked");
  });
});

test("the Lock button also tells an open full vault, but replacing the key does not", async () => {
  await lockAll();
  expect((await vault.view()).state).toBe("locked");
  const { lockedAt } = await memory.get();
  expect(lockedAt!.at).toBeGreaterThan(0);
  await vault.unlock(PASSWORD);
  const { cache } = await disk.get();
  await vault.replaceSecretKey(await formatSecretKey(server.secretKey), cache!, cache!.vault);
  expect((await vault.view()).state).toBe("locked");
  expect((await memory.get()).lockedAt).toEqual(lockedAt);
});

describe("offline", () => {
  test("opens the copy on this device, read-only", async () => {
    await add("Mail");
    await lock();
    server.online = false;
    await vault.unlock(PASSWORD);
    const v = await openView();
    expect(v.link).toBe("offline");
    expect(v.syncedAt).not.toBeNull();
    expect(v.items.map((i) => i.name)).toEqual(["Mail"]);
    await expect(vault.save(crypto.randomUUID(), 0, draft("New"))).rejects.toThrow("read-only");
    server.online = true;
    await vault.sync();
    expect((await openView()).link).toBe("signedOut"); // no token yet
  });

  test("wrong password", async () => {
    await lock();
    server.online = false;
    await expect(vault.unlock("nope")).rejects.toThrow("does not open the copy on this device");
    expect((await vault.view()).state).toBe("locked");
  });
});

describe("master password changed elsewhere", () => {
  test("stays open read-only until the new password is given, then the new one works offline", async () => {
    await add("Mail");
    await server.setPassword("a new password");
    await vault.sync();
    expect((await openView()).link).toBe("signedOut");
    expect(await names()).toEqual(["Mail"]);
    await expect(vault.unlock(PASSWORD)).rejects.toThrow("changed on another device");
    await vault.unlock("a new password");
    expect((await openView()).link).toBe("ok");
    await lock();
    server.online = false;
    await expect(vault.unlock(PASSWORD)).rejects.toThrow("does not open the copy");
    await vault.unlock("a new password");
    expect(await names()).toEqual(["Mail"]);
  });
});

describe("sync position", () => {
  const beforeNextWrite = (other: () => Promise<void>) => {
    globalThis.fetch = async (url, init) => {
      if (init?.method !== "GET") {
        globalThis.fetch = server.fetch;
        await other();
      }
      return server.fetch(url, init);
    };
  };
  const position = async () => (await disk.get()).cache!.vault.seq;

  test("our own write does not hide one another device made just before it", async () => {
    const mine = await add("Mine");
    for (let i = server.seq; i < 5; i++) await add(`Filler ${i}`);
    await vault.sync();
    expect(await position()).toBe(5);
    // Between the check before a save and the save itself.
    beforeNextWrite(() => writeElsewhere(crypto.randomUUID(), 0, draft("Theirs"))); // seq 6
    await vault.save(mine, 1, draft("Mine, edited")); // seq 7
    expect(server.seq).toBe(7);
    expect(await position()).toBe(5);
    await vault.sync();
    expect(await names()).toContain("Theirs");
    expect(await position()).toBe(7);
  });

  test("neither does a conflict, a delete or a rollback upload", async () => {
    const id = await add("Mail");
    const restore = server.snapshot();
    await vault.sync();
    const before = await position();
    beforeNextWrite(async () => {
      await writeElsewhere(crypto.randomUUID(), 0, draft("Theirs"));
      await writeElsewhere(id, 1, draft("Mail", "theirs"));
    });
    expect(await vault.save(id, 1, draft("Mail", "mine"))).not.toBeNull();
    expect(await position()).toBe(before);
    await vault.sync();
    const synced = await position();
    beforeNextWrite(() => writeElsewhere(crypto.randomUUID(), 0, draft("Theirs too")));
    expect(await vault.remove(id, 2)).toBeNull();
    expect(await position()).toBe(synced);
    await vault.sync();
    expect(await names()).toEqual(["Theirs", "Theirs too"]);

    restore();
    await vault.sync();
    // Another device writes between our full copy and our upload.
    beforeNextWrite(() => writeElsewhere(crypto.randomUUID(), 0, draft("In between")));
    await resolve("mine");
    expect(await names()).toEqual(["In between", "Theirs", "Theirs too"]);
  });
});

describe("conflicts", () => {
  test("keep mine: saves over the other edit and keeps its password in the history", async () => {
    const id = await add("Mail", "first");
    await writeElsewhere(id, 1, draft("Mail", "theirs"));
    const conflict = await vault.save(id, 1, draft("Mail", "mine"));
    expect(conflict).toMatchObject({ revision: 2, theirs: { password: "theirs" } });
    expect(await vault.save(id, conflict!.revision, draft("Mail", "mine"))).toBeNull();
    const { item } = await vault.item(id);
    expect(item.password).toBe("mine");
    expect(item.passwordHistory[0]!.password).toBe("theirs");
  });

  test("use theirs: the other edit is already in place", async () => {
    const id = await add("Mail");
    await writeElsewhere(id, 1, draft("Mail at work"));
    await vault.save(id, 1, draft("Mine"));
    expect(await names()).toEqual(["Mail at work"]);
  });

  test("a save whose reply was lost is not a conflict and is not doubled", async () => {
    const id = crypto.randomUUID();
    await writeElsewhere(id, 0, draft("Mail"));
    expect(await vault.save(id, 0, draft("Mail"))).toBeNull();
    expect(await names()).toEqual(["Mail"]);
  });

  test("deleting something edited elsewhere asks first", async () => {
    const id = await add("Mail");
    await writeElsewhere(id, 1, draft("Mail", "newer"));
    const conflict = await vault.remove(id, 1);
    expect(conflict?.theirs?.password).toBe("newer");
    expect(await vault.remove(id, conflict!.revision)).toBeNull();
    expect(await names()).toEqual([]);
  });
});

describe("deletions", () => {
  test("one signed by another device is taken over", async () => {
    const id = await add("Mail");
    await writeElsewhere(id, 1, null);
    await vault.sync();
    expect(await openView()).toMatchObject({ link: "ok", items: [] });
  });

  /** The server says that Mail is deleted, without proof. */
  async function forgeDeletion() {
    const id = await add("Mail", "precious");
    await vault.sync();
    server.write({ id, baseRevision: 1, envelope: null });
    await vault.sync();
    expect(await openView()).toMatchObject({ link: "rollback", newer: [{ id, name: "Mail", kind: "removed" }], items: [{ name: "Mail" }] });
    return id;
  }

  test("one without proof is not believed, and the item can be put back", async () => {
    const id = await forgeDeletion();
    await resolve("mine");
    expect((await openView()).link).toBe("ok");
    expect((await vault.item(id)).item.password).toBe("precious");
    expect(server.records.get(id)).toMatchObject({ revision: 3, deleted: false });
  });

  test("one without proof can be accepted, and is not reported again", async () => {
    await forgeDeletion();
    await resolve("server");
    await vault.sync();
    await lock();
    await vault.unlock(PASSWORD);
    expect(await openView()).toMatchObject({ link: "ok", items: [] });
  });

  test("one without proof is also noticed in the answer to a save", async () => {
    const id = await add("Mail");
    server.write({ id, baseRevision: 1, envelope: null });
    await expect(vault.save(id, 1, draft("Mail 2"))).rejects.toThrow("older data");
    expect((await openView()).newer).toMatchObject([{ id, kind: "removed" }]);
  });
});

describe("locking while an unlock is running", () => {
  /** Unlocks, and runs meanwhile() once the request to this route was answered but before the answer arrives. */
  async function unlockAnd(route: string, meanwhile: () => Promise<void>) {
    await lock();
    const send = server.fetch;
    globalThis.fetch = async (url, init) => {
      const res = await send(url, init).catch((e: unknown) => e as Error);
      if (String(url).endsWith(route)) await meanwhile();
      if (res instanceof Error) throw res;
      return res;
    };
    await expect(vault.unlock(PASSWORD)).rejects.toThrow("locked while it was opening");
    globalThis.fetch = send;
  }

  test("the lock wins, and the login is given back", async () => {
    await unlockAnd("/login", lockAll);
    expect((await vault.view()).state).toBe("locked");
    expect(await memory.get()).not.toHaveProperty("vaultKey");
    await vi.waitFor(() => expect(server.tokens.size).toBe(0));
    await vault.unlock(PASSWORD);
    expect((await vault.view()).state).toBe("open");
  });

  test("the lock wins offline too", async () => {
    server.online = false;
    await unlockAnd("/prelogin", lockAll);
    expect((await vault.view()).state).toBe("locked");
  });

  test("removing the device leaves nothing behind", async () => {
    await unlockAnd("/login", vault.disconnect);
    expect(await fakeChrome.storage.local.get()).toEqual({});
    expect((await vault.view()).state).toBe("setup");
  });
});

describe("a different record under the same revision", () => {
  test.each([
    ["is called deleted", { deleted: true }, "removed"],
    ["has another nonce", { nonce: "AAAAAAAAAAAAAAAA" }, "damaged"],
    ["has no envelope", { envelope: null }, "damaged"],
  ])("is not believed when it %s", async (_, { nonce, ...change }: { deleted?: boolean; nonce?: string; envelope?: null }, kind) => {
    const id = await add("Mail", "precious");
    await vault.sync();
    const record = server.records.get(id)!;
    server.records.set(id, { ...record, ...change, ...(nonce && { envelope: { ...record.envelope!, nonce } }), seq: ++server.seq });
    await vault.sync();
    expect(await openView()).toMatchObject({ link: "rollback", newer: [{ id, name: "Mail", kind }], items: [{ name: "Mail" }] });
    await resolve("mine");
    expect(await openView()).toMatchObject({ link: "ok", unreadable: 0 });
    expect((await vault.item(id)).item.password).toBe("precious");
    expect(server.records.get(id)).toMatchObject({ revision: 2, deleted: false });
  });
});

test("a save or a deletion never replaces an edit that has the same revision after a restore", async () => {
  const id = await add("Mail", "first");
  const restore = server.snapshot();
  await vault.save(id, 1, draft("Mail", "mine"));
  await vault.sync();
  // The whole disk is put back, so this session goes on. The phone is first, and the counter catches up.
  restore();
  await writeElsewhere(id, 1, draft("Mail", "from the phone"));
  const theirs = server.records.get(id);
  await expect(vault.save(id, 2, draft("Mail", "mine again"))).rejects.toThrow("Not saved. The server has older data");
  expect(server.records.get(id)).toEqual(theirs);
  expect(await openView()).toMatchObject({ link: "rollback", newer: [{ id, kind: "different" }] });
  await expect(vault.remove(id, 2)).rejects.toThrow("read-only");
  expect(server.records.get(id)).toEqual(theirs);
});

describe("choosing after a rollback counts only for what was shown", () => {
  /** This device has revision 2, the server went back to revision 1. */
  async function rolledBack() {
    const id = await add("Mail", "first");
    const restore = server.snapshot();
    await vault.save(id, 1, draft("Mail", "mine"));
    restore();
    await vault.sync();
    const shown = (await openView()).newer;
    expect(shown).toMatchObject([{ id, kind: "newer", changedThere: false }]);
    return { id, shown };
  }
  // The times come from the server and must differ.
  const later = () => new Promise((r) => setTimeout(r, 5));

  test.each(["mine", "server"] as const)("an edit made meanwhile is shown first (%s)", async (choice) => {
    const { id, shown } = await rolledBack();
    await later();
    server.records.set(id, { ...server.records.get(id)!, revision: 0 });
    await writeElsewhere(id, 0, draft("Mail", "from the phone"));
    const theirs = server.records.get(id);
    await expect(vault.resolveRollback(choice, shown)).rejects.toThrow("changed in the meantime");
    expect(server.records.get(id)).toEqual(theirs);
    expect((await vault.item(id)).item.password).toBe("mine");
    expect(await openView()).toMatchObject({ link: "rollback", newer: [{ id, changedThere: true }] });
    // Now the user has seen it.
    await resolve(choice);
    expect(await openView()).toMatchObject({ link: "ok" });
    expect((await vault.item(id)).item.password).toBe(choice === "mine" ? "mine" : "from the phone");
  });

  test("an edit made before the warning is pointed out too, also for a deletion", async () => {
    const id = await add("Mail", "first");
    const restore = server.snapshot();
    await vault.save(id, 1, draft("Mail", "second"));
    await vault.remove(id, 2);
    restore();
    await later();
    await writeElsewhere(id, 1, draft("Mail", "from the phone"));
    await vault.sync();
    expect((await openView()).newer).toMatchObject([{ id, kind: "deleted", changedThere: true }]);
  });

  test("another item that would be lost is shown first", async () => {
    const { shown } = await rolledBack();
    const { cache } = await disk.get();
    const other = await add("Never on the server").catch(() => null);
    expect(other, "the vault is read-only").toBeNull();
    server.records.clear();
    await expect(vault.resolveRollback("server", shown)).rejects.toThrow("changed in the meantime");
    expect((await disk.get()).cache).toEqual(cache);
  });
});

describe("damaged records", () => {
  const garbage = { v: 1, nonce: "AAAAAAAAAAAAAAAA", ct: "AAAA" } as const;
  test.each([["with garbage", garbage], ["with nothing", null]])("a newer version %s does not replace the copy here", async (_, envelope) => {
    const id = await add("Mail", "precious");
    await vault.sync();
    server.write({ id, baseRevision: 1, deleted: false, envelope });
    await vault.sync();
    expect(await openView()).toMatchObject({ link: "rollback", newer: [{ id, name: "Mail", kind: "damaged" }], items: [{ name: "Mail" }] });
    await resolve("mine");
    expect(await openView()).toMatchObject({ link: "ok", unreadable: 0 });
    expect((await vault.item(id)).item.password).toBe("precious");
  });

  test("accepting the server's copy shows the item as unreadable, not as gone", async () => {
    const id = await add("Mail");
    server.write({ id, baseRevision: 1, deleted: false, envelope: null });
    await vault.sync();
    await resolve("server");
    expect(await openView()).toMatchObject({ link: "ok", items: [], unreadable: 1 });
  });
});

describe("Secret Key replaced", () => {
  test("elsewhere: the old key is refused with advice, and connecting again works", async () => {
    await add("Mail");
    await server.replaceSecretKey();
    await vault.sync();
    await expect(vault.unlock(PASSWORD)).rejects.toThrow("If the Secret Key was replaced");
    await vault.disconnect();
    await vault.connect(URL, await formatSecretKey(server.secretKey), PASSWORD);
    expect(await names()).toEqual(["Mail"]);
  });
});

describe("rollback", () => {
  /** A restore that loses an added item, an edit and a deletion. */
  async function restoreOldBackup() {
    const edited = await add("Edited", "old");
    const deleted = await add("Deleted");
    const restore = server.snapshot();
    await vault.save(edited, 1, draft("Edited", "new"));
    await vault.remove(deleted, 1);
    await add("Added");
    restore();
    await vault.sync();
    return edited;
  }

  test("names what is newer here and blocks writes", async () => {
    await restoreOldBackup();
    const v = await openView();
    expect(v.link).toBe("rollback");
    expect(v.newer.map((n) => [n.name, n.kind])).toEqual([["Added", "newer"], ["Deleted", "deleted"], ["Edited", "newer"]]);
    await expect(vault.save(crypto.randomUUID(), 0, draft("x"))).rejects.toThrow("read-only");
  });

  test("upload my newer copies", async () => {
    const edited = await restoreOldBackup();
    await resolve("mine");
    expect((await openView()).link).toBe("ok");
    expect(await names()).toEqual(["Added", "Edited"]);
    expect((await vault.item(edited)).item.password).toBe("new");
    expect(server.records.get(edited)!.revision).toBe(2);
    await vault.sync();
    expect((await openView()).link).toBe("ok");
  });

  test("use the server's copy", async () => {
    const edited = await restoreOldBackup();
    await resolve("server");
    expect((await openView()).link).toBe("ok");
    expect(await names()).toEqual(["Deleted", "Edited"]);
    expect((await vault.item(edited)).item.password).toBe("old");
  });

  test("losing only our own latest write is noticed before any sync has passed it", async () => {
    const id = await add("Mail", "old");
    await vault.sync();
    const restore = server.snapshot();
    await vault.save(id, 1, draft("Mail", "new"));
    restore();
    await vault.sync();
    expect((await openView()).newer.map((n) => n.name)).toEqual(["Mail"]);
  });

  /** This device saw seq 5. The restored server is already at 9, and lacks one of our items. */
  async function restoreAndCatchUp() {
    for (const name of ["a", "b", "c", "d"]) await add(name);
    const restore = server.snapshot();
    const lost = await add("Lost");
    await vault.sync();
    expect((await disk.get()).cache!.vault.seq).toBe(5);
    restore();
    server.tokens.clear();
    for (const name of ["e", "f", "g", "h", "i"]) await writeElsewhere(crypto.randomUUID(), 0, draft(name));
    expect(server.seq).toBe(9);
    await vault.sync();
    expect((await openView()).link).toBe("signedOut");
    await vault.unlock(PASSWORD);
    return lost;
  }
  const expectWarning = async () => {
    const v = await openView();
    expect(v.link).toBe("rollback");
    expect(v.newer.map((n) => n.name)).toEqual(["Lost"]);
  };

  test("a lost item is noticed at login although the server's counter has passed ours", async () => {
    const lost = await restoreAndCatchUp();
    await expectWarning();
    await resolve("mine");
    expect(await names()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i", "Lost"]);
    expect(server.records.get(lost)!.revision).toBe(1);
    expect((await disk.get()).cache!.vault.records[lost]).toEqual(server.records.get(lost));
  });

  test("using the server's copy drops an item it does not have", async () => {
    const lost = await restoreAndCatchUp();
    await resolve("server");
    expect((await openView()).link).toBe("ok");
    expect((await disk.get()).cache!.vault.records).not.toHaveProperty(lost);
  });

  test("the warning comes back after another sync, a lost connection and a lock", async () => {
    await restoreAndCatchUp();
    await vault.sync();
    await expectWarning();
    server.online = false;
    await vault.sync();
    expect((await openView()).link).toBe("offline");
    server.online = true;
    await vault.sync();
    await expectWarning();
    await lock();
    await vault.unlock(PASSWORD);
    await expectWarning();
    // A restarted worker has only what is in storage.
    vi.resetModules();
    const restarted = await import("../src/vault.ts");
    await restarted.sync();
    await expectWarning();
  });
});
