import { Icon, Logo } from "@keepwire/shared/ui";
import { useCallback, useEffect, useState } from "react";
import { send } from "../messages.ts";
import { IconButton } from "../ui.tsx";
import { memory, type SavedDraft } from "../store.ts";
import type { View } from "../vault.ts";
import { Banner } from "./Banner.tsx";
import type { Copy } from "./copy.ts";
import { Detail } from "./Detail.tsx";
import { GeneratorPage } from "./GeneratorPage.tsx";
import { ItemForm } from "./ItemForm.tsx";
import { FullVaultButton, List } from "./List.tsx";
import { Unlock } from "./Unlock.tsx";

export interface Page {
  tabId: number;
  /** Empty when the browser does not say, for example on its own pages. */
  url: string;
}
type Screen = { name: "list" | "generator" } | { name: "item"; id: string } | { name: "form"; draft: SavedDraft };

export function App() {
  const [view, setView] = useState<View | null>(null);
  const [page, setPage] = useState<Page>({ tabId: -1, url: "" });
  const [screen, setScreen] = useState<Screen>({ name: "list" });
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  /** Counts locks, which gives an empty form: a typed password must not outlive a lock. */
  const [round, setRound] = useState(0);

  const refresh = useCallback(async () => {
    try {
      setView(await send("view"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "KeepWire could not start");
    }
  }, []);

  /** Shows what is on this device at once, then again after a sync. */
  const start = useCallback(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    setPage({ tabId: tab?.id ?? -1, url: tab?.url ?? "" });
    const { draft } = await memory.get();
    if (draft) setScreen({ name: "form", draft });
    await refresh();
    await send("sync").catch(() => {});
    await refresh();
  }, [refresh]);

  useEffect(() => {
    void start();
    const onStorage = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (changes["lockedAt"]) setRound((n) => n + 1);
      if (changes["vaultKey"] && changes["vaultKey"].newValue === undefined) {
        setScreen({ name: "list" });
        void refresh();
      }
    };
    let last = Date.now();
    const onInput = () => {
      if (Date.now() - last < 30_000) return;
      last = Date.now();
      void send("active").catch(() => {});
    };
    chrome.storage.session.onChanged.addListener(onStorage);
    addEventListener("keydown", onInput);
    addEventListener("pointerdown", onInput);
    return () => {
      chrome.storage.session.onChanged.removeListener(onStorage);
      removeEventListener("keydown", onInput);
      removeEventListener("pointerdown", onInput);
    };
  }, [start, refresh]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  const copy: Copy = async (id, key) => {
    try {
      const { label, value, secret } = await send("valueToCopy", id, key);
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied${secret ? ". The clipboard is cleared in 30 seconds" : ""}`);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not copy");
    }
  };

  const fill = async (id: string) => {
    try {
      const result = await send("fill", id, page.tabId, page.url);
      if (result === "filled") return window.close();
      setNotice(FILL_PROBLEMS[result]);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not fill");
    }
  };

  if (error) return <div className="popup pad error" role="alert">{error}</div>;
  if (!view) return <div className="popup" />;
  if (view.state === "setup") {
    return (
      <div className="popup">
        <div className="bar cover">
          <Logo />
          <h1>KeepWire</h1>
        </div>
        <div className="pad stack">
          <p>Connect this browser to your vault to begin.</p>
          <button className="primary" autoFocus onClick={() => void chrome.runtime.openOptionsPage()}>Set up</button>
        </div>
      </div>
    );
  }
  if (view.state === "locked") return <Unlock key={round} url={view.url} onDone={refresh} />;

  const toList = async () => {
    await memory.set({ draft: null });
    setScreen({ name: "list" });
    await refresh();
  };
  const online = view.link === "ok";
  /** New items are made in the full vault. The worker opens it, since this popup closes as soon as the tab appears. */
  const add = (password: string) => {
    const url = /^https?:/.test(page.url) ? new URL(page.url).origin : "";
    void send("openFullVault", { url, password }).catch((e: Error) => setNotice(e.message));
  };
  const tabs = screen.name === "list" || screen.name === "generator";
  return (
    <div className="popup">
      {tabs && (
        <nav className="tabs">
          <Logo />
          {TABS.map(([name, label]) => (
            <button key={name} aria-current={screen.name === name ? "page" : undefined} onClick={() => setScreen({ name })}>
              {label}
            </button>
          ))}
          <button className="add" disabled={!online} title="Add an item in the full vault" onClick={() => add("")}>
            <Icon name="plus" />
            Add
          </button>
        </nav>
      )}
      <Banner view={view} refresh={refresh} />
      {screen.name === "generator" && <GeneratorPage onAdd={online ? add : null} onNotice={setNotice} />}
      {screen.name === "list" && (
        <List
          view={view}
          page={page}
          onFill={fill}
          onCopy={copy}
          onOpen={(id) => setScreen({ name: "item", id })}
          onSync={async () => {
            await send("sync").catch((e: Error) => setNotice(e.message));
            await refresh();
          }}
        />
      )}
      {screen.name === "item" && (
        <Detail
          key={screen.id}
          id={screen.id}
          page={page}
          canEdit={online}
          onFill={fill}
          onCopy={copy}
          onEdit={(draft) => setScreen({ name: "form", draft })}
          onBack={toList}
        />
      )}
      {screen.name === "form" && <ItemForm draft={screen.draft} canSave={online} onClose={toList} onNotice={setNotice} />}
      {tabs && (
        <div className="foot">
          <FullVaultButton onError={setNotice} />
          <IconButton icon="settings" label="Settings" onClick={() => void chrome.runtime.openOptionsPage()} />
          <IconButton icon="lock" label="Lock" onClick={() => void send("lock")} />
        </div>
      )}
      {notice && <p className="notice" role="status">{notice}</p>}
    </div>
  );
}

const TABS = [["list", "Items"], ["generator", "Generator"]] as const;

const FILL_PROBLEMS = {
  none: "No fields to fill were found on this page",
  newPassword: "This page asks for a new password, so nothing was filled. Copy the password if you need it",
  moved: "The page changed address, so nothing was filled",
  mismatch: "This login is not saved for this page, so nothing was filled",
  blocked: "The browser does not allow filling on this page",
};
