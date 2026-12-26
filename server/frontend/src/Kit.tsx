import type { FormEvent } from "react";
import { KIT_NOTE, KIT_WARNING, RECOVERY_STEPS, downloadText, kitText } from "./kit.ts";
import { host } from "./host.ts";

export const CONFIRM_CHARS = 8;

/** Same leniency as the Secret Key parser: any case, spaces or dashes, and O, I and L read as digits. */
const normalize = (s: string) =>
  s.toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

/** True if someone typed the last characters of the Secret Key, which shows that they have the kit. */
export const hasKit = (typed: string, secretKey: string) => normalize(typed) === normalize(secretKey).slice(-CONFIRM_CHARS);

export function Kit({ secretKey, onSaved }: { secretKey: string; onSaved: (e: FormEvent) => void }) {
  return (
    <>
      <section className="kit" aria-label="Emergency kit">
        <h2>KeepWire emergency kit</h2>
        <dl>
          <dt>Vault address</dt>
          <dd>{host.address}</dd>
          <dt>Secret Key</dt>
          <dd className="mono secret-key">{secretKey}</dd>
          <dt>Master password</dt>
          <dd className="write-in">Write it here by hand</dd>
        </dl>
        <p>
          <strong>{KIT_WARNING}</strong>
        </p>
        <h3>Recovery</h3>
        <ol>
          {RECOVERY_STEPS.map((s) => (
            <li key={s.command}>
              {s.text}
              <code>{s.command}</code>
            </li>
          ))}
        </ol>
        <p>{KIT_NOTE}</p>
      </section>
      <form className="actions screen-only" onSubmit={onSaved}>
        <button className="primary">I have saved it</button>
        <button type="button" onClick={() => window.print()}>
          Print
        </button>
        <button type="button" onClick={() => downloadText("keepwire-emergency-kit.txt", kitText(host.address, secretKey))}>
          Download as text
        </button>
      </form>
    </>
  );
}
