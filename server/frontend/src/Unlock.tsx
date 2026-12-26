import { ApiError, parseSecretKey } from "@keepwire/shared";
import { type FormEvent, useEffect, useState } from "react";
import type { StartOpening } from "./App.tsx";
import { errorText } from "./format.ts";
import { host } from "./host.ts";
import { Outside } from "./Outside.tsx";
import { forgetSecretKey, rememberSecretKey, rememberedSecretKey } from "./storage.ts";
import { Banner, Checkbox, Field, PasswordField, Working } from "./ui.tsx";
import { Vault } from "./vault.ts";

export function Unlock(props: { notice: string; startOpening: StartOpening }) {
  const [remembered, setRemembered] = useState(rememberedSecretKey);
  const [password, setPassword] = useState("");
  const [secretKey, setSecretKey] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const known = host.secretKey ?? remembered;

  // Typed but not used, for example because the server was away. It must not wait here for someone else.
  useEffect(() => {
    if (!password && !secretKey) return;
    const timer = setTimeout(() => {
      setPassword("");
      setSecretKey("");
    }, host.lock.minutes() * 60_000);
    return () => clearTimeout(timer);
  }, [password, secretKey]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    const open = props.startOpening();
    try {
      const text = known ?? secretKey;
      const vault = await Vault.unlock(password, await parseSecretKey(text));
      if (open(vault) && remember) rememberSecretKey(text.trim().toUpperCase());
    } catch (e) {
      open(null);
      const wrong = e instanceof ApiError && e.code === "bad_credentials";
      setError(
        !wrong
          ? errorText(e)
          : host.secretKey
            ? "Wrong master password. If the Secret Key was replaced elsewhere, remove this device in the extension's settings and connect again."
            : known
              ? "Wrong master password."
              : "Wrong master password or Secret Key.",
      );
      setBusy(false);
    }
  }

  return (
    <Outside>
      <h1>Unlock KeepWire</h1>
      {props.notice && <p className="muted">{props.notice}</p>}
      <form onSubmit={submit}>
        <PasswordField
          label="Master password"
          value={password}
          onChange={setPassword}
          autoComplete="current-password"
          required
          autoFocus
          disabled={busy}
        />
        {host.secretKey ? (
          <p className="hint">The extension keeps your Secret Key, so you do not have to type it.</p>
        ) : remembered ? (
          <div className="split">
            <p className="hint">The Secret Key is remembered on this browser.</p>
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() => {
                forgetSecretKey();
                setRemembered(null);
              }}
            >
              Forget it
            </button>
          </div>
        ) : (
          <>
            <Field
              label="Secret Key"
              value={secretKey}
              onChange={setSecretKey}
              hint="From your emergency kit. It starts with KW1. With the KeepWire extension, open the full vault from there instead."
              className="mono"
              autoCapitalize="characters"
              required
              disabled={busy}
            />
            <Checkbox
              label="Remember the Secret Key on this browser. Only do this on your own device."
              checked={remember}
              onChange={setRemember}
            />
          </>
        )}
        {error && <Banner kind="error">{error}</Banner>}
        <button className="primary wide" disabled={busy}>
          Unlock
        </button>
        {busy && <Working>Unlocking. This takes a second or two, and longer on a phone.</Working>}
      </form>
    </Outside>
  );
}
