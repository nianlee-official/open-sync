import { build } from "esbuild";
import { copyFile, readFile } from "node:fs/promises";

const metadata = async path => JSON.parse(await readFile(path, "utf8"));
const manifest = await metadata("manifest.json");
const pkg = await metadata("package.json");
if (manifest.id !== pkg.name || manifest.version !== pkg.version) {
  throw new Error("Plugin ID or version does not match package.json");
}
await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "neutral",
  format: "cjs",
  target: "es2020",
  supported: { "dynamic-import": false },
  external: ["obsidian", "node:http", "node:https"],
  outfile: "dist/open-sync/main.js",
});
await copyFile("manifest.json", "dist/open-sync/manifest.json");
await copyFile("styles.css", "dist/open-sync/styles.css");
