import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  Api,
  applyEdit,
  deriveUnlockKeys,
  emptyDraft,
  formatSecretKey,
  generateSecretKey,
  newKdf,
  newVaultKey,
  parseSecretKey,
  parseTotp,
  toBase64,
  totpCode,
  VaultCrypto,
  type ItemDraft,
  wrapVaultKey,
} from "@keepwire/shared";
import { chromium, type Page } from "playwright";
import encodeQR from "qr";

// Drives the real extension in Chromium against the real Go server. Run: npm run e2e -w client
// Set KEEPWIRE_SHOTS to a folder to keep screenshots, and KEEPWIRE_PORT to run two browsers at once.
const PORT = Number(process.env["KEEPWIRE_PORT"] ?? 18300);
const VAULT = `http://localhost:${PORT}`;
const SITE_PORT = PORT + 1;
const DEBUG_PORT = PORT + 2;
const PASSWORD = "correct horse battery staple";
const client = new URL("../", import.meta.url).pathname;
const shots = process.env["KEEPWIRE_SHOTS"];
const work = await mkdtemp(join(tmpdir(), "keepwire-e2e-"));
const extension = join(work, "extension");

const step = async (name: string, job: () => Promise<void>) => {
  await job();
  console.log(`ok  ${name}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, check: () => Promise<T> | T, ms = 15_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await wait(100);
  }
}

// The vault

execFileSync("npm", ["run", "build", "--", `--test-host=${VAULT}/*`], {
  cwd: client,
  stdio: "ignore",
});
// A copy, so that a second run can build its own.
cpSync(`${client}dist/test`, extension, { recursive: true });
execFileSync("go", ["build", "-o", join(work, "keepwire"), "."], { cwd: `${client}../server/backend`, stdio: "inherit" });
const env = { ...process.env, KEEPWIRE_LISTEN: `127.0.0.1:${PORT}`, KEEPWIRE_HOSTS: "localhost", KEEPWIRE_DB: join(work, "vault.db") };
const startServer = () => spawn(join(work, "keepwire"), ["serve"], { env, stdio: "ignore" });
let server = startServer();
process.on("exit", () => server.kill());
const stopServer = () => new Promise((r) => (server.once("exit", r), server.kill()));

const api = new Api(VAULT);
await until("server start", () => api.status());
const secretKey = generateSecretKey();
const vaultId = crypto.randomUUID();
const vaultKey = newVaultKey();
async function newLock(password: string) {
  const kdf = newKdf();
  const { authKey, wrapKey } = await deriveUnlockKeys(password, secretKey, kdf);
  return { kdf, authKey: toBase64(authKey), wrappedVaultKey: await wrapVaultKey(vaultKey, wrapKey, vaultId, kdf) };
}
const setupToken = execFileSync(join(work, "keepwire"), ["setup-token"], { env }).toString().trim();
const firstLock = await newLock(PASSWORD);
api.token = (await api.setup({ setupToken, vaultId, deviceName: "e2e", ...firstLock })).token;
const vaultCrypto = await VaultCrypto.create(vaultKey, vaultId);

/** A write from "another device". */
async function writeElsewhere(id: string, baseRevision: number, part: Partial<ItemDraft>) {
  const item = applyEdit(null, { ...emptyDraft("login"), ...part });
  await api.putItem(id, baseRevision, await vaultCrypto.encrypt(id, baseRevision + 1, item));
}
const TOTP = "GEZDGNBVGY3TQOJQ";
const mailId = crypto.randomUUID();
await writeElsewhere(mailId, 0, { name: "Mail", username: "sam@example.org", password: "mail-pass", urls: ["https://mail.example.org"] });
await writeElsewhere(crypto.randomUUID(), 0, {
  name: "Example accounts", username: "admin", password: "accounts-pass", urls: [`http://accounts.example.com:${SITE_PORT}`],
});
await writeElsewhere(crypto.randomUUID(), 0, {
  name: "Codes", username: "sam", password: "codes-pass", totp: TOTP, urls: [`http://codes.example.edu:${SITE_PORT}`],
});
await writeElsewhere(crypto.randomUUID(), 0, {
  type: "apiKey", name: "Payments live", fields: { service: "Stripe", account: "Shop", keyId: "key-id-7", key: "sk_live_canary", expires: "2027-03-31" },
});
await writeElsewhere(crypto.randomUUID(), 0, {
  type: "card", name: "Travel card", fields: { kind: "Credit", number: "4242 4242 4242 4242", holder: "SAM TAN", expiry: "08/29", cvv: "987" },
});
await writeElsewhere(crypto.randomUUID(), 0, { type: "note", name: "Wi-Fi at home", notes: "On the router" });

// A site to log in to

const site = createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  const step1 = `<input name="identifier" id="u" autocomplete="username">`;
  const login = `<input type="password" name="trap" id="trap" style="opacity:0"><input name="email" id="u"><input type="password" id="p">`;
  const code = `<input id="c" autocomplete="one-time-code">`;
  res.end(`<title>Site</title><form onsubmit="window.submitted=true;return false">${req.url === "/step1" ? step1 : req.url === "/code" ? code : login}<button>Go</button></form>`);
}).listen(SITE_PORT, "127.0.0.1");

// The browser

const profile = join(work, "profile");
const context = await chromium.launchPersistentContext(profile, {
  // KEEPWIRE_BROWSER=/path/to/msedge runs the suite in another Chromium-based browser.
  ...(process.env.KEEPWIRE_BROWSER ? { executablePath: process.env.KEEPWIRE_BROWSER } : { channel: "chromium" }),
  headless: true,
  colorScheme: "light",
  args: [
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
    `--remote-debugging-port=${DEBUG_PORT}`,
    "--enable-unsafe-extension-debugging",
    "--host-resolver-rules=MAP *.example.com 127.0.0.1, MAP *.example.net 127.0.0.1, MAP *.example.edu 127.0.0.1",
  ],
});
const errors: string[] = [];
let popupPage: Page | undefined;
const shot = async (page: Page, name: string) => {
  if (!shots) return;
  await wait(200);
  await page.screenshot({ path: join(shots, `${name}.png`), animations: "disabled" });
};
try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const id = new URL(worker.url()).host;
  // It opens by itself on install, in the first empty tab.
  const helper = await until("setup page", () => context.pages().find((p) => p.url().endsWith("/options.html")));
  const tab = await context.newPage();

  const browserSession = await context.browser()!.newBrowserCDPSession();

  const popupIsOpen = () => helper.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ["POPUP" as chrome.runtime.ContextType] })).length > 0);
  const closePopup = async () => {
    await popupPage?.evaluate(() => window.close()).catch(() => {});
    await until("popup to close", async () => !(await popupIsOpen()));
  };
  const openPopup = async (): Promise<Page> => {
    if (await popupIsOpen()) await closePopup();
    await tab.bringToFront();
    // The same as clicking the toolbar button, so it also grants activeTab.
    const { targetInfos } = await browserSession.send("Target.getTargets", { filter: [{ type: "tab" }] });
    const target = targetInfos.find((t) => t.url === tab.url());
    assert(target, "tab target");
    await browserSession.send("Extensions.triggerAction", { id, targetId: target.targetId });
    await until("popup to open", popupIsOpen);
    // Playwright only finds the toolbar popup when a debugging connection is made while it is open.
    const cdp = await until("debugging connection", () => chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`));
    const popup = await until("popup page", () => cdp.contexts()[0]!.pages().find((p) => p.url().endsWith("/popup.html")));
    popup.on("pageerror", (e) => errors.push(e.message));
    popup.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    return (popupPage = popup);
  };
  const unlock = async (popup: Page, password = PASSWORD) => {
    await popup.getByLabel("Master password").fill(password);
    await popup.keyboard.press("Enter");
  };
  const fields = () => tab.evaluate(() => [...document.querySelectorAll("input")].map((i) => i.value));

  await step("setup: rejects a wrong password and keeps nothing, then connects", async () => {
    await helper.getByLabel("Vault address").fill(VAULT);
    await helper.getByLabel("Secret Key").fill(await formatSecretKey(secretKey));
    await helper.getByLabel("Master password").fill("wrong password");
    await helper.getByRole("button", { name: "Connect" }).click();
    await helper.getByText("Wrong master password or Secret Key").waitFor();
    await shot(helper, "setup");
    assert.deepEqual(await helper.evaluate(() => chrome.storage.local.get()), {});
    await helper.getByLabel("Master password").fill(PASSWORD);
    await helper.getByRole("button", { name: "Connect" }).click();
    await helper.getByText("Connected and unlocked").waitFor({ timeout: 30_000 });
    await shot(helper, "settings");
  });

  await step("lock, then unlock from the popup by keyboard", async () => {
    let popup = await openPopup();
    await popup.getByRole("button", { name: "Lock" }).click();
    await popup.getByLabel("Master password").waitFor();
    await shot(popup, "locked");
    await closePopup();
    popup = await openPopup();
    await unlock(popup);
    await popup.getByText("Mail", { exact: true }).waitFor({ timeout: 30_000 });
    assert.equal(await popup.evaluate(() => innerWidth), 384);
  });

  let web: Page;
  await step("Add opens the full vault from the extension itself, and only the master password is asked", async () => {
    await tab.goto(`http://shop.example.com:${SITE_PORT}/`);
    let popup = await openPopup();
    await popup.getByText("Same site, different address").waitFor();
    await popup.getByText(`Saved for accounts.example.com:${SITE_PORT}`).waitFor();
    await popup.getByRole("button", { name: "Generator" }).click();
    await until("generated password", async () => (await popup.locator("output").textContent())?.length === 20);
    await shot(popup, "generator");
    const first = await popup.locator("output").textContent();
    await popup.getByRole("button", { name: "Make another" }).click();
    await until("another password", async () => (await popup.locator("output").textContent()) !== first);
    await popup.getByLabel("Length").fill("64");
    await popup.emulateMedia({ colorScheme: "dark" });
    await shot(popup, "generator-dark");
    await popup.emulateMedia({ colorScheme: "light" });
    for (const kind of ["Small letters", "Capital letters", "Symbols"]) await popup.getByLabel(kind).uncheck();
    assert(await popup.getByLabel("Digits").isDisabled());
    await popup.getByLabel("Length").fill("30");
    const password = await popup.locator("output").textContent();
    assert.match(password ?? "", /^[2-9]{30}$/);
    await shot(popup, "generator-changed");
    const opened = context.waitForEvent("page");
    await popup.getByRole("button", { name: "Save as new login" }).click();
    web = await opened;
    web.on("pageerror", (e) => errors.push(e.message));
    web.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    await web.getByText(/^The extension keeps your Secret Key/).waitFor();
    assert.equal(web.url(), `chrome-extension://${id}/vault.html`);
    assert.equal(await web.getByLabel("Secret Key", { exact: true }).count(), 0);
    await shot(web, "web-unlock");
    await web.getByLabel("Master password", { exact: true }).fill(PASSWORD);
    await web.getByRole("button", { name: "Unlock" }).click();
    await web.getByRole("heading", { name: "New login" }).waitFor({ timeout: 30_000 });
    assert.equal(await web.getByLabel("Name", { exact: true }).inputValue(), "shop.example.com");
    assert.equal(await web.getByLabel("Website").inputValue(), `http://shop.example.com:${SITE_PORT}`);
    assert.equal(await web.getByLabel("Password", { exact: true }).inputValue(), password);
    await web.getByLabel("Username").fill("sam");
    await web.getByRole("button", { name: "Generate", exact: true }).click();
    await shot(web, "web-generator");
    const made = await until("a password in the form", () => web.locator("output").textContent());
    await web.getByRole("button", { name: "Use this password" }).click();
    assert.equal(await web.getByLabel("Password", { exact: true }).inputValue(), made);
    await web.getByRole("button", { name: "Favourite", exact: true }).click();
    await shot(web, "web-add");
    await web.getByRole("button", { name: "Save" }).click();
    await web.getByRole("button", { name: "Copy password" }).waitFor();
    popup = await openPopup();
    await popup.getByRole("button", { name: /^shop\.example\.com sam Fill/ }).waitFor();
    await shot(popup, "list");
    await popup.emulateMedia({ colorScheme: "dark" });
    await shot(popup, "list-dark");
  });

  await step("Add uses the open full vault, and Sync now brings the new item here", async () => {
    const pages = context.pages().length;
    let popup = await openPopup();
    await popup.getByRole("button", { name: "Add", exact: true }).click();
    await web.getByRole("heading", { name: "What do you want to add?" }).waitFor();
    assert.equal(context.pages().length, pages);
    await web.getByRole("button", { name: /Account number, branch/ }).click();
    await web.getByLabel("Name", { exact: true }).fill("Salary");
    await web.getByLabel("Bank", { exact: true }).fill("Harbour Bank");
    await web.getByLabel("Country").selectOption("Singapore");
    await web.getByText("Currency: Singapore Dollar (SGD)").waitFor();
    await web.getByLabel("Account number", { exact: true }).fill("0012345678");
    await shot(web, "web-add-bank");
    popup = await openPopup();
    await popup.getByText(/^Synced/).waitFor();
    await web.getByRole("button", { name: "Save" }).click();
    await web.getByRole("button", { name: "Copy currency" }).waitFor();
    await popup.getByRole("button", { name: "Sync now" }).click();
    await popup.getByRole("button", { name: /^Salary Harbour Bank ending 5678, SGD/ }).waitFor();
    await popup.getByLabel("Show").selectOption("Bank accounts");
    assert.equal(await popup.locator(".row").count(), 1);
    await shot(popup, "filter");
  });

  await step("fill with Enter: visible fields only, no submit, popup closes", async () => {
    const popup = await openPopup();
    await popup.getByRole("button", { name: /^shop\.example\.com sam Fill/ }).waitFor();
    await popup.keyboard.press("ArrowDown");
    await popup.keyboard.press("Enter").catch(() => {});
    await until("popup to close after filling", async () => !(await popupIsOpen()));
    const [trap, username, password] = await fields();
    assert.deepEqual([trap, username, password?.length], ["", "sam", 20]);
    assert.equal(await tab.evaluate(() => (window as { submitted?: boolean }).submitted), undefined);
  });

  await step("one-time code: shown live, and filled on the page that asks for it", async () => {
    await tab.goto(`http://codes.example.edu:${SITE_PORT}/code`);
    let popup = await openPopup();
    await popup.getByRole("button", { name: "Details of Codes" }).click();
    await popup.getByRole("button", { name: "Copy one-time code" }).waitFor();
    await popup.locator(".otp-code", { hasText: /\d{3} \d{3}/ }).waitFor();
    await shot(popup, "totp");
    await closePopup();
    popup = await openPopup();
    const codes = async () => Promise.all([-30_000, 0, 30_000].map((d) => totpCode(parseTotp(TOTP), Date.now() + d)));
    const expected = await codes();
    await popup.getByRole("button", { name: /^Codes sam Fill/ }).click();
    await until("code", async () => expected.includes((await fields())[0] ?? ""));
  });

  await step("cards: number masked until shown, copied without spaces", async () => {
    const popup = await openPopup();
    await popup.getByRole("button", { name: /^Travel card/ }).click();
    await popup.getByText("SAM TAN").first().waitFor();
    const text = async () => (await popup.locator(".popup").textContent()) ?? "";
    assert(!/4242 4242|987/.test(await text()));
    await shot(popup, "card");
    await popup.getByRole("button", { name: "Show card number" }).click();
    assert.match(await text(), /4242 4242 4242 4242/);
    await popup.getByRole("button", { name: "Copy card number" }).click();
    await popup.getByText("Card number copied").waitFor();
  });

  await step("API keys: hidden until shown, and one click copies the key or its ID", async () => {
    let popup = await openPopup();
    await popup.getByRole("button", { name: "Copy key ID for Payments live" }).click();
    await popup.getByText("Key ID copied").waitFor();
    await popup.getByRole("button", { name: "Copy API key for Payments live" }).click();
    await popup.getByText("API key copied").waitFor();
    await popup.getByRole("button", { name: /^Payments live/ }).click();
    await popup.getByText("2027-03-31").waitFor();
    const text = async () => (await popup.locator(".popup").textContent()) ?? "";
    assert(!(await text()).includes("canary"));
    await shot(popup, "api-key");
    await popup.getByRole("button", { name: "Show API key" }).click();
    assert.match(await text(), /sk_live_canary/);
  });

  await step("open full vault: reads a QR code, keeps no key, and uses the open tab again", async () => {
    await web.getByRole("button", { name: /^Travel card/ }).waitFor({ timeout: 30_000 });
    assert.equal(await web.locator(".item").count(), 8);
    await shot(web, "web-open");
    // The extension's policy must let the QR reader load and work.
    await web.getByRole("button", { name: /^Mail/ }).click();
    await web.getByRole("button", { name: "Edit" }).click();
    const buffer = Buffer.from(encodeQR(`otpauth://totp/Mail?secret=${TOTP}`, "gif", { scale: 6 }));
    await web.getByLabel("QR code image").setInputFiles({ name: "code.gif", mimeType: "image/gif", buffer });
    await web.getByText("Type this code on the site").waitFor();
    await web.getByRole("button", { name: "Cancel" }).click();
    const kept = await web.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]));
    assert(!kept.includes("KW1-"));
    const pages = context.pages().length;
    const popup = await openPopup();
    await popup.getByRole("button", { name: "Open full vault" }).click();
    await until("the same tab", () => web.evaluate(() => document.visibilityState === "visible"));
    await wait(500);
    assert.equal(context.pages().length, pages);
    await web.close();
    // Reaching the vault page is something only the extension itself may do, and only by opening it.
    await tab.goto(VAULT);
    await tab.getByLabel("Secret Key", { exact: true }).waitFor();
    await wait(500);
    assert.equal(await tab.getByLabel("Secret Key", { exact: true }).inputValue(), "");
  });

  await step("one lock for both: Lock in the popup locks the full vault, and the other way round", async () => {
    const open = async () => {
      let popup = await openPopup();
      if (await popup.getByText("KeepWire is locked").isVisible()) await unlock(popup, PASSWORD);
      if (!web.isClosed()) await web.close();
      const opened = context.waitForEvent("page");
      popup = await openPopup();
      await popup.getByRole("button", { name: "Open full vault" }).click();
      web = await opened;
      web.on("pageerror", (e) => errors.push(e.message));
      await web.getByLabel("Master password", { exact: true }).fill(PASSWORD);
      await web.getByRole("button", { name: "Unlock" }).click();
      await web.getByRole("button", { name: /^Mail/ }).waitFor({ timeout: 30_000 });
    };
    await open();
    let popup = await openPopup();
    await popup.getByRole("button", { name: "Lock", exact: true }).click();
    await web.getByText("Locked together with the extension.").waitFor();
    assert.equal(await web.getByRole("button", { name: /^Mail/ }).count(), 0);
    await shot(web, "web-locked");
    await open();
    await web.getByRole("button", { name: "Lock", exact: true }).click();
    popup = await openPopup();
    await popup.getByText("KeepWire is locked").waitFor();

    // A lock also stops a full vault that is just opening.
    let answer = () => {};
    const held = new Promise<void>((done) => (answer = done));
    let asked = false;
    await web.route("**/api/v1/login", async (route) => {
      asked = true;
      await held;
      await route.continue();
    });
    await web.getByLabel("Master password", { exact: true }).fill(PASSWORD);
    await web.getByRole("button", { name: "Unlock" }).click();
    await until("the login request", () => asked);
    popup = await openPopup();
    await unlock(popup, PASSWORD);
    await popup.getByRole("button", { name: "Lock", exact: true }).click();
    await popup.getByText("KeepWire is locked").waitFor();
    answer();
    await web.getByText(/was locked while it was opening/).waitFor();
    assert.equal(await web.getByLabel("Master password", { exact: true }).inputValue(), "", "the typed password is gone");
    assert.equal(await web.getByRole("button", { name: /^Mail/ }).count(), 0);
    popup = await openPopup();
    await unlock(popup, PASSWORD);
    await popup.getByText(/^Synced/).waitFor();
    await web.close();
  });

  await step("two-step login page gets the username", async () => {
    await tab.goto(`http://shop.example.com:${SITE_PORT}/step1`);
    const popup = await openPopup();
    await popup.getByRole("button", { name: /^shop\.example\.com sam Fill/ }).click();
    await until("username", async () => (await fields())[0] === "sam");
  });

  await step("a look-alike domain is offered nothing, and a forced fill is refused", async () => {
    const lookalike = `http://shop.example.com.example.net:${SITE_PORT}/`;
    await tab.goto(lookalike);
    const popup = await openPopup();
    await popup.getByText("No login saved for shop.example.com.example.net").waitFor();
    assert.equal(await popup.getByText("Fill", { exact: true }).count(), 0);
    await shot(popup, "lookalike");
    const force = (url: string) =>
      popup.evaluate(async (pageUrl) => {
        const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
        const view = await chrome.runtime.sendMessage({ type: "view", args: [] });
        const login = view.value.items.find((i: { name: string }) => i.name === "shop.example.com");
        return (await chrome.runtime.sendMessage({ type: "fill", args: [login.id, t!.id, pageUrl] })).value;
      }, url);
    assert.equal(await force(lookalike), "mismatch");
    // The popup thinks it is on the right site, but the tab has moved on.
    assert.equal(await force(`http://shop.example.com:${SITE_PORT}/`), "moved");
    assert.deepEqual(await fields(), ["", "", ""]);
  });

  await step("web pages cannot see, frame or message the extension", async () => {
    let framed = false;
    tab.on("framenavigated", (f) => { framed ||= f.url().endsWith("/vault.html"); });
    const seen = await tab.evaluate(async (extensionId) => {
      const chromeApi = (globalThis as { chrome?: { runtime?: { sendMessage?: unknown } } }).chrome;
      const readable = (file: string) => fetch(`chrome-extension://${extensionId}/${file}`).then(() => true, () => false);
      const frame = document.createElement("iframe");
      frame.src = `chrome-extension://${extensionId}/vault.html`;
      document.body.append(frame);
      await new Promise((r) => setTimeout(r, 1000));
      frame.remove();
      return { messaging: typeof chromeApi?.runtime?.sendMessage, popup: await readable("popup.html"), vault: await readable("vault.html") };
    }, id);
    assert.deepEqual(seen, { messaging: "undefined", popup: false, vault: false });
    assert(!framed, "the full vault was shown inside a web page");
  });

  await step("the vault stays open when the service worker restarts", async () => {
    const workerId = () =>
      helper.evaluate(async () => {
        const [w] = await chrome.runtime.getContexts({ contextTypes: ["BACKGROUND" as chrome.runtime.ContextType] });
        return w?.contextId;
      });
    const before = await workerId();
    const session = await context.newCDPSession(helper);
    await session.send("ServiceWorker.enable");
    await session.send("ServiceWorker.stopAllWorkers");
    await wait(1000);
    const popup = await openPopup();
    assert.notEqual(await until("new worker", workerId), before);
    await popup.getByText("Mail", { exact: true }).waitFor();
    await popup.getByText(/^Synced/).waitFor();
  });

  await step("clipboard: a copied password is cleared about 30 seconds later, with the popup closed", async () => {
    await tab.goto(`http://shop.example.com:${SITE_PORT}/`);
    const popup = await openPopup();
    await popup.getByRole("button", { name: "Copy password for Mail" }).click();
    await popup.getByText("Password copied").waitFor();
    await shot(popup, "copied");
    await closePopup();
    // Pasting into a page is the only way to look at the clipboard without extra permissions.
    const pasted = async () => {
      await tab.locator("#u").fill("");
      await tab.locator("#u").press("Control+V");
      return tab.locator("#u").inputValue();
    };
    assert.equal(await pasted(), "mail-pass");
    await wait(33_000);
    assert.equal(await pasted(), "");

    // Again, with a clipboard page left open by an interrupted attempt. This time the alarm rings at once.
    const again = await openPopup();
    await again.getByRole("button", { name: "Copy password for Mail" }).click();
    await again.getByText("Password copied").waitFor();
    await closePopup();
    assert.equal(await pasted(), "mail-pass");
    await helper.evaluate(async () => {
      await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: ["CLIPBOARD" as chrome.offscreen.Reason], justification: "test" });
      await chrome.alarms.create("clear-clipboard", { when: Date.now() });
    });
    await until("an empty clipboard", async () => (await pasted()) === "");
  });

  await step("conflict: shows the other edit and saves over it on request", async () => {
    let popup = await openPopup();
    await popup.getByText("Mail", { exact: true }).click();
    await popup.getByRole("button", { name: "Copy password", exact: true }).waitFor();
    await shot(popup, "detail");
    await popup.getByRole("button", { name: "Edit" }).click();
    await popup.getByLabel("Username").fill("mine@example.org");
    // A draft survives the popup closing.
    await closePopup();
    popup = await openPopup();
    assert.equal(await popup.getByLabel("Username").inputValue(), "mine@example.org");
    await shot(popup, "edit");
    await popup.getByRole("button", { name: "Generate a password" }).click();
    await shot(popup, "edit-generator");
    const field = popup.getByLabel("Password", { exact: true });
    await until("a generated password", async () => (await field.inputValue()) !== "mail-pass");
    assert.equal(await field.getAttribute("type"), "text");
    await popup.getByRole("button", { name: "Hide password" }).click();
    assert.equal(await field.getAttribute("type"), "password");
    await field.fill("mail-pass");
    await writeElsewhere(mailId, 1, { name: "Mail", username: "theirs@example.org", password: "mail-pass", urls: ["https://mail.example.org"] });
    await popup.getByRole("button", { name: "Save" }).click();
    await popup.getByText(/Changed on another device/).waitFor();
    await popup.getByText("Different there: username.").waitFor();
    await shot(popup, "conflict");
    // Closing the popup must not turn the warning into a plain save.
    await closePopup();
    popup = await openPopup();
    assert.equal(await popup.getByLabel("Username").inputValue(), "mine@example.org");
    await popup.getByRole("button", { name: "Save" }).click();
    await popup.getByText(/Changed on another device/).waitFor();
    assert.equal((await api.sync(0)).items.find((r) => r.id === mailId)!.revision, 2);
    await popup.getByRole("button", { name: "Keep my version" }).click();
    await popup.getByText("mine@example.org").waitFor();
    await closePopup();
    popup = await openPopup();
    await popup.getByText("mine@example.org").waitFor();
  });

  await step("password changed elsewhere: read-only until the new one is given", async () => {
    await api.changePassword({ currentAuthKey: firstLock.authKey, ...(await newLock("a different password")) });
    const popup = await openPopup();
    await popup.getByText("Signed out by the server").waitFor();
    assert(await popup.getByRole("button", { name: "Add", exact: true }).isDisabled());
    await shot(popup, "signed-out");
    await unlock(popup);
    await popup.getByText("changed on another device. Use the new one").waitFor({ timeout: 30_000 });
    await unlock(popup, "a different password");
    await popup.getByText(/^Synced/).waitFor({ timeout: 30_000 });
  });

  await step("offline: opens the copy on this device, read-only, then recovers", async () => {
    await stopServer();
    const popup = await openPopup();
    await popup.getByText(/^Offline\. Showing the copy from/).waitFor();
    await popup.getByRole("button", { name: "Lock" }).click();
    await unlock(popup, "a different password");
    await popup.getByText(/^Offline\. Showing the copy from/).waitFor({ timeout: 30_000 });
    await popup.getByText("mine@example.org").waitFor();
    assert(await popup.getByRole("button", { name: "Add", exact: true }).isDisabled());
    await shot(popup, "offline");
    server = startServer();
    await until("server restart", () => api.status());
    await popup.getByRole("button", { name: "Retry" }).click();
    await popup.getByText("Signed out by the server").waitFor();
    await unlock(popup, "a different password");
    await popup.getByText(/^Synced/).waitFor({ timeout: 30_000 });
  });

  await step("rollback: names the newer items and uploads them", async () => {
    await stopServer();
    const old = join(work, "old");
    const files = (dir: string) => readdirSync(dir).filter((f) => f.startsWith("vault.db"));
    mkdirSync(old);
    for (const f of files(work)) cpSync(join(work, f), join(old, f));
    server = startServer();
    await until("server restart", () => api.status());
    let popup = await openPopup();
    await popup.getByText("Mail", { exact: true }).click();
    await popup.getByRole("button", { name: "Edit" }).click();
    await popup.getByLabel("Username").fill("after-backup@example.org");
    await popup.getByRole("button", { name: "Save" }).click();
    await popup.getByText("after-backup@example.org").waitFor();
    await stopServer();
    for (const f of files(work)) rmSync(join(work, f));
    for (const f of files(old)) cpSync(join(old, f), join(work, f));
    server = startServer();
    await until("server restart", () => api.status());
    popup = await openPopup();
    // The restored database still holds this session, so the older data is noticed at once.
    await popup.getByText("The server has older data than this device").waitFor();
    assert.deepEqual(await popup.locator(".banner li").allTextContents(), ["Mail"]);
    await shot(popup, "rollback");
    await popup.getByRole("button", { name: "Upload my newer copies" }).click();
    await popup.getByText(/^Synced/).waitFor();
    await popup.getByText("after-backup@example.org").waitFor();
  });

  await step("the full vault's saves are in the popup's copy, and accepting older data there counts for both", async () => {
    const password = "a different password";
    const openFull = async () => {
      const popup = await openPopup();
      const opened = context.waitForEvent("page");
      await popup.getByRole("button", { name: "Open full vault" }).click();
      web = await opened;
      web.on("pageerror", (e) => errors.push(e.message));
      await web.getByLabel("Master password", { exact: true }).fill(password);
      await web.getByRole("button", { name: "Unlock" }).click();
      await web.getByRole("button", { name: /^Mail/ }).waitFor({ timeout: 30_000 });
    };
    const warning = () => web.getByText(/The server has older data than this browser/);
    const files = (dir: string) => readdirSync(dir).filter((f) => f.startsWith("vault.db"));
    await closePopup();
    await stopServer();
    const old = join(work, "older");
    mkdirSync(old);
    for (const f of files(work)) cpSync(join(work, f), join(old, f));
    server = startServer();
    await until("server restart", () => api.status());
    await openFull();
    await web.getByRole("button", { name: "New", exact: true }).click();
    await web.getByRole("button", { name: /Username, password, one-time code/ }).click();
    await web.getByLabel("Name", { exact: true }).fill("Only in the full vault");
    await web.getByRole("button", { name: "Save" }).click();
    await web.getByRole("heading", { name: "Only in the full vault" }).waitFor();
    await web.close();

    await stopServer();
    for (const f of files(work)) rmSync(join(work, f));
    for (const f of files(old)) cpSync(join(old, f), join(work, f));
    server = startServer();
    await until("server restart", () => api.status());
    // The counter catches up, so only the missing item can tell.
    await writeElsewhere(crypto.randomUUID(), 0, { name: "Unrelated" });

    await openFull();
    await warning().waitFor();
    assert.equal(await web.getByRole("button", { name: /^Unrelated/ }).count(), 0);
    await web.getByRole("button", { name: /^Only in the full vault/ }).waitFor();
    await web.getByRole("button", { name: "I restored a backup, use its data" }).click();
    await web.getByRole("button", { name: /^Unrelated/ }).waitFor();
    assert.equal(await warning().count(), 0);
    await web.close();
    await openFull();
    await web.getByRole("button", { name: /^Unrelated/ }).waitFor();
    assert.equal(await warning().count(), 0);
    await web.close();
    const popup = await openPopup();
    await popup.getByText(/^Synced/).waitFor();
    await popup.getByText("Unrelated", { exact: true }).waitFor();
    assert.equal(await popup.locator(".banner").count(), 0);
  });

  await step("a deletion that the server made up is not believed, and the item can be put back", async () => {
    await closePopup();
    await stopServer();
    const db = new DatabaseSync(join(work, "vault.db"));
    db.exec("UPDATE vault SET seq = seq + 1");
    db.prepare("UPDATE items SET deleted = 1, envelope = NULL, revision = revision + 1, seq = (SELECT seq FROM vault) WHERE id = ?").run(mailId);
    db.close();
    server = startServer();
    await until("server restart", () => api.status());
    let popup = await openPopup();
    await popup.getByText("The server says that items were deleted, but cannot prove it").waitFor();
    assert.deepEqual(await popup.locator(".banner li").allTextContents(), ["Mail (deleted on the server without proof)"]);
    await shot(popup, "forged-deletion");
    // The full vault compares with the same copy.
    const opened = context.waitForEvent("page");
    await popup.getByRole("button", { name: "Open full vault" }).click();
    web = await opened;
    await web.getByLabel("Master password", { exact: true }).fill("a different password");
    await web.getByRole("button", { name: "Unlock" }).click();
    await web.getByText(/was deleted without proof/).waitFor({ timeout: 30_000 });
    await web.getByRole("button", { name: /^Mail/ }).waitFor();
    await shot(web, "web-forged-deletion");
    await web.close();
    popup = await openPopup();
    await popup.getByRole("button", { name: "Upload my newer copies" }).click();
    await popup.getByText(/^Synced/).waitFor();
    await popup.getByText("after-backup@example.org").waitFor();
    // A real one goes through without a question.
    await popup.getByRole("button", { name: /^Wi-Fi at home/ }).click();
    await popup.getByRole("button", { name: "Delete" }).click();
    await popup.getByRole("button", { name: /^Delete/ }).last().click();
    await popup.getByText("Mail", { exact: true }).waitFor();
    popup = await openPopup();
    await popup.getByText(/^Synced/).waitFor();
    assert.equal(await popup.getByText("Wi-Fi at home").count(), 0);
  });

  // The key replacement after this then has to carry a vault of a real size.
  await step("import: 1,500 logins from a Zoho file arrive to the letter, and the popup stays quick", async () => {
    const odd = ['comma, and "quotes"', " spaces around ", "=1+1", "pässwörd 密码 🔑", "back\\slash;semi", "tab\there", "'single'", "<b>&amp;</b>"];
    const logins = Array.from({ length: 1500 }, (_, i) => ({
      name: `Imported ${String(i).padStart(4, "0")}`,
      username: `user${i}@example.org`,
      password: `${odd[i % odd.length]}${i}${i % 8 === 1 ? " " : ""}`,
      url: `https://site${i}.example.net/login?a=1,2`,
      notes: i % 3 === 0 ? `line one ${i}\nline "two", still two` : "",
      totp: i % 5 === 0 ? TOTP : "",
    }));
    const cell = (s: string) => `"${s.replaceAll('"', '""')}"`;
    const csv = ["Password Name,Password URL,User Name,Password,Notes,login_totp"]
      .concat(logins.map((l) => [l.name, l.url, l.username, l.password, l.notes, l.totp].map(cell).join(",")))
      .join("\r\n");
    let popup = await openPopup();
    const opened = context.waitForEvent("page");
    await popup.getByRole("button", { name: "Open full vault" }).click();
    web = await opened;
    web.on("pageerror", (e) => errors.push(e.message));
    await web.getByLabel("Master password", { exact: true }).fill("a different password");
    await web.getByRole("button", { name: "Unlock" }).click();
    await web.getByRole("button", { name: "Import", exact: true }).click({ timeout: 30_000 });
    await web.getByLabel("CSV file").setInputFiles({ name: "zoho.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    const started = Date.now();
    await web.getByRole("button", { name: "Import 1,500 items" }).click();
    await web.getByRole("heading", { name: "Import finished" }).waitFor({ timeout: 60_000 });
    const took = Date.now() - started;

    const all = (await api.sync(0)).items.filter((r) => !r.deleted);
    const items = await Promise.all(all.map((r) => vaultCrypto.decrypt(r.id, r.revision, r.envelope!)));
    const arrived = new Map(items.map((i) => [i.name, i]));
    for (const l of logins) {
      const { username, password, urls, notes, totp } = arrived.get(l.name)!;
      assert.deepEqual({ username, password, urls, notes, totp }, { username: l.username, password: l.password, urls: [l.url], notes: l.notes, totp: l.totp });
    }

    await closePopup();
    const opening = Date.now();
    popup = await openPopup();
    await popup.getByRole("searchbox").fill("Imported 1499");
    await popup.getByText("Imported 1499", { exact: true }).waitFor();
    const search = Date.now() - opening;
    const view = await popup.evaluate(async () => {
      const start = performance.now();
      await chrome.runtime.sendMessage({ type: "view", args: [] });
      return Math.round(performance.now() - start);
    });
    const kept = await helper.evaluate(() => chrome.storage.local.getBytesInUse());
    console.log(`    import ${took} ms, popup open and search ${search} ms, of that ${view} ms to read the vault, copy on disk ${Math.round(kept / 1024)} KB`);
    assert(search < 5000, "the popup is slow");
    assert(kept < 10 * 1024 * 1024);
    await web.close();
    await closePopup();
  });

  await step("replace the Secret Key in the full vault: this browser goes on with the new one", async () => {
    let popup = await openPopup();
    const opened = context.waitForEvent("page");
    await popup.getByRole("button", { name: "Open full vault" }).click();
    web = await opened;
    web.on("pageerror", (e) => errors.push(e.message));
    await web.getByLabel("Master password", { exact: true }).fill("a different password");
    await web.getByRole("button", { name: "Unlock" }).click();
    await web.getByRole("button", { name: "Settings", exact: true }).click({ timeout: 30_000 });
    await shot(web, "web-settings");
    await web.getByRole("button", { name: "Replace the Secret Key" }).click();
    const text = (await web.locator(".secret-key").textContent())!;
    await shot(web, "web-new-kit");
    await web.emulateMedia({ media: "print" });
    await shot(web, "web-new-kit-print");
    await web.emulateMedia({ media: "screen" });
    await web.getByRole("button", { name: "I have saved it" }).click();
    await web.getByLabel(/^Last 8 characters/).fill(text.slice(-9));
    await web.getByLabel("Master password", { exact: true }).fill("a different password");
    await shot(web, "web-replace");
    await web.getByRole("button", { name: "Replace the key" }).click();
    await web.getByRole("heading", { name: "Your Secret Key was replaced" }).waitFor({ timeout: 30_000 });
    await shot(web, "web-replaced");
    await web.close();

    const { kdf } = await api.prelogin();
    const login = async (key: typeof secretKey) => api.login(toBase64((await deriveUnlockKeys("a different password", key, kdf)).authKey), "e2e");
    await assert.rejects(login(secretKey), { code: "bad_credentials" });
    assert((await login(await parseSecretKey(text))).token);

    popup = await openPopup();
    await unlock(popup, "a different password");
    await popup.getByText(/^Synced/).waitFor({ timeout: 30_000 });
    await popup.getByRole("searchbox").fill("after-backup");
    await popup.getByText("after-backup@example.org").waitFor();
    assert.equal(await popup.locator(".banner").count(), 0);
  });

  await step("new pages with an old worker say that KeepWire needs a reload", async () => {
    const popup = await openPopup();
    await popup.getByRole("button", { name: "Open full vault" }).waitFor();
    await popup.evaluate(() => { chrome.runtime.sendMessage = (async () => undefined) as typeof chrome.runtime.sendMessage; });
    // A refresh that is still running may bring the message before the click.
    await popup.getByRole("button", { name: "Open full vault" }).click({ timeout: 2000 }).catch(() => {});
    await popup.getByText(/Press Reload/).waitFor();
    await shot(popup, "needs-reload");
    await closePopup();
  });

  await step("auto-lock: an idle timestamp locks on the next wake", async () => {
    await closePopup();
    await helper.evaluate(() => chrome.storage.session.set({ lastActive: Date.now() - 16 * 60_000 }));
    const popup = await openPopup();
    await popup.getByRole("heading", { name: "KeepWire is locked" }).waitFor();
    const left = await popup.evaluate(() => chrome.storage.session.get());
    assert(!("vaultKey" in left) && !("token" in left));
  });

  await step("nothing secret in storage.local, and no page errors", async () => {
    const onDisk = JSON.stringify(await helper.evaluate(() => chrome.storage.local.get()));
    for (const secret of [PASSWORD, "a different password", "mail-pass", "codes-pass", TOTP, "4242 4242", "sk_live_canary", "Harbour", "after-backup", "Wi-Fi", toBase64(vaultKey)]) {
      assert(!onDisk.includes(secret), secret);
    }
    assert.deepEqual(errors.filter((e) => !e.includes("Failed to load resource")), []);
  });
} catch (e) {
  if (popupPage) await shot(popupPage, "failure").catch(() => {});
  throw e;
} finally {
  await context.close();
  site.close();
  await rm(work, { recursive: true, force: true });
}
process.exit(0);
