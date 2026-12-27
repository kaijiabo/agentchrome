// chrome.debugger wrapper: attaches once per tab, buffers console and network events, tracks dialogs.

export interface ConsoleEntry {
  level: string;
  text: string;
  url?: string;
  ts: number;
}

export interface NetEntry {
  requestId: string;
  url: string;
  method: string;
  type?: string;
  status?: number;
  mimeType?: string;
  failed?: string;
  ts: number;
  durationMs?: number;
}

interface TabState {
  console: ConsoleEntry[];
  network: Map<string, NetEntry>;
  dialog?: { type: string; message: string; defaultPrompt?: string };
  /** Native file picker the page tried to open while interception was on. */
  chooser?: { backendNodeId: number; mode: string; ts: number };
  mainFrameId?: string;
  /** Last top-level document load: HTTP status or network error. */
  doc?: { url: string; status?: number; error?: string; ts: number };
  crashed?: boolean;
  downloads: { name: string; url?: string; ts: number; consumed?: boolean }[];
  opened: { url: string; ts: number; consumed?: boolean }[];
}

const attached = new Set<number>();
const attaching = new Map<number, Promise<void>>();
const tabs = new Map<number, TabState>();
type Listener = (tabId: number, method: string, params: any) => void;
const listeners = new Set<Listener>();

const MAX_ENTRIES = 1000;

function state(tabId: number): TabState {
  let s = tabs.get(tabId);
  if (!s) {
    s = { console: [], network: new Map(), downloads: [], opened: [] };
    tabs.set(tabId, s);
  }
  return s;
}

const fmtArg = (a: any): string => {
  if (!a) return "";
  if (a.type === "string") return a.value;
  if ("value" in a) return JSON.stringify(a.value);
  if (a.unserializableValue) return a.unserializableValue;
  if (a.preview?.properties) {
    const props = a.preview.properties.map((p: any) => `${p.name}: ${p.value}`).join(", ");
    return a.subtype === "array" ? `[${props}]` : `{${props}}`;
  }
  return a.description ?? a.className ?? a.type;
};

chrome.debugger.onEvent.addListener((source, method, params: any) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  const s = state(tabId);
  switch (method) {
    case "Runtime.consoleAPICalled":
      s.console.push({
        level: params.type === "warning" ? "warn" : params.type,
        text: (params.args ?? []).map(fmtArg).join(" "),
        url: params.stackTrace?.callFrames?.[0]?.url,
        ts: Date.now(),
      });
      break;
    case "Runtime.exceptionThrown": {
      const d = params.exceptionDetails;
      s.console.push({ level: "error", text: `Uncaught ${d.exception?.description ?? d.text}`, url: d.url, ts: Date.now() });
      break;
    }
    case "Log.entryAdded":
      s.console.push({ level: params.entry.level === "warning" ? "warn" : params.entry.level, text: params.entry.text, url: params.entry.url, ts: Date.now() });
      break;
    case "Page.frameNavigated":
      if (!params.frame.parentId) {
        s.mainFrameId = params.frame.id;
        s.crashed = false;
      }
      break;
    case "Page.fileChooserOpened":
      s.chooser = { backendNodeId: params.backendNodeId, mode: params.mode, ts: Date.now() };
      break;
    case "Page.windowOpen":
      s.opened.push({ url: params.url, ts: Date.now() });
      if (s.opened.length > 20) s.opened.shift();
      break;
    case "Page.downloadWillBegin":
      s.downloads.push({ name: params.suggestedFilename, url: params.url, ts: Date.now() });
      if (s.downloads.length > 20) s.downloads.shift();
      break;
    case "Inspector.targetCrashed":
      s.crashed = true;
      break;
    case "Network.requestWillBeSent":
      if (params.type === "Document" && (!s.mainFrameId || params.frameId === s.mainFrameId)) {
        s.doc = { url: params.request.url, ts: Date.now() };
      }
      s.network.set(params.requestId, {
        requestId: params.requestId,
        url: params.request.url,
        method: params.request.method,
        type: params.type,
        ts: Date.now(),
      });
      break;
    case "Network.responseReceived": {
      const e = s.network.get(params.requestId);
      if (params.type === "Document" && s.doc && (!s.mainFrameId || params.frameId === s.mainFrameId)) s.doc.status = params.response.status;
      if (e) {
        e.status = params.response.status;
        e.mimeType = params.response.mimeType;
        e.type = params.type ?? e.type;
      }
      break;
    }
    case "Network.loadingFinished": {
      const e = s.network.get(params.requestId);
      if (e) e.durationMs = Date.now() - e.ts;
      break;
    }
    case "Network.loadingFailed": {
      const e = s.network.get(params.requestId);
      if (e) e.failed = params.errorText;
      if (params.type === "Document" && s.doc && e && e.url === s.doc.url && !params.canceled) s.doc.error = params.errorText;
      break;
    }
    case "Page.javascriptDialogOpening":
      s.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt };
      break;
    case "Page.javascriptDialogClosed":
      s.dialog = undefined;
      break;
  }
  if (s.console.length > MAX_ENTRIES) s.console.splice(0, s.console.length - MAX_ENTRIES);
  if (s.network.size > MAX_ENTRIES) {
    const first = s.network.keys().next().value;
    if (first) s.network.delete(first);
  }
  for (const l of listeners) l(tabId, method, params);
});

// Chrome shows one "started debugging this browser" bar per extension, on every tab of every profile, and refuses
// a second bar whose text matches one already showing (ConfirmInfoBarDelegate::EqualsDelegate compares the message).
// So while another install of Agent Chrome with a different extension ID is debugging (the Web Store copy in one
// profile, an unpacked copy in another), Chrome closes our brand-new bar at once and detaches us with reason
// "canceled_by_user", though nobody pressed Cancel. Chrome posts that teardown before it answers the attach, so it
// lands before the reply to our next command. A cancel that arrives while an attach that opened a new bar is still
// unconfirmed is that conflict, not the user: retry for a few seconds (the other bar closes 5 s after its last tab
// detaches), never pause.
const CONFLICT_RETRY_MS = [500, 1000, 2000, 3000];
export const BAR_CONFLICT_MESSAGE =
  'Chrome refused the debugger because another copy of Agent Chrome is debugging this browser right now. Chrome shows only one "Agent Chrome started debugging this browser" bar, so copies with different extension IDs (for example the Chrome Web Store version in one profile and an unpacked copy in another) cannot work at the same time. Retry when the other agent is done, or ask the user to install the same copy in every Chrome profile: https://agentchrome.dev/docs/troubleshooting';
type Probe = { newBar: boolean; reason?: string; notified?: boolean };
/** Attaches being confirmed: whether they opened a new bar, and the detach reason Chrome sent meanwhile. */
const probing = new Map<number, Probe>();
/** Attaches in progress, so Stop and Cancel can end them at once, even mid-wait. */
type Attempt = { cancelled: boolean; wake?: () => void };
const attempts = new Map<number, Attempt>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** End attaches in progress, for every tab or only these: the user pressed Stop or Cancel. */
export function stopAttachRetries(tabIds?: number[]) {
  for (const [tabId, a] of attempts) {
    if (tabIds && !tabIds.includes(tabId)) continue;
    a.cancelled = true;
    a.wake?.();
  }
}

function wait(a: Attempt, ms: number) {
  if (a.cancelled) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      a.wake = undefined;
      resolve();
    };
    const timer = setTimeout(done, ms);
    a.wake = done;
  });
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  attached.delete(source.tabId);
  const probe = probing.get(source.tabId);
  if (probe) {
    // The attach in progress settles it; only an unconfirmed new bar can be the conflict.
    probe.reason ??= reason;
    if (reason !== "canceled_by_user" || probe.newBar) return;
    probe.notified = true;
  }
  if (reason !== "canceled_by_user") return;
  userCancelled(source.tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  usedAt.delete(tabId);
  stopAttachRetries([tabId]);
  tabs.delete(tabId);
});

function userCancelled(tabId: number) {
  userDetached.add(tabId);
  for (const cb of cancelListeners) cb(tabId);
}

export const userDetached = new Set<number>();
const cancelListeners = new Set<(tabId: number) => void>();
const attachListeners = new Set<(tabId: number) => Promise<void> | void>();
/** Called when the user presses Cancel on Chrome's "started debugging this browser" bar. */
export function onUserCancel(cb: (tabId: number) => void) {
  cancelListeners.add(cb);
}
export function onAttach(cb: (tabId: number) => Promise<void> | void) {
  attachListeners.add(cb);
}
export const attachedTabs = () => [...attached];
const usedAt = new Map<number, number>();
/** When the tab last attached or ran a debugger command. */
export const lastUsed = (tabId: number) => usedAt.get(tabId) ?? 0;
export const isAttaching = (tabId: number) => attaching.has(tabId) || detaching.has(tabId);
const detaching = new Map<number, Promise<void>>();
const beforeDetach = new Set<(tabId: number) => Promise<void> | void>();
/** Runs while the tab is still attached, right before the extension lets go of it. */
export function onBeforeDetach(cb: (tabId: number) => Promise<void> | void) {
  beforeDetach.add(cb);
}

export function onCdpEvent(l: Listener) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/**
 * Confirm an attach. A command that succeeds proves the bar stayed, because Chrome runs a conflicting bar's teardown
 * before our next command. The detach event can trail the failed command's reply by a moment.
 */
async function settle(tabId: number, probe: Probe): Promise<"ok" | "conflict" | "detached" | { error: string }> {
  let error = "";
  const ok = await chrome.debugger.sendCommand({ tabId }, "Runtime.enable").then(
    () => true,
    (e) => {
      error = String((e as Error)?.message ?? e);
      return false;
    },
  );
  if (!ok) for (let i = 0; i < 10 && !probe.reason; i++) await sleep(30);
  if (probe.reason) return !ok && probe.newBar && probe.reason === "canceled_by_user" ? "conflict" : "detached";
  return ok ? "ok" : { error };
}

const cancelled = () => new Error("Cancelled");

export async function attach(tabId: number): Promise<void> {
  await detaching.get(tabId);
  const inflight = attaching.get(tabId);
  if (inflight) return inflight;
  if (attached.has(tabId)) {
    usedAt.set(tabId, Date.now());
    return;
  }
  const attempt: Attempt = { cancelled: false };
  attempts.set(tabId, attempt);
  const p = (async () => {
    for (let retry = 0; ; retry++) {
      if (attempt.cancelled) throw cancelled();
      // With no tab attached, Chrome opens a new bar, which another copy's bar can close at once.
      const probe: Probe = { newBar: attached.size === 0 };
      probing.set(tabId, probe);
      let outcome: Awaited<ReturnType<typeof settle>>;
      try {
        // Already attached (our own attach outlived a service worker restart): Chrome opened no new bar.
        if (!(await attachOnce(tabId))) probe.newBar = false;
        outcome = await settle(tabId, probe);
      } finally {
        probing.delete(tabId);
      }
      if (outcome === "ok") {
        if (!attempt.cancelled) break;
        await chrome.debugger.detach({ tabId }).catch(() => {});
        throw cancelled();
      }
      if (outcome === "detached") {
        if (probe.reason === "canceled_by_user") {
          // The user pressed Cancel while we attached; tell everyone unless onDetach already did.
          if (!probe.notified) userCancelled(tabId);
          throw cancelled();
        }
        throw new Error(`The debugger detached from tab ${tabId} (${probe.reason}). Try again.`);
      }
      if (outcome !== "conflict") {
        await chrome.debugger.detach({ tabId }).catch(() => {});
        throw new Error(`Cannot control this tab (${outcome.error || "the debugger does not answer"}). Another debugger, such as DevTools, may be attached.`);
      }
      if (attempt.cancelled) throw cancelled();
      if (retry >= CONFLICT_RETRY_MS.length) throw new Error(BAR_CONFLICT_MESSAGE);
      await wait(attempt, CONFLICT_RETRY_MS[retry]!);
    }
    attached.add(tabId);
    usedAt.set(tabId, Date.now());
    userDetached.delete(tabId);
    await Promise.all([
      chrome.debugger.sendCommand({ tabId }, "Log.enable"),
      chrome.debugger.sendCommand({ tabId }, "Network.enable", { maxTotalBufferSize: 10_000_000 }),
      chrome.debugger.sendCommand({ tabId }, "Page.enable"),
      chrome.debugger.sendCommand({ tabId }, "Inspector.enable"),
      // Keep focus/IntersectionObserver/events responsive in background windows without raising OS focus.
      chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}),
    ]).catch(() => {});
    const tree: any = await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree").catch(() => null);
    if (tree?.frameTree?.frame?.id) state(tabId).mainFrameId = tree.frameTree.frame.id;
    await Promise.all([...attachListeners].map((cb) => Promise.resolve(cb(tabId)).catch(() => {})));
    if (!attached.has(tabId)) throw new Error(userDetached.has(tabId) ? "Cancelled" : `The debugger detached from tab ${tabId}. Try again.`);
  })();
  attaching.set(tabId, p);
  try {
    await p;
  } finally {
    attaching.delete(tabId);
    if (attempts.get(tabId) === attempt) attempts.delete(tabId);
  }
}

/** Attach the debugger. Returns false when it was already attached, so Chrome opened no new bar. */
async function attachOnce(tabId: number): Promise<boolean> {
  try {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (first) {
      // Another extension's frame (password managers, etc.) blocks attaching; it usually goes away
      // when the focused field loses focus. Blur and try once more.
      if (!/chrome-extension/i.test(String((first as Error).message))) throw first;
      await chrome.scripting.executeScript({ target: { tabId }, func: () => (document.activeElement as HTMLElement | null)?.blur?.() }).catch(() => {});
      await sleep(250);
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
      } catch (second) {
        if (!/chrome-extension/i.test(String((second as Error).message))) throw second;
        // Still blocked: remove other extensions' injected frames (1Password, Bitwarden, Grammarly menus...).
        // They come back the next time the user focuses a field.
        await chrome.scripting
          .executeScript({
            target: { tabId, allFrames: true },
            func: () => {
              const sweep = (root: Document | ShadowRoot) => {
                for (const f of Array.from(root.querySelectorAll("iframe"))) if (/^chrome-extension:/i.test(f.getAttribute("src") ?? f.src ?? "")) f.remove();
                for (const el of Array.from(root.querySelectorAll("*"))) if (el.shadowRoot) sweep(el.shadowRoot);
              };
              sweep(document);
              for (const el of Array.from(document.querySelectorAll("com-1password-button, com-1password-menu, com-bitwarden-inline-menu, grammarly-desktop-integration"))) el.remove();
            },
          })
          .catch(() => {});
        await sleep(150);
        await chrome.debugger.attach({ tabId }, "1.3");
      }
    }
    return true;
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (/already attached/i.test(msg)) return false;
    throw new Error(`Cannot control this tab (${msg}). Chrome blocks extensions on chrome:// pages, the Chrome Web Store and other extensions.`);
  }
}

export async function send<T = any>(tabId: number, method: string, params?: Record<string, unknown>): Promise<T> {
  await attach(tabId);
  usedAt.set(tabId, Date.now());
  try {
    return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (/not attached|detached/i.test(msg)) {
      attached.delete(tabId);
      // Let a pending detach event land first (it can trail the reply): after the user's Cancel, never attach again.
      for (let i = 0; i < 10 && !userDetached.has(tabId); i++) await sleep(30);
      if (userDetached.has(tabId)) throw cancelled();
      await attach(tabId);
      return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
    }
    throw new Error(`${method}: ${msg}`);
  }
}

export async function detach(tabId: number) {
  if (!attached.has(tabId) || attaching.has(tabId)) return;
  const running = detaching.get(tabId);
  if (running) return running;
  const p = (async () => {
    for (const cb of beforeDetach) await Promise.resolve(cb(tabId)).catch(() => {});
    attached.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  })();
  detaching.set(tabId, p);
  try {
    await p;
  } finally {
    detaching.delete(tabId);
  }
}

export const consoleOf = (tabId: number) => state(tabId).console;
export const networkOf = (tabId: number) => state(tabId).network;
export const dialogOf = (tabId: number) => state(tabId).dialog;
export const clearDialog = (tabId: number) => (state(tabId).dialog = undefined);
export const isAttached = (tabId: number) => attached.has(tabId);

export const chooserOf = (tabId: number) => state(tabId).chooser;
export const clearChooser = (tabId: number) => (state(tabId).chooser = undefined);
export const docOf = (tabId: number) => state(tabId).doc;
export const crashedOf = (tabId: number) => Boolean(state(tabId).crashed);
export const downloadsOf = (tabId: number) => state(tabId).downloads;
export const openedOf = (tabId: number) => state(tabId).opened;
