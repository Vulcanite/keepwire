import { applyEdit, emptyDraft, emptyVault, formatSecretKey, generateSecretKey, newKdf, parseTotp, totpCode } from "@keepwire/shared";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { type AddRequest, setAddRequest } from "../src/addRequest.ts";
import { App } from "../src/App.tsx";
import { host } from "../src/host.ts";
import { Vault } from "../src/vault.ts";
import { FakeServer } from "./fakeServer.ts";

const PASSWORD = "correct horse battery";
const ID = "11111111-1111-4111-8111-111111111111";
const LONG = { timeout: 15000 };

const user = userEvent.setup();
const type = async (label: string | RegExp, text: string) => {
  const input = screen.getByLabelText(label);
  await user.clear(input);
  await user.type(input, text);
};
const click = (name: string | RegExp) => user.click(screen.getByRole("button", { name }));
const stored = () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href;

let server: FakeServer;
beforeEach(() => {
  host.secretKey = null;
  server = new FakeServer().install();
});

/** A vault with one login, made by another device. */
async function existingVault() {
  const secretKey = generateSecretKey();
  const other = await Vault.create("good-token", PASSWORD, secretKey);
  await other.save(ID, 0, applyEdit(null, { ...emptyDraft("login"), name: "DBS", username: "alice", password: "hunter2" }));
  localStorage.clear();
  return { other, secretKeyText: await formatSecretKey(secretKey) };
}

async function unlock(secretKeyText: string) {
  render(<App />);
  await screen.findByRole("heading", { name: "Unlock KeepWire" });
  await type("Master password", PASSWORD);
  await type("Secret Key", secretKeyText.toLowerCase());
  await click("Unlock");
  await screen.findByRole("button", { name: /^DBS/ }, LONG);
}

test("setup shows the kit, insists on the Secret Key, and survives a wrong token", async () => {
  render(<App />);
  await screen.findByRole("heading", { name: "Set up your vault" });
  await type("Setup token", "bad-token");
  await type("Master password", "short");
  await type("Master password again", "short");
  expect(screen.getByRole("button", { name: "Continue" })).toHaveProperty("disabled", true);
  await type("Master password", PASSWORD);
  await type("Master password again", `${PASSWORD}x`);
  expect(screen.getByText("The two passwords differ.")).toBeTruthy();
  await type("Master password again", PASSWORD);
  await click("Continue");

  const kit = screen.getByRole("region", { name: "Emergency kit" });
  const key = within(kit).getByText(/^KW1-/).textContent!;
  expect(kit.textContent).toContain("your data is gone");
  expect(kit.textContent).toContain("keepwire restore");
  await click("I have saved it");
  expect(screen.queryByText(key)).toBeNull();

  await type(/^Last 8 characters/, "AAAAAAAA");
  await click("Create vault");
  expect(screen.getByText(/does not match/)).toBeTruthy();
  expect(server.requests).not.toContain("POST /setup");

  await type(/^Last 8 characters/, key.slice(-9).toLowerCase());
  await click("Create vault");
  await screen.findByText(/did not accept the setup token/, {}, LONG);
  await type("Setup token", "good-token");
  await click("Continue");
  expect(screen.getByText(key)).toBeTruthy();
  await click("I have saved it");
  await click("Create vault");
  await screen.findByText(/^No items yet/, {}, LONG);
  expect(stored()).not.toContain(key);
});

test("unlock refuses a wrong password and stores nothing secret by default", async () => {
  const { secretKeyText } = await existingVault();
  render(<App />);
  await screen.findByRole("heading", { name: "Unlock KeepWire" });
  await type("Secret Key", "KW1-1234");
  await type("Master password", "wrong password");
  await click("Unlock");
  await screen.findByText(/incomplete/);
  await type("Secret Key", secretKeyText);
  await click("Unlock");
  await screen.findByText("Wrong master password or Secret Key.", {}, LONG);
  await type("Master password", PASSWORD);
  await click("Unlock");
  await user.click(await screen.findByRole("button", { name: /^DBS/ }, LONG));
  expect(screen.getAllByText("alice").length).toBeGreaterThan(0);
  expect(document.body.textContent).not.toContain("hunter2");
  for (const secret of [secretKeyText, PASSWORD, "hunter2", "token", "DBS"]) expect(stored()).not.toContain(secret);
});

test("the Secret Key is remembered only on request and can be forgotten", async () => {
  const { secretKeyText } = await existingVault();
  render(<App />);
  await screen.findByRole("heading", { name: "Unlock KeepWire" });
  await type("Master password", PASSWORD);
  await type("Secret Key", secretKeyText);
  await user.click(screen.getByLabelText(/^Remember the Secret Key/));
  await click("Unlock");
  await screen.findByRole("button", { name: /^DBS/ }, LONG);
  expect(stored()).toContain(secretKeyText);
  await click("Lock");
  await screen.findByText("The Secret Key is remembered on this browser.");
  expect(document.body.textContent).not.toContain("DBS");
  await click("Forget it");
  expect(stored()).not.toContain(secretKeyText);
  expect(screen.getByLabelText("Secret Key")).toBeTruthy();
});

test("a conflict keeps the typed text and lets the user choose", async () => {
  const { other, secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  await user.click(screen.getByRole("button", { name: /^DBS/ }));
  await click("Edit");
  await type("Password", "mine");
  const current = other.state.items[0]!.item;
  await other.save(ID, 1, applyEdit(current, { ...current, password: "theirs" }));

  await click("Save");
  await screen.findByRole("heading", { name: "Changed on another device" });
  await click("Back to editing");
  expect(screen.getByLabelText("Password")).toHaveProperty("value", "mine");
  await click("Save");
  await screen.findByRole("heading", { name: "Changed on another device" });
  await click("Show secrets");
  expect(screen.getByRole("table").textContent).toMatch(/mine.*theirs/);

  await click("Keep mine");
  await screen.findByText(/^Earlier passwords \(2\)/);
  await other.sync();
  expect(other.state.items[0]!.item).toMatchObject({
    password: "mine",
    passwordHistory: [{ password: "theirs" }, { password: "hunter2" }],
  });
});

test("taking the other version leaves the server alone", async () => {
  const { other, secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  await user.click(screen.getByRole("button", { name: /^DBS/ }));
  await click("Edit");
  await type("Username", "mallory");
  await other.save(ID, 1, { ...other.state.items[0]!.item, username: "bob" });
  await click("Save");
  await user.click(await screen.findByRole("button", { name: "Use the other version" }));
  await screen.findByRole("heading", { name: "DBS" });
  expect(screen.getAllByText("bob").length).toBeGreaterThan(0);
  expect(server.items.get(ID)!.revision).toBe(2);
});

test("deleting asks first, and asks again if another device changed the item", async () => {
  const { other, secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  await user.click(screen.getByRole("button", { name: /^DBS/ }));
  await click("Delete");
  await other.save(ID, 1, { ...other.state.items[0]!.item, username: "bob" });
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete" }));
  await user.click(await screen.findByRole("button", { name: "Delete it anyway" }));
  await screen.findByText(/^No items yet/);
  expect(server.items.get(ID)!.deleted).toBe(true);
});

test("locks after 10 minutes without activity and drops what was on screen", async () => {
  const { secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const later = async (minutes: number, event: string) => {
    vi.setSystemTime(start + minutes * 60_000);
    await act(async () => void (event === "key" ? fireEvent.keyDown(window, { key: "a" }) : fireEvent(document, new Event(event))));
  };
  await later(9, "key");
  await later(18.75, "visibilitychange");
  expect(screen.getByText(/^Locking in a few seconds/)).toBeTruthy();
  expect(screen.getByRole("button", { name: /^DBS/ })).toBeTruthy();
  // Timers may have been paused in the background, so waking up late must lock and not count as activity.
  await later(40, "key");
  await screen.findByText("Locked after 10 min without activity.");
  expect(document.body.textContent).not.toContain("DBS");
  await waitFor(() => expect(server.requests).toContain("POST /logout"));
});

test("locks when the session expires even if the user is active", async () => {
  const { secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  for (let minutes = 0; minutes < 12 * 60; minutes += 9) {
    vi.setSystemTime(start + minutes * 60_000);
    await act(async () => void fireEvent.keyDown(window, { key: "a" }));
  }
  expect(screen.getByRole("button", { name: /^DBS/ })).toBeTruthy();
  vi.setSystemTime(start + 12 * 3600_000);
  await act(async () => void fireEvent.keyDown(window, { key: "a" }));
  await screen.findByText("Your session ended. Unlock to continue.");
});

test("a backup that outlasts the request is shown as running, not as failed", async () => {
  const { secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  await click("Settings");
  server.intercept = (method, path) => {
    if (method !== "POST" || path !== "/backup/run") return undefined;
    server.system = { ...server.system, backup: { ...server.system.backup, running: true } };
    throw new TypeError("timed out");
  };
  await click("Back up now");
  expect(await screen.findByRole("button", { name: "Backing up" })).toHaveProperty("disabled", true);
  expect(screen.queryByRole("alert")).toBeNull();
  server.system = { ...server.system, backup: { ...server.system.backup, running: false } };
  await screen.findByRole("button", { name: "Back up now" }, { timeout: 5000 });
});

test("cards, bank accounts, SSH keys, API keys and codes can be added, filtered and searched", async () => {
  const { other, secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  const rows = () => [...document.querySelectorAll("[data-id] .name")].map((e) => e.textContent);
  const filter = (name: RegExp) => user.click(within(screen.getByRole("navigation", { name: "Items" })).getByRole("button", { name }));

  await click("New");
  await click(/Credit, debit/);
  await type("Name", "Travel card");
  await user.selectOptions(screen.getByLabelText("Card type"), "Debit");
  await type("Card number", "4242424242424241");
  expect(screen.getByText(/typing mistake/)).toBeTruthy();
  await type("Card number", "4242424242424242");
  await type("Security code", "987");
  await click("Save");
  await screen.findByRole("heading", { name: "Travel card" });
  expect(document.body.textContent).toContain("Visa ending 4242");
  expect(document.body.textContent).not.toMatch(/4242 4242|987/);
  await click("Show card number");
  expect(document.body.textContent).toContain("4242 4242 4242 4242");

  // A filter for one type makes the button add that type.
  await filter(/^Bank accounts/);
  expect(screen.getByText("No bank accounts yet.")).toBeTruthy();
  await click("New bank account");
  await type("Name", "Salary");
  await type("Account number", "001234567");
  await user.selectOptions(screen.getByLabelText("Country"), "Singapore");
  expect(screen.getByText("Currency: Singapore Dollar (SGD)")).toBeTruthy();
  await click("Favourite");
  expect(screen.getByRole("button", { name: "Favourite" }).getAttribute("aria-pressed")).toBe("true");
  await click("Save");
  await screen.findByRole("heading", { name: "Salary" });
  expect(rows()).toEqual(["Salary"]);
  expect(document.body.textContent).toContain("Account ending 4567, SGD");
  expect(document.body.textContent).toContain("Singapore Dollar (SGD)");
  await filter(/^Favourites\s?1/);
  expect(rows()).toEqual(["Salary"]);
  await filter(/^SSH keys/);
  await click("New SSH key");
  await type("Name", "Laptop key");
  await user.click(screen.getByLabelText("Private key"));
  await user.paste("line 1\nline 2\n");
  await click("Save");
  await screen.findByRole("heading", { name: "Laptop key" });
  await other.sync();
  expect(other.state.items.find((i) => i.item.type === "sshKey")!.item.fields).toEqual({ privateKey: "line 1\nline 2\n" });
  await filter(/^API keys/);
  expect(screen.getByText("No API keys yet.")).toBeTruthy();
  await click("New API key");
  await type("Name", "Payments");
  await type("Service", "Stripe");
  await type("API key", "sk_live_canary");
  await click("Save");
  await screen.findByRole("heading", { name: "Payments" });
  expect(rows()).toEqual(["Payments"]);
  expect(document.body.textContent).not.toContain("canary");
  await click("Show API key");
  expect(document.body.textContent).toContain("sk_live_canary");

  await filter(/^One-time codes/);
  expect(rows()).toEqual([]);
  expect(screen.queryByRole("heading", { name: "Laptop key" })).toBeNull();
  await filter(/^All items\s?5/);
  expect(rows()).toEqual(["DBS", "Laptop key", "Payments", "Salary", "Travel card"]);
  await type("Search", "visa");
  expect(rows()).toEqual(["Travel card"]);
  await type("Search", "987");
  expect(rows()).toEqual([]);
});

test("a setup key shows a live code, and a wrong one is not saved", async () => {
  const { secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  await user.click(screen.getByRole("button", { name: /^DBS/ }));
  await click("Edit");
  await type("One-time code setup key", "not a key 1");
  await click("Save");
  expect((await screen.findByRole("alert")).textContent).toContain("setup key has only");
  const key = "GEZD GNBV GY3T QOJQ";
  await type("One-time code setup key", key);
  await click("Save");
  await screen.findByRole("button", { name: "Copy one-time code" });
  const now = await totpCode(parseTotp(key));
  const before = await totpCode(parseTotp(key), Date.now() - 30_000);
  expect([now, before]).toContain(document.querySelector(".otp-code")!.textContent!.replace(" ", ""));
  expect(document.body.textContent).not.toContain("GEZD");
});

test("inside the extension, only the master password is asked", async () => {
  const { secretKeyText } = await existingVault();
  host.secretKey = secretKeyText;
  render(<App />);
  await screen.findByText(/^The extension keeps your Secret Key/);
  expect(screen.queryByLabelText("Secret Key")).toBeNull();
  await type("Master password", PASSWORD);
  await click("Unlock");
  await screen.findByRole("button", { name: /^DBS/ }, LONG);
  expect(stored()).not.toContain(secretKeyText);
});

test("a web page cannot hand anything over to the app", async () => {
  const { secretKeyText } = await existingVault();
  render(<App />);
  await screen.findByRole("heading", { name: "Unlock KeepWire" });
  const data = { type: "keepwire:open", secretKey: secretKeyText, add: { url: "https://x.example", password: "p" } };
  await act(async () => void window.dispatchEvent(new MessageEvent("message", { source: window, origin: location.origin, data })));
  expect(screen.getByLabelText<HTMLInputElement>("Secret Key").value).toBe("");
});

test("Add in the popup opens a new item for its site, also after an unlock", async () => {
  const { secretKeyText } = await existingVault();
  const add = (request: AddRequest) => act(async () => setAddRequest(request));
  await add({ url: "https://www.shop.example", password: "" });
  await unlock(secretKeyText);
  await screen.findByRole("heading", { name: "What do you want to add?" }, LONG);
  await click(/^Username, password|^Login\s?Username/);
  const value = (label: string) => screen.getByLabelText<HTMLInputElement>(label).value;
  expect([value("Name"), value("Website"), value("Password")]).toEqual(["shop.example", "https://www.shop.example", ""]);

  // A generated password goes straight to a login, from any page. Leaving it asks first, since it is saved nowhere else.
  await click("Settings");
  await add({ url: "", password: "made-by-generator" });
  expect([value("Name"), value("Website"), value("Password")]).toEqual(["", "", "made-by-generator"]);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await add({ url: "https://other.example", password: "" });
  expect(confirm).toHaveBeenCalledOnce();
  expect(value("Password")).toBe("made-by-generator");
  confirm.mockRestore();
});

test("replacing the Secret Key insists on the new kit first, and tells the extension", async () => {
  const { secretKeyText } = await existingVault();
  const replaced = vi.spyOn(host, "secretKeyReplaced").mockResolvedValue();
  await unlock(secretKeyText);
  await click("Settings");
  await click("Replace the Secret Key");
  const newKey = (await screen.findByText(/^KW1-/)).textContent!;
  expect(newKey).not.toBe(secretKeyText);
  await click("I have saved it");
  await type("Master password", PASSWORD);
  await type(/^Last 8 characters/, secretKeyText.slice(-9));
  await click("Replace the key");
  await screen.findByText(/do not match/);
  expect(server.requests).not.toContain("POST /rekey");

  await type(/^Last 8 characters/, newKey.slice(-9));
  await type("Master password", "not my password");
  await click("Replace the key");
  await screen.findByText("The current master password is wrong.", {}, LONG);
  expect(server.requests).not.toContain("POST /rekey");

  await type("Master password", PASSWORD);
  await click("Replace the key");
  await screen.findByRole("heading", { name: "Your Secret Key was replaced" }, LONG);
  expect(replaced).toHaveBeenCalledExactlyOnceWith(newKey, expect.objectContaining({ kdf: server.vault!.kdf }), expect.objectContaining({ seq: server.seq }));
  await click("Back to settings");
  await click("Lock");
  await type("Master password", PASSWORD);
  await type("Secret Key", newKey);
  await click("Unlock");
  await screen.findByRole("button", { name: /^DBS/ }, LONG);
});

test("a remembered Secret Key is remembered anew after it was replaced", async () => {
  const nothing = [{ vaultId: "", kdf: newKdf(), wrappedVaultKey: { v: 1, nonce: "", ct: "" } }, emptyVault()] as const;
  await host.secretKeyReplaced("KW1-NEW", ...nothing);
  expect(stored()).not.toContain("KW1-NEW");
  localStorage.setItem("keepwire.secretKey", "KW1-OLD");
  await host.secretKeyReplaced("KW1-NEW", ...nothing);
  expect(stored()).toContain("KW1-NEW");
});

test("locks together with the extension, and stays open while the popup is used", async () => {
  const real = host.lock;
  let lockedOutside = () => {};
  let usedOutside = () => {};
  host.lock = {
    ...real,
    minutes: () => 5,
    locked: vi.fn(),
    active: vi.fn(),
    onLock: (listener) => ((lockedOutside = listener), () => {}),
    onActivity: (listener) => ((usedOutside = listener), () => {}),
  };
  try {
    const { secretKeyText } = await existingVault();
    await unlock(secretKeyText);
    await screen.findByRole("button", { name: /^DBS/ }, LONG);
    expect(host.lock.active).toHaveBeenCalled();
    act(() => lockedOutside());
    await screen.findByText("Locked together with the extension.");
    expect(screen.queryByRole("button", { name: /^DBS/ })).toBeNull();
    expect(host.lock.locked, "no echo").not.toHaveBeenCalled();

    await type("Master password", PASSWORD);
    if (screen.queryByLabelText("Secret Key")) await type("Secret Key", secretKeyText);
    await click("Unlock");
    await screen.findByRole("button", { name: /^DBS/ }, LONG);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now");
    const at = async (minutes: number) => {
      clock.mockReturnValue(start + minutes * 60_000);
      await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    };
    await at(4);
    act(() => usedOutside());
    await at(8);
    expect(screen.queryByRole("button", { name: /^DBS/ })).not.toBeNull();
    await at(10);
    clock.mockRestore();
    await screen.findByText("Locked after 5 min without activity.");
    expect(host.lock.locked).toHaveBeenCalledOnce();
  } finally {
    host.lock = real;
  }
});

test("a lock drops the new item that the popup asked for", async () => {
  const real = host.lock;
  let lockedOutside = () => {};
  host.lock = { ...real, onLock: (listener) => ((lockedOutside = listener), () => {}) };
  try {
    const { secretKeyText } = await existingVault();
    setAddRequest({ url: "", password: "generated-one" });
    render(<App />);
    await screen.findByRole("heading", { name: "Unlock KeepWire" });
    act(() => lockedOutside());
    await type("Master password", PASSWORD);
    await type("Secret Key", secretKeyText);
    await click("Unlock");
    await screen.findByRole("button", { name: /^DBS/ }, LONG);
    expect(screen.queryByLabelText("Name")).toBeNull();
  } finally {
    host.lock = real;
    setAddRequest(null);
  }
});

test("a lock while the vault is opening wins", async () => {
  const real = host.lock;
  let lockedOutside = () => {};
  host.lock = { ...real, onLock: (listener) => ((lockedOutside = listener), () => {}) };
  try {
    const { secretKeyText } = await existingVault();
    let arrive = () => {};
    const fetchNow = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const res = await fetchNow(url, init);
      if (String(url).endsWith("/login")) await new Promise<void>((done) => (arrive = done));
      return res;
    });
    render(<App />);
    await screen.findByRole("heading", { name: "Unlock KeepWire" });
    await type("Master password", PASSWORD);
    await type("Secret Key", secretKeyText);
    await click("Unlock");
    await waitFor(() => expect(server.requests).toContain("POST /login"), LONG);
    act(() => lockedOutside());
    arrive();
    await screen.findByText(/was locked while it was opening/, {}, LONG);
    await waitFor(() => expect(server.requests.at(-1)).toBe("POST /logout"), LONG);
    expect(screen.queryByRole("button", { name: /^DBS/ })).toBeNull();

    // The next try is a new decision, and needs the password again.
    spy.mockRestore();
    expect(screen.getByLabelText("Master password")).toHaveProperty("value", "");
    expect(screen.getByLabelText("Secret Key")).toHaveProperty("value", "");
    await click("Unlock");
    expect(server.requests.at(-1)).toBe("POST /logout");
    await type("Master password", PASSWORD);
    await type("Secret Key", secretKeyText);
    // A lock also clears what was typed and not used yet.
    act(() => lockedOutside());
    expect(screen.getByLabelText("Master password")).toHaveProperty("value", "");
    expect(screen.getByText(/was locked while it was opening/), "the notice stays").toBeTruthy();
    await type("Master password", PASSWORD);
    await type("Secret Key", secretKeyText);
    await click("Unlock");
    await screen.findByRole("button", { name: /^DBS/ }, LONG);
  } finally {
    host.lock = real;
  }
});

test("losing the connection during a password change locks the vault and says what to try", async () => {
  const { secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  await click("Settings");
  await type("Current master password", PASSWORD);
  await type("New master password", "another good password");
  await type("New master password again", "another good password");
  server.loseReplyTo = "POST /password";
  await click("Change master password");
  await screen.findByText(/new master password may or may not be in use/, {}, LONG);
  expect(screen.getByRole("heading", { name: "Unlock KeepWire" })).toBeTruthy();
});

test("a typed password does not wait in the form forever", async () => {
  const { secretKeyText } = await existingVault();
  const minutes = vi.spyOn(host.lock, "minutes").mockReturnValue(0.01);
  render(<App />);
  await screen.findByRole("heading", { name: "Unlock KeepWire" });
  await type("Secret Key", secretKeyText);
  await type("Master password", PASSWORD);
  await waitFor(() => expect(screen.getByLabelText("Master password")).toHaveProperty("value", ""), { timeout: 3000 });
  expect(screen.getByLabelText("Secret Key")).toHaveProperty("value", "");
  minutes.mockRestore();
});

test("a sync while the delete box is open does not make the answer count for a newer version", async () => {
  const { other, secretKeyText } = await existingVault();
  await unlock(secretKeyText);
  await user.click(screen.getByRole("button", { name: /^DBS/ }));
  await click("Delete");
  const box = screen.getByRole("dialog");
  const current = other.state.items[0]!.item;
  const elsewhere = async (revision: number, name: string) => {
    await other.save(ID, revision, applyEdit(current, { ...current, name }));
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await screen.findByRole("heading", { name });
  };
  await elsewhere(1, "DBS new");
  await user.click(within(box).getByRole("button", { name: "Delete" }));
  await within(box).findByText(/Another device changed this item/);
  expect(server.items.get(ID)).toMatchObject({ revision: 2, deleted: false });
  // The same once more: the second answer is about revision 2 only.
  await elsewhere(2, "DBS newer");
  const writes = () => server.requests.filter((r) => r.startsWith("PUT")).length;
  const before = writes();
  await user.click(within(box).getByRole("button", { name: "Delete it anyway" }));
  await waitFor(() => expect(writes()).toBe(before + 1));
  await within(box).findByText(/Another device changed this item/);
  expect(server.items.get(ID)).toMatchObject({ revision: 3, deleted: false });
  await waitFor(() => expect(within(box).getByRole("button", { name: "Delete it anyway" })).toHaveProperty("disabled", false));
  await user.click(within(box).getByRole("button", { name: "Delete it anyway" }));
  await waitFor(() => expect(server.items.get(ID)).toMatchObject({ revision: 4, deleted: true }));
});
