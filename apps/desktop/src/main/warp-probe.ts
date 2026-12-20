import { isIP } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { masqueOutbound, needsMihomoIPv6, type Settings } from "@gungun/domain";
import type { Benchmark } from "./benchmark";
import type { Account } from "./warp-account";
import type { Generated } from "./warp-export";
import { trace, type Result } from "./warp-tunnel";

const exec = promisify(execFile);
export type WarpProbe = (
  account: Account,
  node: Generated,
  cc: string,
  download: boolean,
  signal: AbortSignal,
) => Promise<Result>;

type Observation = Pick<Result, "exit" | "country" | "geo" | "colo">;
const regions = new Intl.DisplayNames("zh-CN", {
  type: "region",
  fallback: "none",
});
const codes = new Map<string, string>();
for (const a of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
  for (const b of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    const code = a + b;
    const name = regions.of(code);
    if (name && !["XX", "ZZ", "EU", "UN", "XA", "XB"].includes(code)) {
      codes.set(name, code);
      codes.set(code, code);
    }
  }
}
for (const [name, code] of Object.entries({
  香港: "HK",
  澳门: "MO",
  台湾: "TW",
  中国香港: "HK",
  中国澳门: "MO",
  中国台湾: "TW",
  臺灣: "TW",
  英国: "GB",
  美国: "US",
  韩国: "KR",
  俄罗斯: "RU",
  中国大陆: "CN",
}))
  codes.set(name, code);

function ping0(text: string) {
  const [ip, location] = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());
  if (!isIP(ip) || !location) return;
  const [first, second] = location.split(/\s+/);
  const special = first === "中国" && ["香港", "澳门", "台湾"].includes(second);
  const country = codes.get(special ? second : first);
  if (country) return { provider: "Ping0" as const, ip, country };
}
function ipSb(text: string) {
  const { ip, country_code: country } = JSON.parse(text);
  if (
    typeof ip === "string" &&
    isIP(ip) &&
    typeof country === "string" &&
    /^[A-Z]{2}$/.test(country) &&
    codes.has(country)
  )
    return { provider: "IP.SB" as const, ip, country };
}
export async function observeExit(
  signal: AbortSignal,
  request: (url: string) => Promise<string>,
) {
  const info: Observation = {};
  signal.throwIfAborted();
  try {
    const result = trace(
      await request("https://www.cloudflare.com/cdn-cgi/trace"),
    );
    info.exit = result.exit;
    if (result.colo) info.colo = result.colo;
    if (/^[A-Z]{2}$/.test(result.country) && codes.has(result.country)) {
      info.country = result.country;
      return info;
    }
  } catch {
    signal.throwIfAborted();
  }
  for (const [url, parse] of [
    ["https://ping0.cc/geo", ping0],
    ["https://api.ip.sb/geoip", ipSb],
  ] as const) {
    signal.throwIfAborted();
    try {
      const geo = parse(await request(url));
      if (geo) {
        info.geo = geo;
        break;
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  return info;
}

export function warpExitCheck(signal: AbortSignal) {
  const info: Observation = {};
  return {
    signal,
    info,
    async run(port: number) {
      const observed = await observeExit(signal, async (url) => {
        const response = await exec(
          "/usr/bin/curl",
          [
            "-q",
            "-fsS",
            "--proxy",
            "socks5h://127.0.0.1:" + port,
            "--noproxy",
            "",
            "--max-time",
            url.includes("cloudflare.com/") ? "10" : "4",
            url,
          ],
          { signal, timeout: 12000, maxBuffer: 65536 },
        );
        return response.stdout;
      });
      Object.assign(info, observed);
    },
  };
}

export function createWarpProbe(
  benchmark: Benchmark,
  settings: () => Settings,
): WarpProbe {
  return async (account, node, cc, download, signal) => {
    signal.throwIfAborted();
    const proxy = masqueOutbound(account, { ...node, cc, name: "warp-probe" });
    const check = warpExitCheck(signal);
    const measurement = await benchmark.measure(
      [],
      undefined,
      null,
      {
        ...settings(),
        localCore: "mihomo",
        downloadUrl: "https://speed.cloudflare.com/__down?bytes=1000000",
        downloadBytes: 1000000,
      },
      download,
      (port) => ({
        "mixed-port": port,
        "allow-lan": false,
        "bind-address": "127.0.0.1",
        mode: "rule",
        ipv6: needsMihomoIPv6(proxy),
        proxies: [proxy],
        rules: ["MATCH,warp-probe"],
      }),
      undefined,
      undefined,
      undefined,
      check,
    );
    return {
      ...node,
      ...check.info,
      ms: measurement.latencyMs,
      speed:
        measurement.speedMBps === null
          ? undefined
          : Math.round((measurement.speedMBps * 1000000) / 1024),
    };
  };
}
