import type { Api } from "./api.ts";
import type { VaultCrypto } from "./crypto.ts";
import type { ItemRecord, SyncResponse, VaultItem } from "./types.ts";

export interface LocalVault {
  seq: number;
  /** Which start of the server seq is from. */
  run?: string | undefined;
  /** Ciphertext records, safe to keep on disk. Tombstones are kept so a rollback can be noticed. */
  records: Record<string, ItemRecord>;
}

export const emptyVault = (): LocalVault => ({ seq: 0, records: {} });

/**
 * The server returned older data than this device has already seen, or would take away an item that this
 * device can still read: by a deletion without proof, or by a newer version that does not decrypt. A restored
 * backup does the first. A tampering server could do all of it, so the user decides.
 */
export class RollbackError extends Error {
  constructor() {
    super("The server has older data than this device, or damaged data");
  }
}

/** True if two records with the same revision say the same. No device ever writes one revision twice. */
export const isSameRecord = (a: ItemRecord, b: ItemRecord): boolean =>
  a.revision === b.revision &&
  a.deleted === b.deleted &&
  a.envelope?.v === b.envelope?.v &&
  a.envelope?.nonce === b.envelope?.nonce &&
  a.envelope?.ct === b.envelope?.ct;

/** True if a device with the vault key made this record. */
export const isGenuine = (r: ItemRecord, crypto: VaultCrypto): Promise<boolean> =>
  r.deleted
    ? crypto.isSignedDeletion(r)
    : crypto.decrypt(r.id, r.revision, r.envelope!).then(
        () => true,
        () => false,
      );

/** The newest change this device knows of. Its own writes can be ahead of the sync position. */
export const newestSeq = (local: LocalVault): number =>
  Object.values(local.records).reduce((max, r) => Math.max(max, r.seq), local.seq);

async function mergeRecords(
  known: LocalVault["records"],
  incoming: ItemRecord[],
  crypto: VaultCrypto,
): Promise<LocalVault["records"]> {
  const records = { ...known };
  for (const r of incoming) {
    const old = records[r.id];
    if (old && r.revision < old.revision) throw new RollbackError();
    if (old && r.revision === old.revision && !isSameRecord(old, r)) throw new RollbackError();
    // Only an item that this device still has can be taken away from it. Others need no proof.
    if (old && !old.deleted && r.revision > old.revision && !(await isGenuine(r, crypto))) throw new RollbackError();
    records[r.id] = r;
  }
  return records;
}

/**
 * Asks for the changes since our position, or for everything. Putting back an older disk or database restarts
 * the server, and its counter may have caught up since. So after a restart everything is compared again.
 */
export async function fetchChanges(api: Api, local: LocalVault, all: boolean): Promise<{ res: SyncResponse; all: boolean }> {
  if (!all) {
    const res = await api.sync(local.seq);
    if (res.run === local.run) return { res, all };
  }
  return { res: await api.sync(0), all: true };
}

/** Merges the answer to GET /items for the changes since local.seq, or for everything. Returns a new vault and does not change the old one. */
export async function mergeSync(local: LocalVault, res: SyncResponse, crypto: VaultCrypto): Promise<LocalVault> {
  // A server behind one of our own writes has lost it.
  if (res.seq < newestSeq(local)) throw new RollbackError();
  // It must also send back whatever we know from after our position. Its counter may have caught up since.
  const sent = new Set(res.items.map((r) => r.id));
  if (Object.values(local.records).some((r) => r.seq > local.seq && !sent.has(r.id))) throw new RollbackError();
  return { seq: res.seq, run: res.run, records: await mergeRecords(local.records, res.items, crypto) };
}

/**
 * Merges a response from GET /items?since=0 into a copy kept from an earlier session. Use it for the
 * first sync after each login. After a restore the counter can pass the one we saw, so comparing
 * counters is not enough. The server never forgets an id, so a missing one means older data.
 */
export async function mergeFull(local: LocalVault, res: SyncResponse, crypto: VaultCrypto): Promise<LocalVault> {
  const sent = new Set(res.items.map((r) => r.id));
  if (Object.keys(local.records).some((id) => !sent.has(id))) throw new RollbackError();
  return mergeSync(local, res, crypto);
}

/**
 * Merges the records returned by this device's own writes. The sync position stays where it was:
 * another device may have written in between, and moving past that would hide its changes for good.
 */
export async function mergeWrites(
  local: LocalVault,
  written: ItemRecord[],
  crypto: VaultCrypto,
): Promise<LocalVault> {
  return { ...local, records: await mergeRecords(local.records, written, crypto) };
}

export interface DecryptedItem {
  id: string;
  revision: number;
  item: VaultItem;
}

/** Decrypts live records. Unreadable ones are reported, not hidden, because they mean corruption or tampering. */
export async function decryptAll(
  vault: LocalVault,
  crypto: VaultCrypto,
): Promise<{ items: DecryptedItem[]; unreadable: string[] }> {
  const items: DecryptedItem[] = [];
  const unreadable: string[] = [];
  await Promise.all(
    Object.values(vault.records).map(async (r) => {
      if (r.deleted) return;
      try {
        items.push({ id: r.id, revision: r.revision, item: await crypto.decrypt(r.id, r.revision, r.envelope!) });
      } catch {
        unreadable.push(r.id);
      }
    }),
  );
  items.sort((a, b) => a.item.name.localeCompare(b.item.name));
  return { items, unreadable };
}
