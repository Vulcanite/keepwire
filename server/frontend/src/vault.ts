import {
  Api,
  ApiError,
  type Bytes,
  type ChangePasswordRequest,
  type DecryptedItem,
  type ItemRecord,
  type ItemWrite,
  type LocalVault,
  type LoginResponse,
  fetchChanges,
  isSameRecord,
  RollbackError,
  VaultCrypto,
  type VaultItem,
  contentKey,
  decryptAll,
  deriveUnlockKeys,
  emptyVault,
  mergeFull,
  mergeSync,
  mergeWrites,
  newestSeq,
  newKdf,
  newVaultKey,
  toBase64,
  unwrapVaultKey,
  wrapVaultKey,
} from "@keepwire/shared";
import { deviceName } from "./format.ts";
import { host, type Keys } from "./host.ts";
import { forgetSeq, lastSeq, noteSeq } from "./storage.ts";

const BATCH_ITEMS = 500;
const BATCH_BYTES = 4 * 1024 * 1024; // keeps an upload inside the API client's 15 second limit
const MAX_REKEY_BYTES = 32 * 1024 * 1024; // what the server takes in one request
const ITEM_OVERHEAD = 150; // of an item in that request, besides its ciphertext

export interface VaultState {
  items: DecryptedItem[];
  /** Ids of items that failed to decrypt. */
  unreadable: string[];
  /** The server has older data than we have seen. Nothing is read or written until the user decides. */
  rollback: boolean;
  offline: boolean;
}

/** The server answered that it did not do it. After any other failure it may have. */
const isRefusal = (e: unknown) => e instanceof ApiError && e.refused;

/** Another device changed the item first. */
export class ConflictError extends Error {
  readonly revision: number;
  readonly deleted: boolean;
  /** The other device's version, or null if it was deleted or cannot be decrypted. */
  readonly item: VaultItem | null;
  constructor(current: ItemRecord, item: VaultItem | null) {
    super("Another device changed this item");
    this.revision = current.revision;
    this.deleted = current.deleted;
    this.item = item;
  }
}

/** Why a vault closed by itself: the login ran out, or nobody knows if the server took the new password or key. */
export type EndReason = "expired" | "passwordUnsure" | "secretKeyUnsure";

/** An unlocked vault. Everything secret lives in this object and nowhere else. */
export class Vault {
  state: VaultState = { items: [], unreadable: [], rollback: false, offline: false };
  readonly expiresAt: number;
  onEnded: (reason: EndReason) => void = () => {};

  private readonly api: Api;
  private crypto: VaultCrypto;
  private secretKey: Bytes;
  private login: Keys;
  private local: LocalVault = emptyVault();
  /** See VaultCopy. */
  private decisions = 0;
  private loaded = false;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  private constructor(api: Api, crypto: VaultCrypto, secretKey: Bytes, login: LoginResponse) {
    this.api = api;
    this.crypto = crypto;
    this.secretKey = secretKey;
    const { vaultId, kdf, wrappedVaultKey } = login;
    this.login = { vaultId, kdf, wrappedVaultKey };
    this.expiresAt = Date.parse(login.expiresAt);
  }

  static async create(setupToken: string, masterPassword: string, secretKey: Bytes): Promise<Vault> {
    const api = new Api(host.api);
    const vaultId = crypto.randomUUID();
    const kdf = newKdf();
    const keys = await deriveUnlockKeys(masterPassword, secretKey, kdf);
    const vaultKey = newVaultKey();
    const login = await api.setup({
      setupToken,
      vaultId,
      kdf,
      authKey: toBase64(keys.authKey),
      wrappedVaultKey: await wrapVaultKey(vaultKey, keys.wrapKey, vaultId, kdf),
      deviceName: deviceName(),
    });
    return Vault.start(api, secretKey, login, vaultKey);
  }

  static async unlock(masterPassword: string, secretKey: Bytes): Promise<Vault> {
    const api = new Api(host.api);
    const { kdf } = await api.prelogin();
    const keys = await deriveUnlockKeys(masterPassword, secretKey, kdf);
    const login = await api.login(toBase64(keys.authKey), deviceName());
    const vaultKey = await unwrapVaultKey(login.wrappedVaultKey, keys.wrapKey, login.vaultId, login.kdf);
    return Vault.start(api, secretKey, login, vaultKey);
  }

  private static async start(api: Api, secretKey: Bytes, login: LoginResponse, vaultKey: Bytes): Promise<Vault> {
    api.token = login.token;
    const vault = new Vault(api, await VaultCrypto.create(vaultKey, login.vaultId), secretKey, login);
    vaultKey.fill(0);
    // Also when the password was changed elsewhere. If this fails, the copy still opens with the old password.
    await host.copy.newPassword(vault.login).catch(() => {});
    const copy = await host.copy.read(login.vaultId);
    if (copy) ({ vault: vault.local, decisions: vault.decisions } = copy);
    await vault.run(() => vault.pull()).catch(async (e) => {
      if (!(e instanceof RollbackError)) throw e;
      // Show our own copy until the user decides. Without one there is nothing to show.
      vault.show(await decryptAll(vault.local, vault.crypto));
    });
    return vault;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  getState = () => this.state;

  private set(change: Partial<VaultState>) {
    if (this.closed) return;
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  /** For calls that do not touch items, such as the session list. */
  request = <T,>(call: (api: Api) => Promise<T>): Promise<T> =>
    call(this.api).catch((e: unknown) => {
      if (e instanceof RollbackError) this.set({ rollback: true });
      if (e instanceof ApiError && e.code === "unauthorized" && !this.closed) {
        this.api.token = null;
        this.onEnded("expired");
      }
      throw e;
    });

  /** Runs one item job at a time, so a sync can never interleave with a write. */
  private run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.queue.then(() => {
      if (this.closed) throw new Error("The vault is locked");
      return this.request(job);
    });
    this.queue = result.catch(() => {});
    return result;
  }

  /** A choice about older data that was made in the extension's popup counts here too. */
  private async followDecision() {
    const copy = await host.copy.read(this.login.vaultId);
    if (!copy || copy.decisions === this.decisions || this.closed) return;
    this.local = copy.vault;
    this.decisions = copy.decisions;
    this.loaded = false;
    this.set({ rollback: false });
    this.show(await decryptAll(copy.vault, this.crypto));
  }

  /** The name for the counter in storage.ts. Accepting older data starts a new one. */
  private get counter() {
    return this.decisions === 0 ? this.login.vaultId : `${this.login.vaultId}#${this.decisions}`;
  }

  private async pull() {
    // The first request asks for everything but is still checked against what we saw before.
    // Read before asking, so the answer cannot be older, even if another tab noted this.
    const seen = lastSeq(this.counter);
    const { res, all } = await fetchChanges(this.api, this.local, !this.loaded);
    if (res.seq < seen) throw new RollbackError();
    await this.apply(await (all ? mergeFull : mergeSync)(this.local, res, this.crypto), res.items);
    this.loaded = true;
    if (this.state.offline) this.set({ offline: false });
  }

  /** Records from our own writes and conflicts. These never move the sync position. */
  private async applyWritten(records: ItemRecord[]) {
    await this.apply(await mergeWrites(this.local, records, this.crypto), records);
  }

  private show({ items, unreadable }: Pick<VaultState, "items" | "unreadable">) {
    this.set({ items: items.sort((a, b) => a.item.name.localeCompare(b.item.name)), unreadable });
  }

  private async apply(merged: LocalVault, changed: ItemRecord[]) {
    noteSeq(this.counter, newestSeq(merged));
    const { records: before } = this.local;
    const news = changed.filter((r) => !before[r.id] || !isSameRecord(before[r.id]!, r));
    if (!this.closed) {
      this.local = merged;
      await this.showChanged(changed);
    }
    // Without this the popup and the next session would not know what they lost. If it fails, the counter still tells.
    if (news.length > 0) await host.copy.add(this.login.vaultId, this.decisions, news).catch(() => {});
  }

  private async showChanged(changed: ItemRecord[]) {
    if (changed.length === 0) return;
    const records = Object.fromEntries(changed.map((r) => [r.id, r]));
    const fresh = await decryptAll({ seq: 0, records }, this.crypto);
    this.show({
      items: [...this.state.items.filter((i) => !records[i.id]), ...fresh.items],
      unreadable: [...this.state.unreadable.filter((id) => !records[id]), ...fresh.unreadable],
    });
  }

  /** Background refresh. Being offline is recorded in the state and is not an error. */
  sync = async (): Promise<void> => {
    if (this.closed) return;
    try {
      await this.run(async () => {
        await this.followDecision();
        if (!this.state.rollback) await this.pull();
      });
    } catch (e) {
      if (e instanceof ApiError) this.set({ offline: e.code !== "unauthorized" });
    }
  };

  /** Replaces what is on screen with the server's older copy, after the user agreed to it. */
  acceptRollback(): Promise<void> {
    return this.run(async () => {
      const res = await this.api.sync(0);
      this.local = await mergeSync(emptyVault(), res, this.crypto);
      forgetSeq();
      // If this fails, the extension asks again later, which is safe.
      this.decisions = await host.copy.replace(this.login.vaultId, this.local).catch(() => this.decisions);
      this.set({ items: [], unreadable: [], rollback: false });
      await this.apply(this.local, res.items);
      this.loaded = true;
    });
  }

  /** Reads the other device's version out of a 409. Any other error is passed on. */
  private async conflict(e: unknown): Promise<ConflictError> {
    if (!(e instanceof ApiError) || e.code !== "conflict") throw e;
    // Our revision came from the server, so an item it no longer knows means it lost data.
    if (!e.current) throw new RollbackError();
    const current = e.current;
    await this.applyWritten([current]);
    return new ConflictError(current, this.state.items.find((i) => i.id === current.id)?.item ?? null);
  }

  /** Runs a write, then syncs, which moves the position on and shows what other devices did meanwhile. */
  private async write(job: () => Promise<void>): Promise<void> {
    await this.run(async () => {
      await this.followDecision();
      if (this.state.rollback) throw new RollbackError();
      // After a restore, a revision number can stand for another edit than the one on screen. This notices.
      await this.pull();
      await job();
    });
    void this.sync();
  }

  /** Creates the item when baseRevision is 0. Throws ConflictError if another device was first. */
  save(id: string, baseRevision: number, item: VaultItem): Promise<void> {
    return this.write(async () => {
      const envelope = await this.crypto.encrypt(id, baseRevision + 1, item);
      try {
        await this.applyWritten([await this.api.putItem(id, baseRevision, envelope)]);
      } catch (e) {
        const conflict = await this.conflict(e);
        // The same content means an earlier try got through and only the reply was lost.
        if (!conflict.item || contentKey(conflict.item) !== contentKey(item)) throw conflict;
      }
    });
  }

  remove(id: string, baseRevision: number): Promise<void> {
    return this.write(async () => {
      const proof = await this.crypto.signDeletion(id, baseRevision + 1);
      try {
        await this.applyWritten([await this.api.deleteItem(id, baseRevision, proof)]);
      } catch (e) {
        const conflict = await this.conflict(e);
        if (!conflict.deleted) throw conflict;
      }
    });
  }

  /** Safe to repeat with the same ids after a failure: items that already arrived are skipped. */
  importItems(entries: { id: string; item: VaultItem }[], onProgress: (done: number) => void): Promise<void> {
    return this.write(async () => {
      const todo = entries.filter((e) => !this.local.records[e.id]);
      let next = 0;
      while (next < todo.length) {
        const batch = [];
        for (let size = 0; next < todo.length && batch.length < BATCH_ITEMS && size < BATCH_BYTES; next++) {
          const { id, item } = todo[next]!;
          const envelope = await this.crypto.encrypt(id, 1, item);
          size += envelope.ct.length;
          batch.push({ id, baseRevision: 0, envelope });
        }
        await this.applyWritten((await this.api.putItems(batch)).items);
        onProgress(entries.length - todo.length + next);
      }
    });
  }

  changePassword(current: string, next: string): Promise<void> {
    return this.run(async () => {
      const { vaultKey, authKey } = await this.checkPassword(current);
      const change = await this.newKeys(authKey, next, this.secretKey, vaultKey);
      vaultKey.fill(0);
      await this.api.changePassword(change).catch((e: unknown) => {
        throw isRefusal(e) ? e : this.unsure("passwordUnsure", e);
      });
      this.login = { ...this.login, kdf: change.kdf, wrappedVaultKey: change.wrappedVaultKey };
      await host.copy.newPassword(this.login).catch(() => {});
    });
  }

  /**
   * Encrypts everything again under a new vault key and Secret Key. The old ones then open old backups only.
   * Returns what the extension's copy has to become. That is for the caller to store, in one step with the new key.
   */
  replaceSecretKey(password: string, secretKey: Bytes): Promise<{ keys: Keys; vault: LocalVault }> {
    return this.run(async () => {
      await this.followDecision();
      if (this.state.rollback) throw new RollbackError();
      const { authKey, vaultKey: old } = await this.checkPassword(password);
      old.fill(0);
      await this.pull();
      if (this.state.unreadable.length > 0) {
        throw new Error("Some items cannot be read, so they cannot be encrypted again. Restore them from a backup first.");
      }
      const vaultKey = newVaultKey();
      const crypto = await VaultCrypto.create(vaultKey, this.login.vaultId);
      const change = await this.newKeys(authKey, password, secretKey, vaultKey);
      vaultKey.fill(0);

      const plain = new Map(this.state.items.map((i) => [i.id, i.item]));
      const items: ItemWrite[] = [];
      for (const record of Object.values(this.local.records)) {
        const { id, revision: baseRevision, deleted } = record;
        if (!deleted) {
          items.push({ id, baseRevision, envelope: await crypto.encrypt(id, baseRevision + 1, plain.get(id)!) });
        } else if (await this.crypto.isSignedDeletion(record)) {
          items.push({ id, baseRevision, deleted, envelope: await crypto.signDeletion(id, baseRevision + 1) });
        } // A deletion without proof stays that way. Signing it here would vouch for the server.
      }
      const bytes = items.reduce((sum, i) => sum + i.envelope.ct.length + ITEM_OVERHEAD, 0);
      if (bytes > MAX_REKEY_BYTES) {
        throw new Error("This vault holds more than about 24 MB, which is too much to encrypt again in one go. Delete large notes, then try again.");
      }
      const { seq } = this.local;
      const res = await this.api.rekey({ ...change, seq, items }).catch(async (e: unknown) => {
        if (isRefusal(e)) throw e;
        try {
          // If only the reply was lost, the server already has our new salt.
          if ((await this.api.prelogin()).kdf.salt === change.kdf.salt) return await this.api.sync(seq);
        } catch {
          // Still unknown.
        }
        // With the old salt it is unknown too: the request may only be slow.
        throw this.unsure("secretKeyUnsure", e);
      });
      this.crypto = crypto;
      this.secretKey = secretKey;
      this.login = { ...this.login, kdf: change.kdf, wrappedVaultKey: change.wrappedVaultKey };
      // Only what was written comes back. The server made sure that nothing else had changed.
      const vault = { ...(await mergeWrites(this.local, res.items, crypto)), seq: res.seq };
      this.local = vault; // so that apply finds no news: the copy still belongs to the old key
      await this.apply(vault, res.items);
      return { keys: this.login, vault };
    });
  }

  /**
   * The server may have new keys that this vault does not use. Anything written with the old ones could then
   * never be read again, so this closes the vault. Unlocking again finds out which keys count.
   */
  private unsure(reason: EndReason, cause: unknown): unknown {
    this.close();
    this.onEnded(reason);
    return cause;
  }

  private async checkPassword(password: string): Promise<{ vaultKey: Bytes; authKey: Bytes }> {
    const { vaultId, kdf, wrappedVaultKey } = this.login;
    const { authKey, wrapKey } = await deriveUnlockKeys(password, this.secretKey, kdf);
    const vaultKey = await unwrapVaultKey(wrappedVaultKey, wrapKey, vaultId, kdf).catch(() => {
      throw new Error("The current master password is wrong.");
    });
    return { vaultKey, authKey };
  }

  private async newKeys(current: Bytes, password: string, secretKey: Bytes, vaultKey: Bytes): Promise<ChangePasswordRequest> {
    const kdf = newKdf();
    const { authKey, wrapKey } = await deriveUnlockKeys(password, secretKey, kdf);
    return {
      currentAuthKey: toBase64(current),
      kdf,
      authKey: toBase64(authKey),
      wrappedVaultKey: await wrapVaultKey(vaultKey, wrapKey, this.login.vaultId, kdf),
    };
  }

  /** Ends the session and drops every decrypted item. The object cannot be used again. */
  close() {
    if (this.closed) return;
    if (this.api.token) this.api.logout().catch(() => {});
    this.api.token = null;
    this.state = { items: [], unreadable: [], rollback: false, offline: false };
    this.local = emptyVault();
    this.closed = true;
    this.listeners.clear();
  }
}
