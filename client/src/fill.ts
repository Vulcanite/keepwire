export type FillResult = "filled" | "moved" | "none" | "newPassword";

/**
 * Runs inside the page, so it cannot use anything defined outside itself.
 * Fills only the fields a person can see, and never submits.
 */
export function fillPage(origin: string, username: string, password: string, code: string): FillResult {
  // The tab may have gone somewhere else since the login was matched.
  if (location.origin !== origin) return "moved";

  const inputs: HTMLInputElement[] = [];
  const collect = (root: Document | ShadowRoot) => {
    for (const el of root.querySelectorAll("*")) {
      if (el instanceof HTMLInputElement) inputs.push(el);
      if (el.shadowRoot) collect(el.shadowRoot);
    }
  };
  collect(document);

  const isVisible = (el: HTMLInputElement) => {
    const box = el.getBoundingClientRect();
    if (box.width < 8 || box.height < 8) return false;
    if (box.right + scrollX <= 0 || box.bottom + scrollY <= 0) return false;
    if (getComputedStyle(el).visibility !== "visible") return false;
    let node: Element | null = el;
    while (node) {
      const style = getComputedStyle(node);
      if (style.display === "none" || parseFloat(style.opacity) < 0.1) return false;
      if (node.getAttribute("aria-hidden") === "true" || node.hasAttribute("inert")) return false;
      const parent: Node | null = node.parentNode;
      node = parent instanceof ShadowRoot ? parent.host : node.parentElement;
    }
    return true;
  };

  const hints = (el: HTMLInputElement) =>
    [el.name, el.id, el.placeholder, el.getAttribute("aria-label") ?? "", ...[...(el.labels ?? [])].map((l) => l.textContent)]
      .join(" ")
      .toLowerCase();
  const autocomplete = (el: HTMLInputElement) => (el.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);

  const usable = inputs.filter((el) => !el.disabled && !el.readOnly && isVisible(el));
  const codeLike = usable.filter(
    (el) =>
      ["text", "tel", "number", "password"].includes(el.type) &&
      (autocomplete(el).includes("one-time-code") ||
        /one.?time|totp|(^|[^a-z])(otp|2fa|mfa)([^a-z]|$)|(verification|authenticat\w*|two.?factor|\d.?digit).?code/.test(hints(el))),
  );
  const passwords = usable.filter((el) => el.type === "password" && !codeLike.includes(el));
  const otherCode = /captcha|coupon|promo|voucher|gift|discount|redeem|referral|invit/;
  const notALogin = /search|captcha|coupon|promo|voucher|gift|discount|redeem|referral|invit|newsletter|subscribe/;

  /** The page's own elements around an element, from the inside out, also through shadow roots. */
  const around = (el: Element) => {
    const found: Element[] = [];
    for (let node: Node | null = el.parentNode; node; node = node instanceof ShadowRoot ? node.host : node.parentNode) {
      if (node instanceof Element && node !== document.documentElement) found.push(node);
    }
    return found;
  };
  const typed = usable.filter((el) => ["text", "email", "tel", "number", "password"].includes(el.type));
  const inside = (outer: Element, all: HTMLInputElement[]) => all.filter((el) => around(el).includes(outer));
  const nameOf = (el: Element) => [el.id, el.getAttribute("class") ?? "", el.getAttribute("aria-label") ?? ""].join(" ");
  /** "6-digit code" can also be a promo code. The heading above the field and the few words around it tell. */
  const isOtherCode = (field: HTMLInputElement) => {
    const words = (el: Element | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
    // Not more than a few words, because the footer of any page can mention gift cards.
    const near = around(field).filter((el) => inside(el, typed).length === 1 && words(el).length <= 300);
    const heading = [...(field.getRootNode() as Document | ShadowRoot).querySelectorAll("h1, h2, h3, h4, h5, h6, legend")]
      .filter((el) => el.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING)
      .at(-1);
    const form = field.form ? nameOf(field.form) : "";
    return otherCode.test([form, ...near.map(nameOf), words(near.at(-1)), words(heading)].join(" ").toLowerCase());
  };
  /**
   * A one-time code can also have a row of boxes for one digit each. Promo codes, licence keys and word games
   * look the same, so the row must be together, have nothing else to fill in next to it, and be called a code.
   */
  const findDigitBoxes = () => {
    const boxes = usable.filter((el) => el.maxLength === 1);
    for (const box of boxes) {
      const outer = around(box);
      const start = outer.findIndex((el) => inside(el, boxes).length >= code.length);
      const row = start < 0 ? [] : inside(outer[start]!, boxes);
      if (row.length !== code.length || row.some((el) => el.form !== box.form)) continue;
      // What the page says about the row: the boxes, and what is around them up to the form or the next field.
      const near = outer.slice(start).filter((el, i) => i < 6 && inside(el, typed).every((other) => row.includes(other)));
      const text = [
        ...row.map(hints),
        ...near.map(nameOf),
        (near.at(-1)?.textContent ?? "").slice(0, 1000),
      ].join(" ").toLowerCase();
      const named =
        row.some((el) => autocomplete(el).includes("one-time-code")) ||
        /one.?time|totp|(^|[^a-z])(otp|2fa|mfa)([^a-z]|$)|(verification|authenticat\w*|two.?(factor|step)|security|\d.?digit).{0,12}code|authenticator|passcode/.test(text);
      if (named && !notALogin.test(text)) return row;
    }
    return null;
  };
  const texts = usable.filter(
    (el) =>
      ["text", "email", "tel"].includes(el.type) &&
      !codeLike.includes(el) &&
      !notALogin.test(hints(el)),
  );

  const isNew = (el: HTMLInputElement) =>
    autocomplete(el).includes("new-password") ||
    (!autocomplete(el).includes("current-password") &&
      /\bnew|new.?pass|confirm|repeat|again|re-?(enter|type)|verify/.test(hints(el)));
  // Two unmarked password boxes in one form are a sign-up form; three are current, new, repeat.
  const isSignUp = (el: HTMLInputElement) =>
    !autocomplete(el).includes("current-password") &&
    !/current|old|existing/.test(hints(el)) &&
    passwords.filter((p) => p.form === el.form).length === 2;

  const current = passwords.filter((el) => !isNew(el) && !isSignUp(el));
  const active = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
  const passwordField =
    current.find((el) => el === active || (active?.form && el.form === active.form)) ??
    current.find((el) => autocomplete(el).includes("current-password")) ??
    current[0];

  const namesUser = (el: HTMLInputElement) => autocomplete(el).some((t) => t === "username" || t === "webauthn");
  const looksLikeUser = (el: HTMLInputElement) =>
    /user|log.?in|sign.?in|e-?mail|account|identifier|phone|member/.test(hints(el));
  let usernameField: HTMLInputElement | undefined;
  if (passwordField) {
    const before = texts.filter((el) => el.form === passwordField.form && inputs.indexOf(el) < inputs.indexOf(passwordField));
    usernameField = before.find(namesUser) ?? before.findLast(looksLikeUser) ?? before.at(-1);
  } else if (passwords.length === 0) {
    // First step of a two-step login: only the username is asked for.
    usernameField =
      texts.find(namesUser) ??
      texts.find((el) => el === active && looksLikeUser(el)) ??
      texts.find((el) => looksLikeUser(el) || el.type === "email" || autocomplete(el).includes("email"));
  }

  const write = (el: HTMLInputElement | undefined, value: string) => {
    if (!el || !value) return false;
    el.focus();
    // React replaces the value property on its inputs, so call the browser's own setter.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  };
  const wroteUsername = write(usernameField, username);
  const wrotePassword = write(passwordField, password);
  // A field that is plainly for one-time codes comes first. One that may be for any code must be in the login's form.
  const codeFields = codeLike.filter((el) => el.maxLength !== 1 && !notALogin.test(hints(el)));
  const codeField =
    codeFields.find((el) => autocomplete(el).includes("one-time-code")) ??
    codeFields.find((el) => /one.?time|totp|(^|[^a-z])(otp|2fa|mfa)([^a-z]|$)|authenticat|two.?factor/.test(hints(el))) ??
    codeFields.find((el) => (!passwordField || el.form === passwordField.form) && !isOtherCode(el));
  const digitBoxes = code === "" ? null : findDigitBoxes();
  const wroteCode = digitBoxes
    ? [...code].map((digit, i) => write(digitBoxes[i], digit)).every(Boolean)
    : write(codeField, code);
  if (wroteUsername || wrotePassword || wroteCode) return "filled";
  return passwords.length > 0 && !passwordField ? "newPassword" : "none";
}
