import { ApiError, type SessionInfo, type SystemStatus } from "@keepwire/shared";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { bytes, dateTime, errorText } from "./format.ts";
import { backupWarning, certWarning } from "./health.ts";
import { AUTO_LOCK_CHOICES, forgetSecretKey, rememberedSecretKey } from "./storage.ts";
import { host } from "./host.ts";
import { makeKey, type NewKey, ReplaceKey } from "./ReplaceKey.tsx";
import { passwordHint } from "./strength.ts";
import { Banner, PasswordField, Working, useNotify } from "./ui.tsx";
import type { Vault } from "./vault.ts";

interface Props {
  vault: Vault;
  system: SystemStatus | null;
  onSystem: (s: SystemStatus) => void;
  minutes: number;
  onMinutes: (n: number) => void;
}

export function Settings({ vault, system, onSystem, minutes, onMinutes }: Props) {
  // A new master password signs other devices out, so the list has to load again.
  const [changes, setChanges] = useState(0);
  const [newKey, setNewKey] = useState<NewKey | null>(null);
  if (newKey) return <ReplaceKey vault={vault} newKey={newKey} onClose={() => setNewKey(null)} />;
  return (
    <main className="page">
      <h1>Settings</h1>
      <ServerHealth vault={vault} system={system} onSystem={onSystem} />
      <section>
        <h2>Locking</h2>
        <div className="field">
          <label htmlFor="auto-lock">Lock after no activity for</label>
          <select id="auto-lock" value={minutes} onChange={(e) => onMinutes(Number(e.target.value))}>
            {[...new Set([...AUTO_LOCK_CHOICES, minutes])].sort((a, b) => a - b).map((n) => (
              <option key={n} value={n}>
                {n === 1 ? "1 minute" : `${n} minutes`}
              </option>
            ))}
          </select>
        </div>
        <p className="hint">
          {host.secretKey && "This is the same setting as in the extension, and the two lock together. "}
          Reloading or closing the page also locks it. A copied password stays in the clipboard until you use this page
          again after 30 seconds. Clipboard history on your computer or phone may keep a copy for longer.
        </p>
        <RememberedKey />
      </section>
      <ChangePassword vault={vault} onChanged={() => setChanges(changes + 1)} />
      <section>
        <h2>Secret Key</h2>
        <p>
          Replace it if someone else may have seen it, for example because a computer with it was stolen. You get a new
          emergency kit, and every item is encrypted again with new keys.
        </p>
        <button onClick={() => void makeKey().then(setNewKey)}>Replace the Secret Key</button>
      </section>
      <Sessions key={changes} vault={vault} />
      {system && <p className="hint">KeepWire {system.version}</p>}
    </main>
  );
}

function RememberedKey() {
  const [remembered, setRemembered] = useState(() => rememberedSecretKey() !== null);
  if (!remembered) return null;
  return (
    <div className="split">
      <span>The Secret Key is remembered on this browser.</span>
      <button
        onClick={() => {
          forgetSecretKey();
          setRemembered(false);
        }}
      >
        Forget it
      </button>
    </div>
  );
}

function ServerHealth({ vault, system, onSystem }: Pick<Props, "vault" | "system" | "onSystem">) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(
    () => vault.request((api) => api.system()).then(onSystem, (e) => setError(errorText(e))),
    [vault, onSystem],
  );
  useEffect(() => void load(), [load]);

  // A backup can outlast the client's time limit, so watch until the server says it has ended.
  const running = system?.backup.running ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [running, load]);

  async function backUp() {
    setBusy(true);
    setError("");
    try {
      onSystem(await vault.request((api) => api.runBackup()));
    } catch (e) {
      const mayStillRun = e instanceof ApiError && (e.code === "network" || e.code === "backup_running");
      if (!mayStillRun) setError(errorText(e));
      await load();
    }
    setBusy(false);
  }

  const row = (label: string, value: ReactNode) => (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );

  if (!system) return error ? <Banner kind="error">{error}</Banner> : <p>Loading server status.</p>;
  const { backup, certExpiresAt } = system;
  const backupProblem = backupWarning(system);
  const certProblem = certWarning(system);
  return (
    <>
      <section>
        <h2>Backups</h2>
        {backupProblem && <Banner>{backupProblem}</Banner>}
        <dl className="facts">
          {row("Last backup", backup.lastSuccessAt ? dateTime(backup.lastSuccessAt) : "Never")}
          {backup.lastSizeBytes !== null && row("Size", bytes(backup.lastSizeBytes))}
          {backup.nextRunAt && row("Next backup", dateTime(backup.nextRunAt))}
        </dl>
        {error && <Banner kind="error">{error}</Banner>}
        {backup.configured && (
          <button onClick={backUp} disabled={busy || running}>
            {busy || running ? "Backing up" : "Back up now"}
          </button>
        )}
      </section>
      <section>
        <h2>Certificate</h2>
        {certProblem && <Banner>{certProblem}</Banner>}
        <p>{certExpiresAt ? `Valid until ${dateTime(certExpiresAt)}.` : "The server is running without a certificate."}</p>
      </section>
    </>
  );
}

function ChangePassword({ vault, onChanged }: { vault: Vault; onChanged: () => void }) {
  const notify = useNotify();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hint = passwordHint(next);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await vault.changePassword(current, next);
      setCurrent("");
      setNext("");
      setRepeat("");
      notify("Master password changed. Other devices were signed out.");
      onChanged();
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  }

  return (
    <section>
      <h2>Master password</h2>
      <form onSubmit={submit}>
        <PasswordField
          label="Current master password"
          value={current}
          onChange={setCurrent}
          autoComplete="current-password"
          required
          disabled={busy}
        />
        <PasswordField
          label="New master password"
          value={next}
          onChange={setNext}
          autoComplete="new-password"
          hint={hint.text}
          required
          disabled={busy}
        />
        <PasswordField
          label="New master password again"
          value={repeat}
          onChange={setRepeat}
          autoComplete="new-password"
          error={repeat && repeat !== next ? "The two passwords differ." : null}
          required
          disabled={busy}
        />
        {error && <Banner kind="error">{error}</Banner>}
        <button disabled={busy || !current || !hint.ok || repeat !== next}>Change master password</button>
        {busy && <Working>Changing the master password. This takes a few seconds.</Working>}
      </form>
      <p className="hint">
        The Secret Key stays the same. Other devices are signed out. Old backups still open with the old password.
      </p>
    </section>
  );
}

function Sessions({ vault }: { vault: Vault }) {
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(
    () => vault.request((api) => api.sessions()).then((r) => setSessions(r.sessions), (e) => setError(errorText(e))),
    [vault],
  );
  useEffect(() => void load(), [load]);

  async function revoke(id: string) {
    setError("");
    await vault.request((api) => api.revokeSession(id)).catch((e) => setError(errorText(e)));
    await load();
  }

  return (
    <section>
      <h2>Signed-in devices</h2>
      {error && <Banner kind="error">{error}</Banner>}
      <ul className="sessions">
        {sessions?.map((s) => (
          <li key={s.id}>
            <div>
              <strong>{s.deviceName}</strong>
              {s.current && " (this page)"}
              <p className="hint">
                Signed in {dateTime(s.createdAt)}. Last used {dateTime(s.lastSeenAt)}.
              </p>
            </div>
            {!s.current && (
              <button onClick={() => revoke(s.id)} aria-label={`Sign out ${s.deviceName}`}>
                Sign out
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
