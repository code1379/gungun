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

export function warpExitCheck(signal: AbortSignal) {
  const info: { exit?: string; country?: string } = {};
  return {
    signal,
    info,
    async run(port: number) {
      signal.throwIfAborted();
      try {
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
            "10",
            "https://www.cloudflare.com/cdn-cgi/trace",
          ],
          { signal, timeout: 12000, maxBuffer: 65536 },
        );
        Object.assign(info, trace(response.stdout));
      } catch {
        signal.throwIfAborted();
      }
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
