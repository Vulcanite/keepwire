import { Api } from "@keepwire/shared";
import { disk, memory } from "./store.ts";

export const DEFAULT_LOCK_MINUTES = 15;
export const TICK = "tick";

/** A clock that went backwards also counts as idle, so changing it cannot keep the vault open. */
export function isIdle(lastActive: number, minutes: number, now: number): boolean {
  const idle = now - lastActive;
  return idle >= minutes * 60_000 || idle < -60_000;
}

/** Goes up with every lock. Unlocking takes a while, and must not open the vault if this changed meanwhile. */
let locks = 0;
export const lockCount = (): number => locks;
export function checkNotLockedSince(count: number): void {
  if (count !== locks) throw new Error("KeepWire was locked while it was opening. Unlock it again");
}

export async function lock(): Promise<void> {
  locks++;
  const [{ token }, { config }] = await Promise.all([memory.get(), disk.get()]);
  await memory.remove(["vaultKey", "token", "link", "problem", "newer", "checked", "lastActive", "triedAt", "draft"]);
  await chrome.alarms.clear(TICK);
  if (token && config) {
    const api = new Api(config.url);
    api.token = token;
    void api.logout().catch(() => {});
  }
}

/** For the Lock buttons. An open full vault has its own session and hears of this through lockedAt. by tells it if it was its own. */
export async function lockAll(by = ""): Promise<void> {
  await lock();
  await memory.set({ lockedAt: { at: Date.now(), by } });
}

export async function lockIfIdle(): Promise<void> {
  const [{ vaultKey, lastActive = 0 }, { lockMinutes = DEFAULT_LOCK_MINUTES }] = await Promise.all([
    memory.get(),
    disk.get(),
  ]);
  if (vaultKey && isIdle(lastActive, lockMinutes, Date.now())) await lock();
}

async function restartTimer(): Promise<void> {
  await memory.set({ lastActive: Date.now() });
  await chrome.alarms.create(TICK, { periodInMinutes: 1 });
}

export async function noteActivity(): Promise<void> {
  if ((await memory.get()).vaultKey) await restartTimer();
}

/**
 * token is null when the vault was opened from the copy on this device. Read-only until a sync succeeds.
 * locksBefore is the lockCount from when the user pressed Unlock.
 */
export async function openSession(locksBefore: number, vaultKey: string, token: string | null, problem = ""): Promise<void> {
  checkNotLockedSince(locksBefore); // nothing may come between this and the next line
  await memory.set({ vaultKey, token, link: "offline", problem, newer: [], checked: false });
  await restartTimer();
}
