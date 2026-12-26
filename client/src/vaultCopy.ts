import { host } from "@keepwire/frontend/host.ts";
import { send } from "./messages.ts";
import { disk } from "./store.ts";

/**
 * Lets the full vault use the popup's encrypted copy as its own. It reads the copy by itself. Every change
 * goes through the worker, which makes them one at a time, so that neither side undoes the other's.
 */
export function shareCopy(): void {
  host.copy = {
    read: async (vaultId) => {
      const { cache } = await disk.get();
      return cache?.vaultId === vaultId ? { vault: cache.vault, decisions: cache.decisions ?? 0 } : null;
    },
    add: (vaultId, decisions, records) => send("addToCopy", vaultId, decisions, records),
    replace: (vaultId, vault) => send("replaceCopy", vaultId, vault),
    newPassword: (login) => send("keepPasswordChange", login),
  };
  host.secretKeyReplaced = async (text, login, vault) => {
    host.secretKey = text;
    await send("replaceSecretKey", text, login, vault);
  };
}
