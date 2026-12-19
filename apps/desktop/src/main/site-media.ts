import { randomUUID } from "node:crypto";
import { session } from "electron";
import { isSiteTracker, siteHost, type MediaMeasurement } from "@gungun/domain";

const limit = 1024 * 1024;
export interface MediaTarget {
  url: string;
  headers: Record<string, string>;
  size: number;
}
export function mediaHeaders(headers: Record<string, string>) {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (
      ["referer", "origin", "user-agent", "accept"].includes(name) &&
      value.length < 8192
    )
      result[name] = value;
  }
  return result;
}
export function rememberMedia(
  targets: Map<string, MediaTarget>,
  raw: string,
  mime: string,
  size: number,
  headers: Record<string, string>,
  mediaRequest = false,
) {
  let url: URL, host: string;
  try {
    url = new URL(raw);
    host = siteHost(raw);
  } catch {
    return;
  }
  if (
    url.protocol !== "https:" ||
    isSiteTracker(host) ||
    raw.length > 16384 ||
    /mpegurl|dash\+xml|text\/|json/i.test(mime) ||
    /\.(m3u8|mpd)$/i.test(url.pathname)
  )
    return;
  if (
    !mediaRequest &&
    !/^(audio|video)\//i.test(mime) &&
    !/\.(ts|m4s|mp4|aac|mp3|webm|m4a)$/i.test(url.pathname)
  )
    return;
  if (size > 0 && size < 65536) return;
  const previous = targets.get(host);
  if ((previous && previous.size > size) || (!previous && targets.size >= 64))
    return;
  targets.set(host, { url: raw, headers: mediaHeaders(headers), size });
}

// Only the main process owns the short-lived signed addresses.
export class MediaCache {
  private data?: {
    id: string;
    targets: Map<string, MediaTarget>;
    timer: ReturnType<typeof setTimeout>;
    abort: AbortController;
  };
  save(id: string, targets: Map<string, MediaTarget>) {
    this.clear();
    if (!targets.size) return;
    const timer = setTimeout(() => this.clear(id), 10 * 60 * 1000);
    timer.unref();
    this.data = { id, targets, timer, abort: new AbortController() };
  }
  take(id: string, host: string) {
    if (this.data?.id !== id) return;
    const target = this.data.targets.get(host);
    this.data.targets.delete(host);
    if (target) return { target, signal: this.data.abort.signal };
  }
  clear(id?: string) {
    if (!this.data || (id !== undefined && this.data.id !== id)) return;
    clearTimeout(this.data.timer);
    this.data.abort.abort();
    this.data.targets.clear();
    this.data = undefined;
  }
}

export async function downloadSamples(
  fetchRange: (signal: AbortSignal) => Promise<Response>,
  signal: AbortSignal,
  valid: () => boolean,
): Promise<MediaMeasurement> {
  const speeds: number[] = [];
  let reason = "";
  for (let i = 0; i < 3 && valid() && !signal.aborted; i++) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 8000);
    const started = performance.now();
    try {
      const response = await fetchRange(AbortSignal.any([stop.signal, signal]));
      const type = response.headers.get("content-type") ?? "";
      if (![200, 206].includes(response.status)) {
        reason = "HTTP " + response.status;
        break;
      }
      if (
        !/^(audio\/|video\/|application\/(octet-stream|mp4|mpeg|x-mpegts))/i.test(
          type,
        ) ||
        !response.body
      ) {
        reason = "未返回媒体";
        break;
      }
      const stream = response.body.getReader();
      let bytes = 0;
      while (bytes < limit && valid() && !signal.aborted) {
        const { done, value } = await stream.read();
        if (done) break;
        bytes += value.byteLength;
      }
      const elapsed = performance.now() - started;
      void stream.cancel().catch(() => {});
      if (bytes >= 65536 && elapsed > 0 && valid() && !signal.aborted)
        speeds.push(Math.min(bytes, limit) / 1000 / elapsed);
      else reason = "分片过小或测试中断";
    } catch {
      reason = stop.signal.aborted ? "下载超时" : "资源受限或不可用";
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  }
  return { speeds, reason: reason || undefined };
}

export async function measureMedia(
  port: number,
  media: { target: MediaTarget; signal: AbortSignal },
  valid: () => boolean,
): Promise<MediaMeasurement> {
  const { target, signal } = media;
  const isolated = session.fromPartition("speed-" + randomUUID(), {
    cache: false,
  });
  const proxy = "127.0.0.1:" + port;
  try {
    await isolated.setProxy({
      mode: "fixed_servers",
      proxyRules: "socks5://" + proxy,
      proxyBypassRules: "<-loopback>",
    });
    if ((await isolated.resolveProxy(target.url)) !== "SOCKS5 " + proxy)
      throw new Error();
    isolated.webRequest.onBeforeSendHeaders((details, reply) => {
      if (details.url !== target.url || !valid() || signal.aborted) {
        reply({ cancel: true });
        return;
      }
      const headers = details.requestHeaders;
      for (const [name, value] of Object.entries(target.headers)) {
        const old = Object.keys(headers).find((k) => k.toLowerCase() === name);
        headers[old ?? name] = value;
      }
      reply({ requestHeaders: headers });
    });
    return await downloadSamples(
      (s) =>
        isolated.fetch(target.url, {
          signal: s,
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          headers: { Range: "bytes=0-" + (limit - 1) },
        }),
      signal,
      valid,
    );
  } catch {
    return { speeds: [], reason: "媒体线路不可用" };
  } finally {
    isolated.webRequest.onBeforeSendHeaders(null);
    await Promise.allSettled([
      isolated.closeAllConnections(),
      isolated.clearStorageData(),
    ]);
  }
}
