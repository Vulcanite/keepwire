import { itemRows, matchUrl, parseTotp, totpCode, type VaultItem } from "@keepwire/shared";
import { CLEAR_CLIPBOARD, clearLater, clearNow } from "./clipboard.ts";
import { type FillResult, fillPage } from "./fill.ts";
import { lockAll, lockIfIdle, noteActivity, TICK } from "./lock.ts";
import { openFullVault } from "./fullVault.ts";
import { isFromExtension, type Reply } from "./messages.ts";
import * as vault from "./vault.ts";

const codeFor = async (item: VaultItem) => (item.totp ? totpCode(parseTotp(item.totp)).catch(() => "") : "");

/** Fills the top frame of a tab, if the login belongs to the address the popup showed. */
async function fill(id: string, tabId: number, pageUrl: string): Promise<FillResult | "mismatch" | "blocked"> {
  const { item } = await vault.item(id);
  if (!item.urls.some((saved) => matchUrl(saved, pageUrl))) return "mismatch";
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId },
      func: fillPage,
      args: [new URL(pageUrl).origin, item.username, item.password, await codeFor(item)],
      injectImmediately: true,
    });
    return frame?.result ?? "blocked";
  } catch {
    return "blocked";
  }
}

/** One field of an item, by its key in itemRows. The popup does the copying, because the browser wants a click for that. */
async function valueToCopy(id: string, key: string): Promise<{ label: string; value: string; secret: boolean }> {
  const { item } = await vault.item(id);
  const row = itemRows(item).find((r) => r.key === key);
  if (!row) throw new Error("This item no longer has that");
  // A code is useless a minute later, so it can stay in the clipboard.
  if (key === "totp") return { label: row.label, value: await totpCode(parseTotp(row.value)), secret: false };
  if (row.secret) await clearLater(row.value);
  return { label: row.label, value: row.value, secret: row.secret };
}

const handlers = {
  view: vault.view,
  item: vault.item,
  connect: vault.connect,
  unlock: vault.unlock,
  sync: () => vault.sync(),
  save: vault.save,
  remove: vault.remove,
  resolveRollback: vault.resolveRollback,
  disconnect: vault.disconnect,
  settings: vault.settings,
  setLockMinutes: vault.setLockMinutes,
  lock: lockAll,
  fill,
  valueToCopy,
  openFullVault,
  replaceSecretKey: vault.replaceSecretKey,
  addToCopy: vault.addToCopy,
  replaceCopy: vault.replaceCopy,
  keepPasswordChange: vault.keepPasswordChange,
  clearLater,
  active: async () => {},
};
export type Handlers = typeof handlers;

async function handle(type: keyof Handlers, args: unknown[]): Promise<Reply> {
  try {
    await lockIfIdle();
    if (type !== "addToCopy") await noteActivity(); // the full vault also sends it by itself, after a sync
    const value = await (handlers[type] as (...a: unknown[]) => Promise<unknown>)(...args);
    return { ok: true, value };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Something went wrong" };
  }
}

chrome.runtime.onMessage.addListener((message: { type?: string; args?: unknown[] }, sender, respond) => {
  if (!isFromExtension(sender) || !message.type || !Object.hasOwn(handlers, message.type)) return;
  void handle(message.type as keyof Handlers, message.args ?? []).then(respond);
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === TICK) void lockIfIdle().then(vault.syncIfDue);
  if (alarm.name === CLEAR_CLIPBOARD) void clearNow();
});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") void chrome.runtime.openOptionsPage();
});

// Content scripts can read storage.local unless told otherwise. Not every browser has this call.
for (const area of [chrome.storage.local, chrome.storage.session]) {
  void area.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
}
