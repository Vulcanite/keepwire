import { toBase64, utf8 } from "@keepwire/shared";
import { isFirefox } from "./address.ts";
import { memory } from "./store.ts";

export const CLEAR_CLIPBOARD = "clear-clipboard";

const sha256 = async (s: string) => toBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(s))));

export async function clearLater(copied: string): Promise<void> {
  await memory.set({ clipboard: await sha256(copied) });
  await chrome.alarms.create(CLEAR_CLIPBOARD, { delayInMinutes: 0.5 });
}

export async function clearNow(): Promise<void> {
  const { clipboard } = await memory.get();
  if (!clipboard) return;
  await memory.remove(["clipboard"]);
  try {
    await (isFirefox ? clearClipboard(clipboard) : clearInPage(clipboard));
  } catch {
    if ((await memory.get()).clipboard) return; // copied since then, and that has its own alarm
    await memory.set({ clipboard });
    await chrome.alarms.create(CLEAR_CLIPBOARD, { delayInMinutes: 0.5 });
  }
}

/** Service workers have no clipboard, so Chrome needs a page for it. Firefox runs the background in one. */
async function clearInPage(hash: string): Promise<void> {
  const page = {
    url: "offscreen.html",
    reasons: [chrome.offscreen.Reason.CLIPBOARD],
    justification: "Clear a copied password from the clipboard",
  };
  // Fails if an interrupted attempt left the page open. That one works as well.
  await chrome.offscreen.createDocument(page).catch(() => {});
  try {
    const cleared = await chrome.runtime.sendMessage({ type: CLEAR_CLIPBOARD, hash });
    if (!cleared) throw new Error("No page cleared the clipboard");
  } finally {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

/** Runs in a page. Without the clipboardRead permission it cannot compare, so it clears regardless. */
export async function clearClipboard(hash: string): Promise<void> {
  const box = document.body.appendChild(document.createElement("textarea"));
  box.focus();
  const readable = document.execCommand("paste");
  const changed = readable && (await sha256(box.value)) !== hash;
  box.remove();
  if (changed) return;
  document.addEventListener(
    "copy",
    (e) => {
      e.preventDefault();
      e.clipboardData?.setData("text/plain", "");
    },
    { once: true },
  );
  document.execCommand("copy");
}
