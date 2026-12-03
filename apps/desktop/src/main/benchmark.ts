import { spawn, execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { promisify } from "node:util";
import {
  singboxConfig,
  type Chain,
  type ProxyNode,
  type Settings,
  type TestResult,
  type VPS,
} from "@gungun/domain";
import type { SSH } from "./ssh";
import { createCoreReadiness } from "./core-readiness";
const exec = promisify(execFile);
export interface Measurement {
  latencyMs: number;
  speedMBps: number | null;
  error: null;
}

export function parseCurlLatencySamples(output: string): number[] {
  return output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(
      ([status, seconds]) =>
        Number.isFinite(status) &&
        status >= 200 &&
        status < 400 &&
        Number.isFinite(seconds) &&
        seconds > 0,
    )
    .map(([, seconds]) => seconds * 1000);
}
export async function probeTcpEndpoint(
  host: string,
  port: number,
  timeoutMs = 5000,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(new Error(`TCP connection timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    socket.once("connect", () => finish());
    socket.once("error", (error) => finish(error));
  });
}

export interface CurlTransferStats {
  statusCode: number;
  durationSeconds: number;
  downloadedBytes: number;
}

export function parseCurlTransferStats(output: string): CurlTransferStats | null {
  const [statusCode, durationSeconds, downloadedBytes] = output.trim().split(/\\s+/).map(Number);
  if (![statusCode, durationSeconds, downloadedBytes].every(Number.isFinite)) return null;
  return { statusCode, durationSeconds, downloadedBytes };
}

export function splitDownloadRanges(totalBytes: number, maxConnections = 8, minChunkBytes = 100000) {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < minChunkBytes) {
    throw new Error("下载数据量不足，无法分段");
  }
  const count = Math.max(1, Math.min(maxConnections, Math.floor(totalBytes / minChunkBytes)));
  const base = Math.floor(totalBytes / count);
  const remainder = totalBytes % count;
  let offset = 0;
  return Array.from({ length: count }, (_, index) => {
    const size = base + (index < remainder ? 1 : 0);
    const range = { start: offset, end: offset + size - 1 };
    offset += size;
    return range;
  });
}

async function measureCurlDownload(
  url: string,
  bytes: number,
  proxyPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<number> {
  const env = {
    ...process.env,
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
    http_proxy: "",
    https_proxy: "",
    all_proxy: "",
  };
  const common = [
    "--silent", "--show-error", "--fail", "--location", "--max-redirs", "5",
    "--proxy", `socks5h://127.0.0.1:${proxyPort}`, "--noproxy", "",
    "--connect-timeout", String(Math.min(5, timeoutMs / 1000)),
    "--max-time", String(timeoutMs / 1000), "--output", "/dev/null",
    "--write-out", "%{http_code} %{time_total} %{size_download}",
  ];
  const run = async (range: string, maxBytes?: number) => {
    const args = [...common];
    if (maxBytes !== undefined) args.push("--max-filesize", String(maxBytes));
    args.push("--range", range, "--", url);
    const { stdout } = await exec("/usr/bin/curl", args, {
      timeout: timeoutMs + 2000,
      signal,
      env,
    });
    const stats = parseCurlTransferStats(stdout);
    if (!stats) throw new Error(`测速源返回了无法解析的结果：${stdout.trim()}`);
    return stats;
  };

  let rangeSupported = false;
  try {
    const probe = await run("0-0", 1);
    rangeSupported = probe.statusCode === 206 && probe.downloadedBytes === 1;
  } catch (error) {
    if (!/curl: \\(63\\)|maximum file size/i.test(String(error))) throw error;
  }

  if (rangeSupported) {
    const ranges = splitDownloadRanges(bytes);
    const started = performance.now();
    const parts = await Promise.allSettled(
      ranges.map((range) => run(`${range.start}-${range.end}`, range.end - range.start + 1)),
    );
    if (parts.every((part): part is PromiseFulfilledResult<CurlTransferStats> => part.status === "fulfilled")) {
      const complete = parts.every(
        (part, index) =>
          part.value.statusCode === 206 &&
          part.value.downloadedBytes === ranges[index].end - ranges[index].start + 1,
      );
      if (complete) {
        const transferred = parts.reduce(
          (sum, part) => sum + (part.status === "fulfilled" ? part.value.downloadedBytes : 0),
          0,
        );
        return transferred / Math.max(0.001, (performance.now() - started) / 1000) / 1000000;
      }
    }
  }

  if (signal?.aborted) throw Object.assign(new Error("测速已取消"), { name: "AbortError" });
  // Servers without byte-range support fall back to one capped download.
  const fallback = await run(`0-${bytes - 1}`, bytes);
  if (
    (fallback.statusCode !== 200 && fallback.statusCode !== 206) ||
    fallback.downloadedBytes < 100000 ||
    fallback.durationSeconds <= 0
  ) {
    throw new Error("下载数据量不足或响应异常");
  }
  return fallback.downloadedBytes / fallback.durationSeconds / 1000000;
}

async function freePort() {
  const s = net.createServer();
  await new Promise<void>((r, e) =>
    s.listen(0, "127.0.0.1", r).once("error", e),
  );
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<vo      let speedMBps: number | null = null;
      if (speed) {
        speedMBps = await measureCurlDownload(
          downloadURL.toString(),
          settings.downloadBytes,
          port,
          Math.max(15000, settings.timeoutMs * 2),
          signal,
        );
      }        config,
        latencyUrl: settings.latencyUrl,
        downloadUrl: downloadURL.toString(),
        downloadBytes: settings.downloadBytes,
        timeoutMs: settings.timeoutMs,
        speedTimeoutMs: Math.max(15000, settings.timeoutMs * 2),
        speed,
      }, 300000, signal);
    const dir = await mkdtemp(join(tmpdir(), "gungun-bench-"));
    let child: ReturnType<typeof spawn> | undefined;
    let runtimeLog = "";
    let readiness: Awaited<ReturnType<typeof createCoreReadiness>> | undefined;
    try {
      readiness = await createCoreReadiness(config);
      const path = join(dir, "config.json");
      await writeFile(path, JSON.stringify(config), { mode: 0o600 });
      child = spawn(this.corePath, ["run", "--disable-color", "-D", dir, "-c", path], {
        stdio: ["ignore", "pipe", "pipe"],
        signal,
      });
      for (const stream of [child.stdout, child.stderr])
        stream?.on("data", (b: Buffer) => {
          runtimeLog = (runtimeLog + b.toString()).slice(-8000);
        });
      let exited = false;
      let processError: Error | undefined;
      child.once("exit", () => {
        exited = true;
      });
      child.once("error", (e) => {
        processError = e;
        exited = true;
      });
      await readiness.wait(() => exited);
      if (processError) throw processError;
      const port = config.inbounds[0].listen_port;
      // Match v2rayN's real-delay method: two requests over one reusable
      // proxy connection, 100 ms apart, and report the faster successful sample.
      const latencyCommon = [
        "--silent",
        "--show-error",
        "--location",
        "--max-redirs",
        "5",
        "--proxy",
        `socks5h://127.0.0.1:${port}`,
        "--noproxy",
        "",
        "--max-time",
        String(settings.timeoutMs / 1000),
        "--output",
        "/dev/null",
        "--write-out",
        "%{http_code} %{time_total}\\n",
      ];
      const { stdout: latencyOutput } = await exec(
        "/usr/bin/curl",
        [...latencyCommon, "--", settings.latencyUrl, settings.latencyUrl],
        {
          timeout: settings.timeoutMs * 2 + 2000,
          signal,
          env: {
            ...process.env,
            HTTP_PROXY: "",
            HTTPS_PROXY: "",
            ALL_PROXY: "",
            http_proxy: "",
            https_proxy: "",
            all_proxy: "",
          },
        },
      );
      const latencySamples = parseCurlLatencySamples(latencyOutput);
      if (!latencySamples.length)
        throw new Error(`延迟测试未获得有效 HTTP 响应：${latencyOutput.trim() || "无响应"}`);
      const latencyMs = Math.min(...latencySamples);
      const common = [
        "--silent",
        "--show-error",
        "--fail",
        "--location",
        "--proxy",
        `socks5h://127.0.0.1:${port}`,
        "--noproxy",
        "",
        "--max-time",
        String(settings.timeoutMs / 1000),
        "--output",
        "/dev/null",
        "--write-out",
        "%{http_code} %{time_total} %{size_download}",
      ];
      let speedMBps: number | null = null;
      if (speed) {
        const { stdout: out } = await exec(
          "/usr/bin/curl",
          [
            ...common,
            "--max-filesize",
            String(settings.downloadBytes),
            "--range",
            `0-${settings.downloadBytes - 1}`,
            "--",
            downloadURL.toString(),
          ],
          {
            timeout: settings.timeoutMs + 2000,
            env: {
              ...process.env,
              HTTP_PROXY: "",
              HTTPS_PROXY: "",
              ALL_PROXY: "",
              http_proxy: "",
              https_proxy: "",
              all_proxy: "",
            },
          },
        );
        const [status, duration, size] = out.trim().split(" ").map(Number);
        if (status < 200 || status >= 300 || size < 100000)
          throw new Error("下载数据量不足或响应异常");
        speedMBps = size / duration / 1000000;
      }
      return { latencyMs, speedMBps, error: null };
    } catch (e) {
      const detail = `${String(e)}${runtimeLog ? `\n核心日志：${runtimeLog}` : ""}`;
      if (
        snellNode &&
        snellTcpReachable &&
        (String(e).includes("curl: (28)") || /timed out/i.test(String(e)))
      ) {
        throw new Error(
          `${snellNode.name}：TCP 端口可达，但 Snell v6 代理握手或后续请求超时。请核对客户端与服务端 PSK、Snell v6 mode（当前默认 default），并检查服务端 sing-box 日志。\n${detail}`,
        );
      }
      throw new Error(detail);
    } finally {
      if (child?.pid) {
        child.kill("SIGTERM");
        await new Promise<void>((r) => {
          if (child!.exitCode !== null || child!.signalCode !== null) {
            r();
            return;
          }
          child!.once("exit", () => r());
          setTimeout(() => {
            child?.kill("SIGKILL");
            r();
          }, 2000).unref();
        });
      }
      await readiness?.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
  async test(
    subject: ProxyNode | Chain,
    nodes: ProxyNode[],
    source: VPS | null,
    settings: Settings,
    speed: boolean,
  ): Promise<TestResult> {
    const isChain = "nodeIds" in subject;
    const result: TestResult = {
      subjectId: subject.id,
      kind: isChain ? "chain" : "node",
      sourceId: source?.id || "local",
      latencyMs: null,
      speedMBps: null,
      error: null,
      testedAt: new Date().toISOString(),
    };
    try {
      if (isChain) {
        result.hops = [];
        for (let i = 0; i < subject.nodeIds.length; i++) {
          const subset = subject.nodeIds.slice(0, i + 1);
          try {
            const measurement = await this.measure(
              i === 0 ? [nodes.find((n) => n.id === subset[0])!] : nodes,
              i === 0 ? undefined : { ...subject, nodeIds: subset },
              source,
              settings,
              false,
            );
            result.hops.push({
              nodeId: subset[i],
              ok: true,
              state: "success",
              latencyMs: measurement.latencyMs,
              error: null,
            });
          } catch (e) {
            result.hops.push({
              nodeId: subset[i],
              ok: false,
              state: "failed",
              latencyMs: null,
              error: String(e),
            });
            throw new Error(`第 ${i + 1} 跳失败：${String(e)}`);
          }
        }
        Object.assign(
          result,
          await this.measure(nodes, subject, source, settings, speed),
        );
      } else
        Object.assign(
          result,
          await this.measure([subject], undefined, source, settings, speed),
        );
    } catch (e) {
      result.error = String(e);
      if (isChain) {
        result.hops ??= [];
        for (const nodeId of subject.nodeIds.slice(result.hops.length)) {
          result.hops.push({ nodeId, ok: false, state: "blocked", latencyMs: null, error: "未测试：前一跳未建立" });
        }
      }
    }
    return result;
  }
}

