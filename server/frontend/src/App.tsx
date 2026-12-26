import { Api } from "@keepwire/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { setAddRequest } from "./addRequest.ts";
import { errorText } from "./format.ts";
import { host } from "./host.ts";
import { Outside } from "./Outside.tsx";
import { Shell } from "./Shell.tsx";
import { Setup } from "./Setup.tsx";
import { Unlock } from "./Unlock.tsx";
import { NotifyContext } from "./ui.tsx";
import type { Vault } from "./vault.ts";

type Phase =
  | { name: "loading" }
  | { name: "error"; text: string }
  | { name: "setup" }
  /** Every lock counts up round, which gives an empty form: a typed password must not outlive a lock. */
  | { name: "locked"; notice: string; round: number }
  | { name: "open"; vault: Vault };

/**
 * Call it before the work of unlocking begins, and the function it returns with the result, or null if it failed.
 * That returns false if a lock came first. The vault is closed again then.
 */
export type StartOpening = () => (vault: Vault | null) => boolean;

const LOCKED_WHILE_OPENING = "The vault was locked while it was opening. Unlock it again.";

export function App() {
  const [phase, setPhase] = useState<Phase>({ name: "loading" });
  const [toast, setToast] = useState("");
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const notify = useCallback((text: string) => {
    clearTimeout(toastTimer.current);
    setToast(text);
    toastTimer.current = setTimeout(() => setToast(""), 6000);
  }, []);

  /** Goes up with every lock, so an unlock that was still running then does not open the vault after it. */
  const locks = useRef(0);
  const opening = useRef(false);

  const start = useCallback(async (notice = "") => {
    setPhase({ name: "loading" });
    try {
      const { initialized } = await new Api(host.api).status();
      setPhase(initialized ? { name: "locked", notice, round: locks.current } : { name: "setup" });
    } catch (e) {
      setPhase({ name: "error", text: errorText(e) });
    }
  }, []);
  useEffect(() => void start(), [start]);

  const vault = useRef<Vault>(null);
  vault.current = phase.name === "open" ? phase.vault : null;
  const lock = useCallback((notice: string) => {
    const round = ++locks.current;
    vault.current?.close();
    vault.current = null;
    setAddRequest(null); // it can hold a generated password
    setPhase({ name: "locked", notice, round });
  }, []);
  /** The popup was locked. What is already locked keeps its notice, unless it was just opening. */
  const lockToo = useCallback(() => {
    if (vault.current) return lock("Locked together with the extension.");
    const round = ++locks.current;
    setAddRequest(null);
    setPhase((p) => (p.name === "locked" ? { ...p, notice: opening.current ? LOCKED_WHILE_OPENING : p.notice, round } : p));
    opening.current = false;
  }, [lock]);
  useEffect(() => host.lock.onLock(lockToo), [lockToo]);

  const startOpening: StartOpening = () => {
    const before = locks.current;
    opening.current = true;
    return (vault) => {
      if (locks.current === before) {
        opening.current = false;
        if (vault) setPhase({ name: "open", vault });
        return true;
      }
      vault?.close();
      // Setting up a vault worked, so that form has nothing left to do either.
      if (vault) setPhase((p) => (p.name === "setup" ? { name: "locked", notice: LOCKED_WHILE_OPENING, round: locks.current } : p));
      return false;
    };
  };

  return (
    <NotifyContext value={notify}>
      {phase.name === "loading" && <Outside />}
      {phase.name === "error" && (
        <Outside>
          <h1>KeepWire</h1>
          <p role="alert">{phase.text}</p>
          <button className="primary" onClick={() => start()}>
            Try again
          </button>
        </Outside>
      )}
      {phase.name === "setup" && <Setup startOpening={startOpening} onExists={start} />}
      {phase.name === "locked" && <Unlock key={phase.round} notice={phase.notice} startOpening={startOpening} />}
      {phase.name === "open" && (
        <Shell
          vault={phase.vault}
          onLock={(notice) => {
            lock(notice);
            host.lock.locked();
          }}
        />
      )}
      <div className="toast" role="status">
        {toast}
      </div>
    </NotifyContext>
  );
}
