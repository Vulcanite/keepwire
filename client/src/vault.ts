import type { Keys } from "@keepwire/frontend/host.ts";
import {
  Api,
  ApiError,
  applyEdit,
  type Bytes,
  contentKey,
  decryptAll,
  deriveUnlockKeys,
  emptyVault,
  fromBase64,
  type ItemDraft,
  type ItemRecord,
  itemRows,
  type ItemWrite,
  type LocalVault,
  fetchChanges,
  type LoginResponse,
  mergeFull,
  mergeSync,
  mergeWrites,
  parseSecretKey,
  type Prelogin,
  RollbackError,
  subtitle,
  toBase64,
  unwrapVaultKey,
  VaultCrypto,
  type VaultItem,
} from "@keepwire/shared";
import { isFirefox, originPattern, vaultOrigin } from "./address.ts";
import { checkNotLockedSince, DEFAULT_LOCK_MINUTES, lock, lockCount, openSession } from "./lock.ts";
import { byId, findNewer, type Newer } from "./rollback.ts";
import { type Cache, disk, type Link, memory, type NewerItem } from "./store.ts";

const SYNC_EVERY = 5 * 60_000;
/** Even 40 items of the largest size stay under the server's 16 MiB limit. */
const BATCH = 40;

/** What the popup's list needs. Holds no secrets. */
export interface Summary extends Pick<VaultItem, "type" | "name" | "urls" | "favorite"> {
  id: string;
  detail: string;
  /** The keys of the filled-in fields, see itemRows. */
  has: string[];
}

export type View =
  | { state: "setup" }
  | { state: "locked"; url: string }
  | {
      state: "open";
      url: string;
      link: Link;
      /** Why the vault cannot be used, when link is not "ok". */
      problem: string;
      syncedAt: string | null;
      items: Summary[];
      unreadable: number;
      newer: NewerItem[];
    };

/** The item changed elsewhere first. theirs is null when it was deleted. */
export interface Conflict {
  revision: number;
  updatedAt: string;
  theirs: VaultItem | null;
}

// Everything that rewrites the cache runs one at a time, so a sync cannot undo a save.
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job);
  queue = run.catch(() => {});
  return run;
}

/**
 * Updates the link state, unless the vault was locked in the meantime. Until a sync succeeds, and again
 * after a rollback, checked stays false and every sync is a full one. Losing the connection or restarting
 * the worker therefore cannot make a rollback warning go away.
 */
async function setLink(link: Link, problem = "", newer: NewerItem[] = []): Promise<void> {
  const { vaultKey, checked = false } = await memory.get();
  if (vaultKey) await memory.set({ link, problem, newer, checked: link === "ok" || (checked && link !== "rollback") });
}

async function noteFailure(e: unknown, url: string): Promise<void> {
  if (e instanceof ApiError && e.status === 401) {
    await memory.set({ token: null });
    await setLink("signedOut");
  } else if (e instanceof ApiError && e.code === "network") {
    await setLink("offline", await whyUnreachable(url));
  }
}

async function whyUnreachable(url: string): Promise<string> {
  const allowed = await chrome.permissions.contains({ origins: [originPattern(url)] });
  return allowed ? "" : "The browser no longer lets KeepWire reach the vault. Grant access in settings.";
}

async function openVault() {
  const [{ config, cache }, session] = await Promise.all([disk.get(), memory.get()]);
  if (!config || !cache || !session.vaultKey) throw new Error("The vault is locked");
  const api = new Api(config.url);
  api.token = session.token ?? null;
  return { api, cache, session, crypto: await VaultCrypto.create(fromBase64(session.vaultKey), cache.vaultId) };
}

async function openForWriting() {
  if ((await openVault()).session.link !== "ok") throw new Error("The vault is read-only until it syncs again");
  // After a restore, a revision number can stand for another edit than the one on screen. This sync notices.
  await syncNow();
  const open = await openVault();
  if (open.session.link === "ok") return open;
  throw new Error(
    open.session.link === "rollback"
      ? "Not saved. The server has older data than this device"
      : open.session.link === "signedOut"
        ? "Not saved. The server ended this session. Unlock again"
        : open.session.problem || "Cannot reach the vault. Check that WireGuard is connected",
  );
}

async function saveWrite(cache: Cache, written: ItemRecord, crypto: VaultCrypto): Promise<void> {
  cache.vault = await mergeWrites(cache.vault, [written], crypto);
  await disk.set({ cache });
}

export async function view(): Promise<View> {
  const [{ config, cache }, session] = await Promise.all([disk.get(), memory.get()]);
  if (!config) return { state: "setup" };
  if (!cache || !session.vaultKey) return { state: "locked", url: config.url };
  const { crypto } = await openVault();
  const { items, unreadable } = await decryptAll(cache.vault, crypto);
  return {
    state: "open",
    url: config.url,
    link: session.link ?? "offline",
    problem: session.problem ?? "",
    syncedAt: cache.syncedAt,
    items: items.map(({ id, item }) => {
      const { type, name, urls, favorite } = item;
      return { id, type, name, urls, favorite, detail: subtitle(item), has: itemRows(item).map((r) => r.key) };
    }),
    unreadable: unreadable.length,
    newer: session.newer ?? [],
  };
}

export async function item(id: string): Promise<{ revision: number; item: VaultItem }> {
  const { cache, crypto } = await openVault();
  const r = cache.vault.records[id];
  if (!r || r.deleted) throw new Error("This item was deleted");
  return { revision: r.revision, item: await crypto.decrypt(id, r.revision, r.envelope!) };
}

// Unlocking

/** First run: check that everything typed works, and only then keep the address and Secret Key. */
export async function connect(address: string, secretKeyText: string, password: string): Promise<void> {
  const locks = lockCount();
  const url = vaultOrigin(address);
  const secretKey = await parseSecretKey(secretKeyText);
  const { login, vaultKey } = await signIn(url, secretKey, password);
  await startSession(locks, url, login, vaultKey, { url, secretKey: toBase64(secretKey) });
  await sync();
}

/** Also used to sign in again while the vault is already open. */
export async function unlock(password: string): Promise<void> {
  const locks = lockCount();
  const { config, cache } = await disk.get();
  if (!config) throw new Error("Set up the vault first");
  const secretKey = fromBase64(config.secretKey);
  try {
    const { login, vaultKey } = await signIn(config.url, secretKey, password, cache);
    await startSession(locks, config.url, login, vaultKey);
  } catch (e) {
    if (!(e instanceof Unreachable) || !cache) throw e;
    return unlockOffline(locks, cache, secretKey, password, e.problem || (await whyUnreachable(config.url)));
  }
  await sync();
}

class Unreachable extends Error {
  readonly problem: string;
  constructor(e: unknown) {
    const network = e instanceof ApiError && e.code === "network";
    super(e instanceof ApiError && e.code !== "bad_reply" ? e.message : "This address does not answer like a KeepWire vault");
    this.problem = network ? "" : this.message;
  }
}

async function signIn(url: string, secretKey: Bytes, password: string, cache?: Cache) {
  const api = new Api(url);
  let pre: Prelogin;
  try {
    pre = await api.prelogin();
    if (!pre?.kdf || !pre.vaultId) throw new Error("not a vault");
  } catch (e) {
    throw new Unreachable(e);
  }
  if (cache && cache.vaultId !== pre.vaultId) {
    throw new Error("This address now holds a different vault. To use it, remove this device in settings and set up again");
  }
  const keys = await deriveUnlockKeys(password, secretKey, pre.kdf);
  const os = (await chrome.runtime.getPlatformInfo()).os;
  let login: LoginResponse;
  try {
    login = await api.login(toBase64(keys.authKey), `${isFirefox ? "Firefox" : "Chromium"} extension (${os})`);
  } catch (e) {
    if (e instanceof ApiError && e.code === "network") throw new Unreachable(e);
    if (!(e instanceof ApiError) || e.code !== "bad_credentials") throw e;
    if (!cache) throw new Error("Wrong master password or Secret Key");
    // A new salt means the password was changed since this device last signed in.
    const changed = cache.kdf.salt !== pre.kdf.salt;
    throw new Error(
      changed
        ? "The master password was changed on another device. Use the new one. If the Secret Key was replaced, remove this device in settings and connect again"
        : "Wrong master password",
    );
  }
  if (login.vaultId !== pre.vaultId) throw new Error("The server's answers do not match. Unlock was stopped");
  return { login, vaultKey: await unwrapVaultKey(login.wrappedVaultKey, keys.wrapKey, login.vaultId, login.kdf) };
}

async function startSession(
  locks: number,
  url: string,
  login: LoginResponse,
  vaultKey: Bytes,
  config?: { url: string; secretKey: string },
): Promise<void> {
  try {
    await exclusive(async () => {
      const { cache } = await disk.get();
      // Removing this device also locks it. Do not put anything back after that.
      checkNotLockedSince(locks);
      const { vaultId, kdf, wrappedVaultKey } = login;
      const kept = cache?.vaultId === vaultId ? cache : { vault: emptyVault(), syncedAt: null };
      await disk.set({ ...(config && { config }), cache: { ...kept, vaultId, kdf, wrappedVaultKey } });
      await openSession(locks, toBase64(vaultKey), login.token);
    });
  } catch (e) {
    const api = new Api(url);
    api.token = login.token;
    void api.logout().catch(() => {});
    throw e;
  }
}

async function unlockOffline(locks: number, cache: Cache, secretKey: Bytes, password: string, problem: string): Promise<void> {
  const { wrapKey } = await deriveUnlockKeys(password, secretKey, cache.kdf);
  const vaultKey = await unwrapVaultKey(cache.wrappedVaultKey, wrapKey, cache.vaultId, cache.kdf).catch(() => {
    throw new Error(
      "The vault cannot be reached and this password does not open the copy on this device. If you changed it elsewhere, connect once or use the old one",
    );
  });
  await openSession(locks, toBase64(vaultKey), null, problem);
}

/** Locks and removes everything this device keeps. */
export async function disconnect(): Promise<void> {
  await exclusive(async () => {
    await lock();
    await disk.clear();
  });
}

// Syncing

/** Shows these as the reason why nothing syncs. The items' contents stay out of it. */
const askAbout = (newer: Newer[]): Promise<void> =>
  setLink("rollback", "", newer.map(({ mine: _, serverRevision: __, ...shown }) => shown));

export const sync = (): Promise<void> => exclusive(syncNow);

/** The first sync after a login fetches everything, to find records the server has lost. Later ones fetch changes. */
async function syncNow(): Promise<void> {
  const { api, cache, session, crypto } = await openVault();
  await memory.set({ triedAt: Date.now() });
  try {
    if (!api.token) {
      await api.status();
      return await setLink("signedOut");
    }
    const { res, all } = await fetchChanges(api, cache.vault, !session.checked);
    try {
      cache.vault = await (all ? mergeFull : mergeSync)(cache.vault, res, crypto);
    } catch (e) {
      if (!(e instanceof RollbackError)) throw e;
      return await askAbout(await findNewer(cache.vault, all ? res : await api.sync(0), crypto));
    }
    cache.syncedAt = new Date().toISOString();
    await disk.set({ cache });
    await setLink("ok");
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.code === "network")) return noteFailure(e, api.baseUrl);
    await setLink("offline", e instanceof Error ? e.message : "Sync failed");
  }
}

export async function syncIfDue(): Promise<void> {
  const { vaultKey, triedAt = 0 } = await memory.get();
  if (vaultKey && Math.abs(Date.now() - triedAt) >= SYNC_EVERY) await sync();
}

/** shown is the list the user saw. If the server has something else by now, they have to look again. */
export const resolveRollback = (choice: "server" | "mine", shown: NewerItem[]): Promise<void> =>
  exclusive(async () => {
    const { api, cache, crypto } = await openVault();
    try {
      const server = await api.sync(0);
      const written: ItemRecord[] = [];
      const newer = await findNewer(cache.vault, server, crypto);
      if (newer.some((n) => !shown.some((s) => s.id === n.id && s.kind === n.kind && s.server === n.server))) {
        await askAbout(newer);
        throw new Error("The server's copy changed in the meantime. Look at the list again before you choose");
      }
      if (choice === "mine") {
        const keep = async (records: ItemRecord[]) => {
          written.push(...records);
          // Not mergeWrites: these restart from the server's lower revisions. Saved as we go, in case a later one fails.
          cache.vault = { ...cache.vault, records: { ...cache.vault.records, ...byId(records) } };
          await disk.set({ cache });
        };
        const writes: ItemWrite[] = [];
        for (const { id, mine, serverRevision } of newer) {
          const revision = serverRevision + 1;
          writes.push({
            id,
            baseRevision: serverRevision,
            deleted: mine === null,
            envelope: await (mine ? crypto.encrypt(id, revision, mine) : crypto.signDeletion(id, revision)),
          });
        }
        for (let i = 0; i < writes.length; i += BATCH) {
          await keep((await api.putItems(writes.slice(i, i + BATCH))).items);
        }
      }
      cache.vault = await mergeWrites({ seq: server.seq, run: server.run, records: byId(server.items) }, written, crypto);
      cache.decisions = (cache.decisions ?? 0) + 1;
      await disk.set({ cache });
      await setLink("ok");
    } catch (e) {
      await noteFailure(e, api.baseUrl);
      throw e;
    }
    await syncNow();
  });

// Changing items

/** Saves a new or edited item. The caller picks the id, so trying again after a lost reply cannot add it twice. */
export const save = (id: string, baseRevision: number, draft: ItemDraft): Promise<Conflict | null> =>
  exclusive(async () => {
    const { api, cache, crypto } = await openForWriting();
    const known = cache.vault.records[id];
    const before = known?.envelope && !known.deleted ? await crypto.decrypt(id, known.revision, known.envelope) : null;
    const envelope = await crypto.encrypt(id, baseRevision + 1, applyEdit(before, draft));
    try {
      await saveWrite(cache, await api.putItem(id, baseRevision, envelope), crypto);
      return null;
    } catch (e) {
      const conflict = await readConflict(e, api, cache, crypto);
      const same = conflict.theirs && contentKey(conflict.theirs) === contentKey(applyEdit(null, draft));
      return same ? null : conflict;
    }
  });

export const remove = (id: string, baseRevision: number): Promise<Conflict | null> =>
  exclusive(async () => {
    const { api, cache, crypto } = await openForWriting();
    try {
      const proof = await crypto.signDeletion(id, baseRevision + 1);
      await saveWrite(cache, await api.deleteItem(id, baseRevision, proof), crypto);
      return null;
    } catch (e) {
      const conflict = await readConflict(e, api, cache, crypto);
      return conflict.theirs ? conflict : null;
    }
  });

/** Takes in the server's copy, so choosing "mine" is a normal save on top of it. */
async function readConflict(e: unknown, api: Api, cache: Cache, crypto: VaultCrypto): Promise<Conflict> {
  if (!(e instanceof ApiError) || e.code !== "conflict") {
    await noteFailure(e, api.baseUrl);
    throw e;
  }
  const { current } = e;
  try {
    if (!current) throw new RollbackError();
    cache.vault = await mergeWrites(cache.vault, [current], crypto);
  } catch (rollback) {
    await memory.set({ checked: false });
    await syncNow();
    throw rollback;
  }
  await disk.set({ cache });
  const theirs = current.envelope && !current.deleted ? await crypto.decrypt(current.id, current.revision, current.envelope) : null;
  return { revision: current.revision, updatedAt: current.updatedAt, theirs };
}

// The full vault shares the copy on this device. It has checked what it sends, and it may be open while the popup is locked.

async function copyOf(vaultId: string): Promise<Cache | null> {
  const { cache } = await disk.get();
  return cache?.vaultId === vaultId ? cache : null;
}

export const addToCopy = (vaultId: string, decisions: number, records: ItemRecord[]): Promise<void> =>
  exclusive(async () => {
    const cache = await copyOf(vaultId);
    // After another decision these may be from before it.
    if (!cache || (cache.decisions ?? 0) !== decisions) return;
    const known = cache.vault.records;
    const news = records.filter((r) => r.revision > (known[r.id]?.revision ?? 0));
    // The position stays, as after the popup's own writes.
    await disk.set({ cache: { ...cache, vault: { ...cache.vault, records: { ...known, ...byId(news) } } } });
  });

/** The user accepted older data in the full vault. */
export const replaceCopy = (vaultId: string, vault: LocalVault): Promise<number> =>
  exclusive(async () => {
    const cache = await copyOf(vaultId);
    if (!cache) return 0;
    const decisions = (cache.decisions ?? 0) + 1;
    await disk.set({ cache: { ...cache, vault, decisions, syncedAt: new Date().toISOString() } });
    if ((await memory.get()).vaultKey) {
      await memory.set({ checked: false });
      await syncNow();
    }
    return decisions;
  });

export const keepPasswordChange = ({ vaultId, kdf, wrappedVaultKey }: Keys): Promise<void> =>
  exclusive(async () => {
    const cache = await copyOf(vaultId);
    if (cache && cache.kdf.salt !== kdf.salt) await disk.set({ cache: { ...cache, kdf, wrappedVaultKey } });
  });

// Settings

export async function settings() {
  const { config, lockMinutes = DEFAULT_LOCK_MINUTES } = await disk.get();
  return { url: config?.url ?? null, lockMinutes };
}

/** Called by the full vault after it made a new one. That signed this session out, so lock as well. */
export const replaceSecretKey = (text: string, keys: Keys, vault: LocalVault): Promise<void> =>
  exclusive(async () => {
    const { config, cache } = await disk.get();
    if (!config) throw new Error("Set up the vault first");
    // In one step, so the key and the copy always belong together, also without a connection.
    await disk.set({
      config: { ...config, secretKey: toBase64(await parseSecretKey(text)) },
      cache: { ...cache, ...keys, vault, syncedAt: new Date().toISOString() },
    });
    await lock();
  });

export async function setLockMinutes(minutes: number): Promise<void> {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) throw new Error("Choose 1 to 240 minutes");
  await disk.set({ lockMinutes: minutes });
}
