import { useEffect, useRef, useState } from "react";
import { host } from "./host.ts";

const WARN_MS = 30_000;
const ACTIVITY = ["pointerdown", "keydown", "wheel", "touchmove"] as const;

/**
 * Calls `lock` after the chosen time without activity, or when the session expires.
 * Returns true during the last 30 seconds. It compares clock times rather than trusting one timer,
 * because phones pause timers while the page is in the background.
 */
export function useAutoLock(expiresAt: number, lock: (reason: string) => void): boolean {
  const [closing, setClosing] = useState(false);
  const lockRef = useRef(lock);
  lockRef.current = lock;

  useEffect(() => {
    let lastActive = Date.now();
    host.lock.active();
    const check = () => {
      const now = Date.now();
      const minutes = host.lock.minutes();
      const idleAt = lastActive + minutes * 60_000;
      if (now >= expiresAt) lockRef.current("Your session ended. Unlock to continue.");
      else if (now >= idleAt) lockRef.current(`Locked after ${minutes} min without activity.`);
      else {
        setClosing(Math.min(idleAt, expiresAt) - now <= WARN_MS);
        return true;
      }
      return false;
    };
    const onActivity = () => {
      if (!check()) return;
      lastActive = Date.now();
      host.lock.active();
    };
    const stop = host.lock.onActivity(() => {
      if (check()) lastActive = Date.now();
    });
    const timer = setInterval(check, 1000);
    for (const type of ACTIVITY) window.addEventListener(type, onActivity, { capture: true, passive: true });
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pageshow", check);
    return () => {
      clearInterval(timer);
      stop();
      for (const type of ACTIVITY) window.removeEventListener(type, onActivity, { capture: true });
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", check);
    };
  }, [expiresAt]);

  return closing;
}
