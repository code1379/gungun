import { mediaHeaders, rememberMedia, type MediaTarget } from "./site-media";
import { randomUUID } from "node:crypto";
import { BrowserWindow, session } from "electron";
import { isSiteTracker, siteHost, type CapturedSite } from "@gungun/domain";

export function captureURL(value: string) {
  const raw = value.trim();
  siteHost(raw);
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("仅支持网页地址");
  return url;
}

// Navigation destinations are absolute. Validate each hop independently of
// the starting domain so authentication and other cross-site flows work.
export function canNavigate(raw: string) {
  if (!/^https?:\/\//i.test(raw)) return false;
  try {
    siteHost(raw);
    return true;
  } catch {
    return false;
  }
}

export class SiteHosts {
  private sites = new Map<string, CapturedSite>();
  constructor(private main: string) {
    this.sites.set(main, {
      host: main,
      requests: 0,
      kinds: ["主站"],
      selected: true,
    });
  }
  get size() {
    return this.sites.size;
  }
  add(raw: string, type: string, mime: string, status: number) {
    if (status < 200 || status >= 400 || ["ping", "cspReport"].includes(type))
      return;
    let url: URL;
    try {
      url = captureURL(raw);
    } catch {
      return;
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (
      host === "challenges.cloudflare.com" ||
      url.pathname.startsWith("/cdn-cgi/challenge-platform/")
    )
      return;
    const media =
      type === "media" ||
      /^(video|audio)\/|mpegurl|dash\+xml/i.test(mime) ||
      /\.(m3u8|mpd|mp4|m4s|ts|webm|aac)$/i.test(url.pathname);
    const kind =
      type === "mainFrame"
        ? "页面"
        : media
          ? "音视频"
          : type === "xhr"
            ? "接口"
            : type === "subFrame"
              ? "嵌入页面"
              : ["script", "stylesheet", "font", "image"].includes(type)
                ? "静态资源"
                : "其他";
    const item = this.sites.get(host) ?? {
      host,
      requests: 0,
      kinds: [] as string[],
      selected: false,
      filtered: isSiteTracker(host),
    };
    item.requests++;
    if (!item.kinds.includes(kind)) item.kinds.push(kind);
    if (kind === "页面" || media || kind === "接口" || kind === "静态资源")
      item.selected = !item.filtered;
    this.sites.set(host, item);
  }
  results() {
    const order = (s: CapturedSite) =>
      s.host === this.main
        ? 0
        : s.kinds.includes("音视频")
          ? 1
          : s.selected
            ? 2
            : 3;
    return [...this.sites.values()].sort(
      (a, b) => order(a) - order(b) || b.requests - a.requests,
    );
  }
}

export async function captureSites(
  input: string,
  proxy: { port: number; valid: () => boolean },
  signal: AbortSignal,
  targets = new Map<string, MediaTarget>(),
) {
  const url = captureURL(input);
  const hosts = new SiteHosts(siteHost(input));
  const partition = session.fromPartition("site-" + randomUUID(), {
    cache: false,
  });
  const address = "127.0.0.1:" + proxy.port;
  try {
    await partition.setProxy({
      mode: "fixed_servers",
      proxyRules: "socks5://" + address,
      proxyBypassRules: "<-loopback>",
    });
    const route = await partition.resolveProxy(url.href);
    if (route !== "SOCKS5 " + address || !proxy.valid() || signal.aborted)
      throw new Error("无法确认 Gungun 代理，已取消采集");
    partition.setPermissionRequestHandler((_contents, _permission, reply) =>
      reply(false),
    );
    partition.setPermissionCheckHandler(() => false);
    partition.on("will-download", (event) => event.preventDefault());
    const win = new BrowserWindow({
      width: 1120,
      height: 780,
      minWidth: 650,
      minHeight: 450,
      autoHideMenuBar: true,
      webPreferences: {
        session: partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        devTools: false,
        webviewTag: false,
      },
    });
    const wc = win.webContents;
    wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    wc.setWindowOpenHandler(({ url }) => {
      if (canNavigate(url))
        setImmediate(() => {
          if (!win.isDestroyed() && proxy.valid())
            void wc.loadURL(url).catch(() => {});
        });
      return { action: "deny" };
    });
    wc.on("will-navigate", (event, target) => {
      if (!canNavigate(target)) event.preventDefault();
    });
    win.on("page-title-updated", (event) => event.preventDefault());
    let current = url.hostname;
    let failure = "";
    const title = () => {
      if (!win.isDestroyed())
        win.setTitle(
          current +
            "  ·  Gungun 代理 " +
            address +
            "  ·  " +
            (failure || "已采集 " + hosts.size + " 个域名") +
            "  ·  关闭窗口完成采集",
        );
    };
    title();
    wc.on("did-navigate", (_, target) => {
      current = new URL(target).hostname;
      failure = "";
      title();
    });
    wc.on("did-fail-load", (_, code, why, target, top) => {
      if (top && code !== -3) {
        const host = URL.canParse(target) ? new URL(target).hostname : current;
        failure = host + " 加载失败（" + (why || code) + "）";
        title();
      }
    });
    partition.webRequest.onBeforeRequest((details, reply) => {
      const web = /^(https?|wss?):\/\//i.test(details.url);
      const local = /^(blob|data|about):/i.test(details.url);
      reply({
        cancel:
          !proxy.valid() ||
          (!web && !local) ||
          (details.resourceType === "mainFrame" && !canNavigate(details.url)),
      });
    });
    const requests = new Map<number, Record<string, string>>();
    partition.webRequest.onSendHeaders((d) => {
      if (d.method === "GET" && d.url.startsWith("https:"))
        requests.set(d.id, mediaHeaders(d.requestHeaders));
    });
    partition.webRequest.onErrorOccurred((d) => requests.delete(d.id));
    // Intermediate navigations do not reach onResponseStarted.
    partition.webRequest.onBeforeRedirect((details) => {
      requests.delete(details.id);
      const count = hosts.size;
      hosts.add(details.url, details.resourceType, "", details.statusCode);
      if (hosts.size !== count) title();
    });
    partition.webRequest.onResponseStarted((details) => {
      const mime =
        Object.entries(details.responseHeaders ?? {}).find(
          ([name]) => name.toLowerCase() === "content-type",
        )?.[1][0] ?? "";
      const headers = requests.get(details.id);
      requests.delete(details.id);
      if (
        headers &&
        (details.statusCode === 200 || details.statusCode === 206)
      ) {
        const size =
          Number(
            Object.entries(details.responseHeaders ?? {}).find(
              ([key]) => key.toLowerCase() === "content-length",
            )?.[1][0],
          ) || 0;
        rememberMedia(
          targets,
          details.url,
          mime,
          size,
          headers,
          details.resourceType === "media",
        );
      }
      const count = hosts.size;
      hosts.add(details.url, details.resourceType, mime, details.statusCode);
      if (hosts.size !== count) title();
    });
    await new Promise<void>((resolve) => {
      const finish = () => {
        if (!win.isDestroyed()) win.destroy();
      };
      const timer = setInterval(() => {
        if (!proxy.valid()) finish();
      }, 400);
      signal.addEventListener("abort", finish, { once: true });
      win.once("closed", () => {
        clearInterval(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      });
      win.on("close", (event) => {
        event.preventDefault();
        finish();
      });
      void wc.loadURL(url.href).catch(() => {});
    });
    if (!proxy.valid())
      throw new Error("代理已停止或切换，采集窗口已关闭，请重新采集");
    if (failure && hosts.size === 1) throw new Error(failure);
    return hosts.results();
  } finally {
    partition.webRequest.onSendHeaders(null);
    partition.webRequest.onErrorOccurred(null);
    partition.webRequest.onBeforeRequest(null);
    partition.webRequest.onBeforeRedirect(null);
    partition.webRequest.onResponseStarted(null);
    await Promise.allSettled([
      partition.closeAllConnections(),
      partition.clearStorageData(),
    ]);
  }
}
