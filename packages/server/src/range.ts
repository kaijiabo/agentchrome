// Workers static assets answer a Range request with the whole file (200), and Safari refuses to play video without 206.
// The assets binding sends no content-length, so build-all.mjs writes each video's size into _headers as x-media-size.
export async function withRange(request: Request, res: Response): Promise<Response> {
  const size = Number(res.headers.get("x-media-size"));
  if (res.status !== 200 || !res.body || !size) return res;
  const headers = new Headers(res.headers);
  headers.delete("x-media-size");
  headers.set("accept-ranges", "bytes");
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
  if (!m || (!m[1] && !m[2])) return new Response(res.body, { status: 200, headers });
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start > end || start >= size) {
    await res.body.cancel();
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  }
  headers.set("content-range", `bytes ${start}-${end}/${size}`);
  headers.set("content-length", String(end - start + 1));
  const reader = res.body.getReader();
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return ctl.close();
        const from = Math.max(0, start - at);
        const to = Math.min(value.length, end + 1 - at);
        at += value.length;
        if (to > from) ctl.enqueue(value.subarray(from, to));
        if (at > end) {
          ctl.close();
          return void reader.cancel();
        }
        if (to > from) return;
      }
    },
    cancel: (why) => reader.cancel(why),
  });
  return new Response(body, { status: 206, headers });
}
