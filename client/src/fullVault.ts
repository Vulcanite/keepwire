import type { AddRequest } from "@keepwire/frontend/addRequest.ts";
import { memory } from "./store.ts";

/** Asks an open full vault for its tab. vaultPage.tsx answers. */
export const FIND_VAULT_PAGE = "findVaultPage";
export interface VaultTab {
  id: number;
  windowId: number;
}

/**
 * Opens the full vault, or goes to the tab that has it. It is a page of this extension, so its code comes
 * from this computer and not from the server. The page picks up `adding` by itself.
 */
export async function openFullVault(adding: AddRequest | null): Promise<void> {
  if (adding) await memory.set({ adding });
  // Fails when no page is there to answer.
  const tab = (await chrome.runtime.sendMessage({ type: FIND_VAULT_PAGE }).catch(() => null)) as VaultTab | null | undefined;
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: chrome.runtime.getURL("vault.html") });
  }
}
