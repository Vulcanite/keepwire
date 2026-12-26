import { COUNTRIES, countryName, currencyLabel, currencyOf } from "./currency.ts";
import type { ItemDraft, ItemType, VaultItem } from "./types.ts";

export interface FieldDef {
  key: string;
  label: string;
  /** Hidden until asked for, and cleared from the clipboard after a copy. */
  secret?: boolean;
  /** Several lines, such as a key file. */
  block?: boolean;
  choices?: string[];
  /** What to show for a choice that is saved as a code. */
  choiceName?: (choice: string) => string;
  hint?: string;
  numeric?: boolean;
}

interface TypeInfo {
  one: string;
  many: string;
  fields: FieldDef[];
}

/** The forms, the item pages, search and conflicts all follow this table. To add a type, add it here and give it an icon. */
export const ITEM_TYPES: Record<ItemType, TypeInfo> = {
  login: { one: "Login", many: "Logins", fields: [] },
  card: {
    one: "Card",
    many: "Cards",
    fields: [
      { key: "kind", label: "Card type", choices: ["Credit", "Debit", "Prepaid"] },
      { key: "number", label: "Card number", secret: true, numeric: true },
      { key: "holder", label: "Name on card" },
      { key: "expiry", label: "Expires", hint: "As on the card, for example 08/29.", numeric: true },
      { key: "cvv", label: "Security code", secret: true, numeric: true },
      { key: "pin", label: "PIN", secret: true, numeric: true },
      { key: "bank", label: "Bank" },
    ],
  },
  bank: {
    one: "Bank account",
    many: "Bank accounts",
    fields: [
      { key: "bank", label: "Bank" },
      { key: "country", label: "Country", choices: COUNTRIES, choiceName: countryName },
      { key: "kind", label: "Account type", choices: ["Savings", "Current", "Salary", "Joint", "Other"] },
      { key: "holder", label: "Account holder" },
      { key: "number", label: "Account number", secret: true },
      { key: "branch", label: "Branch or routing code", hint: "IFSC, sort code, routing number or branch code." },
      { key: "swift", label: "SWIFT or BIC" },
      { key: "iban", label: "IBAN", secret: true },
      { key: "pin", label: "PIN", secret: true, numeric: true },
    ],
  },
  sshKey: {
    one: "SSH key",
    many: "SSH keys",
    fields: [
      { key: "user", label: "Username" },
      { key: "host", label: "Server" },
      { key: "publicKey", label: "Public key", block: true, hint: "One line, from the file that ends in .pub." },
      { key: "privateKey", label: "Private key", block: true, secret: true },
      { key: "passphrase", label: "Passphrase", secret: true },
    ],
  },
  apiKey: {
    one: "API key",
    many: "API keys",
    fields: [
      { key: "service", label: "Service" },
      { key: "keyId", label: "Key ID", hint: "Only if there is one, such as an access key ID or a client ID." },
      { key: "key", label: "API key", secret: true, hint: "The key, token or secret." },
      { key: "account", label: "Account or project" },
      { key: "address", label: "API address" },
      { key: "permissions", label: "Permissions" },
      { key: "expires", label: "Expires", hint: "For example 2027-03-31." },
    ],
  },
  note: { one: "Note", many: "Notes", fields: [] },
};

/** A newer KeepWire may have saved a type this one does not know. Its notes can still be read. */
export const typeInfo = (type: ItemType): TypeInfo => (Object.hasOwn(ITEM_TYPES, type) ? ITEM_TYPES[type] : ITEM_TYPES.note);

export const emptyDraft = (type: ItemType): ItemDraft => ({
  type,
  name: "",
  username: "",
  password: "",
  urls: [],
  totp: "",
  fields: {},
  notes: "",
  favorite: false,
});

/** Only what a person can edit, always in the same order, so two items can be compared as text. */
export const editable = ({ type, name, username, password, urls, totp, fields, notes, favorite }: ItemDraft): ItemDraft => ({
  type,
  name,
  username,
  password,
  urls,
  totp,
  fields: Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== "").sort(([a], [b]) => (a < b ? -1 : 1))),
  notes,
  favorite,
});
export const contentKey = (item: ItemDraft) => JSON.stringify(editable(item));

export const HISTORY_LIMIT = 5;

/** The item to store when `draft` replaces `previous`. A replaced password goes into the history. */
export function applyEdit(previous: VaultItem | null, draft: ItemDraft, now = new Date().toISOString()): VaultItem {
  let passwordHistory = previous?.passwordHistory ?? [];
  if (previous?.password && previous.password !== draft.password) {
    passwordHistory = [{ password: previous.password, changedAt: now }, ...passwordHistory].slice(0, HISTORY_LIMIT);
  }
  return {
    ...editable(draft),
    name: draft.name.trim(),
    urls: draft.urls.map((u) => u.trim()).filter(Boolean),
    totp: draft.totp.trim(),
    createdAt: previous?.createdAt || now,
    updatedAt: now,
    passwordHistory,
  };
}

export interface Row {
  key: string;
  label: string;
  /** What a copy gives. */
  value: string;
  /** What the screen shows, if that differs. */
  shown: string;
  secret: boolean;
  block: boolean;
}

/** Every filled-in field except websites and notes. */
export function itemRows(item: ItemDraft): Row[] {
  const login: [string, string, string, boolean][] = [
    ["username", "Username", item.username, false],
    ["password", "Password", item.password, true],
    ["totp", "One-time code", item.totp, true],
  ];
  const rows = [
    ...login.map(([key, label, value, secret]) => ({ key, label, value, shown: value, secret, block: false })),
    ...typeInfo(item.type).fields.flatMap(({ key, label, secret = false, block = false, choiceName }) => {
      const value = item.fields[key] ?? "";
      const row = { key, label, value, shown: choiceName ? choiceName(value) : value, secret, block };
      if (item.type === "card" && key === "number") return { ...row, value: digits(value), shown: groupCard(value) };
      const currency = item.type === "bank" && key === "country" ? currencyOf(value) : "";
      return currency ? [row, { ...row, key: "currency", label: "Currency", value: currency, shown: currencyLabel(currency) }] : row;
    }),
  ];
  return rows.filter((r) => r.value !== "");
}

const digits = (text: string) => text.replace(/\D/g, "");

const BRANDS: [string, RegExp][] = [
  ["Visa", /^4/],
  ["Mastercard", /^(5[1-5]|2(2[2-9]|[3-6]|7[01]|720))/],
  ["American Express", /^3[47]/],
  ["Discover", /^(6011|64[4-9])/],
  ["RuPay", /^(60|65|81|82|508|353|356)/],
  ["JCB", /^35/],
  ["Diners Club", /^3[0689]/],
  ["UnionPay", /^62/],
];
export const cardBrand = (number: string) => BRANDS.find(([, re]) => re.test(digits(number)))?.[0] ?? "";

export function groupCard(number: string): string {
  const d = digits(number);
  return (/^3[47]/.test(d) ? d.replace(/^(.{4})(.{0,6})(.*)$/, "$1 $2 $3") : d.replace(/(.{4})/g, "$1 ")).trim();
}

/** False when the check digit shows a typing mistake. */
export function isCardNumber(number: string): boolean {
  const d = digits(number);
  const sum = [...d].reverse().reduce((total, char, i) => {
    const n = Number(char) * (i % 2 ? 2 : 1);
    return total + (n > 9 ? n - 9 : n);
  }, 0);
  return d.length >= 12 && d.length <= 19 && sum % 10 === 0;
}

const ending = (number = "") => {
  const plain = number.replace(/[\s-]/g, "");
  return plain.length > 4 ? `ending ${plain.slice(-4)}` : "";
};

/** The second line of an item in a list. Never holds a secret. */
export function subtitle(item: ItemDraft): string {
  const f = item.fields;
  switch (item.type) {
    case "login":
      return item.username || item.urls[0] || "No username";
    case "card":
      return [cardBrand(f["number"] ?? "") || f["bank"] || "Card", ending(f["number"])].filter(Boolean).join(" ");
    case "bank":
      return [[f["bank"] || "Account", ending(f["number"])].filter(Boolean).join(" "), currencyOf(f["country"] ?? "")].filter(Boolean).join(", ");
    case "sshKey":
      return [f["user"], f["host"]].filter(Boolean).join("@") || (f["publicKey"] ?? "").split(" ")[0] || "SSH key";
    case "apiKey":
      return [f["service"], f["account"]].filter(Boolean).join(", ") || "API key";
    default:
      return typeInfo(item.type).one;
  }
}

/** Everything that search looks at. Secrets are left out, or typing part of a password would find its item. */
export function searchText(item: ItemDraft): string {
  const open = itemRows(item).filter((r) => !r.secret).flatMap((r) => [r.value, r.shown]);
  return [item.name, typeInfo(item.type).one, subtitle(item), ...open, ...item.urls, item.notes].join("\n").toLowerCase();
}

export const matchesWords = (text: string, query: string) =>
  query.toLowerCase().split(/\s+/).every((word) => text.includes(word));

/** A label inside a sentence: "Card number" becomes "card number", and "PIN" stays. */
export const inSentence = (label: string) => (/^[A-Z]{2}/.test(label) ? label : label[0]!.toLowerCase() + label.slice(1));
