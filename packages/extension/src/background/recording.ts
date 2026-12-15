// Video and GIF recording: CDP screencast frames are painted onto a canvas in an offscreen document,
// which encodes them with MediaRecorder (MP4/WebM) or a built-in GIF encoder.
// When macOS occludes a background Chrome window and pauses compositor screencast frames, an adaptive
// Page.captureScreenshot fallback keeps frames flowing smoothly without raising the window.

import * as cdp from "./cdp";
import { isAgentWindow } from "./sessions";
import { getConnection } from "./settings";

interface Rec {
  recId: string;
  kind: "video" | "gif";
  since: number;
  fps: number;
  quality: number;
  showClicks: boolean;
  /** How the cursor looks in the clip: natural (normal arrow/hand/I-beam), agent (blue with name tag) or hidden. */
  cursor: "natural" | "agent" | "hidden";
  lastScreencastAt: number;
  pumping: boolean;
  pumpTimer?: ReturnType<typeof setInterval>;
  capTimer?: ReturnType<typeof setTimeout>;
  stopListen: () => void;
}

const recs = new Map<number, Rec>();

chrome.tabs.onRemoved.addListener((tabId) => {
  const rec = recs.get(tabId);
  if (!rec) return;
  recs.delete(tabId);
  clearInterval(rec.pumpTimer);
  clearTimeout(rec.capTimer);
  rec.stopListen();
  toOffscreen({ type: "rec:cancel", recId: rec.recId }).catch(() => {});
});

let offscreenCreating: Promise<void> | null = null;
async function ensureOffscreen() {
  if (!offscreenCreating) {
    offscreenCreating = (async () => {
      if (!(await chrome.offscreen.hasDocument())) {
        try {
          await chrome.offscreen.createDocument({
            url: "offscreen.html",
            reasons: [chrome.offscreen.Reason.BLOBS],
            justification: "Encode video and GIF recordings of tabs the agent controls.",
          });
        } catch (e) {
          if (!/single offscreen/i.test(String((e as Error)?.message ?? e))) throw e;
        }
      }
      // Wait until offscreen.js has registered its onMessage listener so parallel recordings never race.
      for (let i = 0; i < 20; i++) {
        const pong = await toOffscreen<{ ok?: boolean }>({ type: "rec:ping" }).catch(() => null);
        if (pong?.ok) return;
        await new Promise((r) => setTimeout(r, 25));
      }
    })().finally(() => {
      offscreenCreating = null;
    });
  }
  await offscreenCreating;
}

const toOffscreen = <T = any>(msg: Record<string, unknown>) => chrome.runtime.sendMessage<any, T>({ target: "offscreen", ...msg });

export const recordingOf = (tabId: number) => recs.get(tabId);

export async function startRecording(tabId: number, opts: { kind: "video" | "gif"; fps?: number; format?: string; showClicks?: boolean; cursor?: "natural" | "agent" | "hidden" }) {
  if (recs.has(tabId)) throw new Error("This tab is already recording. Stop it first.");
  await ensureOffscreen();
  const recId = crypto.randomUUID();
  const fps = Math.max(1, Math.min(opts.kind === "gif" ? 10 : 30, opts.fps ?? (opts.kind === "gif" ? 5 : 15)));
  const quality = opts.kind === "gif" ? 60 : 75;
  const started = await toOffscreen<{ ok: boolean; error?: string; mimeType?: string }>({ type: "rec:start", recId, kind: opts.kind, fps, format: opts.format });
  if (!started?.ok) throw new Error(started?.error ?? "Recorder failed to start");

  let stopListen = () => {};
  try {
    // Only activate the tab inside an agent-owned window — never switch tabs inside the user's window.
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active && (await isAgentWindow(tab.windowId))) {
      await chrome.tabs.update(tabId, { active: true });
    }
    const rec: Rec = {
      recId,
      kind: opts.kind,
      since: Date.now(),
      fps,
      quality,
      showClicks: opts.showClicks === true,
      cursor: opts.cursor ?? "natural",
      lastScreencastAt: 0,
      pumping: false,
      stopListen: () => {},
    };
    stopListen = cdp.onCdpEvent((tid, method, params) => {
      if (tid !== tabId || method !== "Page.screencastFrame") return;
      rec.lastScreencastAt = Date.now();
      cdp.send(tabId, "Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
      toOffscreen({ type: "rec:frame", recId, data: params.data, metadata: params.metadata }).catch(() => {});
    });
    rec.stopListen = stopListen;
    await cdp.send(tabId, "Page.startScreencast", {
      format: "jpeg",
      quality,
      maxWidth: opts.kind === "gif" ? 800 : 1600,
      maxHeight: opts.kind === "gif" ? 800 : 1600,
      everyNthFrame: 1,
    });
    // Nudge a first frame even on a static page.
    cdp.send(tabId, "Runtime.evaluate", { expression: "document.body && (document.body.style.outline = document.body.style.outline)" }).catch(() => {});
    // Adaptive fallback: when macOS occludes a background window, Page.startScreencast pauses.
    // Once real screencast frames stall for stallMs, capture at pollMs cadence until screencast resumes.
    const stallMs = Math.max(180, Math.round(1800 / fps));
    const pollMs = Math.max(66, Math.round(1000 / Math.min(fps, 15)));
    let cachedMeta: { deviceWidth: number; deviceHeight: number; offsetTop: number } | undefined;
    rec.pumpTimer = setInterval(async () => {
      if (recs.get(tabId)?.recId !== recId || rec.pumping) return;
      if (Date.now() - rec.lastScreencastAt < stallMs) return;
      rec.pumping = true;
      try {
        if (!cachedMeta) {
          const vp = await cdp.send<{ result?: { value?: { w: number; h: number } } }>(tabId, "Runtime.evaluate", {
            expression: "({w: innerWidth, h: innerHeight})",
            returnByValue: true,
          }).catch(() => null);
          if (vp?.result?.value?.w) cachedMeta = { deviceWidth: vp.result.value.w, deviceHeight: vp.result.value.h, offsetTop: 0 };
        }
        const shot = await Promise.race([
          cdp.send<{ data: string }>(tabId, "Page.captureScreenshot", { format: "jpeg", quality }),
          new Promise<null>((r) => setTimeout(() => r(null), 1500)),
        ]);
        if (shot?.data && recs.get(tabId)?.recId === recId) {
          await toOffscreen({ type: "rec:frame", recId, data: shot.data, metadata: cachedMeta }).catch(() => {});
        }
      } catch {
      } finally {
        rec.pumping = false;
      }
    }, pollMs);
    recs.set(tabId, rec);
    chrome.action.setBadgeText({ tabId, text: "REC" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#E5484D" }).catch(() => {});
    // Hard cap: 10 minutes.
    rec.capTimer = setTimeout(() => {
      if (recs.get(tabId)?.recId === recId) stopRecording(tabId, {}).catch(() => {});
    }, 10 * 60_000);
    return { mimeType: started.mimeType, fps };
  } catch (e) {
    stopListen();
    toOffscreen({ type: "rec:cancel", recId }).catch(() => {});
    throw e;
  }
}

export function noteClick(tabId: number, cssX: number, cssY: number) {
  const rec = recs.get(tabId);
  if (rec?.showClicks) toOffscreen({ type: "rec:click", recId: rec.recId, x: cssX, y: cssY }).catch(() => {});
}

export interface StopResult {
  url?: string;
  path?: string;
  bytes: number;
  durationMs: number;
  mimeType: string;
  frames: number;
  base64?: string;
  downloadId?: number;
  uploadError?: string;
}

export async function stopRecording(tabId: number, opts: { filename?: string; download?: boolean; inline?: boolean }): Promise<StopResult> {
  const rec = recs.get(tabId);
  if (!rec) throw new Error("This tab is not recording.");
  recs.delete(tabId);
  clearInterval(rec.pumpTimer);
  clearTimeout(rec.capTimer);
  chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  rec.stopListen();
  await cdp.send(tabId, "Page.stopScreencast").catch(() => {});
  const conn = await getConnection();
  const ext = rec.kind === "gif" ? "gif" : undefined;
  const res = await toOffscreen<StopResult & { ok: boolean; error?: string; objectUrl?: string; ext: string }>({
    type: "rec:stop",
    recId: rec.recId,
    server: conn.server,
    token: conn.deviceToken,
    filename: opts.filename,
    ext,
    inline: opts.inline,
  });
  if (!res?.ok) throw new Error(res?.error ?? "Recorder failed");
  let downloadId: number | undefined;
  if (opts.download && res.objectUrl) {
    const name = (opts.filename || `agent-recording-${new Date().toISOString().replace(/[:.]/g, "-")}`).replace(/\.(mp4|webm|gif)$/i, "");
    downloadId = await chrome.downloads.download({ url: res.objectUrl, filename: `${name}.${res.ext}`, saveAs: false }).catch(() => undefined);
  }
  return { ...res, downloadId };
}

export function isRecording(tabId: number) {
  return recs.has(tabId);
}

export function recordingSince(tabId: number) {
  return recs.get(tabId)?.since;
}

/** In-page presentation while a tab is recording: no border, pill or name tag; cursor per the recording's choice. */
export function presentationOf(tabId: number): { clean: boolean; skin: "agent" | "natural" | "hidden" } {
  const r = recs.get(tabId);
  if (!r) return { clean: false, skin: "agent" };
  return { clean: r.cursor !== "agent", skin: r.cursor };
}
