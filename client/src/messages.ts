import type { Handlers } from "./background.ts";

export type Reply = { ok: true; value: unknown } | { ok: false; error: string };

/** True for this extension's own pages and worker, never for a web page or a script inside one. */
export function isFromExtension(sender: chrome.runtime.MessageSender): boolean {
  const home = chrome.runtime.getURL("");
  if (sender.id !== chrome.runtime.id) return false;
  return sender.url === undefined ? sender.tab === undefined : sender.url.startsWith(home);
}

/** Calls a background function from the popup or the options page. */
export async function send<K extends keyof Handlers>(
  type: K,
  ...args: Parameters<Handlers[K]>
): Promise<Awaited<ReturnType<Handlers[K]>>> {
  const reply = (await chrome.runtime.sendMessage({ type, args })) as Reply | undefined;
  // After an update on disk, new pages can meet the old worker, which ignores what it does not know.
  if (!reply) throw new Error("KeepWire was updated. Press Reload for it on your browser's extensions page");
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as Awaited<ReturnType<Handlers[K]>>;
}
