import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

// Renders icon.svg to the PNG sizes the manifests name.
const here = new URL("./", import.meta.url).pathname;
const svg = await readFile(`${here}icon.svg`, "utf8");
const browser = await chromium.launch();
const page = await browser.newPage();
for (const size of [16, 32, 48, 128]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px}</style>${svg}`);
  await page.screenshot({ path: `${here}../src/public/icons/${size}.png`, omitBackground: true });
}
await browser.close();
