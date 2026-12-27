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
// "canceled_by_user", though nobody pressed Cancel. A cancel that lands this soon after we opened a new bar is that
// conflict, not the user: retry for a few seconds (the other bar closes 5 s after its last tab detaches), never pause.
const CONFLICT_WINDOW_MS = 1500;
const CONFLICT_RETRY_MS = [500, 1000, 2000, 3000];
let newBarAt = 0;
const barConflicts = new Set<number>();
export const BAR_CONFLICT_MESSAGE =
  'Chrome refused the debugger because another copy of Agent Chrome is debugging this browser right now. Chrome shows only one "Agent Chrome started debugging this browser" bar, so copies with different extension IDs (for example the Chrome Web Store version in one profile and an unpacked copy in another) cannot work at the same time. Retry when the other agent is done, or ask the user to install the same copy in every Chrome profile: https://agentchrome.dev/docs/troubleshooting';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  attached.delete(source.tabId);
  if (reason !== "canceled_by_user") return;
  if (Date.now() - newBarAt < CONFLICT_WINDOW_MS) {
    barConflicts.add(source.tabId);
    return;
  }
  userDetached.add(source.tabId);
  for (const cb of cancelListeners) cb(source.tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  barConflicts.delete(tabId);
  tabs.delete(tabId);
});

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

export function onCdpEvent(l: Listener) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Attach to the tab. With no tab attached, Chrome opens a new debugging bar, which a conflicting copy can close at once. */
async function debuggerAttach(tabId: number) {
  if (attached.size === 0) newBarAt = Date.now();
  barConflicts.delete(tabId);
  await chrome.debugger.attach({ tabId }, "1.3");
}

/**
 * Chrome posts the bar's teardown before it answers the attach, so it runs before our next command: a command that
 * succeeds proves the bar stayed. The detach event can trail the failed command's reply by a moment.
 */
async function barStayed(tabId: number): Promise<boolean> {
  const ok = await chrome.debugger.sendCommand({ tabId }, "Runtime.enable").then(
    () => true,
    () => false,
  );
  if (ok) return true;
  for (let i = 0; i < 10 && attached.has(tabId) && !barConflicts.has(tabId); i++) await sleep(30);
  return !barConflicts.has(tabId);
}

export async function attach(tabId: number): Promise<void> {
  if (attached.has(tabId)) return;
  const inflight = attaching.get(tabId);
  if (inflight) return inflight;
  const p = (async () => {
    for (let retry = 0; ; retry++) {
      await attachOnce(tabId);
      if (await barStayed(tabId)) break;
      attached.delete(tabId);
      if (retry >= CONFLICT_RETRY_MS.length) throw new Error(BAR_CONFLICT_MESSAGE);
      await sleep(CONFLICT_RETRY_MS[retry]!);
    }
    if (!attached.has(tabId)) throw new Error(`The debugger detached from tab ${tabId}. Try again.`);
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
  })();
  attaching.set(tabId, p);
  try {
    await p;
  } finally {
    attaching.delete(tabId);
  }
}

async function attachOnce(tabId: number): Promise<void> {
  try {
    try {
      await debuggerAttach(tabId);
    } catch (first) {
      // Another extension's frame (password managers, etc.) blocks attaching; it usually goes away
      // when the focused field loses focus. Blur and try once more.
      if (!/chrome-extension/i.test(String((first as Error).message))) throw first;
      await chrome.scripting.executeScript({ target: { tabId }, func: () => (document.activeElement as HTMLElement | null)?.blur?.() }).catch(() => {});
      await sleep(250);
      try {
        await debuggerAttach(tabId);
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
        await debuggerAttach(tabId);
      }
    }
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (!/already attached/i.test(msg)) {
      throw new Error(`Cannot control this tab (${msg}). Chrome blocks extensions on chrome:// pages, the Chrome Web Store and other extensions.`);
    }
  }
  attached.add(tabId);
  userDetached.delete(tabId);
}

export async function send<T = any>(tabId: number, method: string, params?: Record<string, unknown>): Promise<T> {
  await attach(tabId);
  try {
    return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (/not attached|detached/i.test(msg)) {
      attached.delete(tabId);
      await attach(tabId);
      return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
    }
    throw new Error(`${method}: ${msg}`);
  }
}

export async function detach(tabId: number) {
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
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
