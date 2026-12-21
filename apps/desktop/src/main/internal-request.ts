import type { Settings } from "@gungun/domain";
import { directScanner, runDirect } from "./ip-direct";
import type { RecordEgress } from "./egress";

type Feature = keyof Settings["requestRoutes"];
type Options = {
  signal: AbortSignal;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};
type Network = {
  binary: string;
  routes: () => Settings["requestRoutes"];
  port: () => number | undefined;
  record: RecordEgress;
};
const labels = {
  subscription: "订阅更新",
  cloudflare: "Cloudflare API",
  github: "GitHub 下载",
  gate: "VPN Gate 清单",
};
// The Electron main process owns one network configuration. Standalone core
// utilities without the macOS helper retain their native transport.
let network: Network | undefined;
export function configureNetwork(value: Network | undefined) {
  network = value;
}
export async function internalRequest(
  feature: Feature,
  url: string,
  options: Options,
  archive = false,
) {
  const net = network;
  if (!net) return fetch(url, options);
  const policy = net.routes()[feature];
  const method = options.method ?? "GET";
  const { signal } = options;
  const job = {
    mode: "internal" as const,
    url,
    operation: archive ? "archive" : feature,
    method,
    data: options.body,
    email: options.headers?.["X-Auth-Email"],
    key: options.headers?.["X-Auth-Key"],
  };
  const attempt = async (proxy: boolean) => {
    const started = Date.now();
    let route = proxy ? "当前代理" : "物理直连 · 未确认";
    let result = "连接失败";
    try {
      signal.throwIfAborted();
      const port = proxy ? net.port() : undefined;
      if (proxy && !port) throw new Error("当前代理未运行");
      const scanner = proxy
        ? undefined
        : await directScanner(net.binary, signal);
      const [row] = scanner
        ? await scanner.run(job)
        : await runDirect(net.binary, "", { ...job, proxyPort: port }, signal);
      route = scanner ? "物理直连 · " + scanner.device : "本机代理 · " + port;
      const response = new Response(
        row.Bytes ? Buffer.from(row.Bytes, "base64") : null,
        { status: row.Status },
      );
      result = (response.ok ? "成功" : "失败") + " · HTTP " + response.status;
      return response;
    } finally {
      net.record(
        labels[feature],
        route,
        started,
        signal.aborted ? "取消或超时" : result,
      );
    }
  };
  if (policy === "proxy") return attempt(true);
  try {
    return await attempt(false);
  } catch (error) {
    // Never replay a mutation after an ambiguous transport failure.
    if (policy !== "auto" || method !== "GET" || signal.aborted || !net.port())
      throw error;
    return attempt(true);
  }
}
