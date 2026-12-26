import { beforeEach, expect, it, vi } from "vitest";
import { fakeChrome } from "./fakes.ts";
import { CLEAR_CLIPBOARD, clearLater, clearNow } from "../src/clipboard.ts";
import { memory } from "../src/store.ts";

/** The page that Chrome opens for the clipboard. Only one can exist. */
const page = { open: false, works: true, cleared: [] as string[], during: async () => {} };
const alarm = vi.spyOn(fakeChrome.alarms, "create");
Object.assign(fakeChrome, {
  offscreen: {
    Reason: { CLIPBOARD: "CLIPBOARD" },
    createDocument: async () => {
      if (page.open) throw new Error("Only a single offscreen document may be created.");
      page.open = true;
    },
    closeDocument: async () => {
      if (!page.open) throw new Error("No current offscreen document.");
      page.open = false;
    },
  },
});
Object.assign(fakeChrome.runtime, {
  sendMessage: async ({ hash }: { hash: string }) => {
    await page.during();
    if (!page.works) return undefined; // nobody answered
    page.cleared.push(hash);
    return true;
  },
});

beforeEach(async () => {
  Object.assign(page, { open: false, works: true, cleared: [], during: async () => {} });
  await memory.remove(["clipboard"]);
  await clearLater("secret");
  alarm.mockClear();
});

it("clears once, and closes the page", async () => {
  await clearNow();
  await clearNow();
  expect(page).toMatchObject({ open: false, cleared: [expect.any(String)] });
  expect(alarm).not.toHaveBeenCalled();
});

it("uses a page that an interrupted attempt left open", async () => {
  page.open = true;
  await clearNow();
  expect(page).toMatchObject({ open: false, cleared: [expect.any(String)] });
});

it("tries again later when it did not work", async () => {
  page.works = false;
  await clearNow();
  expect(alarm).toHaveBeenCalledWith(CLEAR_CLIPBOARD, { delayInMinutes: 0.5 });
  page.works = true;
  await clearNow();
  expect(page.cleared).toHaveLength(1);
});

it("leaves a secret that was copied during a failed attempt to its own alarm", async () => {
  const { clipboard: first } = await memory.get();
  Object.assign(page, { works: false, during: () => clearLater("another") });
  await clearNow();
  const { clipboard } = await memory.get();
  expect(clipboard).toBeTruthy();
  expect(clipboard).not.toBe(first);
  expect(alarm).toHaveBeenCalledOnce();
});
