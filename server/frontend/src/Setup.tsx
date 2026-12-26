import { ApiError } from "@keepwire/shared";
import { type FormEvent, useEffect, useState } from "react";
import type { StartOpening } from "./App.tsx";
import { errorText } from "./format.ts";
import { CONFIRM_CHARS, hasKit, Kit } from "./Kit.tsx";
import { Outside } from "./Outside.tsx";
import { makeKey, type NewKey } from "./ReplaceKey.tsx";
import { passwordHint } from "./strength.ts";
import { Banner, Field, PasswordField, Working } from "./ui.tsx";
import { Vault } from "./vault.ts";

export function Setup(props: { startOpening: StartOpening; onExists: (notice: string) => void }) {
  const [step, setStep] = useState<"password" | "kit" | "confirm">("password");
  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Made once, so going back never invalidates a kit that is already printed.
  const [key, setKey] = useState<NewKey | null>(null);

  useEffect(() => {
    void makeKey().then(setKey);
  }, []);

  useEffect(() => {
    if (step === "password") return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [step]);

  const hint = passwordHint(password);

  function go(e: FormEvent, next: typeof step) {
    e.preventDefault();
    setError("");
    setStep(next);
    window.scrollTo(0, 0);
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!hasKit(typed, key!.text)) {
      setError("That does not match. Check it against your kit.");
      return;
    }
    setError("");
    setBusy(true);
    const open = props.startOpening();
    try {
      open(await Vault.create(token.trim(), password, key!.bytes));
    } catch (e) {
      open(null);
      setBusy(false);
      if (e instanceof ApiError && e.code === "already_initialized") {
        props.onExists("This vault already exists. If you have just set it up here, unlock it with your kit.");
      } else if (e instanceof ApiError && e.code === "bad_setup_token") {
        setError("The server did not accept the setup token. Your Secret Key has not changed, so your kit is still right.");
        setStep("password");
      } else setError(errorText(e));
    }
  }

  if (step === "password") {
    return (
      <Outside>
        <h1>Set up your vault</h1>
        <form onSubmit={(e) => go(e, "kit")}>
          {error && <Banner kind="error">{error}</Banner>}
          <Field
            label="Setup token"
            value={token}
            onChange={setToken}
            hint={
              <>
                Printed in the server log at first start. For a new one, run <code>keepwire setup-token</code>.
              </>
            }
            className="mono"
            required
            autoFocus
          />
          <PasswordField
            label="Master password"
            value={password}
            onChange={setPassword}
            autoComplete="new-password"
            hint={hint.text}
            required
          />
          <PasswordField
            label="Master password again"
            value={repeat}
            onChange={setRepeat}
            autoComplete="new-password"
            error={repeat && repeat !== password ? "The two passwords differ." : null}
            required
          />
          <button className="primary wide" disabled={!key || !token.trim() || !hint.ok || repeat !== password}>
            Continue
          </button>
        </form>
      </Outside>
    );
  }

  if (step === "kit") {
    return (
      <Outside broad>
        <h1 className="screen-only">Save your emergency kit</h1>
        <p className="screen-only">
          You need the Secret Key to unlock on every new device. KeepWire shows it only now. Print this page or save the
          file somewhere other than this computer.
        </p>
        <Kit secretKey={key!.text} onSaved={(e) => go(e, "confirm")} />
      </Outside>
    );
  }

  return (
    <Outside>
      <h1>Check your kit</h1>
      <form onSubmit={create}>
        <Field
          label={`Last ${CONFIRM_CHARS} characters of the Secret Key`}
          value={typed}
          onChange={setTyped}
          hint="Type them from the copy you saved."
          error={error}
          className="mono"
          autoCapitalize="characters"
          autoFocus
          required
          disabled={busy}
        />
        <div className="actions">
          <button className="primary" disabled={busy}>
            Create vault
          </button>
          <button type="button" disabled={busy} onClick={(e) => go(e, "kit")}>
            Show the kit again
          </button>
        </div>
        {busy && <Working>Creating the vault. This takes a second or two, and longer on a phone.</Working>}
      </form>
    </Outside>
  );
}
