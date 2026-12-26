// @vitest-environment jsdom
// The popup's code and the full vault's code together, against one server and one copy on disk.
import { applyEdit, emptyDraft, emptyVault, formatSecretKey, generateSecretKey } from "@keepwire/shared";
import { host } from "@keepwire/frontend/host.ts";
import { Vault } from "@keepwire/frontend/vault.ts";
import { beforeEach, expect, test } from "vitest";
import { fakeChrome, FakeServer } from "./fakes.ts";
import { lock, lockAll } from "../src/lock.ts";
import type { Handlers } from "../src/background.ts";
import { disk } from "../src/store.ts";
import * as popup from "../src/vault.ts";
import { shareCopy } from "../src/vaultCopy.ts";

const URL = "https://vault.test";
const PASSWORD = "correct horse battery";
const ID = "11111111-1111-4111-8111-111111111111";
const item = (name: string) => applyEdit(null, { ...emptyDraft("login"), name });
const names = (v: Vault) => v.state.items.map((i) => i.item.name);
const openFull = (password = PASSWORD) => Vault.unlock(password, server.secretKey);
const openView = async () => {
  const v = await popup.view();
  if (v.state !== "open") throw new Error(`state is ${v.state}`);
  return v;
};

let server: FakeServer;
beforeEach(async () => {
  localStorage.clear();
  await Promise.all([fakeChrome.storage.local.clear(), fakeChrome.storage.session.clear()]);
  Object.assign(fakeChrome.runtime, {
    sendMessage: async ({ type, args }: { type: keyof Handlers & keyof typeof popup; args: unknown[] }) => ({
      ok: true,
      value: await (popup[type] as (...a: unknown[]) => Promise<unknown>)(...structuredClone(args)),
    }),
  });
  server = new FakeServer();
  globalThis.fetch = server.fetch;
  await server.setPassword(PASSWORD);
  await popup.connect(URL, await formatSecretKey(server.secretKey), PASSWORD);
  host.api = URL;
  shareCopy();
});

/** The backup is from before the full vault's save, and the counter has caught up since. */
async function losesASave() {
  const full = await openFull();
  await full.save(crypto.randomUUID(), 0, item("Mail"));
  await full.sync();
  const restore = server.snapshot();
  await full.save(ID, 0, item("Saved in the full vault"));
  await full.sync();
  full.close();
  restore();
  const crypto_ = await server.crypto();
  const id = crypto.randomUUID();
  server.write({ id, baseRevision: 0, envelope: await crypto_.encrypt(id, 1, item("Unrelated")) });
}

test("what the full vault saves is in the copy at once, also while the popup is locked", async () => {
  const full = await openFull();
  await lock();
  await full.save(ID, 0, item("Bank"));
  expect((await disk.get()).cache!.vault.records[ID]).toMatchObject({ revision: 1 });
  await full.remove(ID, 1);
  expect((await disk.get()).cache!.vault.records[ID]).toMatchObject({ revision: 2, deleted: true });
  await full.save(ID, 2, item("Bank again"));
  server.online = false;
  await popup.unlock(PASSWORD);
  expect((await openView()).items).toMatchObject([{ name: "Bank again" }]);
});

test("a save that the server lost is noticed on both sides, although the counter caught up", async () => {
  await losesASave();
  localStorage.clear(); // the copy alone must be enough
  const full = await openFull();
  expect(full.state.rollback).toBe(true);
  expect(names(full)).toEqual(["Mail", "Saved in the full vault"]);
  await lock();
  await popup.unlock(PASSWORD);
  expect(await openView()).toMatchObject({ link: "rollback", newer: [{ id: ID, kind: "newer" }] });
});

test("accepting older data in the full vault counts in the popup and after a new unlock", async () => {
  await losesASave();
  await popup.sync(); // only asks for changes, and must notice all the same
  expect(await openView()).toMatchObject({ link: "rollback", newer: [{ id: ID }] });
  const full = await openFull();
  await full.acceptRollback();
  expect(names(full)).toEqual(["Mail", "Unrelated"]);
  expect(await openView()).toMatchObject({ link: "ok", items: [{ name: "Mail" }, { name: "Unrelated" }] });
  const again = await openFull();
  expect(again.state.rollback).toBe(false);
  expect(names(again)).toEqual(["Mail", "Unrelated"]);
});

test.each([
  ["mine", ["Mail", "Saved in the full vault", "Unrelated"]],
  ["server", ["Mail", "Unrelated"]],
] as const)("choosing in the popup (%s) counts in a full vault that is open, and after a new unlock", async (choice, expected) => {
  await losesASave();
  const full = await openFull();
  expect(full.state.rollback).toBe(true);
  await expect(full.save(ID, 1, item("x"))).rejects.toThrow("older data");
  await lock();
  await popup.unlock(PASSWORD);
  await popup.resolveRollback(choice, (await openView()).newer);
  await full.sync();
  expect(full.state.rollback).toBe(false);
  expect(names(full)).toEqual(expected);
  await full.save(crypto.randomUUID(), 0, item("Zoo"));
  expect((await openFull()).state.rollback).toBe(false);
});

test("a late message from before a decision does not bring lost items back", async () => {
  await losesASave();
  const late = (await disk.get()).cache!.vault.records[ID]!;
  const full = await openFull();
  await full.acceptRollback();
  await popup.addToCopy(server.vaultId, 0, [late]);
  await popup.addToCopy(crypto.randomUUID(), 1, [late]);
  await popup.replaceCopy(crypto.randomUUID(), emptyVault());
  expect(Object.keys((await disk.get()).cache!.vault.records)).toHaveLength(2);
});

test("a new Secret Key works at once without a connection", async () => {
  const full = await openFull();
  await full.save(ID, 0, item("Bank"));
  const gone = crypto.randomUUID();
  await full.save(gone, 0, item("Gone"));
  await full.remove(gone, 1);
  const secretKey = generateSecretKey();
  const { keys, vault } = await full.replaceSecretKey(PASSWORD, secretKey);
  await host.secretKeyReplaced(await formatSecretKey(secretKey), keys, vault);
  expect((await popup.view()).state).toBe("locked");
  server.online = false;
  await popup.unlock(PASSWORD);
  expect(await openView()).toMatchObject({ link: "offline", unreadable: 0, items: [{ name: "Bank" }] });
  server.online = true;
  await lockAll();
  await popup.unlock(PASSWORD);
  expect(await openView()).toMatchObject({ link: "ok", unreadable: 0, items: [{ name: "Bank" }] });
});

test("a new master password works at once without a connection, and the old one does not", async () => {
  const full = await openFull();
  await full.save(ID, 0, item("Bank"));
  await full.changePassword(PASSWORD, "another good password");
  await lockAll();
  server.online = false;
  await expect(popup.unlock(PASSWORD)).rejects.toThrow("does not open the copy");
  await popup.unlock("another good password");
  expect((await openView()).items).toMatchObject([{ name: "Bank" }]);
});
