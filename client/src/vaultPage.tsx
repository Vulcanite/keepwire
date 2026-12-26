import { formatSecretKey, fromBase64 } from "@keepwire/shared";
import "@keepwire/shared/ui.css";
import { setAddRequest } from "@keepwire/frontend/addRequest.ts";
import { App } from "@keepwire/frontend/App.tsx";
import { host } from "@keepwire/frontend/host.ts";
import "@keepwire/frontend/styles.css";
import { createRoot } from "react-dom/client";
import { FIND_VAULT_PAGE, type VaultTab } from "./fullVault.ts";
import { DEFAULT_LOCK_MINUTES } from "./lock.ts";
import { isFromExtension, send } from "./messages.ts";
import { disk, memory } from "./store.ts";
import { shareCopy } from "./vaultCopy.ts";

// The full vault: the same app that the server offers as a web page, but from this extension's own files.

async function takeAddRequest() {
  const { adding } = await memory.get();
  if (!adding) return;
  await memory.remove(["adding"]);
  setAddRequest(adding);
}

/** Often enough for a setting in minutes, without a message for every key. */
const REPORT_ACTIVITY_MS = 10_000;

/** Calls listener whenever this key of the browser's in-memory storage gets a new value. */
const whenSet = (key: string, listener: (value: unknown) => void) => {
  const onChanged = (changes: Record<string, chrome.storage.StorageChange>) => {
    if (changes[key]?.newValue) listener(changes[key].newValue);
  };
  chrome.storage.session.onChanged.addListener(onChanged);
  return () => chrome.storage.session.onChanged.removeListener(onChanged);
};

async function start() {
  const { config, lockMinutes = DEFAULT_LOCK_MINUTES } = await disk.get();
  if (!config) return location.replace("options.html");
  host.api = config.url;
  host.address = config.url;
  host.secretKey = await formatSecretKey(fromBase64(config.secretKey));
  shareCopy();

  // One lock for both: the popup's activity keeps this page open and the other way round, and Lock locks both.
  let minutes = lockMinutes;
  let reported = 0;
  const me = crypto.randomUUID();
  const tell = (message: Promise<unknown>) => void message.catch(() => {});
  host.lock = {
    minutes: () => minutes,
    setMinutes: (n) => tell(send("setLockMinutes", (minutes = n))),
    locked: () => tell(send("lock", me)),
    active: () => {
      if (Date.now() - reported < REPORT_ACTIVITY_MS) return;
      reported = Date.now();
      tell(send("active"));
    },
    onLock: (listener) => whenSet("lockedAt", (value) => (value as { by: string }).by !== me && listener()),
    onActivity: (listener) => whenSet("lastActive", listener),
  };

  chrome.runtime.onMessage.addListener((message: { type?: string }, sender, respond: (tab: VaultTab | null) => void) => {
    if (!isFromExtension(sender) || message.type !== FIND_VAULT_PAGE) return;
    void chrome.tabs.getCurrent().then((tab) => respond(tab?.id === undefined ? null : { id: tab.id, windowId: tab.windowId }));
    return true;
  });
  whenSet("adding", () => void takeAddRequest());
  // The device was removed in the settings, so nothing of the vault may stay on screen.
  chrome.storage.local.onChanged.addListener((changes) => {
    if (changes["config"] && !changes["config"].newValue) location.reload();
    if (typeof changes["lockMinutes"]?.newValue === "number") minutes = changes["lockMinutes"].newValue;
  });
  await takeAddRequest();
  createRoot(document.getElementById("root")!).render(<App />);
}
void start();
