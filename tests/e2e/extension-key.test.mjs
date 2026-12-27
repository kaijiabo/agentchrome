// The CLI unpacks the extension with the Web Store key, except into a folder Chrome already loaded without one:
// Chrome refuses an installed extension whose ID changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../../packages/cli/dist/cli.mjs");
const manifest = (dir) => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

function unpack(env) {
  return execFileSync(process.execPath, [CLI, "extension", "--path"], { env: { ...process.env, ...env }, encoding: "utf8" }).trim();
}

test("a new folder gets the Web Store key; folders loaded without one keep their ID", () => {
  const tmp = mkdtempSync(join(tmpdir(), "acm-key-"));
  try {
    const fresh = join(tmp, "fresh");
    const home = join(tmp, "home");
    assert.equal(unpack({ ACM_EXTENSION_DIR: fresh, ACM_HOME: home, XDG_CONFIG_HOME: join(tmp, "config") }), fresh);
    assert.ok(manifest(fresh).key, "new folders carry the store key");

    // An older keyless copy in the folder, and in the legacy hidden folder.
    const old = join(tmp, "old");
    const legacy = join(home, "extension");
    for (const dir of [old, legacy]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Agent Chrome", version: "0.1.6" }));
    }
    unpack({ ACM_EXTENSION_DIR: old, ACM_HOME: home, XDG_CONFIG_HOME: join(tmp, "config") });
    for (const dir of [old, legacy]) {
      const m = manifest(dir);
      assert.equal(m.key, undefined, `${dir} stays keyless`);
      assert.notEqual(m.version, "0.1.6", `${dir} was updated`);
    }
    assert.deepEqual(readdirSync(tmp).filter((f) => f.includes(".staging-")), [], "no staging folder is left behind");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
