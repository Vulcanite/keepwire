import { expect, test } from "vitest";
import { parseCsv } from "../src/csv.ts";
import { guessTarget, planImport } from "../src/importMap.ts";

function plan(text: string, existing: Parameters<typeof planImport>[3] = []) {
  const [head, ...rows] = parseCsv(text);
  return planImport(rows, head!.fields, head!.fields.map(guessTarget), existing);
}

test("Zoho Vault export with all secret fields in one column", () => {
  const { items } = plan(
    `Password Name,Description,Password URL,SecretData,Notes,CustomData,Tags,Classification,Favorite,Folder Name
GitHub,Work account,https://github.com,"SecretType:Web Account
User Name:alice
Password:p:a,ss""1",first line,"PIN:1234
Recovery codes:
aaa
bbb",dev,Enterprise,1,Engineering`,
  );
  expect(items).toHaveLength(1);
  expect(items[0]!.problems).toEqual([]);
  expect(items[0]!.item).toMatchObject({
    type: "login",
    name: "GitHub",
    username: "alice",
    password: 'p:a,ss"1',
    urls: ["https://github.com"],
    favorite: true,
    notes: `Description: Work account
first line
PIN:1234
Recovery codes:
aaa
bbb
Tags: dev
Classification: Enterprise
Folder Name: Engineering`,
  });
});

test("older Zoho headers and other secret types", () => {
  const { items } = plan(
    `Secret Name,Secret URL,SecretData,Notes,Chamber Name
Card,,"SecretType:Bank Account\r\nAccount Number:99\r\nPassword:",,Home`,
  );
  expect(items[0]!.item).toMatchObject({
    type: "note",
    name: "Card",
    notes: "SecretType:Bank Account\nAccount Number:99\nChamber Name: Home",
  });
});

test("Chrome and Bitwarden exports", () => {
  expect(plan("name,url,username,password,note\nA,https://a.com,u,p,n").items[0]!.item).toMatchObject({
    name: "A",
    urls: ["https://a.com"],
    username: "u",
    password: "p",
    notes: "n",
  });
  const bitwarden = plan(
    `folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp
Work,1,login,B,,,0,"https://b.com,https://c.com/?a=1,2",u,p,SEED`,
  ).items[0]!.item;
  expect(bitwarden).toMatchObject({
    urls: ["https://b.com", "https://c.com/?a=1,2"],
    favorite: true,
    notes: "folder: Work\nOne-time code: SEED",
  });
});

test("a second value for the same field goes to the notes", () => {
  const { item } = plan('Name,Username,SecretData,Password\nA,alice,"User Name:bob\nPassword:one",two').items[0]!;
  expect(item).toMatchObject({ username: "alice", password: "one", notes: "User Name: bob\nPassword: two" });
});

test("flags rows with problems but keeps their data", () => {
  const { items, rejected } = plan(
    `name,url,username,password
,https://x.com,u,p
NoPass,,u,
Shifted,https://y.com,u,p,surprise
Space,https://z.com,u," p"
App,android://abc@com.app,u,p
,,,`,
  );
  expect(items.map((i) => i.problems.join(" "))).toEqual([
    "Has no name.",
    "Has no password.",
    "Has 5 columns instead of 4. Check that nothing moved.",
    "The password starts or ends with a space.",
    "The website is not a normal web address.",
  ]);
  expect(items[0]!.item.name).toBe("https://x.com");
  expect(items[2]!.item.notes).toBe("Extra column 5: surprise");
  expect(items[3]!.item.password).toBe(" p");
  expect(rejected).toEqual([{ line: 7, reason: "Nothing to import." }]);
});

test("skips exact duplicates in the file and in the vault, but not near ones", () => {
  const text = "name,username,password\nA,u,p\nA,u,p\nA,u,P";
  const first = plan(text);
  expect(first.items).toHaveLength(2);
  expect(first.duplicates).toBe(1);
  const again = plan(text, first.items.map((i) => i.item));
  expect(again.items).toHaveLength(0);
  expect(again.duplicates).toBe(3);
});

test("rejects an item the server would refuse as too large", () => {
  const { items, rejected } = plan(`name,password,notes\nBig,p,${"x".repeat(270_000)}`);
  expect(items).toHaveLength(0);
  expect(rejected[0]!.reason).toContain("too large");
});

test("one-time code keys are taken over, and one that cannot be used is kept in the notes", () => {
  const { items } = plan("name,login_uri,login_username,login_password,login_totp\nA,a.com,u,p,GEZDGNBVGY3TQOJQ\nB,b.com,u,p,steam://ABC");
  expect(items.map((i) => [i.item.totp, i.item.notes, i.problems.length])).toEqual([
    ["GEZDGNBVGY3TQOJQ", "", 0],
    ["", "One-time code: steam://ABC", 1],
  ]);
});

test("a KeepWire export brings cards back as cards", () => {
  const { items } = plan(
    `type,name,url,username,password,totp,fields,notes,favorite
card,Travel,,,,,"{""number"":""4242"",""pin"":""1""}",mine,true
sshKey,Server,,,,,"{""privateKey"":""a\\nb\\n""}",,false
apiKey,Stripe,,,,,"{""key"":""sk_live_1"",""service"":""Stripe""}",,false
card,Broken,,,,,{oops,,false
elsewhere,Other,,,,,"{""a"":""b""}",,false`,
  );
  expect(items.map(({ item }) => [item.type, item.name, item.fields, item.notes])).toEqual([
    ["card", "Travel", { number: "4242", pin: "1" }, "mine"],
    ["sshKey", "Server", { privateKey: "a\nb\n" }, ""],
    ["apiKey", "Stripe", { key: "sk_live_1", service: "Stripe" }, ""],
    ["note", "Broken", {}, "fields: {oops"],
    ["note", "Other", {}, 'fields: {"a":"b"}'],
  ]);
});

test("a password column is kept to the letter", () => {
  const passwords = ["  two\r\nlines\r ", "   ", "\t", " x "];
  const rows = passwords.map((p) => `Site,sam,"${p}"`).join("\n");
  const [head, ...rest] = parseCsv(`name,username,password\n${rows}\n`);
  const plan = planImport(rest, head!.fields, head!.fields.map(guessTarget), []);
  expect(plan.items.map((p) => p.item.password)).toEqual(passwords);
  expect(plan.items.every((p) => p.problems.includes("The password starts or ends with a space."))).toBe(true);
});
