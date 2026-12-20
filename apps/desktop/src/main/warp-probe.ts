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

export function createWarpProbe(
  benchmark: Benchmark,
  settings: () => Settings,
): WarpProbe {
  return async (account, node, cc, download, signal) => {
    signal.throwIfAborted();
    const proxy = masqueOutbound(account, { ...node, cc, name: "warp-probe" });
    let result: Result | undefined;
    await benchmark.measure(
      [],
      undefined,
      null,
      { ...settings(), localCore: "mihomo" },
      false,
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
      async (port) => {
        signal.throwIfAborted();
        const request = async (args: string[]) =>
          (
            await exec(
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
                ...args,
              ],
              { signal, timeout: 12000, maxBuffer: 65536 },
            )
          ).stdout;
        const start = Date.now();
        const info = trace(
          await request(["https://www.cloudflare.com/cdn-cgi/trace"]),
        );
        const ms = Date.now() - start;
        result = { ...node, ...info, ms };
        if (download) {
          const rate = await request([
            "--max-filesize",
            "1000000",
            "-o",
            "/dev/null",
            "-w",
            "%{speed_download}",
            "https://speed.cloudflare.com/__down?bytes=1000000",
          ]).catch(() => null);
          if (rate && Number.isFinite(Number(rate)))
            result.speed = Math.round(Number(rate) / 1024);
        }
        return ms;
      },
    );
    if (!result) throw new Error("未获取出口信息");
    return result;
  };
}
