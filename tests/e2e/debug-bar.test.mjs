// Chrome shows one "Agent Chrome started debugging this browser" bar and closes a second one with the same text,
// reporting "canceled_by_user". Another copy of Agent Chrome (a different extension ID) must not pause our agents.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, mcpClient, signup, startFixture } from "./harness.mjs";

const OTHER_COPY = join(dirname(fileURLToPath(import.meta.url)), "fixtures/other-copy");
const STORE_ID = "gpjbibfjaccdeaaflnkgglalhikbhmpj";
let fixture, account, browser, mcp, other, heldTab;

before(async () => {
  fixture = await startFixture();
  account = await signup();
  browser = await launchBrowser(account.apiKey, "E2E Debug bar", { extraExtensions: [OTHER_COPY] });
  const isOther = (w) => w.url().endsWith("/other-copy.js");
  other = browser.context.serviceWorkers().find(isOther) ?? (await browser.context.waitForEvent("serviceworker", { predicate: isOther, timeout: 15_000 }));
  mcp = await mcpClient(account.apiKey, "claude-code");
});

after(async () => {
  await mcp?.close().catch(() => {});
  await browser?.close();
  fixture?.close();
});

test("unpacked builds load with the Chrome Web Store ID", () => {
  assert.equal(browser.sw.url().split("/")[2], STORE_ID);
  assert.notEqual(other.url().split("/")[2], STORE_ID);
});

test("another copy holding the debugger gets a clear error, not a paused session", async () => {
  const page = await browser.context.newPage();
  await page.goto(`${fixture.url}/second`);
  heldTab = await other.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.endsWith("/second"))?.id);
  await other.evaluate((id) => self.hold(id), heldTab);

  await mcp.call("tabs_context", { task: "Debug bar conflict" });
  // Navigation falls back to the tabs API once the retries run out.
  const nav = await mcp.call("navigate", { url: fixture.url });
  assert.ok(!nav.isError, nav.text);
  const started = Date.now();
  const r = await mcp.call("javascript_tool", { text: "document.title" });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /another copy of Agent Chrome is debugging this browser/);
  assert.ok(Date.now() - started > 5000, "retries for a few seconds before giving up");

  // The other copy finishes; its bar closes 5 s after its last tab detaches. The same session then works.
  await other.evaluate((id) => self.release(id), heldTab);
  await new Promise((res) => setTimeout(res, 6000));
  const ok = await mcp.call("navigate", { url: fixture.url });
  assert.ok(!ok.isError, ok.text);
  const text = await mcp.call("get_page_text");
  assert.ok(!text.isError, text.text);
  assert.doesNotMatch(text.text, /paused/i);
});

test("our copy keeps working when the other copy attaches while our bar is up", async () => {
  // Our tab is attached, so our bar is showing; now the other copy's new bar is the one Chrome closes.
  await other.evaluate((id) => self.hold(id).then(() => "held", (e) => String(e)), heldTab);
  const r = await mcp.call("javascript_tool", { text: "document.title" });
  assert.ok(!r.isError, r.text);
});

test("an idle agent tab lets go of the debugger, so another copy can debug", async () => {
  const r = await browser.sw.evaluate((ms) => globalThis.__acmRelease(Date.now() + ms), 3 * 60_000);
  assert.ok(r.released >= 1, JSON.stringify(r));
  // The page's download hook stands down, so the user's own downloads go through Chrome again.
  const agentPage = browser.context.pages().find((p) => p.url() === `${fixture.url}/`);
  assert.equal(await agentPage.evaluate(() => window.__acmDlActive), false);
  await new Promise((res) => setTimeout(res, 6000)); // our bar closes 5 s after our last tab detaches
  assert.equal(await other.evaluate((id) => self.hold(id).then(() => "held", (e) => String(e)), heldTab), "held");

  // While the other copy holds the bar, navigation still works through the tabs API.
  const nav = await mcp.call("navigate", { url: `${fixture.url}/second` });
  assert.ok(!nav.isError, nav.text);
  assert.match(nav.text, /Second page/);
  await other.evaluate((id) => self.release(id), heldTab);
});
