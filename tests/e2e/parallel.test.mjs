// Parallel agents on the same Chrome profile: dedicated background window per session,
// simultaneous screenshots/resizes/recordings without interference, and zero user-tab disruption.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { launchBrowser, mcpClient, signup, startFixture } from "./harness.mjs";

let fixture, account, browser, agentA, agentB;
let userWindowId, userActiveTabId, userInitialTabCount;

before(async () => {
  fixture = await startFixture();
  account = await signup();
  browser = await launchBrowser(account.apiKey, "E2E Parallel");
  // Give the user's window two tabs so we can verify neither active tab nor tab count ever changes.
  const userTab1 = browser.context.pages()[0] ?? (await browser.context.newPage());
  await userTab1.goto(fixture.url);
  const userTab2 = await browser.context.newPage();
  await userTab2.goto(`${fixture.url}/second`);
  await userTab1.bringToFront();

  const initial = await browser.sw.evaluate(async () => {
    const wins = await chrome.windows.getAll({ populate: true });
    const w = wins[0];
    return { windowId: w.id, activeTabId: w.tabs.find((t) => t.active)?.id, tabCount: w.tabs.length };
  });
  userWindowId = initial.windowId;
  userActiveTabId = initial.activeTabId;
  userInitialTabCount = initial.tabCount;

  agentA = await mcpClient(account.apiKey, "claude-code");
  agentB = await mcpClient(account.apiKey, "codex-mcp-client");
});

after(async () => {
  await agentA?.close().catch(() => {});
  await agentB?.close().catch(() => {});
  await browser?.close();
  fixture?.close();
});

async function getUserWindowState() {
  return browser.sw.evaluate(async (wid) => {
    const w = await chrome.windows.get(wid, { populate: true });
    return {
      windowId: w.id,
      activeTabId: w.tabs.find((t) => t.active)?.id,
      tabCount: w.tabs.length,
      tabs: w.tabs.map((t) => ({ id: t.id, active: t.active, url: t.url })),
    };
  }, userWindowId);
}

test("parallel sessions on the same profile get distinct dedicated background windows", async () => {
  const [ctxA, ctxB] = await Promise.all([
    agentA.call("tabs_context", { task: "Parallel A" }),
    agentB.call("tabs_context", { task: "Parallel B" }),
  ]);
  const a = JSON.parse(ctxA.text);
  const b = JSON.parse(ctxB.text);
  assert.notEqual(a.group.groupId, b.group.groupId, "distinct tab groups");
  assert.notEqual(a.currentTabId, b.currentTabId, "distinct tabs");

  const [winA, winB] = await browser.sw.evaluate(
    async ([tidA, tidB]) => {
      const [tA, tB] = await Promise.all([chrome.tabs.get(tidA), chrome.tabs.get(tidB)]);
      return [tA.windowId, tB.windowId];
    },
    [a.currentTabId, b.currentTabId],
  );
  assert.notEqual(winA, userWindowId, "agent A is not in user's window");
  assert.notEqual(winB, userWindowId, "agent B is not in user's window");
  assert.notEqual(winA, winB, "agent A and agent B each own their own window");

  const userAfter = await getUserWindowState();
  assert.equal(userAfter.activeTabId, userActiveTabId, "user active tab unchanged");
  assert.equal(userAfter.tabCount, userInitialTabCount, "user window tab count unchanged");
});

test("parallel agents resize, navigate, click, and fullPage screenshot simultaneously without interfering", async () => {
  const [navA, navB] = await Promise.all([
    agentA.call("navigate", { url: `${fixture.url}/long` }),
    agentB.call("navigate", { url: `${fixture.url}/panel` }),
  ]);
  assert.match(navA.text, /Loaded: Long/);
  assert.match(navB.text, /Loaded: Panel/);

  // Resize each agent's window to completely different dimensions concurrently.
  const [resA, resB] = await Promise.all([
    agentA.call("resize_window", { width: 720, height: 560 }),
    agentB.call("resize_window", { width: 1100, height: 760 }),
  ]);
  assert.match(resA.text, /720x560/);
  assert.match(resB.text, /1100x760/);

  // Take normal and fullPage screenshots in parallel.
  const [shotA, shotB, fullA, fullB] = await Promise.all([
    agentA.call("screenshot", {}),
    agentB.call("screenshot", {}),
    agentA.call("screenshot", { fullPage: true }),
    agentB.call("screenshot", { fullPage: true }),
  ]);
  assert.equal(shotA.images.length, 1);
  assert.equal(shotB.images.length, 1);
  assert.equal(fullA.images.length, 1);
  assert.equal(fullB.images.length, 1);
  assert.match(fullB.text, /stitched/, fullB.text);

  // Confirm each agent's viewport stayed isolated and lazy content loaded on /long.
  const [checkA, checkB] = await Promise.all([
    agentA.call("javascript_tool", { text: "JSON.stringify({w: outerWidth, lazy: lazy.dataset.loaded, y: scrollY})" }),
    agentB.call("javascript_tool", { text: "JSON.stringify({w: outerWidth, title: document.title})" }),
  ]);
  const infoA = JSON.parse(checkA.text);
  const infoB = JSON.parse(checkB.text);
  assert.ok(Math.abs(infoA.w - 720) <= 20, `Agent A width stayed ~720: ${infoA.w}`);
  assert.ok(Math.abs(infoB.w - 1100) <= 20, `Agent B width stayed ~1100: ${infoB.w}`);
  assert.equal(infoA.lazy, "1", "lazy content loaded on Agent A");
  assert.equal(infoA.y, 0, "scroll restored on Agent A");
  assert.equal(infoB.title, "Panel");

  const userAfter = await getUserWindowState();
  assert.equal(userAfter.activeTabId, userActiveTabId, "user active tab still unchanged");
});

test("parallel agents record scrolling videos simultaneously without blocking each other", async () => {
  const [recA, recB] = await Promise.all([
    agentA.call("record", { action: "scroll", speed: 3000 }),
    agentB.call("record", { action: "scroll", speed: 3000 }),
  ]);
  assert.ok(!recA.isError, recA.text);
  assert.ok(!recB.isError, recB.text);
  assert.match(recA.text, /Recorded \d+\.\ds/, recA.text);
  assert.match(recB.text, /Recorded \d+\.\ds/, recB.text);
  const urlA = recA.text.match(/URL: (\S+)/)?.[1];
  const urlB = recB.text.match(/URL: (\S+)/)?.[1];
  assert.ok(urlA && urlB && urlA !== urlB, `expected two distinct video URLs: ${recA.text} / ${recB.text}`);
  const [bufA, bufB] = await Promise.all([
    fetch(urlA).then((r) => r.arrayBuffer()),
    fetch(urlB).then((r) => r.arrayBuffer()),
  ]);
  assert.ok(bufA.byteLength > 10_000, `video A bytes ${bufA.byteLength}`);
  assert.ok(bufB.byteLength > 10_000, `video B bytes ${bufB.byteLength}`);

  const userAfter = await getUserWindowState();
  assert.equal(userAfter.activeTabId, userActiveTabId, "user active tab untouched during parallel recordings");
});

test("operating on a tab in the user's window never switches the user's active tab", async () => {
  const userBefore = await getUserWindowState();
  const inactiveUserTab = userBefore.tabs.find((t) => !t.active);
  assert.ok(inactiveUserTab, "user window has an inactive tab");

  // Calling tabs_select with focus:true on a user-window tab must not flip the user's active tab.
  await agentA.call("tabs_select", { tabId: inactiveUserTab.id, focus: true });
  const userAfterSelect = await getUserWindowState();
  assert.equal(userAfterSelect.activeTabId, userActiveTabId, "tabs_select did not switch user's active tab");

  // Attempting to screenshot an inactive user-window tab must not switch the user's active tab.
  await agentA.call("screenshot", { tabId: inactiveUserTab.id });
  const userAfterShot = await getUserWindowState();
  assert.equal(userAfterShot.activeTabId, userActiveTabId, "screenshot did not switch user's active tab");
});

test("closing one agent's tab group closes its window without disturbing the other agent or the user", async () => {
  const closeA = await agentA.call("tab_groups", { action: "close" });
  assert.ok(!closeA.isError, closeA.text);

  // Agent B must still work seamlessly.
  const textB = await agentB.call("get_page_text");
  assert.ok(!textB.isError, textB.text);
  assert.match(textB.text, /Panel/);

  const closeB = await agentB.call("tab_groups", { action: "close" });
  assert.ok(!closeB.isError, closeB.text);

  const userAfter = await getUserWindowState();
  assert.equal(userAfter.activeTabId, userActiveTabId, "user active tab intact after both agents close");
  assert.equal(userAfter.tabCount, userInitialTabCount, "user tab count intact after both agents close");
});
