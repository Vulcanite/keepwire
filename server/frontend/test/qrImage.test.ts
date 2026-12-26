import encodeQR from "qr";
import { expect, test } from "vitest";
import { setupLink } from "../src/qrImage.ts";

/** Draws a code the way a site would, with a margin of four squares. */
function picture(text: string, { dark = 0, light = 255, size = 6 } = {}) {
  const squares = encodeQR(text, "raw", { border: 4 });
  const width = squares.length * size;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      data.fill(squares[Math.floor(y / size)]![Math.floor(x / size)] ? dark : light, (y * width + x) * 4, (y * width + x) * 4 + 3);
    }
  }
  return { width, height: width, data };
}
const LINK = "otpauth://totp/GitHub:sam%40example.org?secret=GEZDGNBVGY3TQOJQ&issuer=GitHub&algorithm=SHA256&digits=8";

test("reads the whole setup link, on a light or a dark page", () => {
  expect(setupLink(picture(LINK))).toBe(LINK);
  expect(setupLink(picture(LINK, { dark: 255, light: 20 }))).toBe(LINK);
});

test("says what is wrong with other pictures", () => {
  const blank = { width: 300, height: 300, data: new Uint8ClampedArray(300 * 300 * 4).fill(255) };
  expect(() => setupLink(blank)).toThrow("No QR code was found");
  expect(() => setupLink(picture("https://example.com"))).toThrow("not for one-time codes");
  expect(() => setupLink(picture("otpauth-migration://offline?data=CjEKCkhlbGxv"))).toThrow("Google Authenticator");
  expect(() => setupLink(picture("otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQ&counter=1"))).toThrow("Only time-based");
});
