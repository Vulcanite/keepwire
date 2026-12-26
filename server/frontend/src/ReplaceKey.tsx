import { type Bytes, formatSecretKey, generateSecretKey } from "@keepwire/shared";
import { type FormEvent, useState } from "react";
import { errorText } from "./format.ts";
import { host } from "./host.ts";
import { CONFIRM_CHARS, hasKit, Kit } from "./Kit.tsx";
import { Banner, Field, PasswordField, Working } from "./ui.tsx";
import type { Vault } from "./vault.ts";

export interface NewKey {
  bytes: Bytes;
  text: string;
}
export async function makeKey(): Promise<NewKey> {
  const bytes = generateSecretKey();
  return { bytes, text: await formatSecretKey(bytes) };
}

/** Shows the new kit first, so that the vault never depends on a key that nobody has saved. */
export function ReplaceKey({ vault, newKey, onClose }: { vault: Vault; newKey: NewKey; onClose: () => void }) {
  const [step, setStep] = useState<"kit" | "confirm" | "done">("kit");
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function go(next: typeof step) {
    setError("");
    setStep(next);
    window.scrollTo(0, 0);
  }

  async function replace(e: FormEvent) {
    e.preventDefault();
    if (!hasKit(typed, newKey.text)) {
      setError("The characters do not match. Check them against your new kit.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const replaced = await vault.replaceSecretKey(password, newKey.bytes);
      go("done");
      // From here on the new key is in use, whatever happens to this browser's copy.
      await host.secretKeyReplaced(newKey.text, replaced.keys, replaced.vault).catch(() =>
        setError("This browser could not store the new key. Remove the device in the extension's settings and connect again."),
      );
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  }

  if (step === "kit") {
    return (
      <main className="page">
        <h1 className="screen-only">Save your new emergency kit</h1>
        <p className="screen-only">KeepWire shows this key only now. Your old key still works until you finish the next step.</p>
        <Kit
          secretKey={newKey.text}
          onSaved={(e) => {
            e.preventDefault();
            go("confirm");
          }}
        />
        <button className="quiet screen-only" onClick={onClose}>
          Cancel and keep the old key
        </button>
      </main>
    );
  }
  if (step === "done") {
    return (
      <main className="page">
        <h1>Your Secret Key was replaced</h1>
        <p>Every item was encrypted again with new keys, and your other devices were signed out.</p>
        {error && <Banner kind="error">{error}</Banner>}
        <ul className="steps">
          <li>
            Browsers with the KeepWire extension{host.secretKey ? ", other than this one," : ""} still have the old key. In the
            extension's settings, remove the device and connect again with the new key.
          </li>
          <li>Make a backup now. Backups made before today still open with the old kit, so mark that kit as old and keep it until those backups are gone.</li>
          <li>If someone has both an old backup and the old key, they can still guess at the master password. In that case, change it as well.</li>
        </ul>
        <div className="actions">
          <button className="primary" onClick={onClose}>
            Back to settings
          </button>
        </div>
      </main>
    );
  }
  return (
    <main className="page">
      <h1>Replace the Secret Key</h1>
      <form onSubmit={replace}>
        <Field
          label={`Last ${CONFIRM_CHARS} characters of the new Secret Key`}
          value={typed}
          onChange={setTyped}
          hint="Type them from the copy you saved."
          className="mono"
          autoCapitalize="characters"
          autoFocus
          required
          disabled={busy}
        />
        <PasswordField
          label="Master password"
          value={password}
          onChange={setPassword}
          autoComplete="current-password"
          hint="It stays the same."
          required
          disabled={busy}
        />
        {error && <Banner kind="error">{error}</Banner>}
        <div className="actions">
          <button className="primary" disabled={busy || !password}>
            Replace the key
          </button>
          <button type="button" disabled={busy} onClick={() => go("kit")}>
            Show the kit again
          </button>
          <button type="button" className="quiet" disabled={busy} onClick={onClose}>
            Cancel
          </button>
        </div>
        {busy && <Working>Encrypting every item again. Keep this page open.</Working>}
      </form>
    </main>
  );
}
