import { Logo } from "@keepwire/shared/ui";
import { useState } from "react";
import { send } from "../messages.ts";
import { Field, useAction } from "../ui.tsx";
import { FullVaultButton } from "./List.tsx";

export function Unlock({ url, onDone }: { url: string; onDone: () => Promise<void> }) {
  const [password, setPassword] = useState("");
  const { busy, error, run } = useAction();
  const [notice, setNotice] = useState("");
  return (
    <div className="popup">
      <div className="bar cover">
        <Logo />
        <h1>KeepWire is locked</h1>
      </div>
      <form
        className="pad stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => { await send("unlock", password); await onDone(); });
        }}
      >
        <Field label="Master password">
          <input
            type="password"
            autoFocus
            required
            autoComplete="off"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? "Unlocking" : "Unlock"}</button>
      </form>
      <div className="foot">
        <FullVaultButton onError={setNotice} />
        <span className="muted small value">{new URL(url).host}</span>
      </div>
      {notice && <p className="notice" role="alert">{notice}</p>}
    </div>
  );
}
