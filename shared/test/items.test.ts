import { describe, expect, it } from "vitest";
import {
  applyEdit, cardBrand, contentKey, COUNTRIES, countryName, currencyOf, emptyDraft, groupCard, isCardNumber, ITEM_TYPES, itemRows, matchesWords, parseTotp, searchText,
  sshFingerprint, subtitle, totpCode, utf8, VaultCrypto, type VaultItem,
} from "../src/index.ts";

const ascii = (n: number) => utf8("1234567890".repeat(7).slice(0, n));

describe("one-time codes", () => {
  // RFC 6238, appendix B.
  it.each([
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1234567890, "89005924", "91819424", "93441116"],
    [20000000000, "65353130", "77737706", "47863826"],
  ])("match the RFC at %d seconds", async (seconds, sha1, sha256, sha512) => {
    const code = (hash: "SHA-1" | "SHA-256" | "SHA-512", size: number) =>
      totpCode({ secret: ascii(size), hash, digits: 8, period: 30 }, seconds * 1000);
    expect([await code("SHA-1", 20), await code("SHA-256", 32), await code("SHA-512", 64)]).toEqual([sha1, sha256, sha512]);
  });

  it("read a bare key and an otpauth link", async () => {
    const bare = parseTotp(" gezd gnbv-gy3t qojq gezdgnbvgy3tqojq ");
    expect(bare).toEqual({ secret: ascii(20), hash: "SHA-1", digits: 6, period: 30 });
    expect(await totpCode(bare, 59_000)).toBe("287082");
    const link = parseTotp("otpauth://totp/Example:a%40b.c?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&algorithm=SHA256&digits=8&period=60&issuer=Example");
    expect(link).toEqual({ secret: ascii(20), hash: "SHA-256", digits: 8, period: 60 });
    expect(parseTotp("otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ#top")).toEqual(bare);
  });

  it.each(["", "hello world 1", "ABC", "otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQ&counter=1", "otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ&digits=99", "otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ&period=0", "otpauth://totp/x?secret=GEZDGNBVGY3TQOJQ&algorithm=constructor", "otpauth://totp/x"])(
    "refuse %j",
    (text) => expect(() => parseTotp(text)).toThrow(),
  );
});

describe("cards", () => {
  it("are recognised, grouped and checked", () => {
    expect(["4242 4242 4242 4242", "5555555555554444", "378282246310005", "6011111111111117", "6521111111111117", "9999"].map(cardBrand))
      .toEqual(["Visa", "Mastercard", "American Express", "Discover", "RuPay", ""]);
    expect(groupCard("378282246310005")).toBe("3782 822463 10005");
    expect(groupCard("4242-4242-4242-4242")).toBe("4242 4242 4242 4242");
    expect(["4242424242424242", "4242424242424241", "0"].map(isCardNumber)).toEqual([true, false, false]);
  });
});

it("draws the same fingerprint as ssh-keygen", async () => {
  // Printed by: ssh-keygen -lv -f key.pub
  const print = await sshFingerprint("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILmE7JtjDaSfwQ+1tJp4EvocBi7s0XEMAdlpvqEA+U6T test");
  expect(print?.text).toBe("SHA256:u6Cg8hAiun2sZ+2nR7FqoFYcoWKrejlgWxU8Tn8Q0y8");
  expect(print?.art).toEqual(["    .  oo        ", "    .= ...       ", "   .o.+ . .      ", "... .o ..E .     ", "=.....  So.      ", "=+ .+   o.       ", "=.+= o.o.        ", "o**.=.+.o.       ", "*++*.oo+.        "]);
  expect(await sshFingerprint("-----BEGIN OPENSSH PRIVATE KEY-----")).toBeNull();
});

describe("bank accounts", () => {
  const account = (country: string) => ({ ...emptyDraft("bank"), name: "Salary", fields: { bank: "DBS", number: "0012345678", country } });
  it("take their currency from the country", () => {
    const shown = Object.fromEntries(itemRows(account("IN")).map((r) => [r.key, r.shown]));
    expect(shown).toMatchObject({ country: "India", currency: "Indian Rupee (INR)" });
    expect(subtitle(account("SG"))).toBe("DBS ending 5678, SGD");
    expect(matchesWords(searchText(account("SG")), "singapore dollar")).toBe(true);
    expect(["GB", "HR", "US", "JP"].map(currencyOf)).toEqual(["GBP", "EUR", "USD", "JPY"]);
  });
  it("keep a country they do not know, without a currency", () => {
    expect(itemRows(account("Atlantis")).map((r) => r.shown)).toEqual(["DBS", "Atlantis", "0012345678"]);
    expect(subtitle(account("Atlantis"))).toBe("DBS ending 5678");
  });
  it("offer countries by name, each with a real currency", () => {
    expect(COUNTRIES.map(countryName).slice(0, 2)).toEqual(["Afghanistan", "Åland Islands"]);
    const real = new Set(Intl.supportedValuesOf("currency"));
    expect(COUNTRIES.filter((c) => countryName(c) === c || !real.has(currencyOf(c)))).toEqual([]);
  });
});

describe("items", () => {
  const card = {
    ...emptyDraft("card"),
    name: " Travel card ",
    fields: { pin: "9731", number: "4242 4242 4242 4242", cvv: "123", bank: "DBS", expiry: "" },
  };

  it("never put a secret in a list or in search", () => {
    for (const type of Object.keys(ITEM_TYPES) as (keyof typeof ITEM_TYPES)[]) {
      const secrets = ITEM_TYPES[type].fields.filter((f) => f.secret);
      const item = { ...emptyDraft(type), name: "x", password: "canary-pw", totp: "canary-totp", fields: Object.fromEntries(secrets.map((f) => [f.key, `canary-${f.key}-0000`])) };
      expect(subtitle(item) + searchText(item)).not.toContain("canary");
    }
    expect(subtitle(card)).toBe("Visa ending 4242");
    expect(matchesWords(searchText(card), "visa DBS card")).toBe(true);
    expect(matchesWords(searchText(card), "9731")).toBe(false);
    expect(subtitle({ ...card, type: "bank", fields: { bank: "DBS", number: "1234" } })).toBe("DBS");
  });

  it("find an API key by its service, and show no part of the key", () => {
    const item = { ...emptyDraft("apiKey"), name: "Payments", fields: { service: "Stripe", account: "Shop", keyId: "AKIA123", key: "sk_live_canary" } };
    expect(subtitle(item)).toBe("Stripe, Shop");
    expect(subtitle(emptyDraft("apiKey"))).toBe("API key");
    expect(matchesWords(searchText(item), "stripe api key akia")).toBe(true);
    expect(matchesWords(searchText(item), "canary")).toBe(false);
    expect(itemRows(item).map((r) => [r.label, r.secret])).toEqual([["Service", false], ["Key ID", false], ["API key", true], ["Account or project", false]]);
  });

  it("list filled-in fields only, and copy a card number without spaces", () => {
    expect(itemRows(card).map((r) => [r.label, r.value, r.shown, r.secret])).toEqual([
      ["Card number", "4242424242424242", "4242 4242 4242 4242", true],
      ["Security code", "123", "123", true],
      ["PIN", "9731", "9731", true],
      ["Bank", "DBS", "DBS", false],
    ]);
  });

  it("keep a password history that is newest first, at most 5, and only grows when the password changes", () => {
    let item = applyEdit(null, { ...emptyDraft("login"), name: "A", password: "p0" }, "t0");
    expect(item).toMatchObject({ createdAt: "t0", updatedAt: "t0", passwordHistory: [] });
    item = applyEdit(item, { ...item, notes: "x" }, "t1");
    expect(item.passwordHistory).toEqual([]);
    for (let i = 1; i <= 7; i++) item = applyEdit(item, { ...item, password: `p${i}` }, `t${i}`);
    expect(item.passwordHistory.map((h) => h.password)).toEqual(["p6", "p5", "p4", "p3", "p2"]);
    expect(item.createdAt).toBe("t0");
  });

  it("compare equal whatever the order of their fields", () => {
    const { pin, ...rest } = card.fields;
    expect(contentKey(card)).toBe(contentKey({ ...card, fields: { ...rest, pin } }));
    expect(applyEdit(null, card, "now")).toMatchObject({ name: "Travel card", createdAt: "now", passwordHistory: [] });
  });

  it("from before the other types existed still open", async () => {
    const c = await VaultCrypto.create(new Uint8Array(32), "v");
    const { totp: _, fields: __, ...old } = applyEdit(null, { ...emptyDraft("login"), name: "Old" });
    expect(await c.decrypt("i", 1, await c.encrypt("i", 1, old as VaultItem))).toMatchObject({ name: "Old", totp: "", fields: {} });
  });
});
