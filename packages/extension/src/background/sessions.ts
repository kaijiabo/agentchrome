// Each MCP session owns its own dedicated background Chrome window and tab group per browser profile.
// State lives in storage.local so it survives service-worker restarts, extension updates, and Chrome restarts.

import { agentFor, type SessionInfo } from "@agentchrome/protocol";

export interface SessionState {
  id: string;
  client: string;
  /** Icon key of the agent (claude, codex, gemini, …) or "" when unknown. */
  agent: string;
  /** Group title: the agent's short task name once it sets one, else the agent name. */
  title: string;
  /** Agent name shown on the page overlay and approval prompts, e.g. "Claude Code 2". */
  agentLabel?: string;
  color: `${chrome.tabGroups.Color}`;
  groupId?: number;
  windowId?: number;
  currentTabId?: number;
  /** Work in a private (incognito) window: no cookies or logins from the profile. */
  private?: boolean;
  paused?: boolean;
  /** "stop" (Stop button) or "debugger" (Cancel on Chrome's debugging bar). */
  pausedReason?: string;
  lastActive: number;
}

const COLORS: `${chrome.tabGroups.Color}`[] = ["blue", "cyan", "purple", "green", "orange", "pink", "yellow", "red"];

export function prettyClient(client: string): string {
  return agentFor(client).name;
}

// Serialize mutations to the sessions map and agentWindowIds list so concurrent tool calls never race.
let storageChain: Promise<unknown> = Promise.resolve();
function withStorageLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = storageChain.then(fn, fn);
  storageChain = next.then(() => undefined, () => undefined);
  return next;
}

// Serialize window/tab creation per session so parallel calls from the same session don't spawn duplicate windows,
// while distinct sessions run fully concurrently.
const sessionOpChains = new Map<string, Promise<unknown>>();
function withSessionOpLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = sessionOpChains.get(sessionId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => {
      if (sessionOpChains.get(sessionId) === cleanup) sessionOpChains.delete(sessionId);
    },
    () => {
      if (sessionOpChains.get(sessionId) === cleanup) sessionOpChains.delete(sessionId);
    },
  );
  sessionOpChains.set(sessionId, cleanup);
  return next;
}

let cache: Record<string, SessionState> | null = null;
let agentWindowCache: Set<number> | null = null;

async function loadAgentWindows(): Promise<Set<number>> {
  if (!agentWindowCache) {
    const st = await chrome.storage.local.get(["agentWindowIds", "agentWindowId", "privateWindowId"]);
    const ids = new Set<number>();
    if (Array.isArray(st.agentWindowIds)) for (const id of st.agentWindowIds) if (typeof id === "number") ids.add(id);
    if (typeof st.agentWindowId === "number") ids.add(st.agentWindowId);
    if (typeof st.privateWindowId === "number") ids.add(st.privateWindowId);
    // Prune closed windows against Chrome's live window list.
    const live = new Set((await chrome.windows.getAll().catch(() => [])).map((w) => w.id).filter((id): id is number => id !== undefined));
    for (const id of ids) if (!live.has(id)) ids.delete(id);
    agentWindowCache = ids;
    await saveAgentWindows();
  }
  return agentWindowCache;
}

async function saveAgentWindows() {
  if (!agentWindowCache) return;
  const list = [...agentWindowCache];
  await chrome.storage.local.set({ agentWindowIds: list });
}

async function registerAgentWindow(windowId: number, priv: boolean) {
  await withStorageLock(async () => {
    const ids = await loadAgentWindows();
    ids.add(windowId);
    const key = priv ? "privateWindowId" : "agentWindowId";
    await chrome.storage.local.set({ agentWindowIds: [...ids], [key]: windowId });
  });
}

async function unregisterAgentWindow(windowId: number) {
  await withStorageLock(async () => {
    const ids = await loadAgentWindows();
    if (ids.delete(windowId)) await saveAgentWindows();
    const all = await loadLocked();
    let changed = false;
    for (const s of Object.values(all)) {
      if (s.windowId === windowId) {
        s.windowId = undefined;
        changed = true;
      }
    }
    if (changed) await saveLocked();
  });
}

// Sessions live in storage.local so they survive extension updates, reloads and Chrome restarts.
// Entries are removed once their tab group is gone and they have been idle for a day.
async function loadLocked(): Promise<Record<string, SessionState>> {
  if (!cache) {
    cache = ((await chrome.storage.local.get("sessions")).sessions as Record<string, SessionState>) ?? {};
    await reconcile(cache);
  }
  return cache;
}

async function saveLocked() {
  if (cache) await chrome.storage.local.set({ sessions: cache });
}

/** Drop stale entries and forget groups/tabs/windows that no longer exist. */
async function reconcile(all: Record<string, SessionState>) {
  const liveWinIds = new Set((await chrome.windows.getAll().catch(() => [])).map((w) => w.id).filter((id): id is number => id !== undefined));
  for (const [id, s] of Object.entries(all)) {
    if (s.groupId !== undefined && !(await groupAlive(s.groupId))) s.groupId = undefined;
    if (s.windowId !== undefined && !liveWinIds.has(s.windowId)) s.windowId = undefined;
    // Forget an old session only once its tabs are gone, so the idle sweep can still track open tabs.
    if (s.groupId === undefined && Date.now() - s.lastActive > 86_400_000) {
      delete all[id];
      continue;
    }
    if (s.currentTabId !== undefined && !(await chrome.tabs.get(s.currentTabId).catch(() => null))) s.currentTabId = undefined;
  }
  await chrome.storage.local.set({ sessions: all });
}

chrome.tabGroups.onRemoved.addListener((group) => {
  void withStorageLock(async () => {
    const all = await loadLocked();
    let changed = false;
    for (const s of Object.values(all)) {
      if (s.groupId === group.id) {
        s.groupId = undefined;
        s.currentTabId = undefined;
        changed = true;
      }
    }
    if (changed) await saveLocked();
  });
});

chrome.windows.onRemoved.addListener((windowId) => {
  void unregisterAgentWindow(windowId);
});

// A tab the user opens (Cmd+T, the + button) next to an agent's tab would join that agent's group.
// Take it out, so the user's own tabs never mix with agent tabs.
const NEW_TAB = /^(chrome:\/\/newtab\/?|chrome:\/\/new-tab-page\/?)$/;
async function keepUserTabOut(tab: chrome.tabs.Tab) {
  if (tab.id === undefined || tab.groupId === undefined || tab.groupId < 0) return;
  if (!NEW_TAB.test(tab.pendingUrl || tab.url || "")) return;
  const all = await withStorageLock(loadLocked);
  if (!Object.values(all).some((s) => s.groupId === tab.groupId)) return;
  await chrome.tabs.ungroup(tab.id).catch(() => {});
}
chrome.tabs.onCreated.addListener((tab) => void keepUserTabOut(tab));
chrome.tabs.onUpdated.addListener((_id, change, tab) => {
  if (change.groupId !== undefined) void keepUserTabOut(tab);
});

export async function getSession(info: SessionInfo): Promise<SessionState> {
  return withStorageLock(async () => {
    const all = await loadLocked();
    let s = all[info.id];
    if (!s) {
      const pretty = prettyClient(info.client);
      const sameClient = Object.values(all).filter((x) => x.client === info.client).length;
      s = {
        id: info.id,
        client: info.client,
        agent: agentFor(info.client).key,
        title: sameClient ? `${pretty} ${sameClient + 1}` : pretty,
        agentLabel: sameClient ? `${pretty} ${sameClient + 1}` : pretty,
        color: COLORS[Object.keys(all).length % COLORS.length]!,
        lastActive: Date.now(),
      };
      all[info.id] = s;
      // Forget sessions idle for more than a day.
      for (const [k, v] of Object.entries(all)) if (v.groupId === undefined && Date.now() - v.lastActive > 86_400_000) delete all[k];
    }
    s.lastActive = Date.now();
    await saveLocked();
    return s;
  });
}

export function agentLabel(s: SessionState): string {
  return s.agentLabel ?? s.title;
}

/** Name the session's tab group after the agent's task ("Fix checkout bug"). */
export async function nameGroup(s: SessionState, task: unknown): Promise<void> {
  const name = String(task ?? "").replace(/\s+/g, " ").trim().slice(0, 32);
  if (!name || name === s.title) return;
  s.agentLabel ??= s.title;
  s.title = name;
  if (await groupAlive(s.groupId)) await chrome.tabGroups.update(s.groupId!, { title: name }).catch(() => {});
  await updateSession(s);
}

export async function updateSession(s: SessionState) {
  await withStorageLock(async () => {
    const all = await loadLocked();
    all[s.id] = s;
    await saveLocked();
  });
}

export async function allSessions(): Promise<SessionState[]> {
  return withStorageLock(async () => Object.values(await loadLocked()));
}

export async function sessionsForTab(tabId: number): Promise<SessionState[]> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return (await allSessions()).filter((s) => s.currentTabId === tabId || (tab && s.groupId !== undefined && tab.groupId === s.groupId));
}

async function groupAlive(groupId?: number) {
  if (groupId === undefined || groupId < 0) return false;
  return chrome.tabGroups.get(groupId).then(() => true, () => false);
}

// Each agent session gets its own dedicated background Chrome window (same profile logins, or incognito when private=true).
// Isolating windows per session lets parallel agents screenshot, resize, scroll, and record at the exact same time
// without flipping each other's active tab, shrinking each other's viewport, or interrupting the user's window.
export async function isAgentWindow(windowId: number): Promise<boolean> {
  const ids = await withStorageLock(loadAgentWindows);
  if (ids.has(windowId)) return true;
  const sessions = await allSessions();
  return sessions.some((s) => s.windowId === windowId);
}

// Serialize window creation across sessions so two concurrent launches cannot race on getLastFocused().
let windowCreateChain: Promise<unknown> = Promise.resolve();
function withWindowCreateLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = windowCreateChain.then(fn, fn);
  windowCreateChain = next.then(() => undefined, () => undefined);
  return next;
}

async function createDedicatedWindow(priv: boolean): Promise<{ id: number; blankTabId?: number }> {
  if (priv && !(await chrome.extension.isAllowedIncognitoAccess())) {
    throw new Error(
      `Private windows are turned off for Agent Chrome. Ask the user to open chrome://extensions/?id=${chrome.runtime.id} and turn on "Allow in Incognito", then try again.`,
    );
  }
  return withWindowCreateLock(async () => {
    // Remember whether the user was actively focused inside a non-agent Chrome window right before creation.
    // Never call focused:true if Chrome was NOT focused (that would pull Chrome in front of other desktop apps),
    // and never restore focus to another agent window.
    const prev = await chrome.windows.getLastFocused().catch(() => null);
    const prevIsUserWin = Boolean(prev?.focused && prev.id !== undefined && !(await isAgentWindow(prev.id)));
    const w = await chrome.windows.create({ focused: false, state: "normal", incognito: priv, url: "about:blank" });
    if (!w?.id) throw new Error("Chrome could not open a background agent window.");
    await registerAgentWindow(w.id, priv);
    if (prevIsUserWin && prev!.id !== w.id) {
      const fresh = await chrome.windows.get(w.id).catch(() => null);
      if (fresh?.focused) {
        await chrome.windows.update(prev!.id!, { focused: true }).catch(() => {});
      }
    }
    return { id: w.id, blankTabId: w.tabs?.[0]?.id };
  });
}

async function targetWindow(s: SessionState): Promise<{ id: number; blankTabId?: number }> {
  const priv = Boolean(s.private);
  if (s.windowId !== undefined) {
    const w = await chrome.windows.get(s.windowId).catch(() => null);
    if (w && w.type === "normal" && w.incognito === priv && (await isAgentWindow(w.id!))) return { id: w.id! };
    s.windowId = undefined;
  }
  const created = await createDedicatedWindow(priv);
  s.windowId = created.id;
  await updateSession(s);
  return created;
}

/** Switch a session between normal and private browsing. Switching starts a fresh tab group and window. */
export async function setPrivate(s: SessionState, want: unknown): Promise<void> {
  if (want === undefined || Boolean(want) === Boolean(s.private)) return;
  s.private = Boolean(want);
  s.groupId = undefined;
  s.windowId = undefined;
  s.currentTabId = undefined;
  await updateSession(s);
}

/** Put a tab into the session's group, creating and naming the group when needed. */
export async function ensureInGroup(s: SessionState, tabId: number): Promise<number> {
  const tab = await chrome.tabs.get(tabId);
  const tabInAgentWin = await isAgentWindow(tab.windowId);
  if (await groupAlive(s.groupId)) {
    if (tab.groupId !== s.groupId) {
      const g = await chrome.tabGroups.get(s.groupId!);
      const groupInAgentWin = await isAgentWindow(g.windowId);
      if (g.windowId !== tab.windowId) {
        if (tabInAgentWin && !groupInAgentWin) {
          // Never move a newly created agent-window tab out into a user's window; start the group in the agent window.
          s.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
          await chrome.tabGroups.update(s.groupId, { title: s.title, color: s.color, collapsed: false });
        } else {
          await chrome.tabs.move(tabId, { windowId: g.windowId, index: -1 });
          await chrome.tabs.group({ groupId: s.groupId!, tabIds: [tabId] });
        }
      } else {
        await chrome.tabs.group({ groupId: s.groupId!, tabIds: [tabId] });
      }
    }
  } else {
    s.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(s.groupId, { title: s.title, color: s.color, collapsed: false });
  }
  // Only track the window as the session's own window if it is an agent window (never claim a user window).
  if (tabInAgentWin) s.windowId = tab.windowId;
  await updateSession(s);
  return s.groupId!;
}

async function createTabLocked(s: SessionState, url = "about:blank", active = false): Promise<chrome.tabs.Tab> {
  let windowId: number | undefined;
  let blankTabId: number | undefined;
  // Check an existing live group in an agent window BEFORE targetWindow(s) so we never spawn and leak an unused window.
  if (await groupAlive(s.groupId)) {
    const g = await chrome.tabGroups.get(s.groupId!);
    const gw = await chrome.windows.get(g.windowId).catch(() => null);
    if (gw && gw.type === "normal" && gw.incognito === Boolean(s.private) && (await isAgentWindow(g.windowId))) {
      windowId = g.windowId;
      s.windowId = g.windowId;
    }
  }
  if (windowId === undefined) {
    const target = await targetWindow(s);
    windowId = target.id;
    blankTabId = target.blankTabId;
  }
  // A new agent window opens with one blank tab: use it rather than leaving it behind.
  const tab = blankTabId !== undefined
    ? await chrome.tabs.update(blankTabId, { url, active: true }).then((t) => t!)
    : await chrome.tabs.create({ url, active, windowId });
  await ensureInGroup(s, tab.id!);
  s.currentTabId = tab.id!;
  await updateSession(s);
  return tab;
}

export async function createTab(s: SessionState, url = "about:blank", active = false): Promise<chrome.tabs.Tab> {
  return withSessionOpLock(s.id, () => createTabLocked(s, url, active));
}

/** Ensure this session has at least one tab in its own group without creating duplicates on concurrent calls. */
export async function ensureSessionTabs(s: SessionState): Promise<chrome.tabs.Tab[]> {
  return withSessionOpLock(s.id, async () => {
    let tabs = await groupTabs(s);
    if (tabs.length === 0) {
      await createTabLocked(s);
      tabs = await groupTabs(s);
    }
    return tabs;
  });
}

export async function groupTabs(s: SessionState): Promise<chrome.tabs.Tab[]> {
  if (!(await groupAlive(s.groupId))) return [];
  return chrome.tabs.query({ groupId: s.groupId });
}

async function addAlias(from: number, to: number) {
  await withStorageLock(async () => {
    const { tabAliases = {} } = (await chrome.storage.local.get("tabAliases")) as { tabAliases?: Record<string, number> };
    for (const k of Object.keys(tabAliases)) if (tabAliases[k] === from) tabAliases[k] = to;
    tabAliases[from] = to;
    const keys = Object.keys(tabAliases);
    for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete tabAliases[k];
    await chrome.storage.local.set({ tabAliases });
  });
}

/** The tab's current id, following ids Chrome replaced when it unloaded the tab. */
export async function currentTabId(id: number): Promise<number> {
  if (await chrome.tabs.get(id).then(() => true, () => false)) return id;
  const { tabAliases = {} } = (await chrome.storage.local.get("tabAliases")) as { tabAliases?: Record<string, number> };
  return tabAliases[id] ?? id;
}

/** A tab unloaded by the idle sweep reloads before the agent uses it again. */
async function wake(t: chrome.tabs.Tab): Promise<number> {
  if (t.discarded) {
    await chrome.tabs.reload(t.id!);
    for (let i = 0; i < 100; i++) {
      const now = await chrome.tabs.get(t.id!).catch(() => null);
      if (!now || now.status === "complete") break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return t.id!;
}

/** Resolve which tab a call targets. */
export async function resolveTab(s: SessionState, tabId: unknown, createIfEmpty = true): Promise<number> {
  if (typeof tabId === "number") {
    const t = await chrome.tabs.get(await currentTabId(tabId)).catch(() => {
      throw new Error(`Tab ${tabId} does not exist. Call tabs_context for valid tab IDs.`);
    });
    return wake(t);
  }
  if (s.currentTabId !== undefined) {
    const t = await chrome.tabs.get(s.currentTabId).catch(() => null);
    if (t) return wake(t);
  }
  return withSessionOpLock(s.id, async () => {
    // Re-check inside per-session lock so concurrent calls don't create duplicate initial tabs.
    if (s.currentTabId !== undefined) {
      const t = await chrome.tabs.get(s.currentTabId).catch(() => null);
      if (t) return wake(t);
    }
    const inGroup = await groupTabs(s);
    if (inGroup[0]) {
      s.currentTabId = inGroup[0].id!;
      await updateSession(s);
      return wake(inGroup[0]);
    }
    if (!createIfEmpty) throw new Error("This session has no tabs yet. Call tabs_create or navigate first.");
    return (await createTabLocked(s)).id!;
  });
}

// ---------------- cleanup ----------------
// Agents close their own groups when done (the instructions tell them to). As a safety net that never removes
// anything, idle agent tabs are unloaded from memory; they stay open and reload when used again.
export const IDLE = {
  discardAfterMs: 10 * 60_000,
};

async function userIsViewing(groupId: number): Promise<boolean> {
  const w = await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
  return Boolean(w?.focused && w.tabs?.some((t) => t.active && t.groupId === groupId));
}

/** Returns what it did, for tests and logs. */
export async function sweepIdle(now = Date.now()): Promise<{ discarded: number }> {
  const out = { discarded: 0 };
  const live: SessionState[] = [];
  for (const s of await allSessions()) if (await groupAlive(s.groupId)) live.push(s);
  for (const s of live) {
    if (await userIsViewing(s.groupId!)) continue;
    if (now - s.lastActive > IDLE.discardAfterMs) {
      for (const t of await chrome.tabs.query({ groupId: s.groupId! })) {
        if (t.active || t.discarded || t.audible) continue;
        const d = await chrome.tabs.discard(t.id!).catch(() => undefined);
        if (!d) continue;
        out.discarded++;
        // Chrome can give an unloaded tab a new id: keep the agent's old id working.
        if (d.id !== t.id) {
          await addAlias(t.id!, d.id!);
          if (s.currentTabId === t.id) {
            s.currentTabId = d.id;
            await updateSession(s);
          }
        }
      }
    }
  }
  return out;
}
