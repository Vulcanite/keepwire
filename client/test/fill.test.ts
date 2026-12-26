// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from "vitest";
import { fillPage } from "../src/fill.ts";

// jsdom has no layout, so give every field a size unless the test says otherwise.
beforeEach(() => {
  vi.spyOn(HTMLInputElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLInputElement) {
    const [x, y, w, h] = (this.dataset["box"] ?? "10,10,200,30").split(",").map(Number) as [number, number, number, number];
    return { width: w, height: h, right: x + w, bottom: y + h } as DOMRect;
  });
});

const fill = (html: string, origin = location.origin, code = "") => {
  document.body.innerHTML = html;
  return fillPage(origin, "sam", "pw", code);
};
const value = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)!.value;

test("plain form: fills, fires input and change, does not submit", () => {
  const events: string[] = [];
  const log = (e: Event) => events.push(`${e.type} ${(e.target as Element).id}`);
  for (const type of ["input", "change", "submit"]) document.addEventListener(type, log);
  expect(fill(`<form><input id="u" name="email"><input id="p" type="password"><button>Go</button></form>`)).toBe("filled");
  expect([value("u"), value("p")]).toEqual(["sam", "pw"]);
  expect(events).toEqual(["input u", "change u", "input p", "change p"]);
});

test("goes past a value property a framework put on the input", () => {
  document.body.innerHTML = `<input id="p" type="password">`;
  const p = document.querySelector<HTMLInputElement>("#p")!;
  const trapped = vi.fn();
  Object.defineProperty(p, "value", { configurable: true, get: () => "", set: trapped });
  expect(fillPage(location.origin, "sam", "pw", "")).toBe("filled");
  delete (p as Partial<HTMLInputElement>).value;
  expect(p.value).toBe("pw");
  expect(trapped).not.toHaveBeenCalled();
});

test("two-step login: username first, then password", () => {
  expect(fill(`<input id="q" type="search"><input id="s" name="search"><input id="u" type="email" autocomplete="username">`)).toBe("filled");
  expect([value("q"), value("s"), value("u")]).toEqual(["", "", "sam"]);
  expect(fill(`<form><input id="u" name="user" value="sam" readonly><input id="p" type="password"></form>`)).toBe("filled");
  expect(value("p")).toBe("pw");
});

test("change-password form: only the current password", () => {
  expect(
    fill(`<form><input id="c" type="password" name="p1"><input id="n" type="password" name="new_password"><input id="r" type="password" name="confirm"></form>`),
  ).toBe("filled");
  expect([value("c"), value("n"), value("r")]).toEqual(["pw", "", ""]);
});

test("sign-up form: nothing", () => {
  expect(fill(`<form><input id="u" name="email"><input id="n" type="password" autocomplete="new-password"></form>`)).toBe("newPassword");
  expect(fill(`<form><input id="u" name="email"><input id="n" type="password"><input id="r" type="password"></form>`)).toBe("newPassword");
  expect([value("u"), value("n"), value("r")]).toEqual(["", "", ""]);
});

test("hidden and decoy fields stay empty", () => {
  const decoys = [
    `style="display:none"`,
    `style="visibility:hidden"`,
    `style="opacity:0"`,
    `data-box="-9999,0,200,30"`,
    `data-box="0,0,1,1"`,
    `aria-hidden="true"`,
    `disabled`,
  ];
  const html = decoys.map((d, i) => `<input id="d${i}" type="password" name="password" ${d}>`).join("");
  expect(fill(html)).toBe("none");
  expect(fill(`<form><div style="display:none"><input id="d" name="username"></div>${html}<input id="u" name="login"><input id="p" type="password"></form>`)).toBe("filled");
  expect(value("d")).toBe("");
  decoys.forEach((_, i) => expect(value(`d${i}`)).toBe(""));
  expect([value("u"), value("p")]).toEqual(["sam", "pw"]);
});

test("page moved to another address: nothing", () => {
  expect(fill(`<input id="u" name="user"><input id="p" type="password">`, "https://elsewhere.example")).toBe("moved");
  expect([value("u"), value("p")]).toEqual(["", ""]);
});

test("fields inside an open shadow root", () => {
  document.body.innerHTML = `<div id="host"></div>`;
  const root = document.querySelector("#host")!.attachShadow({ mode: "open" });
  root.innerHTML = `<input name="user"><input type="password">`;
  expect(fillPage(location.origin, "sam", "pw", "")).toBe("filled");
  expect([...root.querySelectorAll("input")].map((i) => i.value)).toEqual(["sam", "pw"]);
});

test("one-time code page: the code, in one box or six, and never the password", () => {
  const code = (html: string) => fill(html, location.origin, "123456");
  expect(code(`<input id="c" autocomplete="one-time-code">`)).toBe("filled");
  expect(value("c")).toBe("123456");
  expect(code(`<form><input id="c" type="password" name="otp_code"><input id="n" name="device_name"></form>`)).toBe("filled");
  expect([value("c"), value("n")]).toEqual(["123456", ""]);
  expect(code(`<label for="c">6-digit code</label><input id="c" type="tel">`)).toBe("filled");
  expect(code(`<label>Verification code <input id="c" type="number"></label>`)).toBe("filled");
  // Without a setup key there is nothing to fill, and the username must not land here instead.
  expect(fill(`<input id="c" name="login_otp">`)).toBe("none");
  expect(code(`<form><input id="u" name="email"><input id="p" type="password"><input id="c" name="otp"></form>`)).toBe("filled");
  expect([value("u"), value("p"), value("c")]).toEqual(["sam", "pw", "123456"]);
  expect(code(`<input id="c" name="promo_code"><input id="z" name="zip_code">`)).toBe("none");
});

const boxes = (id: string, attributes = "") => [1, 2, 3, 4, 5, 6].map((i) => `<input id="${id}${i}" type="tel" maxlength="1" ${attributes}>`).join("");
const inBoxes = (id: string) => [1, 2, 3, 4, 5, 6].map((i) => value(`${id}${i}`)).join("");

test.each([
  ["a heading outside the form", `<main><h1>Enter the 6-digit code</h1><p>We sent it to you</p><form><div>${boxes("b")}</div></form></main>`],
  ["a heading right in the body", `<h1>Two-step verification code</h1><div>${boxes("b")}</div>`],
  ["the standard attribute", `<div>${boxes("b", 'autocomplete="one-time-code"')}</div>`],
  ["the name of the row", `<div class="otp-input">${boxes("b")}</div>`],
  ["each box in its own element", `<section aria-label="Authenticator">${boxes("b").replace(/<input[^>]*>/g, "<span>$&</span>")}</section>`],
  ["next to another form", `<form><input name="q" placeholder="Search"></form><form><p>Security code</p>${boxes("b")}</form>`],
])("six boxes known by %s", (_, html) => {
  expect(fill(html, location.origin, "123456")).toBe("filled");
  expect(inBoxes("b")).toBe("123456");
});

test("six boxes for something else stay empty", () => {
  const code = (html: string) => fill(html, location.origin, "123456");
  // The real code field is in another form.
  expect(code(`<form><label>Verification code <input id="c"></label></form><form><p>Promo code</p>${boxes("p")}</form>`)).toBe("filled");
  expect([value("c"), inBoxes("p")]).toEqual(["123456", ""]);
  expect(code(`<h1>Verification code</h1><form><input id="c" name="otp"></form><form>${boxes("p")}</form>`)).toBe("filled");
  expect([value("c"), inBoxes("p")]).toEqual(["123456", ""]);
  // Two rows: only the one that is a one-time code.
  expect(code(`<form><p>Gift card</p>${boxes("p")}</form><form><p>One-time code</p>${boxes("b")}</form>`)).toBe("filled");
  expect([inBoxes("b"), inBoxes("p")]).toEqual(["123456", ""]);
  // Boxes that do not say what they are for, and six that are spread over two forms.
  expect(code(`<form>${boxes("p")}</form>`)).toBe("none");
  expect(code(`<form><p>Verification code</p>${boxes("p").replace("<input id=\"p4\"", "</form><form><input id=\"p4\"")}</form>`)).toBe("none");
  expect(inBoxes("p")).toBe("");
});

test("no login fields", () => {
  expect(fill(`<input id="q" name="q" type="search"><input id="c" name="coupon">`)).toBe("none");
});

test.each([
  ["its own label", `<form><label>Promo: 6-digit code <input id="c"></label></form>`],
  ["its own label, although it asks for one-time codes", `<form><label>Voucher <input id="c" autocomplete="one-time-code"></label></form>`],
  ["a heading in the form", `<form><h3>Promo code</h3><label>6-digit code <input id="c"></label></form>`],
  ["a heading above the form", `<section><h2>Redeem a gift card</h2><form><label>6-digit code <input id="c"></label></form></section>`],
  ["the text next to the form", `<div><p>Have a coupon?</p><form><label>6-digit code <input id="c"></label></form></div>`],
  ["the form's name", `<form class="promo-form"><label>6-digit code <input id="c"></label></form>`],
  ["a heading, next to other fields", `<form><h3>Promo code</h3><div><label>6-digit code <input id="c"></label></div><input id="m" name="city"></form>`],
])("a code field for vouchers stays empty: %s", (_, html) => {
  expect(fill(html, location.origin, "123456")).toBe("none");
  expect(value("c")).toBe("");
});

test("the one-time code goes to the login, not to a code field of another form", () => {
  const code = (html: string) => fill(html, location.origin, "123456");
  const promo = `<form><h2>Promo code</h2><label>6-digit code <input id="x"></label></form>`;
  expect(code(`${promo}<form><h2>Sign in</h2><label>6-digit code <input id="c"></label></form>`)).toBe("filled");
  expect([value("x"), value("c")]).toEqual(["", "123456"]);
  // Nothing says what the first field is for. The second one is named.
  expect(code(`<form><label>6-digit code <input id="x"></label></form><form><input id="c" name="otp"></form>`)).toBe("filled");
  expect([value("x"), value("c")]).toEqual(["", "123456"]);
  expect(code(`<form><input id="u" name="user"><input id="p" type="password"></form><form><label>6-digit code <input id="x"></label></form>`)).toBe("filled");
  expect([value("u"), value("p"), value("x")]).toEqual(["sam", "pw", ""]);
});

test("a page footer about gift cards does not stop the one-time code", () => {
  const footer = `<footer><h4>Shop</h4><p>Gift cards, promo codes and coupons</p>${"<p>Some more links to other pages</p>".repeat(12)}</footer>`;
  expect(fill(`<h1>Two-step verification</h1><form><label>6-digit code <input id="c"></label></form>${footer}`, location.origin, "123456")).toBe("filled");
  expect(value("c")).toBe("123456");
});
