import type { SystemStatus } from "@keepwire/shared";
import { Icon, type IconName, Logo } from "@keepwire/shared/ui";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { setAddRequest, useAddRequest } from "./addRequest.ts";
import { useAutoLock } from "./autoLock.ts";
import { host } from "./host.ts";
import { errorText } from "./format.ts";
import { backupWarning, certWarning } from "./health.ts";
import { Import } from "./Import.tsx";
import { type Filter, FILTERS, passes } from "./items.ts";
import { Items } from "./Items.tsx";
import { Settings } from "./Settings.tsx";
import { Banner, useNotify } from "./ui.tsx";
import type { EndReason, Vault } from "./vault.ts";

const SYNC_EVERY_MS = 60_000;
type Page = "vault" | "import" | "settings";
const PLACES: { id: Page; label: string; icon: IconName }[] = [
  { id: "import", label: "Import", icon: "import" },
  { id: "settings", label: "Settings", icon: "settings" },
];

function ended(reason: EndReason): string {
  if (reason === "expired") return "Your session ended. Unlock to continue.";
  if (reason === "passwordUnsure") {
    return "The connection dropped, so the new master password may or may not be in use. Try the new one first, then the old one.";
  }
  const next = host.secretKey
    ? "Unlock here first. If that fails, remove this device in the extension's settings and connect with the new key."
    : "Try the new key first, then the old one.";
  return `The connection dropped, so the new Secret Key may or may not be in use. Keep both emergency kits. ${next}`;
}

export function Shell({ vault, onLock }: { vault: Vault; onLock: (notice: string) => void }) {
  const state = useSyncExternalStore(vault.subscribe, vault.getState);
  const notify = useNotify();
  const [page, setPage] = useState<Page>("vault");
  const [filter, setFilter] = useState<Filter>("all");
  const [system, setSystem] = useState<SystemStatus | null>(null);
  const [minutes, setMinutes] = useState(host.lock.minutes);
  /** Set by a screen that holds typed text or a running upload. */
  const dirty = useRef(false);

  const closing = useAutoLock(vault.expiresAt, onLock);
  useEffect(() => {
    vault.onEnded = (reason) => onLock(ended(reason));
  }, [vault, onLock]);

  useEffect(() => {
    vault
      .request((api) => api.system())
      .then(setSystem)
      .catch(() => {}); // Settings shows the error; the vault stays usable without it
    const refresh = () => {
      if (document.visibilityState === "visible") void vault.sync();
    };
    const timer = setInterval(refresh, SYNC_EVERY_MS);
    document.addEventListener("visibilitychange", refresh);
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("beforeunload", warn);
    };
  }, [vault]);

  const mayLeave = useCallback(() => {
    if (dirty.current && !window.confirm("Discard what you have not saved?")) return false;
    dirty.current = false;
    return true;
  }, []);

  const go = (next: Page) => {
    if (next === page || !mayLeave()) return;
    setPage(next);
    window.scrollTo(0, 0);
  };

  // The vault page answers the Add button in the extension's popup, so go there first.
  const adding = useAddRequest();
  useEffect(() => {
    if (!adding || page === "vault") return;
    if (mayLeave()) setPage("vault");
    else setAddRequest(null);
  }, [adding, page, mayLeave]);

  const choose = (next: Filter) => {
    if (page !== "vault" && !mayLeave()) return;
    setPage("vault");
    setFilter(next);
  };

  const warnings = system ? [backupWarning(system), certWarning(system)].filter((w) => w !== null) : [];

  return (
    <div className="app">
      <header className="side">
        <p className="brand">
          <Logo />
          KeepWire
        </p>
        <nav aria-label="Items" className="filters">
          {FILTERS.map((f) => {
            const count = state.items.filter(({ item }) => passes(item, f.id)).length;
            return (
              <button key={f.id} aria-current={page === "vault" && f.id === filter ? "page" : undefined} onClick={() => choose(f.id)}>
                <Icon name={f.icon} />
                {f.label}
                <span className="count">{count || ""}</span>
              </button>
            );
          })}
        </nav>
        <nav aria-label="Main" className="places">
          {PLACES.map((p) => (
            <button key={p.id} aria-current={p.id === page ? "page" : undefined} onClick={() => go(p.id)}>
              <Icon name={p.icon} />
              <span>{p.label}</span>
            </button>
          ))}
          <button onClick={() => mayLeave() && onLock("")}>
            <Icon name="lock" />
            <span>Lock</span>
          </button>
        </nav>
      </header>

      <div className="content">
      <div className="notices">
        {closing && <Banner>Locking in a few seconds. Press any key or tap to stay. Unsaved text will be lost.</Banner>}
        {state.rollback && (
          <Banner kind="error">
            <p>
              <strong>The server has older data than this browser has seen, or an item there is damaged or was deleted without proof.</strong>{" "}
              Older data is expected if you have just restored a backup. If you have not, someone may have tampered with the
              server. Nothing can be saved until you choose.
              {host.secretKey && " The extension's popup shows which items, and can put them back."}
            </p>
            <div className="actions">
              <button
                onClick={() => mayLeave() && vault.acceptRollback().catch((e) => notify(errorText(e)))}
              >
                I restored a backup, use its data
              </button>
              <button onClick={() => onLock("Locked. Check the server before you unlock again.")}>Lock</button>
            </div>
          </Banner>
        )}
        {state.offline && !state.rollback && (
          <Banner>Cannot reach the vault, so this may be out of date. Check that WireGuard is connected.</Banner>
        )}
        {state.unreadable.length > 0 && (
          <Banner kind="error">
            <details>
              <summary>
                {state.unreadable.length === 1 ? "1 item cannot be read." : `${state.unreadable.length} items cannot be read.`}{" "}
                The data is damaged or was changed on the server.
              </summary>
              <p>A backup from before the damage may still hold them. Item ids:</p>
              <ul className="mono">
                {state.unreadable.map((id) => (
                  <li key={id}>{id}</li>
                ))}
              </ul>
            </details>
          </Banner>
        )}
        {page !== "settings" && (
          <div className="health">
            {warnings.map((w) => (
              <Banner key={w}>
                <div className="split">
                  <span>{w}</span>
                  <button className="quiet" onClick={() => go("settings")}>
                    Open settings
                  </button>
                </div>
              </Banner>
            ))}
          </div>
        )}
      </div>

      {page === "vault" && <Items vault={vault} state={state} filter={filter} onFilter={setFilter} dirty={dirty} mayLeave={mayLeave} />}
      {page === "import" && <Import vault={vault} state={state} dirty={dirty} onDone={() => setPage("vault")} />}
      {page === "settings" && (
        <Settings
          vault={vault}
          system={system}
          onSystem={setSystem}
          minutes={minutes}
          onMinutes={(n) => {
            host.lock.setMinutes(n);
            setMinutes(n);
          }}
        />
      )}
      </div>
    </div>
  );
}
