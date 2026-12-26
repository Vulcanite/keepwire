import { useState } from "react";
import { send } from "../messages.ts";
import { shortTime, useAction } from "../ui.tsx";
import type { View } from "../vault.ts";

type Open = Extract<View, { state: "open" }>;
const KINDS = {
  newer: "",
  deleted: " (deleted here)",
  different: " (also changed on the server)",
  removed: " (deleted on the server without proof)",
  damaged: " (the copy on the server cannot be read)",
};

/** Says why the vault is read-only, and what to do about it. */
export function Banner({ view, refresh }: { view: Open; refresh: () => Promise<void> }) {
  const { busy, error, run } = useAction();
  const [password, setPassword] = useState("");
  const act = (job: () => Promise<unknown>) => run(() => job().finally(refresh));
  const showing = view.syncedAt ? `Showing the copy from ${shortTime(view.syncedAt)}.` : "Nothing is saved on this device yet.";

  return (
    <>
      {view.link === "offline" && (
        <div className="banner" role="status">
          <div className="inline spread">
            <span>{view.problem || "Offline."} {showing}</span>
            <button disabled={busy} onClick={() => act(() => send("sync"))}>Retry</button>
          </div>
        </div>
      )}
      {view.link === "signedOut" && (
        <form className="banner" onSubmit={(e) => { e.preventDefault(); void act(() => send("unlock", password)); }}>
          <label htmlFor="again">Signed out by the server. {showing} Enter your master password to sync.</label>
          <div className="inline">
            <input
              id="again"
              type="password"
              required
              autoComplete="off"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button className="primary" disabled={busy}>Sign in</button>
          </div>
        </form>
      )}
      {view.link === "rollback" && (
        <div className="banner" role="alert">
          {view.newer.some((n) => n.kind === "removed") ? (
            <>
              <strong>The server says that items were deleted, but cannot prove it</strong>
              <p>
                KeepWire signs every deletion on your own device. If you did not delete these items, the server may have
                been tampered with. Nothing syncs until you choose.
              </p>
            </>
          ) : (
            <>
              <strong>
                {view.newer.some((n) => n.kind === "damaged") ? "The server has damaged data" : "The server has older data than this device"}
              </strong>
              <p>
                Restoring a backup can cause this. If nobody restored one, the server may have been tampered with. Nothing
                syncs until you choose.
              </p>
            </>
          )}
          {view.newer.length > 0 ? (
            <>
              <p>Newer on this device:</p>
              <ul>{view.newer.map((n) => <li key={n.id}>{n.name}{KINDS[n.kind]}{n.changedThere && KINDS.different}</li>)}</ul>
            </>
          ) : (
            <p>No item on this device is newer.</p>
          )}
          {view.newer.some((n) => n.changedThere || n.kind === "different") && (
            <p>Uploading replaces the changes that were made on the server.</p>
          )}
          <div className="inline">
            {view.newer.length > 0 && (
              <button className="primary" disabled={busy} onClick={() => act(() => send("resolveRollback", "mine", view.newer))}>
                Upload my newer copies
              </button>
            )}
            <button disabled={busy} onClick={() => act(() => send("resolveRollback", "server", view.newer))}>Use the server's copy</button>
          </div>
        </div>
      )}
      {view.unreadable > 0 && (
        <div className="banner" role="alert">
          {view.unreadable === 1 ? "1 item" : `${view.unreadable} items`} could not be decrypted. The data is damaged or
          was changed on the server.
        </div>
      )}
      {error && <div className="banner error" role="alert">{error}</div>}
    </>
  );
}
