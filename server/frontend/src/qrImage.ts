import { parseTotp } from "@keepwire/shared";
import decodeQR, { type Image } from "qr/decode.js";

const LONGEST_SIDE = 1600; // enough for a phone photo of a screen, and quick to search
const MARGIN = 32; // a tightly cropped code cannot be found without space around it
const NOT_FOUND = "No QR code was found in this image. Crop it closer to the code, or paste the setup key instead";

/** Reads the setup link from a picture of a site's QR code. The picture stays in this browser. */
export async function readSetupImage(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("This file is not an image that the browser can open");
  });
  const scale = Math.min(1, LONGEST_SIDE / Math.max(bitmap.width, bitmap.height));
  // Tiny pictures need whole pixels to grow into.
  const grow = Math.max(bitmap.width, bitmap.height) < 200 ? 4 : 1;
  const width = Math.max(1, Math.round(bitmap.width * scale * grow));
  const height = Math.max(1, Math.round(bitmap.height * scale * grow));
  const canvas = document.createElement("canvas");
  canvas.width = width + 2 * MARGIN;
  canvas.height = height + 2 * MARGIN;
  const context = canvas.getContext("2d")!;
  context.imageSmoothingEnabled = grow === 1;
  context.fillStyle = "white"; // also stands in for a transparent background
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, MARGIN, MARGIN, width, height);
  bitmap.close();
  return setupLink(context.getImageData(0, 0, canvas.width, canvas.height));
}

export function setupLink(pixels: Image): string {
  const text = decode(pixels) ?? decode(inverted(pixels));
  if (text === null) throw new Error(NOT_FOUND);
  if (/^otpauth-migration:/i.test(text)) {
    throw new Error("This is an export from Google Authenticator, which holds many keys. Use the QR code or setup key from the site itself");
  }
  if (!/^otpauth:/i.test(text)) throw new Error("This QR code is not for one-time codes");
  parseTotp(text); // explains what is wrong with the link, if anything is
  return text;
}

function decode(pixels: Image): string | null {
  try {
    return decodeQR(pixels, { effort: Infinity, timeLimit: 1500 });
  } catch {
    return null;
  }
}

/** Sites in dark mode may show a light code on a dark background. */
const inverted = ({ width, height, data }: Image): Image => ({
  width,
  height,
  data: Uint8ClampedArray.from(data as Uint8ClampedArray, (v, i) => (i % 4 === 3 ? v : 255 - v)),
});
