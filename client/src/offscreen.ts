import { CLEAR_CLIPBOARD, clearClipboard } from "./clipboard.ts";
import { isFromExtension } from "./messages.ts";

chrome.runtime.onMessage.addListener((message: { type?: string; hash?: string }, sender, respond) => {
  if (!isFromExtension(sender) || message.type !== CLEAR_CLIPBOARD || !message.hash) return;
  void clearClipboard(message.hash).finally(() => respond(null));
  return true;
});
