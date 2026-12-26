import { Logo, Wire } from "@keepwire/shared/ui";
import { useEffect, useState } from "react";
import { originPattern, vaultOrigin } from "../address.ts";
import { send } from "../messages.ts";
import { Field, useAction } from "../ui.tsx";

type Current = Awaited<ReturnType<typeof load>>;
const load = async () => ({
  ...(await send("settings")),
  canReadClipboard: await chrome.permissions.contains({ permissions: ["clipboardRead"] }),
});

export function Options() {
  const [current, setCurrent] = useState<Current | null>(null);
  const [justSetUp, setJustSetUp] = useState(false);
  const refresh = async () => setCurrent(await load());
  useEffect(() => void refresh(), []);
  if (!current) return null;
  return (
    <main className="page">
      {current.url === null && <Wire />}
      <div className="brand">
        <Logo />
        <h1>KeepWire</h1>
      </div>
      {current.url === null ? (
        <Setup onDone={() => { setJustSetUp(true); void refresh(); }} />
      ) : (
        <>
          {justSetUp && (
            <p className="ok" role="status">
              Connected and unlocked. Open KeepWire from the toolbar, or press Alt+Shift+K.
            </p>
          )}
          <Settings url={current.url} current={current} refresh={refresh} />
        </>
      )}
    </main>
  );
}

function Setup({ onDone }: { onDone: () => void }) {
  const [address, setAddress] = useState("");
  const [secretKey, setSecretKey] = useState("");
  const [password, setPassword] = useState("");
  const { busy, error, run } = useAction();

  const submit = () =>
    run(async () => {
      // Must come first: browsers only show the prompt directly after a click.
      const allowed = await chrome.permissions.request({ origins: [originPattern(vaultOrigin(address))] });
      if (!allowed) throw new Error("KeepWire needs access to the vault address to work");
      await send("connect", address, secretKey, password);
      onDone();
    });

  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h2>Connect to your vault</h2>
      <Field label="Vault address">
        <input
          autoFocus
          required
          placeholder="https://vault.example:8443"
          spellCheck={false}
          autoComplete="off"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
      </Field>
      <p className="muted small">The browser will ask you to allow access to this address and no other site.</p>
      <Field label="Secret Key">
        <input
          className="mono"
          required
          placeholder="KW1-"
          spellCheck={false}
          autoComplete="off"
          value={secretKey}
          onChange={(e) => setSecretKey(e.target.value)}
        />
      </Field>
      <p className="muted small">
        The Secret Key is kept in this browser's storage so you do not type it every time. It cannot open the vault
        without the master password.
      </p>
      <Field label="Master password">
        <input
          type="password"
          required
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? "Checking" : "Connect"}</button>
    </form>
  );
}

function Settings({ url, current, refresh }: { url: string; current: Current; refresh: () => Promise<void> }) {
  const [removing, setRemoving] = useState(false);
  const [hasAccess, setHasAccess] = useState(true);
  const { busy, error, run } = useAction();
  const origins = [originPattern(url)];
  useEffect(() => {
    void chrome.permissions.contains({ origins }).then(setHasAccess);
  }, [url]);

  return (
    <>
      <section className="card">
        <h2>Vault</h2>
        <p className="value">{url}</p>
        {!hasAccess && (
          <>
            <p className="error">The browser no longer lets KeepWire reach this address.</p>
            <button onClick={() => run(async () => setHasAccess(await chrome.permissions.request({ origins })))}>
              Grant access
            </button>
          </>
        )}
        <Field label="Lock when not used for">
          <select
            value={current.lockMinutes}
            onChange={(e) => {
              const minutes = Number(e.target.value);
              void run(async () => { await send("setLockMinutes", minutes); await refresh(); });
            }}
          >
            {[1, 5, 10, 15, 30, 60, 240].map((m) => (
              <option key={m} value={m}>{m < 60 ? `${m} minute${m > 1 ? "s" : ""}` : `${m / 60} hour${m > 60 ? "s" : ""}`}</option>
            ))}
          </select>
        </Field>
        <p className="muted small">It also locks when the browser closes. The full vault locks at the same time.</p>
      </section>

      <section className="card">
        <h2>Clipboard</h2>
        {current.canReadClipboard ? (
          <>
            <p>A copied password is cleared after 30 seconds, unless you have copied something else since.</p>
            <button
              disabled={busy}
              onClick={() => run(async () => {
                await chrome.permissions.remove({ permissions: ["clipboardRead"] });
                await refresh();
              })}
            >
              Stop reading the clipboard
            </button>
          </>
        ) : (
          <>
            <p>
              The clipboard is cleared 30 seconds after you copy a password, card number or other secret. KeepWire cannot see what it holds by then,
              so anything you copied since is cleared too.
            </p>
            <button
              disabled={busy}
              onClick={() => run(async () => {
                await chrome.permissions.request({ permissions: ["clipboardRead"] });
                await refresh();
              })}
            >
              Let KeepWire check first
            </button>
          </>
        )}
        <p className="muted small">
          Nothing is cleared if you close the browser first, and a clipboard history tool may keep its own copy.
        </p>
      </section>

      <section className="card">
        <h2>Remove this device</h2>
        <p>Deletes the Secret Key and the encrypted copy from this browser. The vault itself is not changed.</p>
        {removing ? (
          <div className="inline">
            <button
              className="danger"
              disabled={busy}
              onClick={() => run(async () => {
                await send("disconnect");
                await chrome.permissions.remove({ origins }).catch(() => {});
                await refresh();
              })}
            >
              Remove from this browser
            </button>
            <button onClick={() => setRemoving(false)}>Cancel</button>
          </div>
        ) : (
          <button onClick={() => setRemoving(true)}>Remove</button>
        )}
      </section>
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}
