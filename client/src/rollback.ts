import { isGenuine, isSameRecord } from "@keepwire/shared";
import type { ItemRecord, LocalVault, SyncResponse, VaultCrypto, VaultItem } from "@keepwire/shared";
import type { NewerItem } from "./store.ts";

export interface Newer extends NewerItem {
  /** null when this device knows the item was deleted. */
  mine: VaultItem | null;
  /** The server's revision, or 0 if it has never seen the item. */
  serverRevision: number;
}

export const byId = (items: ItemRecord[]): Record<string, ItemRecord> =>
  Object.fromEntries(items.map((r) => [r.id, r]));

/** Lists what this device has that a full server copy lacks. Items that do not decrypt are left out. */
export async function findNewer(local: LocalVault, server: SyncResponse, crypto: VaultCrypto): Promise<Newer[]> {
  const theirs = byId(server.items);
  const read = (r: ItemRecord | undefined) =>
    r?.envelope ? crypto.decrypt(r.id, r.revision, r.envelope).catch(() => null) : null;
  const found: Newer[] = [];
  // The server sets both times, so a later one on an older revision is an edit from after a restore.
  const isLater = (a: ItemRecord, b: ItemRecord) => Date.parse(a.updatedAt) > Date.parse(b.updatedAt);
  for (const record of Object.values(local.records)) {
    const other = theirs[record.id];
    const serverRevision = other?.revision ?? 0;
    const different = other !== undefined && serverRevision === record.revision && !isSameRecord(record, other);
    const taken = !record.deleted && other !== undefined && (serverRevision > record.revision || different) && !(await isGenuine(other, crypto));
    if (serverRevision >= record.revision && !different && !taken) continue;
    const server = other ? [other.revision, other.deleted, other.envelope?.nonce, other.envelope?.ct.slice(-24)].join(" ") : "";
    if (record.deleted) {
      if (!other || other.deleted) continue;
      const name = (await read(other))?.name ?? "Unreadable item";
      found.push({ id: record.id, name, kind: "deleted", changedThere: isLater(other, record), server, mine: null, serverRevision });
    } else {
      const mine = await read(record);
      if (!mine) continue;
      const kind = taken ? (other.deleted ? "removed" : "damaged") : different ? "different" : "newer";
      const changedThere = kind === "newer" && other !== undefined && isLater(other, record);
      found.push({ id: record.id, name: mine.name, kind, changedThere, server, mine, serverRevision });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}
