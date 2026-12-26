// @vitest-environment jsdom
// Random sequences of what the popup, the full vault, another device, the network and restored backups can do.
// After every step it checks that nothing this browser knew was replaced or overwritten without a word.
// More of them: RUNS=2000 SEED=1 LIMIT=60 npx vitest run test/random.test.ts
import { createHash } from "node:crypto";
import { applyEdit, emptyDraft, formatSecretKey, type ItemRecord } from "@keepwire/shared";
import { host } from "@keepwire/frontend/host.ts";
import { Vault } from "@keepwire/frontend/vault.ts";
import { expect, test, vi } from "vitest";
import { fakeChrome, FakeServer } from "./fakes.ts";
import { lock } from "../src/lock.ts";
import { disk } from "../src/store.ts";
import * as popup from "../src/vault.ts";
import { shareCopy } from "../src/vaultCopy.ts";

// The real one is slow on purpose. Nothing here is about its strength.
vi.mock("@noble/hashes/argon2.js", () => ({
  argon2idAsync: async (password: Uint8Array, salt: Uint8Array) =>
    new Uint8Array(createHash("sha256").update(password).update(salt).digest()),
}));

const RUNS = Number(process.env.RUNS ?? 60);
const SEED = Number(process.env.SEED ?? 1);
const STEPS = 40;
const URL = "https://vault.test";

function randomFrom(seed: number) {
  let a = seed * 2654435761;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Version = string;
const versionOf = (r: ItemRecord | undefined): Version | undefined => r?.envelope?.nonce;

/** Every version that ever reached the server, with the one it replaced. */
class History {
  private parent = new Map<Version, Version | undefined>();
  revision = new Map<Version, number>();
  add(r: ItemRecord, before: ItemRecord | undefined) {
    this.parent.set(versionOf(r)!, versionOf(before));
    this.revision.set(versionOf(r)!, r.revision);
  }
  /** True if a was made from b, directly or not. */
  comesFrom(a: Version | undefined, b: Version): boolean {
    for (let v = a; v; v = this.parent.get(v)) if (v === b) return true;
    return false;
  }
}

async function run(seed: number): Promise<{ caughtUp: number; warnings: number }> {
  const random = randomFrom(seed);
  const chance = (p: number) => random() < p;
  const pick = <T,>(list: T[]): T | undefined => list[Math.floor(random() * list.length)];
  const log: string[] = [];
  const fail = (text: string): never => {
    throw new Error(`seed ${seed}: ${text}\n${log.join("\n")}`);
  };

  localStorage.clear();
  await Promise.all([fakeChrome.storage.local.clear(), fakeChrome.storage.session.clear()]);
  let sent = 0;
  Object.assign(fakeChrome.runtime, {
    sendMessage: async ({ type, args }: { type: string; args: unknown[] }) => ({
      ok: true,
      value: await (popup as unknown as Record<string, (...a: unknown[]) => unknown>)[type]!(...structuredClone(args)),
    }),
  });
  const server = new FakeServer();
  const history = new History();
  const plainWrite = server.write.bind(server);
  /** What the one who writes has on screen. Undefined: not checked, because the step checks something else. */
  let shown: ((id: string, now: Version | undefined) => boolean) | undefined;
  server.write = (w) => {
    const before = server.records.get(w.id);
    const written = plainWrite(w);
    if (written) {
      history.add(written, before);
      // Not thrown here: the client would take it for a network error.
      if (shown && before && !shown(w.id, versionOf(before))) unseen ||= `overwrote a version of ${w.id.slice(0, 4)} that nobody saw`;
    }
    return written;
  };
  let unseen = "";
  let loseReply = false;
  globalThis.fetch = async (url, init) => {
    if (chance(0.3)) await new Promise((r) => setTimeout(r));
    const res = await server.fetch(url, init);
    if (chance(0.3)) await new Promise((r) => setTimeout(r));
    if (loseReply && init?.method !== "GET") {
      loseReply = false;
      throw new TypeError("lost");
    }
    return res;
  };

  let password = "first password";
  await server.setPassword(password);
  await popup.connect(URL, await formatSecretKey(server.secretKey), password);
  host.api = URL;
  shareCopy();
  const open: { full: Vault | null } = { full: null };
  const openFull = async () => {
    const v = await Vault.unlock(password, server.secretKey);
    v.onEnded = () => {
      v.close();
      if (open.full === v) open.full = null;
    };
    open.full?.close();
    open.full = v;
  };
  const copy = async () => (await disk.get()).cache!;
  const view = async () => {
    const v = await popup.view();
    return v.state === "open" ? v : null;
  };
  const edit = (name: string) => applyEdit(null, { ...emptyDraft("login"), name });
  const name = () => `item ${++sent}`;
  const localOf = (v: Vault) => (v as unknown as { local: { records: Record<string, ItemRecord> } }).local.records;
  const snapshots: { restore: () => void }[] = [];
  /** The server has gone back since the user last decided about it. Only then may anything warn. */
  let wentBack = false;
  let decided = false;
  let warnings = 0;
  let caughtUp = 0;

  const otherWrites = async () => {
    const c = await server.crypto();
    const r = chance(0.4) ? undefined : pick([...server.records.values()]);
    const id = r?.id ?? crypto.randomUUID();
    const base = r?.revision ?? 0;
    const gone = r !== undefined && !r.deleted && chance(0.3);
    const envelope = await (gone ? c.signDeletion(id, base + 1) : c.encrypt(id, base + 1, edit(name())));
    const watching = shown;
    shown = undefined;
    server.write({ id, baseRevision: base, envelope, deleted: gone });
    shown = watching;
  };

  const restore = async () => {
    const s = pick(snapshots);
    if (!s) return;
    s.restore();
    wentBack = true;
    // Our own command ends every session. Putting back a whole disk does not.
    if (chance(0.5)) server.tokens.clear();
    // Another device is often faster than this one, and moves the counter on again.
    while (chance(0.6)) await otherWrites();
  };

  // Each prepares what the user sees now, and returns the click.
  const steps: Record<string, [number, () => Promise<(() => Promise<unknown>) | null>]> = {
    popupSave: [6, async () => {
      const v = await view();
      if (v?.link !== "ok") return null;
      const { records } = (await copy()).vault;
      const target = chance(0.4) ? undefined : pick(v.items);
      const id = target?.id ?? crypto.randomUUID();
      shownBy(id, versionOf(records[id]));
      return () => popup.save(id, records[id]?.revision ?? 0, { ...emptyDraft("login"), name: name() });
    }],
    popupRemove: [2, async () => {
      const v = await view();
      const target = v?.link === "ok" && pick(v.items);
      if (!target) return null;
      const r = (await copy()).vault.records[target.id]!;
      shownBy(r.id, versionOf(r));
      return () => popup.remove(r.id, r.revision);
    }],
    popupSync: [6, async () => ((await view()) ? () => popup.sync() : null)],
    popupLock: [2, async () => () => lock()],
    popupUnlock: [5, async () => ((await view())?.link === "ok" ? null : () => lock().then(() => popup.unlock(password)))],
    popupChoose: [3, async () => {
      const v = await view();
      if (v?.link !== "rollback") return null;
      const list = v.newer;
      const choice = chance(0.5) ? "mine" : "server";
      for (const n of list) shownBy(n.id, undefined, n.server);
      return async () => {
        await popup.resolveRollback(choice, list);
        decided = true;
        if (choice === "mine") {
          const now = (await copy()).vault.records;
          for (const n of list) if (!now[n.id]) fail(`did not keep ${n.name}`);
        }
      };
    }],
    fullOpen: [4, async () => (open.full ? null : openFull)],
    fullClose: [1, async () => async () => {
      open.full?.close();
      open.full = null;
    }],
    fullSave: [6, async () => {
      const v = open.full;
      if (!v || v.state.rollback) return null;
      const target = chance(0.4) ? undefined : pick(v.state.items);
      const id = target?.id ?? crypto.randomUUID();
      shownBy(id, versionOf(localOf(v)[id]));
      return () => v.save(id, target?.revision ?? 0, edit(name()));
    }],
    fullRemove: [2, async () => {
      const v = open.full;
      const target = v && !v.state.rollback && pick(v.state.items);
      if (!target) return null;
      shownBy(target.id, versionOf(localOf(v)[target.id]));
      return () => v.remove(target.id, target.revision);
    }],
    fullSync: [6, async () => {
      const v = open.full;
      return v && (() => v.sync());
    }],
    fullAccept: [2, async () => {
      const v = open.full;
      if (!v?.state.rollback) return null;
      return () => v.acceptRollback().then(() => void (decided = true));
    }],
    fullImport: [1, async () => {
      const v = open.full;
      if (!v || v.state.rollback) return null;
      const entries = [1, 2, 3].map(() => ({ id: crypto.randomUUID(), item: edit(name()) }));
      return () => v.importItems(entries, () => {});
    }],
    fullPassword: [1, async () => {
      const v = open.full;
      if (!v || !server.online) return null;
      const next = `password ${++sent}`;
      return async () => {
        loseReply = false;
        await v.changePassword(password, next);
        password = next;
        snapshots.length = 0;
      };
    }],
    otherWrites: [7, async () => otherWrites],
    network: [2, async () => async () => void (server.online = !server.online || chance(0.3))],
    loseReply: [1, async () => async () => void (loseReply = true)],
    backup: [3, async () => async () => void snapshots.push({ restore: server.snapshot() })],
    restore: [2, async () => (snapshots.length > 0 ? restore : null)],
  };
  const seen: { id: string; version: Version | undefined; print: string | undefined }[] = [];
  const shownBy = (id: string, version: Version | undefined, print?: string) => void seen.push({ id, version, print });
  const bag = Object.entries(steps).flatMap(([key, [weight]]) => Array<string>(weight).fill(key));

  for (let i = 0; i < STEPS; i++) {
    const before = (await copy()).vault.records;
    const { full } = open;
    const beforeFull = full && { vault: full, records: localOf(full), rollback: full.state.rollback };
    decided = false;
    seen.length = 0;
    // Mostly one at a time, sometimes several at once.
    const clicks: (() => Promise<unknown>)[] = [];
    const names: string[] = [];
    for (let n = chance(0.25) ? 3 : 1; n > 0; n--) {
      const key = pick(bag)!;
      // What a click does to the password or the server's age has to be alone, so that the test itself knows the order.
      if (names.length > 0 && ["fullPassword", "restore", "popupChoose", "fullAccept"].includes(key)) continue;
      const click = await steps[key]![1]();
      if (click) clicks.push(click), names.push(key);
      if (["fullPassword", "restore", "popupChoose", "fullAccept"].includes(key)) break;
    }
    if (clicks.length === 0) continue;
    // Time passes between looking and clicking.
    if (chance(0.2)) await otherWrites(), names.unshift("[other]");
    if (chance(0.1)) await restore(), names.unshift("[restore]");
    clicks.unshift(...names.filter((n) => n.startsWith("[")).map(() => async () => {}));
    const mayWarn = wentBack;
    const print = (r: ItemRecord | undefined) =>
      r ? [r.revision, r.deleted, r.envelope?.nonce, r.envelope?.ct.slice(-24)].join(" ") : "";
    shown = (id, now) => {
      const entries = seen.filter((s) => s.id === id);
      return entries.some((s) => (s.print !== undefined ? s.print === print(server.records.get(id)) || s.print.includes(now!) : s.version === now));
    };
    const results = await Promise.allSettled(clicks.map((c) => c()));
    shown = undefined;
    log.push(`${i} ${names.map((n, j) => n + (results[j]!.status === "rejected" ? `(${String((results[j] as PromiseRejectedResult).reason).split("\n")[0]})` : "")).join(" + ")}`);
    for (const r of results) if (r.status === "rejected" && String(r.reason).includes(`seed ${seed}`)) throw r.reason;
    if (unseen) fail(unseen);
    // The full vault syncs by itself after a write.
    await open.full?.sync();

    const cache = await copy();
    const wentBackNow = mayWarn || wentBack;
    const replaced = (where: string, was: Record<string, ItemRecord>, now: Record<string, ItemRecord>) => {
      for (const [id, r] of Object.entries(was)) {
        if (!now[id]) fail(`${where} forgot an item`);
        if (history.comesFrom(versionOf(now[id]), versionOf(r)!)) continue;
        // Known limit: another device made as many versions since the restore as were lost.
        if (now[id]!.revision > r.revision && wentBackNow) caughtUp++;
        else fail(`${where}: revision ${r.revision} of ${id.slice(0, 4)} was replaced by an unrelated revision ${now[id]!.revision}`);
      }
    };
    const v = await view();
    const now = open.full;
    if (!decided) {
      replaced("the copy", before, cache.vault.records);
      // It may take over the copy after a decision made in the popup.
      if (beforeFull && now === beforeFull.vault && !beforeFull.rollback) replaced("the full vault", beforeFull.records, localOf(now));
    }
    // What the full vault knows must outlive it.
    if (now && !now.state.rollback) {
      for (const [id, r] of Object.entries(localOf(now))) {
        const kept = cache.vault.records[id];
        if (kept ? !history.comesFrom(versionOf(kept), versionOf(r)!) && !wentBack : true) fail("the copy lacks something that the full vault has");
      }
    }
    if (decided) wentBack = false;
    const warned = v?.link === "rollback" || now?.state.rollback;
    if (warned) warnings++;
    if (warned && !wentBack) fail(`a warning for no reason (${v?.link === "rollback" ? "popup" : "full vault"})`);
    if (v?.unreadable || now?.state.unreadable.length) fail("something cannot be read");

    // Whoever says that all is well must show what the server has.
    const truth = [...server.records.values()];
    if (v && server.online && !loseReply && chance(0.5)) {
      await popup.sync();
      const after = await view();
      const { records } = (await copy()).vault;
      if (after?.link === "ok" && truth.some((r) => versionOf(records[r.id]) !== versionOf(r))) fail("the popup says synced but differs from the server");
      if (after?.link === "ok" && Object.keys(records).length !== truth.length) fail("the popup says synced but has an item that the server lacks");
    }
    if (now && server.online && !loseReply) {
      await now.sync();
      if (open.full === now && !now.state.rollback && !now.state.offline) {
        const records = localOf(now);
        if (truth.some((r) => versionOf(records[r.id]) !== versionOf(r))) fail("the full vault says synced but differs from the server");
        if (now.state.items.length !== truth.filter((r) => !r.deleted).length) fail("the full vault shows other items than the server has");
      }
    }
  }
  open.full?.close();
  return { caughtUp, warnings };
}

test(`${RUNS} random sequences from seed ${SEED}`, { timeout: 110_000 }, async () => {
  const failures: string[] = [];
  const total = { caughtUp: 0, warnings: 0 };
  let i = 0;
  const end = Date.now() + Number(process.env.LIMIT ?? 60) * 1000;
  for (; i < RUNS && Date.now() < end && failures.length < 4; i++) {
    try {
      const r = await run(SEED + i);
      total.caughtUp += r.caughtUp;
      total.warnings += r.warnings;
    } catch (e) {
      failures.push(e instanceof Error && e.message.startsWith("seed") ? e.message : String((e as Error).stack));
    }
  }
  expect(failures.join("\n\n")).toBe("");
  expect(i, "sequences done in time").toBe(RUNS);
  expect(total.warnings, "the sequences must reach rollbacks").toBeGreaterThan(0);
});
