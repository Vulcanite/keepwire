import { defaultGenerator, generatePassword } from "@keepwire/shared";
import { beforeEach, expect, test, vi } from "vitest";
import { copySecret, copyText } from "../src/clipboard.ts";
import { deviceName } from "../src/format.ts";
import { backupWarning, certWarning } from "../src/health.ts";
import { webUrl } from "../src/items.ts";
import { lastSeq, noteSeq } from "../src/storage.ts";
import { passwordHint } from "../src/strength.ts";
import { FakeServer } from "./fakeServer.ts";

test("only web links can be opened", () => {
  expect(webUrl("example.com/a")).toBe("https://example.com/a");
  expect(webUrl("nas.lan:8080")).toBe("https://nas.lan:8080/");
  expect(webUrl("http://router.lan")).toBe("http://router.lan/");
  for (const bad of ["javascript:alert(1)", " javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "android://a@b", ""])
    expect(webUrl(bad), bad).toBeNull();
});

test("a damaged change counter does not switch the rollback check off for good", () => {
  localStorage.setItem("keepwire.lastSeq", "vault|x");
  expect(lastSeq("vault")).toBe(0);
  noteSeq("vault", 7);
  expect(lastSeq("vault")).toBe(7);
  localStorage.clear();
});

test("backup and certificate warnings", () => {
  const { system } = new FakeServer();
  const now = Date.now();
  const at = (hours: number) => new Date(now + hours * 3600_000).toISOString();
  const backup = (part: object) => backupWarning({ ...system, backup: { ...system.backup, ...part } }, now);
  expect(backup({})).toBeNull();
  expect(backup({ configured: false })).toContain("not set up");
  expect(backup({ lastSuccessAt: null })).toContain("No backup");
  expect(backup({ lastSuccessAt: at(-49) })).toBe("The last backup is 2 days old.");
  expect(backup({ lastSuccessAt: at(-2), lastError: "denied", lastErrorAt: at(-1) })).toContain("denied");
  expect(backup({ lastSuccessAt: at(-1), lastError: "denied", lastErrorAt: at(-2) })).toBeNull();
  expect(certWarning({ ...system, certExpiresAt: at(24 * 22) }, now)).toBeNull();
  expect(certWarning({ ...system, certExpiresAt: at(24 * 20 + 1) }, now)).toContain("20 days");
  expect(certWarning({ ...system, certExpiresAt: at(-1) }, now)).toContain("expired");
});

test("strength hint", () => {
  expect(passwordHint("short").ok).toBe(false);
  for (const bad of ["aaaaaaaaaaaaaaaa", "abcdefghijklmnop", "password1234", "P@ssw0rd2026!", "keepwirekeepwire", "Summer2026!!",
    "1qaz2wsx3edc", "asdfghjkl123", "Administrator1!", "new password 123", "abcabcabcabc", "\u{1F600}".repeat(12)])
    expect(passwordHint(bad), bad).toMatchObject({ ok: false, text: expect.stringContaining("Too easy to guess") });
  expect(passwordHint("Tr0ub4dor&3xy")).toMatchObject({ ok: true, text: expect.stringContaining("Long enough") });
  expect(passwordHint("quiet lantern orbit mango")).toMatchObject({ ok: true, text: expect.stringContaining("Good length") });
  for (let i = 0; i < 300; i++) {
    const random = generatePassword({ ...defaultGenerator, length: 16 });
    expect(passwordHint(random).ok, random).toBe(true);
  }
});

test("device names", () => {
  expect(deviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Version/26.0 Safari/604.1")).toBe("Safari on iPhone");
  expect(deviceName("Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0")).toBe("Edge on Windows");
});

const writeText = vi.fn<(text: string) => Promise<void>>();
const notify = vi.fn();
const userActivation = { isActive: true };
beforeEach(() => {
  vi.useFakeTimers();
  writeText.mockReset().mockResolvedValue();
  notify.mockReset();
  vi.stubGlobal("navigator", { clipboard: { writeText }, userActivation });
});

test("clears the clipboard after 30 seconds, on the next click if the page was not in use", async () => {
  await copySecret("hunter2", "Password", notify);
  userActivation.isActive = false;
  await vi.advanceTimersByTimeAsync(29_000);
  userActivation.isActive = true;
  window.dispatchEvent(new Event("click"));
  userActivation.isActive = false;
  await vi.advanceTimersByTimeAsync(5_000);
  window.dispatchEvent(new Event("keydown")); // a key that does not count as use, such as Alt
  expect(writeText).toHaveBeenCalledTimes(1);

  userActivation.isActive = true;
  window.dispatchEvent(new Event("click"));
  await vi.advanceTimersByTimeAsync(0);
  expect(writeText).toHaveBeenLastCalledWith("");
  expect(notify).toHaveBeenLastCalledWith("Clipboard cleared.");
  window.dispatchEvent(new Event("click"));
  expect(writeText).toHaveBeenCalledTimes(2);
});

test("clears at 30 seconds sharp while the page is in use, and says so if the browser refuses", async () => {
  await copySecret("hunter2", "Password", notify);
  writeText.mockRejectedValue(new Error("no"));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(writeText).toHaveBeenLastCalledWith("");
  expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("did not allow"));
});

test("copying something else cancels the clearing", async () => {
  await copySecret("hunter2", "Password", notify);
  await copyText("alice", "Username", notify);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(writeText).toHaveBeenLastCalledWith("alice");
});
