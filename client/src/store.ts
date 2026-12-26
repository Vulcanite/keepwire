import type { AddRequest } from "@keepwire/frontend/addRequest.ts";
import type { Envelope, ItemDraft, Kdf, LocalVault } from "@keepwire/shared";

export type Link = "ok" | "offline" | "signedOut" | "rollback";

export interface NewerItem {
  id: string;
  name: string;
  /**
   * What this device has: an item the server lacks or has older, a deletion, a different edit, an item
   * that the server calls deleted without proof, or one whose copy on the server does not decrypt.
   */
  kind: "newer" | "deleted" | "different" | "removed" | "damaged";
  /** Someone changed the server's older copy after this device's copy was made, and would lose that. */
  changedThere: boolean;
  /** Which copy on the server this is about. Choosing is only for what was shown. */
  server: string;
}

/** storage.local. Written to disk, so ciphertext and settings only. */
interface Disk {
  config: { url: string; secretKey: string };
  cache: { vaultId: string; kdf: Kdf; wrappedVaultKey: Envelope; vault: LocalVault; syncedAt: string | null; decisions?: number };
  lockMinutes: number;
}

/** storage.session. Held in memory by the browser and gone when it closes. */
interface Memory {
  vaultKey: string;
  token: string | null;
  link: Link;
  problem: string;
  newer: NewerItem[];
  /** A sync has succeeded since the login, so the next one only needs changes. */
  checked: boolean;
  lastActive: number;
  triedAt: number;
  /** Changes when someone presses Lock, in the popup or the full vault. The other one then locks too. */
  lockedAt: { at: number; by: string };
  /** A new item for the full vault to start. It takes this out as soon as it sees it. */
  adding: AddRequest;
  draft: { id: string; revision: number; item: ItemDraft } | null;
  /** SHA-256 of the copied secret, so the clipboard can be compared with it later. */
  clipboard: string;
}

export type Cache = Disk["cache"];
export type SavedDraft = NonNullable<Memory["draft"]>;

export const disk = {
  get: () => chrome.storage.local.get() as Promise<Partial<Disk>>,
  set: (values: Partial<Disk>) => chrome.storage.local.set(values),
  clear: () => chrome.storage.local.clear(),
};

export const memory = {
  get: () => chrome.storage.session.get() as Promise<Partial<Memory>>,
  set: (values: Partial<Memory>) => chrome.storage.session.set(values),
  remove: (keys: (keyof Memory)[]) => chrome.storage.session.remove(keys),
};
