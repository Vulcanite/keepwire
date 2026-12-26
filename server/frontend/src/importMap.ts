import { contentKey, emptyDraft, ITEM_TYPES, type ItemType, parseTotp, type VaultItem, utf8 } from "@keepwire/shared";
import type { CsvRow } from "./csv.ts";
import { webUrl } from "./items.ts";

export const TARGETS = {
  name: "Name",
  url: "Website",
  username: "Username",
  password: "Password",
  totp: "One-time code setup key",
  notes: "Notes",
  favorite: "Favourite",
  fields: "Zoho fields, one per line",
  typed: "Card, account or key from KeepWire",
  keep: "Keep in notes",
  skip: "Leave out",
} as const;
export type Target = keyof typeof TARGETS;

// Zoho Vault: "Password Name" and "Password URL" today, "Secret Name" and "Secret URL" in older exports.
// Bitwarden: login_uri, login_totp and so on. Chrome: name, url, username, password, note.
const HEADERS: Partial<Record<Target, string[]>> = {
  name: ["name", "title", "passwordname", "secretname"],
  url: ["url", "uri", "website", "passwordurl", "secreturl", "loginuri", "weburl"],
  username: ["username", "user", "login", "email", "userid", "loginusername"],
  password: ["password", "loginpassword"],
  totp: ["totp", "logintotp", "otpauth", "otpsecret", "totpsecret"],
  notes: ["notes", "note"],
  favorite: ["favorite", "favourite"],
  fields: ["secretdata", "customdata"],
  typed: ["fields"],
  skip: ["type", "reprompt"],
};
const FIELD_LABELS = {
  username: ["username", "user", "login", "loginname", "loginid", "userid", "email", "emailid", "emailaddress"],
  password: ["password", "pass", "pwd"],
  url: ["url", "website", "passwordurl", "secreturl"],
};

const MAX_ITEM_BYTES = 256 * 1024 - 512; // the server's limit, less padding and tag

const simplify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export function guessTarget(header: string): Target {
  const h = simplify(header);
  const found = Object.entries(HEADERS).find(([, names]) => names.includes(h));
  return found ? (found[0] as Target) : "keep";
}

export interface PlannedItem {
  line: number;
  item: VaultItem;
  problems: string[];
}

export interface ImportPlan {
  items: PlannedItem[];
  duplicates: number;
  rejected: { line: number; reason: string }[];
}

function readRow(row: CsvRow, headers: string[], targets: Target[], now: string): PlannedItem | null {
  const item: VaultItem = { ...emptyDraft("login"), createdAt: now, updatedAt: now, passwordHistory: [] };
  const kind = row.fields[headers.findIndex((h) => simplify(h) === "type")] ?? "";
  const notes: string[] = [];
  const problems: string[] = [];

  const keep = (label: string, value: string) => notes.push(`${label}:${value.includes("\n") ? "\n" : " "}${value}`);
  const addUrls = (value: string) =>
    item.urls.push(...value.split(/\n|,(?=\s*https?:\/\/)/).map((u) => u.trim()).filter(Boolean));
  // The first value wins. Any other goes to the notes rather than being dropped.
  const setOnce = (key: "name" | "username" | "password" | "totp", label: string, value: string) => {
    if (item[key] === "") item[key] = key === "password" ? value : value.trim();
    else if (item[key] !== value) keep(label, value);
  };
  const readFields = (text: string) => {
    for (const line of text.split("\n")) {
      const colon = line.indexOf(":");
      const label = simplify(line.slice(0, Math.max(colon, 0)));
      const value = line.slice(colon + 1);
      const known = Object.values(FIELD_LABELS).some((labels) => labels.includes(label));
      if (line.trim() === "" || (known && value.trim() === "")) continue;
      if (FIELD_LABELS.username.includes(label)) setOnce("username", line.slice(0, colon), value);
      else if (FIELD_LABELS.password.includes(label)) setOnce("password", line.slice(0, colon), value);
      else if (FIELD_LABELS.url.includes(label)) addUrls(value);
      else if (label !== "secrettype" || value.trim() !== "Web Account") notes.push(line);
    }
  };

  row.fields.forEach((raw, i) => {
    const header = headers[i] ?? `Extra column ${i + 1}`;
    const target = targets[i] ?? "keep";
    // A password is kept to the letter, even if it is only spaces.
    if (target === "password") return raw === "" ? undefined : setOnce(target, header, raw);
    const value = raw.replace(/\r\n?/g, "\n");
    if (value.trim() === "") return;
    if (target === "name" || target === "username" || target === "totp") setOnce(target, header, value);
    else if (target === "url") addUrls(value);
    else if (target === "notes") notes.push(value);
    else if (target === "favorite") item.favorite = /^(1|true|yes)$/i.test(value.trim());
    else if (target === "fields") readFields(value);
    else if (target === "typed") {
      const fields = Object.hasOwn(ITEM_TYPES, kind) ? readTyped(value) : null;
      if (fields) Object.assign(item, { type: kind as ItemType, fields });
      else keep(header, value);
    } else if (target === "keep") keep(header, value);
  });

  item.urls = [...new Set(item.urls)];
  item.notes = notes.join("\n");
  const isLogin = item.type === "login" && (item.username !== "" || item.password !== "" || item.urls.length > 0);
  if (item.type === "login" && !isLogin) {
    if (item.notes === "" && item.name === "") return null;
    item.type = "note";
  }

  if (row.fields.length !== headers.length) {
    problems.push(`Has ${row.fields.length} columns instead of ${headers.length}. Check that nothing moved.`);
  }
  if (item.name === "") {
    item.name = item.urls[0] ?? (item.username || "Untitled");
    problems.push("Has no name.");
  }
  if (isLogin && item.password === "") problems.push("Has no password.");
  if (item.totp !== "" && !isTotp(item.totp)) {
    keep("One-time code", item.totp);
    item.notes = notes.join("\n");
    item.totp = "";
    problems.push("The one-time code setup key cannot be used, so it was put in the notes.");
  }
  if (item.password !== item.password.trim()) problems.push("The password starts or ends with a space.");
  if (item.urls.some((u) => webUrl(u) === null)) problems.push("The website is not a normal web address.");
  return { line: row.line, item, problems };
}

/** The fields column of `keepwire export --format csv`. */
function readTyped(text: string): Record<string, string> | null {
  try {
    const entries = Object.entries(JSON.parse(text) as Record<string, unknown>);
    return entries.every(([, v]) => typeof v === "string") ? (Object.fromEntries(entries) as Record<string, string>) : null;
  } catch {
    return null;
  }
}

function isTotp(text: string): boolean {
  try {
    return Boolean(parseTotp(text));
  } catch {
    return false;
  }
}

/** Turns rows into items. Exact copies of each other or of `existing` are counted and left out. */
export function planImport(rows: CsvRow[], headers: string[], targets: Target[], existing: VaultItem[]): ImportPlan {
  const now = new Date().toISOString();
  const seen = new Set(existing.map(contentKey));
  const plan: ImportPlan = { items: [], duplicates: 0, rejected: [] };
  for (const row of rows) {
    const planned = readRow(row, headers, targets, now);
    if (!planned) {
      plan.rejected.push({ line: row.line, reason: "Nothing to import." });
      continue;
    }
    const key = contentKey(planned.item);
    if (seen.has(key)) plan.duplicates++;
    else if (utf8(JSON.stringify(planned.item)).length > MAX_ITEM_BYTES) {
      plan.rejected.push({ line: row.line, reason: `"${planned.item.name}" is too large. An item can hold 256 KB.` });
    } else {
      seen.add(key);
      plan.items.push(planned);
    }
  }
  return plan;
}
