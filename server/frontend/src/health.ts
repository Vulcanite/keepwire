import type { SystemStatus } from "@keepwire/shared";
import { dateTime, plural } from "./format.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
export const BACKUP_MAX_AGE = 48 * HOUR;
export const CERT_WARN_DAYS = 21;

/** Why the backup needs attention, or null if it is fine. */
export function backupWarning({ backup: b }: SystemStatus, now = Date.now()): string | null {
  if (!b.configured) return "Backups are not set up. If this server is lost, so is the vault.";
  const failedLast = b.lastError && (!b.lastSuccessAt || (b.lastErrorAt ?? "") > b.lastSuccessAt);
  if (failedLast) return `The last backup failed: ${b.lastError}`;
  if (!b.lastSuccessAt) return "No backup has been made yet.";
  const age = now - Date.parse(b.lastSuccessAt);
  if (age > BACKUP_MAX_AGE) return `The last backup is ${plural(Math.floor(age / DAY), "day")} old.`;
  return null;
}

export function certWarning({ certExpiresAt }: SystemStatus, now = Date.now()): string | null {
  if (!certExpiresAt) return null;
  const left = Date.parse(certExpiresAt) - now;
  if (left <= 0) return `The server certificate expired on ${dateTime(certExpiresAt)}.`;
  const days = Math.floor(left / DAY);
  return days < CERT_WARN_DAYS ? `The server certificate expires in ${plural(days, "day")}. Renew it.` : null;
}
