// The only things this page keeps in the browser. None of them is a password, token or vault key.

const SECRET_KEY = "keepwire.secretKey";
const AUTO_LOCK = "keepwire.autoLockMinutes";
const LAST_SEQ = "keepwire.lastSeq";

/** Present only if the user ticked "Remember the Secret Key on this browser". */
export const rememberedSecretKey = () => localStorage.getItem(SECRET_KEY);
export const rememberSecretKey = (text: string) => localStorage.setItem(SECRET_KEY, text);
export const forgetSecretKey = () => localStorage.removeItem(SECRET_KEY);

export const AUTO_LOCK_CHOICES = [1, 5, 10, 15, 30, 60];
export function autoLockMinutes(): number {
  const n = Number(localStorage.getItem(AUTO_LOCK));
  return AUTO_LOCK_CHOICES.includes(n) ? n : 10;
}
export const setAutoLockMinutes = (n: number) => localStorage.setItem(AUTO_LOCK, String(n));

/** The newest change counter this browser has seen, so a rollback between visits is noticed too. */
export function lastSeq(vaultId: string): number {
  const [id, seq] = (localStorage.getItem(LAST_SEQ) ?? "").split("|");
  return id === vaultId ? Number(seq) || 0 : 0;
}
/** Only ever moves forward: a slow answer in one tab must not undo what another tab has seen. */
export function noteSeq(vaultId: string, seq: number) {
  if (seq > lastSeq(vaultId)) localStorage.setItem(LAST_SEQ, `${vaultId}|${seq}`);
}
/** For when the user accepts older data. */
export const forgetSeq = () => localStorage.removeItem(LAST_SEQ);
