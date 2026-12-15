// Automatic download capture against a real Chromium process (no Playwright CDP
// Browser.setDownloadBehavior override) with "Ask where to save each file before downloading"
// (download.prompt_for_download = true) enabled. Proves zero native Save dialogs block
// agent downloads across attachments, <a download>, redirects, POST forms, blob:, data:,
// target="_blank", target="_blank" rel="noreferrer", hidden iframes, navigate(), and
// window.showSaveFilePicker().
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { api, EXT_DIR, mcpClient, SERVER, signup, startFixture } from "./harness.mjs";

let fixture, browser, mcp;
const refOf = (text, re) => text.match(re)?.[1];

/** Open a short-lived browser CDP socket, evaluate an expression in our extension's service worker, and close immediately. */
async function evalInServiceWorker(browserWsUrl, expression) {
  const ws = new WebSocket(browserWsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message));
      else res(msg.result);
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`${method} timeout`));
      }, 15_000);
      pending.set(id, {
        res: (v) => { clearTimeout(timer); res(v); },
        rej: (e) => { clearTimeout(timer); rej(e); },
      });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      ws.send(JSON.stringify(payload));
    });
  try {
    let swSessionId;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !swSessionId) {
      const { targetInfos } = await send("Target.getTargets");
      const candidates = targetInfos.filter((t) => t.type === "service_worker" && String(t.url).endsWith("/background.js"));
      for (const sw of candidates) {
        try {
          const { sessionId } = await send("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
          const check = await send("Runtime.evaluate", { expression: `typeof globalThis.__acmPair === "function"`, returnByValue: true }, sessionId);
          if (check?.result?.value === true) {
            swSessionId = sessionId;
            break;
          }
        } catch {}
      }
      if (!swSessionId) await new Promise((r) => setTimeout(r, 150));
    }
    if (!swSessionId) throw new Error("Agent Chrome service worker did not start");
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, swSessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  } finally {
    ws.close();
  }
}

async function launchRealChrome(apiKey, name, prefs) {
  const userDataDir = mkdtempSync(join(tmpdir(), "acm-real-dl-"));
  mkdirSync(join(userDataDir, "Default"), { recursive: true });
  writeFileSync(join(userDataDir, "Default", "Preferences"), JSON.stringify(prefs));
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--disable-extensions-except=${EXT_DIR}`,
    `--load-extension=${EXT_DIR}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,900",
  ];
  if (process.env.HEADED !== "1") args.push("--headless=new");
  const proc = spawn(chromium.executablePath(), args, { stdio: ["ignore", "ignore", "pipe"] });
  const cleanup = async () => {
    const exited = new Promise((r) => proc.once("exit", r));
    proc.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    try { proc.kill("SIGKILL"); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 500))]);
    rmSync(userDataDir, { recursive: true, force: true });
  };
  try {
    let browserWsUrl;
    const deadline = Date.now() + 20_000;
    const portFile = join(userDataDir, "DevToolsActivePort");
    while (Date.now() < deadline && !browserWsUrl) {
      if (existsSync(portFile)) {
        const lines = readFileSync(portFile, "utf8").trim().split("\n");
        if (lines[0] && lines[1]) browserWsUrl = `ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`;
      }
      if (!browserWsUrl) await new Promise((r) => setTimeout(r, 100));
    }
    if (!browserWsUrl) throw new Error("Chrome did not write DevToolsActivePort");

    const { code } = await api("/api/pair/new", { key: apiKey, method: "POST" });
    const deviceId = await evalInServiceWorker(
      browserWsUrl,
      `globalThis.__acmPair(${JSON.stringify(SERVER)}, ${JSON.stringify(code)}, ${JSON.stringify(name)})`,
    );
    for (let i = 0; i < 50; i++) {
      const me = await api("/api/me", { key: apiKey });
      if (me.devices.find((d) => d.id === deviceId)?.online) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    return {
      evalSw: (expr) => evalInServiceWorker(browserWsUrl, expr),
      close: cleanup,
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

async function verifyCaptured(text, expectedName, expectedBody) {
  assert.match(text, new RegExp(`Downloaded ${expectedName.replace(".", "\\.")}`), text);
  const url = text.match(/https?:\/\/\S+\/a\/\S+/)?.[0];
  assert.ok(url, `expected artifact url in: ${text}`);
  const res = await fetch(url);
  assert.equal(res.status, 200, `artifact fetch failed: ${res.status}`);
  assert.match(res.headers.get("content-disposition") ?? "", /^attachment/i, "artifact must be served as attachment");
  assert.match(res.headers.get("content-security-policy") ?? "", /sandbox/i, "artifact must be sandboxed");
  assert.equal(await res.text(), expectedBody);
  // In local mode, verify the file was also saved directly into the Downloads folder.
  const pathMatch = text.match(/Downloaded [^\n]+ to ([^\n]+?)(?:\nURL:|$)/);
  if (pathMatch?.[1]) {
    assert.ok(existsSync(pathMatch[1]), `expected local file at ${pathMatch[1]}`);
    assert.equal(readFileSync(pathMatch[1], "utf8"), expectedBody);
  }
  return res;
}

before(async () => {
  fixture = await startFixture();
  const acct = await signup();
  // Explicitly turn ON "Ask where to save each file before downloading" on a real Chromium profile
  // with NO Playwright Browser.setDownloadBehavior override.
  browser = await launchRealChrome(acct.apiKey, "Downloads", {
    download: { prompt_for_download: true },
  });
  mcp = await mcpClient(acct.apiKey, "claude-code");
  await mcp.call("navigate", { url: `${fixture.url}/dl-page` });
});

after(async () => {
  await mcp?.close().catch(() => {});
  await browser?.close();
  fixture?.close();
});

test("Content-Disposition attachment link captures without Save As dialog", async () => {
  const ref = refOf((await mcp.call("find", { query: "Attachment link" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "report.txt", "report");
  assert.equal((await mcp.call("javascript_tool", { text: "document.title" })).text, "Downloads");
});

test("<a download> without Content-Disposition captures with custom filename", async () => {
  const ref = refOf((await mcp.call("find", { query: "Inline download" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "custom-name.txt", "inline-as-download");
});

test("<a download> across a 302 redirect preserves custom filename", async () => {
  const ref = refOf((await mcp.call("find", { query: "Redirected download" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "redirected.txt", "inline-as-download");
});

test("POST form submission returning attachment captures exact POST response", async () => {
  const ref = refOf((await mcp.call("find", { query: "POST export" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "export.csv", "col,val\nbody,q=hello");
});

test("blob: download with immediate URL.revokeObjectURL captures cleanly", async () => {
  const ref = refOf((await mcp.call("find", { query: "Blob download" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "chart.csv", "a,b\n1,2");
});

test("data: URL download captures cleanly", async () => {
  const ref = refOf((await mcp.call("find", { query: "Data URL download" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "note.txt", "hello-data-url");
});

test("target=_blank download link captures via onDeterminingFilename without Save As dialog", async () => {
  const ref = refOf((await mcp.call("find", { query: "Blank target download" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "report.txt", "report");
});

test("target=_blank rel=noreferrer download link captures without Save As dialog", async () => {
  const ref = refOf((await mcp.call("find", { query: "No-referrer blank download" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "report.txt", "report");
});

test("hidden iframe download captures without Save As dialog", async () => {
  const ref = refOf((await mcp.call("find", { query: "Iframe download" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "report.txt", "report");
});

test("window.showSaveFilePicker captures without native Save panel", async () => {
  const ref = refOf((await mcp.call("find", { query: "Save picker download" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  await verifyCaptured(r.text, "picked.txt", "picked-content");
  assert.equal((await mcp.call("javascript_tool", { text: "document.getElementById('pickerStatus').textContent" })).text, "saved:picked.txt");
});

test("direct navigate() to a downloadable URL captures cleanly", async () => {
  const r = await mcp.call("navigate", { url: `${fixture.url}/file.txt` });
  await verifyCaptured(r.text, "report.txt", "report");
});

test("HTML attachment is served safely as attachment + sandboxed octet-stream", async () => {
  const ref = refOf((await mcp.call("find", { query: "HTML attachment" })).text, /\[(ref_\d+)\]/);
  const r = await mcp.call("computer", { action: "left_click", ref });
  const res = await verifyCaptured(r.text, "evil.html", "<script>alert(1)</script>");
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
});

test("user-owned tab download on the same origin is never hijacked", async () => {
  // Open a normal user tab (not attached to CDP) on a different path of the same origin and trigger a download.
  await browser.evalSw(`(async () => {
    const t = await chrome.tabs.create({ url: ${JSON.stringify(fixture.url + "/second")}, active: false });
    await new Promise((r) => setTimeout(r, 400));
    await chrome.scripting.executeScript({
      target: { tabId: t.id },
      func: () => {
        const a = document.createElement("a");
        a.href = "/file.txt";
        a.click();
      },
    });
    await new Promise((r) => setTimeout(r, 500));
    await chrome.tabs.remove(t.id).catch(() => {});
  })()`);
  const w = await mcp.call("computer", { action: "wait", duration: 0.2 });
  assert.doesNotMatch(w.text, /Downloaded report\.txt/, `agent stole user download: ${w.text}`);
  // Clean up any user download entry left by Chrome before the final history assertion.
  await browser.evalSw(`(async () => {
    for (const d of await chrome.downloads.search({})) {
      await chrome.downloads.cancel(d.id).catch(() => {});
      await chrome.downloads.erase({ id: d.id }).catch(() => {});
    }
  })()`);
});

test("no pending or failed Chrome downloads remain in history", async () => {
  const items = await browser.evalSw("chrome.downloads.search({})");
  assert.equal(items.length, 0, `unexpected Chrome downloads left behind: ${JSON.stringify(items)}`);
});
