import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
const root = join(here, "../..");
const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
// Public key of the Chrome Web Store item gpjbibfjaccdeaaflnkgglalhikbhmpj (public: Chrome writes it into every installed copy).
const STORE_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvScBWtK+oglFb1ir3j7tfTKjMgpJfogi9Fym3KP3BvYgVpsZTRQ70RbXOi+KT2iNLDEcj670WYFVA8dEYYQnVLObR9FukHuO2bZnL3w60xvm/rOqe8V0HMRGZ5KgPDLllyxnABo7QL8i63er3RCVVKKbJLEWwI2iYQPNr0Dp547rdzss/N9ewCzzKwi5dlNBA2xbYXKGb7i0ZWnvGe9HXCCVOpokC1C/RdElQ0oYvAFg94b8pX9eboAQKijxMyKKZnPP2Jmoxu2iZA0DeG+POvs174iJxskVJvV0g2D6fCUjsIq72gh0qzpUjlGb69EW/BsRSyWX/e99+sFuUS2LsQIDAQAB";
const defaultServer = process.env.ACM_DEFAULT_SERVER ?? readFileSync(join(root, "DEFAULT_SERVER"), "utf8").trim();

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "icons"), { recursive: true });

const common = { bundle: true, target: "chrome120", format: "esm", minify: false, sourcemap: false, define: { __DEFAULT_SERVER__: JSON.stringify(defaultServer) } };
await build({ ...common, entryPoints: { background: join(here, "src/background/index.ts") }, outdir: out });
await build({ ...common, entryPoints: { offscreen: join(here, "src/offscreen/recorder.ts"), popup: join(here, "src/popup/popup.ts"), prompt: join(here, "src/popup/prompt.ts"), welcome: join(here, "src/popup/welcome.ts") }, outdir: out });
// Content script is injected with chrome.scripting.executeScript, so it must be a classic script.
await build({ ...common, format: "iife", entryPoints: { content: join(here, "src/content/agent.ts") }, outdir: out });

cpSync(join(here, "static"), out, { recursive: true });
cpSync(join(root, "brand/icons"), join(out, "icons"), { recursive: true });
cpSync(join(root, "brand/logo.svg"), join(out, "icons/logo.svg"));
const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
manifest.version = version;
writeManifest(manifest);

// The Chrome Web Store zip has no key: the store keeps the item's own key and refuses a manifest that has one.
const storeZip = join(here, "agentchrome-extension-store.zip");
rmSync(storeZip, { force: true });
execFileSync("zip", ["-qr", storeZip, "."], { cwd: out });

// Unpacked copies (this folder, the CLI's Documents folder, the downloadable zip) carry the Web Store item's public
// key, so every install has the Web Store ID gpjbibfjaccdeaaflnkgglalhikbhmpj. Chrome shows one "started debugging
// this browser" bar per extension, and refuses a second bar with the same text, so two copies with different IDs
// could not debug at the same time.
writeManifest({ ...manifest, key: STORE_PUBLIC_KEY });
const zip = join(here, "agentchrome-extension.zip");
rmSync(zip, { force: true });
execFileSync("zip", ["-qr", zip, "."], { cwd: out });
console.log(`extension ${version} built -> ${out} (default server ${defaultServer})`);

function writeManifest(m) {
  writeFileSync(join(out, "manifest.json"), JSON.stringify(m, null, 2));
}
