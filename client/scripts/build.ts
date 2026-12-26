import { readFile, writeFile } from "node:fs/promises";
import { build } from "vite";
import { manifest, type Target } from "./manifest.ts";

// npm run build                                  client/dist/chrome and client/dist/firefox
// npm run build -- --test-host=http://localhost/*   client/dist/test, with that host already granted
const testHosts = process.argv.filter((a) => a.startsWith("--test-host=")).map((a) => a.slice("--test-host=".length));

const client = new URL("../", import.meta.url).pathname;
const { version } = JSON.parse(await readFile(`${client}package.json`, "utf8")) as { version: string };
process.chdir(client);

async function buildFor(target: Target, name: string) {
  const outDir = `dist/${name}`;
  await build({
    configFile: "vite.config.ts",
    define: { __FIREFOX__: String(target === "firefox") },
    build: {
      outDir: `../${outDir}`,
      rolldownOptions: { input: target === "chrome" ? { offscreen: "src/offscreen.html" } : {} },
    },
  });
  await writeFile(`${outDir}/manifest.json`, `${JSON.stringify(manifest(target, version, testHosts), null, 2)}\n`);
}

if (testHosts.length) {
  await buildFor("chrome", "test");
} else {
  await buildFor("chrome", "chrome");
  await buildFor("firefox", "firefox");
}
