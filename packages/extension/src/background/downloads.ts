// Automatic download capture for agent-controlled tabs.
// Prevents Chrome's native "Save As" dialog (even when "Ask where to save each file before downloading"
// is turned on) and delivers the captured file via /api/artifacts (saved directly to ~/Downloads in
// local mode, or uploaded as a 7-day artifact URL in cloud mode). User-owned tabs are never touched.

import * as cdp from "./cdp";
import { getConnection } from "./settings";

export interface CapturedDownload {
  id: string;
  tabId: number;
  name: string;
  mimeType: string;
  bytes: number;
  url?: string;
  path?: string;
  error?: string;
  ts: number;
  reported?: boolean;
}

const MAX_CAPTURE_BYTES = 90 * 1024 * 1024; // stay safely under the 95 MB server artifact limit
const MAX_HISTORY = 40;

const captured = new Map<number, CapturedDownload[]>();
const pending = new Map<number, Set<Promise<void>>>();
const pendingDetermining = new Map<number, { promise: Promise<void>; done: () => void }>();
const downloadUrls = new Map<number, string>();
const abortedByUs = new Map<string, number>();
const downloadIntents = new Map<number, { url: string; filename: string; ts: number }[]>();
const openedTabs = new Map<number, { openerTabId: number; urls: Set<string>; ts: number }>();
const recentAgentActivity = new Map<number, number>();
const chunkBuffers = new Map<string, { tabId: number; name: string; mimeType: string; chunks: string[]; receivedBytes: number; done: () => void }>();

// MIME types that Chrome always downloads rather than rendering inline.
const DOWNLOAD_MIMES = new Set([
  "application/octet-stream",
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-bzip2",
  "application/x-xz",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/vnd.rar",
  "application/x-apple-diskimage",
  "application/x-msdownload",
  "application/x-msi",
  "application/vnd.ms-excel",
  "application/msword",
  "application/vnd.ms-powerpoint",
  "text/csv",
  "application/csv",
  "application/x-sh",
  "application/java-archive",
  "application/vnd.android.package-archive",
  "application/x-debian-package",
  "application/x-rpm",
  "application/x-iso9660-image",
  "application/pkcs8",
  "application/x-pem-file",
  "application/x-pkcs12",
  "text/calendar",
  "text/vcard",
]);

function isDownloadMime(mime: string): boolean {
  const clean = mime.split(";")[0]!.trim().toLowerCase();
  if (!clean) return false;
  if (DOWNLOAD_MIMES.has(clean)) return true;
  if (clean.startsWith("application/vnd.openxmlformats-officedocument.")) return true;
  if (clean.startsWith("application/vnd.oasis.opendocument.")) return true;
  return false;
}

const MIME_EXT: Record<string, string> = {
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/json": ".json",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

function sanitizeName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, "_").replace(/^\.+/, "").trim();
  return cleaned.slice(0, 180) || "download.bin";
}

function filenameFromDisposition(header: string): string | undefined {
  if (!header) return undefined;
  const star = header.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^["']|["']$/g, ""));
    } catch {}
  }
  const quoted = header.match(/filename\s*=\s*"([^"]+)"/i);
  if (quoted?.[1]) return quoted[1];
  const bare = header.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (bare?.[1]) return bare[1].trim().replace(/^["']|["']$/g, "");
  return undefined;
}

function filenameFromUrl(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol === "data:" || u.protocol === "blob:") return undefined;
    const seg = u.pathname.split("/").filter(Boolean).pop();
    if (!seg) return undefined;
    return decodeURIComponent(seg);
  } catch {
    return undefined;
  }
}

function pickFilename(opts: { disposition?: string; intent?: string; url?: string; mimeType?: string }): string {
  const candidate = filenameFromDisposition(opts.disposition ?? "") || opts.intent || filenameFromUrl(opts.url ?? "");
  if (candidate) return sanitizeName(candidate);
  const ext = MIME_EXT[(opts.mimeType ?? "").split(";")[0]!.trim().toLowerCase()] ?? ".bin";
  return `download${ext}`;
}

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function headerValue(headers: { name: string; value: string }[] | undefined, name: string): string {
  if (!headers) return "";
  const lower = name.toLowerCase();
  for (const h of headers) if (h.name.toLowerCase() === lower) return h.value;
  return "";
}

function addCaptured(tabId: number, entry: CapturedDownload) {
  let list = captured.get(tabId);
  if (!list) {
    list = [];
    captured.set(tabId, list);
  }
  list.push(entry);
  if (list.length > MAX_HISTORY) list.shift();
}

function trackPending(tabId: number, p: Promise<void>) {
  let set = pending.get(tabId);
  if (!set) {
    set = new Set();
    pending.set(tabId, set);
  }
  set.add(p);
  p.finally(() => {
    set?.delete(p);
    if (set && set.size === 0) pending.delete(tabId);
  });
}

const stripHash = (u: string) => u.split("#")[0]!;

function pushIntent(tabId: number, url: string, filename: string) {
  const key = stripHash(url);
  const now = Date.now();
  const prev = (downloadIntents.get(tabId) ?? []).filter((x) => now - x.ts < 15_000 && x.url !== key);
  prev.push({ url: key, filename, ts: now });
  downloadIntents.set(tabId, prev);
}

function matchIntent(tabId: number, url: string): { url: string; filename: string } | undefined {
  const list = downloadIntents.get(tabId);
  if (!list?.length) return undefined;
  const key = stripHash(url);
  const now = Date.now();
  return list.find((x) => now - x.ts < 15_000 && x.url === key);
}

function consumeIntent(tabId: number, url: string) {
  const list = downloadIntents.get(tabId);
  if (!list) return;
  const key = stripHash(url);
  const rest = list.filter((x) => x.url !== key);
  if (rest.length) downloadIntents.set(tabId, rest);
  else downloadIntents.delete(tabId);
}

async function uploadCaptured(tabId: number, bytes: Uint8Array<ArrayBuffer>, name: string, mimeType: string) {
  const cleanMime = mimeType.split(";")[0]!.trim() || "application/octet-stream";
  const safeName = sanitizeName(name);
  const id = crypto.randomUUID().slice(0, 8);
  const ts = Date.now();
  if (bytes.byteLength > MAX_CAPTURE_BYTES) {
    addCaptured(tabId, { id, tabId, name: safeName, mimeType: cleanMime, bytes: bytes.byteLength, error: `File is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB (limit ${(MAX_CAPTURE_BYTES / 1024 / 1024).toFixed(0)} MB).`, ts });
    return;
  }
  try {
    const c = await getConnection();
    if (!c.server || !c.deviceToken) throw new Error("Not paired");
    const res = await fetch(`${c.server}/api/artifacts?kind=download&name=${encodeURIComponent(safeName)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${c.deviceToken}`, "content-type": cleanMime },
      body: new Blob([bytes], { type: cleanMime }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const saved = (await res.json()) as { url?: string; path?: string };
    addCaptured(tabId, { id, tabId, name: safeName, mimeType: cleanMime, bytes: bytes.byteLength, url: saved.url, path: saved.path, ts });
  } catch (e) {
    addCaptured(tabId, { id, tabId, name: safeName, mimeType: cleanMime, bytes: bytes.byteLength, error: String((e as Error)?.message ?? e), ts });
  }
}

// Page-world hook installed ONLY on attached agent tabs via Page.addScriptToEvaluateOnNewDocument.
// Captures blob:/data: <a download> triggers (even when URL.revokeObjectURL runs synchronously or
// strict CSP blocks fetch("data:...")), notifies Fetch interception of HTTP <a download> intents,
// and shims window.showSaveFilePicker.
export const PAGE_DOWNLOAD_HOOK = `(() => {
  if (window.__acmDlHooked) return;
  window.__acmDlHooked = true;
  // Off once the extension lets go of the tab: downloads then go through Chrome as usual.
  window.__acmDlActive = true;
  const MAX_BYTES = ${MAX_CAPTURE_BYTES};
  const blobs = new Map();
  const origCreate = URL.createObjectURL.bind(URL);
  URL.createObjectURL = function(obj) {
    const u = origCreate(obj);
    if (obj instanceof Blob) {
      blobs.set(u, { blob: obj, ts: Date.now() });
      if (blobs.size > 25) {
        const first = blobs.keys().next().value;
        if (first) blobs.delete(first);
      }
      const cutoff = Date.now() - 60000;
      for (const [k, v] of blobs) if (v.ts < cutoff) blobs.delete(k);
    }
    return u;
  };

  function streamBytes(send, id, buf, mimeType) {
    if (buf.byteLength > MAX_BYTES) {
      send(JSON.stringify({ kind: "end", id, mimeType, error: "File is " + (buf.byteLength / 1048576).toFixed(1) + " MB (limit " + (MAX_BYTES / 1048576).toFixed(0) + " MB)." }));
      return;
    }
    const CHUNK = 1500000; // multiple of 3 bytes for clean base64 chunks (~2 MB encoded)
    for (let off = 0; off < buf.byteLength; off += CHUNK) {
      const slice = buf.subarray(off, Math.min(off + CHUNK, buf.byteLength));
      let bin = "";
      for (let i = 0; i < slice.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, slice.subarray(i, i + 0x8000));
      }
      send(JSON.stringify({ kind: "chunk", id, b64: btoa(bin) }));
    }
    send(JSON.stringify({ kind: "end", id, mimeType }));
  }

  function sendBlob(blob, filename) {
    const send = window.__acmDownload;
    if (typeof send !== "function") return false;
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const mimeType = blob.type || "application/octet-stream";
    send(JSON.stringify({ kind: "start", id, name: filename || "", mimeType }));
    if (blob.size > MAX_BYTES) {
      send(JSON.stringify({ kind: "end", id, mimeType, error: "File is " + (blob.size / 1048576).toFixed(1) + " MB (limit " + (MAX_BYTES / 1048576).toFixed(0) + " MB)." }));
      return true;
    }
    return blob.arrayBuffer().then((ab) => {
      streamBytes(send, id, new Uint8Array(ab), mimeType);
      return true;
    }).catch((err) => {
      send(JSON.stringify({ kind: "end", id, error: String(err && err.message || err) }));
      return false;
    });
  }

  function decodeDataUrl(href) {
    const comma = href.indexOf(",");
    if (comma < 0) throw new Error("Malformed data URL");
    const meta = href.slice(5, comma);
    const body = href.slice(comma + 1);
    const parts = meta.split(";").filter(Boolean);
    const isBase64 = parts.some((p) => p.toLowerCase() === "base64");
    const first = parts[0] || "";
    const mimeType = first.includes("/") ? first : "text/plain";
    if (isBase64) {
      const bin = atob(body.replace(/\\s+/g, ""));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return { bytes, mimeType };
    }
    return { bytes: new TextEncoder().encode(decodeURIComponent(body)), mimeType };
  }

  function captureDataOrBlob(href, filename) {
    const send = window.__acmDownload;
    if (typeof send !== "function") return false;
    if (href.startsWith("data:")) {
      const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      send(JSON.stringify({ kind: "start", id, name: filename || "", mimeType: "application/octet-stream" }));
      try {
        const { bytes, mimeType } = decodeDataUrl(href);
        streamBytes(send, id, bytes, mimeType);
      } catch (err) {
        send(JSON.stringify({ kind: "end", id, error: String(err && err.message || err) }));
      }
      return true;
    }
    if (href.startsWith("blob:")) {
      const cached = blobs.get(href)?.blob;
      if (cached) {
        void sendBlob(cached, filename);
        return true;
      }
    }
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    send(JSON.stringify({ kind: "start", id, name: filename || "", mimeType: "application/octet-stream" }));
    fetch(href).then((r) => r.blob()).then(async (blob) => {
      const mimeType = blob.type || "application/octet-stream";
      if (blob.size > MAX_BYTES) {
        send(JSON.stringify({ kind: "end", id, mimeType, error: "File is " + (blob.size / 1048576).toFixed(1) + " MB (limit " + (MAX_BYTES / 1048576).toFixed(0) + " MB)." }));
        return;
      }
      streamBytes(send, id, new Uint8Array(await blob.arrayBuffer()), mimeType);
    }).catch((err) => {
      send(JSON.stringify({ kind: "end", id, error: String(err && err.message || err) }));
    });
    return true;
  }

  function handleAnchor(a) {
    if (window.__acmDlActive === false) return false;
    if (!a || typeof a.hasAttribute !== "function" || !a.hasAttribute("download")) return false;
    const rawHref = a.getAttribute("href") || "";
    const href = a.href || rawHref;
    const filename = a.getAttribute("download") || "";
    if (!href) return false;
    if (href.startsWith("blob:") || href.startsWith("data:")) {
      return captureDataOrBlob(href, filename);
    }
    if (/^https?:/i.test(href) && typeof window.__acmDownloadIntent === "function") {
      try { window.__acmDownloadIntent(JSON.stringify({ url: href, filename })); } catch {}
    }
    return false;
  }

  document.addEventListener("click", (e) => {
    if (e.defaultPrevented) return;
    const path = typeof e.composedPath === "function" ? e.composedPath() : [];
    const a = path.find((n) => n && n.tagName === "A" && typeof n.hasAttribute === "function" && n.hasAttribute("download"))
      || (e.target && e.target.closest ? e.target.closest("a[download]") : null);
    if (a && handleAnchor(a)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, false);

  const origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function() {
    if (handleAnchor(this)) return;
    return origClick.apply(this, arguments);
  };

  if (typeof window.showSaveFilePicker === "function" || "showSaveFilePicker" in window) {
    const origPicker = window.showSaveFilePicker;
    window.showSaveFilePicker = async function(options) {
      if (window.__acmDlActive === false && typeof origPicker === "function") return origPicker.apply(window, arguments);
      const suggestedName = (options && options.suggestedName) || "download";
      const types = options && Array.isArray(options.types) ? options.types : [];
      let defaultMime = "application/octet-stream";
      if (types[0] && types[0].accept) {
        const firstMime = Object.keys(types[0].accept)[0];
        if (firstMime) defaultMime = firstMime;
      }
      return {
        kind: "file",
        name: suggestedName,
        isSameEntry: async (other) => other && other.name === suggestedName,
        queryPermission: async () => "granted",
        requestPermission: async () => "granted",
        getFile: async () => new File([], suggestedName, { type: defaultMime }),
        createWritable: async () => {
          let buf = new Uint8Array(0);
          let pos = 0;
          const toBytes = async (data) => {
            if (typeof data === "string") return new TextEncoder().encode(data);
            if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
            if (data instanceof ArrayBuffer) return new Uint8Array(data);
            if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            return new Uint8Array(0);
          };
          const writeAt = (bytes, at) => {
            const end = at + bytes.byteLength;
            if (end > buf.byteLength) {
              const next = new Uint8Array(end);
              next.set(buf);
              buf = next;
            }
            buf.set(bytes, at);
            pos = end;
          };
          return {
            locked: false,
            write: async (chunk) => {
              if (chunk && typeof chunk === "object" && !(chunk instanceof Blob) && !(chunk instanceof ArrayBuffer) && !ArrayBuffer.isView(chunk) && "type" in chunk) {
                if (chunk.type === "seek") { pos = Math.max(0, Number(chunk.position) || 0); return; }
                if (chunk.type === "truncate") {
                  const sz = Math.max(0, Number(chunk.size) || 0);
                  const next = new Uint8Array(sz);
                  next.set(buf.subarray(0, Math.min(sz, buf.byteLength)));
                  buf = next;
                  pos = Math.min(pos, sz);
                  return;
                }
                if (chunk.type === "write") {
                  const at = typeof chunk.position === "number" ? chunk.position : pos;
                  writeAt(await toBytes(chunk.data), at);
                  return;
                }
              }
              writeAt(await toBytes(chunk), pos);
            },
            seek: async (p) => { pos = Math.max(0, Number(p) || 0); },
            truncate: async (sz) => {
              const n = Math.max(0, Number(sz) || 0);
              const next = new Uint8Array(n);
              next.set(buf.subarray(0, Math.min(n, buf.byteLength)));
              buf = next;
              pos = Math.min(pos, n);
            },
            close: async () => {
              await sendBlob(new Blob([buf], { type: defaultMime }), suggestedName);
            },
            abort: async () => {},
          };
        },
      };
    };
  }
})();`;

/** Enable download interception on a newly attached agent tab. */
export async function enableOnTab(tabId: number): Promise<void> {
  await Promise.all([
    chrome.debugger.sendCommand({ tabId }, "Fetch.enable", {
      patterns: [
        { requestStage: "Response", resourceType: "Document" },
        { requestStage: "Response", resourceType: "Other" },
      ],
    }),
    chrome.debugger.sendCommand({ tabId }, "Runtime.addBinding", { name: "__acmDownload" }),
    chrome.debugger.sendCommand({ tabId }, "Runtime.addBinding", { name: "__acmDownloadIntent" }),
    chrome.debugger.sendCommand({ tabId }, "Page.addScriptToEvaluateOnNewDocument", { source: PAGE_DOWNLOAD_HOOK }),
    chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: PAGE_DOWNLOAD_HOOK }),
  ]).catch(() => {});
  await setHookActive(tabId, true);
}

/** Turn the page download hook on or off in every frame (Runtime.evaluate alone reaches only the top frame). */
async function setHookActive(tabId: number, on: boolean) {
  await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: `window.__acmDlActive = ${on}` }).catch(() => {});
  await chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: (active: boolean) => {
        if ("__acmDlActive" in window) (window as any).__acmDlActive = active;
      },
      args: [on],
    })
    .catch(() => {});
}

// The page hook outlives the debugger in the current documents: turn it off before letting go of the tab.
cdp.onBeforeDetach((tabId) => setHookActive(tabId, false));

/** Handle CDP Fetch.requestPaused and Runtime.bindingCalled events on attached agent tabs. */
export function handleCdpEvent(tabId: number, method: string, params: any) {
  if (method === "Fetch.requestPaused") {
    void onFetchPaused(tabId, params);
    return;
  }
  if (method === "Runtime.bindingCalled") {
    if (params.name === "__acmDownloadIntent") {
      try {
        const d = JSON.parse(String(params.payload ?? "{}"));
        if (d.url) pushIntent(tabId, String(d.url), String(d.filename ?? ""));
      } catch {}
      return;
    }
    if (params.name === "__acmDownload") {
      onBindingDownload(tabId, String(params.payload ?? ""));
      return;
    }
  }
}

async function onFetchPaused(tabId: number, params: any) {
  const requestId = String(params.requestId ?? "");
  const cont = () => chrome.debugger.sendCommand({ tabId }, "Fetch.continueResponse", { requestId }).catch(() => {});
  try {
    const status = Number(params.responseStatusCode ?? 0);
    const reqUrl = String(params.request?.url ?? "");
    const reqMethod = String(params.request?.method ?? "GET").toUpperCase();
    const headers: { name: string; value: string }[] = Array.isArray(params.responseHeaders) ? params.responseHeaders : [];

    // Propagate <a download> intent across HTTP redirects so the final 200 response still captures.
    if (status >= 300 && status < 400) {
      const intent = matchIntent(tabId, reqUrl);
      const loc = headerValue(headers, "location");
      if (intent && loc) {
        try {
          pushIntent(tabId, new URL(loc, reqUrl).href, intent.filename);
        } catch {}
      }
      await cont();
      return;
    }

    if (status < 200 || status >= 300 || status === 204 || reqMethod === "HEAD") {
      await cont();
      return;
    }

    const disp = headerValue(headers, "content-disposition");
    const mime = headerValue(headers, "content-type");
    const resourceType = String(params.resourceType ?? "");
    const isAttachment = /^\s*attachment\b/i.test(disp);
    const isInline = /^\s*inline\b/i.test(disp);
    const intent = matchIntent(tabId, reqUrl);
    // Only sniff binary/download MIME types on Document navigations; for Other subresources (e.g. favicons)
    // require an explicit Content-Disposition: attachment or an <a download> intent.
    const isDownload = isAttachment || Boolean(intent) || (resourceType === "Document" && !isInline && isDownloadMime(mime));

    if (!isDownload) {
      await cont();
      return;
    }

    const len = Number(headerValue(headers, "content-length") || 0);
    if (len > MAX_CAPTURE_BYTES) {
      // Too large to buffer in extension memory; let Chrome's native download handle it.
      consumeIntent(tabId, reqUrl);
      await cont();
      return;
    }

    const filename = pickFilename({ disposition: disp, intent: intent?.filename, url: reqUrl, mimeType: mime });
    consumeIntent(tabId, reqUrl);
    abortedByUs.set(reqUrl, Date.now());
    const cutoff = Date.now() - 30_000;
    for (const [u, t] of abortedByUs) if (t < cutoff) abortedByUs.delete(u);

    const job = (async () => {
      try {
        const res = (await chrome.debugger.sendCommand({ tabId }, "Fetch.getResponseBody", { requestId })) as { body: string; base64Encoded: boolean };
        // Abort the browser navigation cleanly so Chrome stays on the current page and never opens Save As.
        await chrome.debugger.sendCommand({ tabId }, "Fetch.failRequest", { requestId, errorReason: "Aborted" }).catch(() => {});
        const bytes: Uint8Array<ArrayBuffer> = res.base64Encoded ? b64ToBytes(res.body) : new Uint8Array(new TextEncoder().encode(res.body));
        await uploadCaptured(tabId, bytes, filename, mime || "application/octet-stream");
      } catch {
        // Never leave a paused Fetch request hanging.
        await cont();
      }
    })();
    trackPending(tabId, job);
    await job;
  } catch {
    await cont();
  }
}

function onBindingDownload(tabId: number, payload: string) {
  let msg: any;
  try {
    msg = JSON.parse(payload);
  } catch {
    return;
  }
  const id = String(msg.id ?? "");
  if (!id) return;
  if (msg.kind === "start") {
    let resolveDone!: () => void;
    const p = new Promise<void>((r) => (resolveDone = r));
    trackPending(tabId, p);
    chunkBuffers.set(id, {
      tabId,
      name: String(msg.name || ""),
      mimeType: String(msg.mimeType || "application/octet-stream"),
      chunks: [],
      receivedBytes: 0,
      done: resolveDone,
    });
    // Safety timeout in case a page closes mid-transfer.
    setTimeout(() => {
      const b = chunkBuffers.get(id);
      if (b) {
        chunkBuffers.delete(id);
        b.done();
      }
    }, 30_000);
    return;
  }
  const entry = chunkBuffers.get(id);
  if (!entry) return;
  if (msg.kind === "chunk" && typeof msg.b64 === "string") {
    entry.receivedBytes += Math.floor((msg.b64.length * 3) / 4);
    if (entry.receivedBytes > MAX_CAPTURE_BYTES) {
      chunkBuffers.delete(id);
      const filename = pickFilename({ intent: entry.name, mimeType: entry.mimeType });
      addCaptured(entry.tabId, {
        id: id.slice(0, 8),
        tabId: entry.tabId,
        name: filename,
        mimeType: entry.mimeType,
        bytes: entry.receivedBytes,
        error: `File exceeds ${(MAX_CAPTURE_BYTES / 1024 / 1024).toFixed(0)} MB limit.`,
        ts: Date.now(),
      });
      entry.done();
      return;
    }
    entry.chunks.push(msg.b64);
    return;
  }
  if (msg.kind === "end") {
    chunkBuffers.delete(id);
    if (msg.error) {
      const filename = pickFilename({ intent: entry.name, mimeType: entry.mimeType });
      addCaptured(entry.tabId, { id: id.slice(0, 8), tabId: entry.tabId, name: filename, mimeType: entry.mimeType, bytes: 0, error: String(msg.error), ts: Date.now() });
      entry.done();
      return;
    }
    const mimeType = typeof msg.mimeType === "string" && msg.mimeType ? msg.mimeType : entry.mimeType;
    const job = (async () => {
      try {
        const parts = entry.chunks.map(b64ToBytes);
        const total = parts.reduce((n, p) => n + p.byteLength, 0);
        const merged = new Uint8Array(new ArrayBuffer(total));
        let off = 0;
        for (const p of parts) {
          merged.set(p, off);
          off += p.byteLength;
        }
        const filename = pickFilename({ intent: entry.name, mimeType });
        await uploadCaptured(entry.tabId, merged, filename, mimeType);
      } finally {
        entry.done();
      }
    })();
    trackPending(tabId, job);
  }
}

/** Track tabs opened from an agent tab so Layer 3 catches target="_blank" downloads. */
export function noteAgentOpenedTab(tabId: number, openerTabId: number, url?: string) {
  const existing = openedTabs.get(tabId);
  if (existing) {
    if (url) existing.urls.add(url);
    existing.ts = Date.now();
  } else {
    const urls = new Set<string>();
    if (url) urls.add(url);
    openedTabs.set(tabId, { openerTabId, urls, ts: Date.now() });
  }
  const cutoff = Date.now() - 30_000;
  for (const [k, v] of openedTabs) if (v.ts < cutoff) openedTabs.delete(k);
}

export function noteTabUrl(tabId: number, url?: string) {
  if (!url) return;
  const e = openedTabs.get(tabId);
  if (e) e.urls.add(url);
}

export function noteAgentActivity(tabId: number) {
  recentAgentActivity.set(tabId, Date.now());
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function consumeTabSignals(tabId: number, urls: Set<string>) {
  for (const d of cdp.downloadsOf(tabId)) if (d.url && urls.has(d.url)) d.consumed = true;
  for (const o of cdp.openedOf(tabId)) if (o.url && urls.has(o.url)) o.consumed = true;
  for (const [openedTabId, info] of openedTabs) {
    if (info.openerTabId !== tabId) continue;
    if (info.urls.size === 0 || [...urls].some((u) => info.urls.has(u))) openedTabs.delete(openedTabId);
  }
}

/** Resolve which attached agent tab initiated a Chrome DownloadItem, or undefined if it belongs to the user. */
async function matchAgentTab(item: chrome.downloads.DownloadItem): Promise<number | undefined> {
  if (item.byExtensionId) return undefined; // Never intercept extension-initiated downloads (e.g. stopRecording).
  const now = Date.now();
  const urls = new Set([item.url, item.finalUrl].filter(Boolean));

  // 1. Exact URL match from Page.downloadWillBegin on an attached agent tab.
  for (const tabId of cdp.attachedTabs()) {
    const dls = cdp.downloadsOf(tabId);
    if (dls.some((d) => !d.consumed && now - d.ts < 15_000 && Boolean(d.url) && urls.has(d.url!))) {
      consumeTabSignals(tabId, urls);
      return tabId;
    }
  }

  // 2. Exact URL match against a tab opened by an agent tab (e.g. <a target="_blank"> or window.open).
  for (const [, info] of openedTabs) {
    if (now - info.ts > 20_000) continue;
    for (const u of urls) {
      if (info.urls.has(u)) {
        consumeTabSignals(info.openerTabId, urls);
        return info.openerTabId;
      }
    }
  }
  for (const tabId of cdp.attachedTabs()) {
    const opened = cdp.openedOf(tabId);
    if (opened.some((o) => !o.consumed && now - o.ts < 15_000 && Boolean(o.url) && urls.has(o.url))) {
      consumeTabSignals(tabId, urls);
      return tabId;
    }
  }

  // 3. Exact full-URL referrer match against an attached tab with recent agent activity.
  // Avoid matching origin-only referrers (path "/") on cross-origin downloads because Chrome's default
  // strict-origin-when-cross-origin policy strips paths from user tabs on the same origin.
  if (item.referrer) {
    let isOriginOnly = false;
    try {
      const u = new URL(item.referrer);
      isOriginOnly = u.pathname === "/" && !u.search;
    } catch {}
    const targetUrl = item.finalUrl || item.url;
    if (!isOriginOnly || sameOrigin(item.referrer, targetUrl)) {
      for (const tabId of cdp.attachedTabs()) {
        const act = recentAgentActivity.get(tabId) ?? 0;
        if (now - act > 15_000) continue;
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab?.url && tab.url === item.referrer) {
          consumeTabSignals(tabId, urls);
          return tabId;
        }
      }
    }
  }

  // 4. Consume a single blank tab opened by an attached agent tab (handles target="_blank" rel="noreferrer"
  // whose transient download tab never received a pendingUrl before Chrome turned it into a download).
  for (const [openedTabId, info] of openedTabs) {
    if (now - info.ts > 5_000) continue;
    const act = recentAgentActivity.get(info.openerTabId) ?? 0;
    if (info.urls.size === 0 && now - act < 5_000) {
      openedTabs.delete(openedTabId);
      consumeTabSignals(info.openerTabId, urls);
      return info.openerTabId;
    }
  }
  return undefined;
}

function finishDetermining(downloadId: number) {
  const entry = pendingDetermining.get(downloadId);
  if (!entry) return;
  pendingDetermining.delete(downloadId);
  entry.done();
}

// Track newly created Chrome downloads synchronously so awaitNotes never races ahead of onDeterminingFilename.
chrome.downloads?.onCreated?.addListener((item) => {
  if (item.byExtensionId) return;
  const itemUrl = item.finalUrl || item.url;
  if (itemUrl) downloadUrls.set(item.id, itemUrl);
  if (cdp.attachedTabs().length === 0 && openedTabs.size === 0) return;
  let done!: () => void;
  const promise = new Promise<void>((r) => (done = r));
  pendingDetermining.set(item.id, { promise, done });
  setTimeout(() => finishDetermining(item.id), 2_000);
});

// Immediately release pendingDetermining when a download finishes or is aborted by Layer 1,
// and erase Chrome's interrupted history entry for downloads we deliberately aborted in Fetch.
chrome.downloads?.onChanged?.addListener((delta) => {
  const st = delta.state?.current;
  if (st !== "interrupted" && st !== "complete") return;
  finishDetermining(delta.id);
  const url = downloadUrls.get(delta.id);
  downloadUrls.delete(delta.id);
  if (st === "interrupted" && url) {
    const abortedAt = abortedByUs.get(url);
    if (abortedAt && Date.now() - abortedAt < 15_000) {
      chrome.downloads.erase({ id: delta.id }).catch(() => {});
    }
  }
});

// Layer 3 safety net: fires BEFORE Chrome opens the Save As dialog.
// Cancels matched agent downloads and fetches them directly (with profile cookies) into /api/artifacts.
chrome.downloads?.onDeterminingFilename?.addListener((item, suggest) => {
  if (item.byExtensionId) {
    finishDetermining(item.id);
    return false;
  }
  if (cdp.attachedTabs().length === 0 && openedTabs.size === 0) {
    finishDetermining(item.id);
    return false;
  }
  // Return true so Chrome pauses before DoRequestConfirmation (Save As dialog) while we check ownership.
  void (async () => {
    try {
      const tabId = await matchAgentTab(item).catch(() => undefined);
      if (tabId === undefined) {
        finishDetermining(item.id);
        suggest();
        return;
      }
      if (item.fileSize > MAX_CAPTURE_BYTES) {
        finishDetermining(item.id);
        suggest();
        return;
      }
      const targetUrl = item.finalUrl || item.url;
      const filename = sanitizeName(item.filename || pickFilename({ url: targetUrl, mimeType: item.mime }));
      const mimeType = item.mime || "application/octet-stream";

      // Register the capture job in pending BEFORE cancel() fires onChanged(interrupted),
      // so awaitNotes never observes an empty pending set between cancel() and upload().
      const job = (async () => {
        try {
          await chrome.downloads.cancel(item.id).catch(() => {});
          chrome.downloads.erase({ id: item.id }).catch(() => {});
          suggest();

          const tab = await chrome.tabs.get(tabId).catch(() => null);
          const isIncognito = Boolean(item.incognito || tab?.incognito);
          let bytes: Uint8Array<ArrayBuffer>;
          let resolvedMime = mimeType;
          if (isIncognito) {
            if (!tab || !/^https?:/i.test(targetUrl)) {
              throw new Error("Incognito tab closed before download completed.");
            }
            // Fetch inside the incognito tab's own network context so normal-profile cookies are never leaked.
            const r = await cdp.send(tabId, "Runtime.evaluate", {
              expression: `(async () => {
                const res = await fetch(${JSON.stringify(targetUrl)}, { credentials: "include" });
                if (!res.ok) throw new Error("HTTP " + res.status);
                const buf = new Uint8Array(await res.arrayBuffer());
                let bin = "";
                for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
                return { b64: btoa(bin), mime: res.headers.get("content-type") || "" };
              })()`,
              awaitPromise: true,
              returnByValue: true,
            });
            if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
            bytes = b64ToBytes(r.result.value.b64);
            if (r.result.value.mime) resolvedMime = r.result.value.mime;
          } else {
            const res = await fetch(targetUrl, { credentials: "include" });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            resolvedMime = res.headers.get("content-type") || mimeType;
            bytes = new Uint8Array(await res.arrayBuffer());
          }
          await uploadCaptured(tabId, bytes, filename, resolvedMime);
        } catch (e) {
          addCaptured(tabId, { id: crypto.randomUUID().slice(0, 8), tabId, name: filename, mimeType, bytes: 0, error: String((e as Error)?.message ?? e), ts: Date.now() });
        }
      })();
      trackPending(tabId, job);
      finishDetermining(item.id);
    } catch {
      finishDetermining(item.id);
      suggest();
    }
  })();
  return true;
});

// Register CDP hooks once at module load so every attached agent tab automatically intercepts downloads.
cdp.onAttach(enableOnTab);
cdp.onCdpEvent(handleCdpEvent);

chrome.tabs.onRemoved.addListener((tabId) => {
  captured.delete(tabId);
  pending.delete(tabId);
  downloadIntents.delete(tabId);
  // Keep openedTabs briefly so Layer 3 still matches short-lived target="_blank" download tabs that auto-close.
  recentAgentActivity.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) noteTabUrl(tabId, changeInfo.url);
});

export function hasPending(tabId: number): boolean {
  return (pending.get(tabId)?.size ?? 0) > 0;
}

export function hasRecent(tabId: number, since: number): boolean {
  return (captured.get(tabId) ?? []).some((d) => d.ts >= since || !d.reported) || hasPending(tabId) || pendingDetermining.size > 0;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function formatEntry(d: CapturedDownload): string {
  if (d.error) return `Download failed (${d.name}): ${d.error}`;
  if (d.path) return `Downloaded ${d.name} (${fmtBytes(d.bytes)}, ${d.mimeType}) to ${d.path}${d.url ? `\nURL: ${d.url}` : ""}`;
  if (d.url) return `Downloaded ${d.name} (${fmtBytes(d.bytes)}, ${d.mimeType}): ${d.url}`;
  return `Downloaded ${d.name} (${fmtBytes(d.bytes)}, ${d.mimeType}).`;
}

/** Wait for any in-flight downloads on this tab (up to timeoutMs) and return formatted notes for all unreported captures. */
export async function awaitNotes(tabId: number, timeoutMs = 15_000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pendingDetermining.size > 0) {
      await Promise.race([
        Promise.allSettled([...pendingDetermining.values()].map((e) => e.promise)),
        new Promise((r) => setTimeout(r, Math.max(50, deadline - Date.now()))),
      ]);
      continue;
    }
    const inflight = pending.get(tabId);
    if (!inflight || inflight.size === 0) break;
    await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, Math.max(50, deadline - Date.now())))]);
  }
  return drainUnreported(tabId);
}

/** Drain any downloads that finished asynchronously since the previous tool call on this tab. */
export function drainUnreported(tabId: number): string[] {
  const list = captured.get(tabId) ?? [];
  const notes: string[] = [];
  for (const d of list) {
    if (!d.reported) {
      d.reported = true;
      notes.push(formatEntry(d));
    }
  }
  return notes;
}
