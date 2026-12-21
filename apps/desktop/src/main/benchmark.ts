import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { get as httpGet } from "node:http";
import { promisify } from "node:util";
import {
  singboxConfig,
  type Chain,
  type LocalCore,
  type ProxyNode,
  type Settings,
  type TestResult,
  type VPS,
} from "@gungun/domain";
import { shellQuote, type SSH } from "./ssh";
import { createCoreReadiness } from "./core-readiness";
import { coreCommand, localCoreConfig } from "./local-core";
import type { RecordEgress } from "./egress";
import { probeEgress } from "./tun";
import { redactLog, masqueSecrets } from "./local-runtime";
const exec = promisify(execFile);
// A private Unix socket keeps the temporary core controller off the network.
// URLTest passes its own deadline to OpenVPN, unlike a normal SOCKS dial.
function nativeDelay(socketPath:string, proxy:string, url:string, timeout:number, signal:AbortSignal){
  return new Promise<number>((resolve,reject)=>{
    const params=new URLSearchParams({url,timeout:String(timeout)});
    const request=httpGet({socketPath,path:"/proxies/"+encodeURIComponent(proxy)+"/delay?"+params,signal:AbortSignal.any([signal,AbortSignal.timeout(timeout+1000)])},res=>{
      let body="";
      res.setEncoding("utf8");
      res.on("data",chunk=>body+=chunk);
      res.on("error",reject);
      res.on("end",()=>{
        if(res.statusCode===504)return reject(new Error("整链探测超时"));
        try{
          const {delay,message}=JSON.parse(body);
          if(res.statusCode!==200 || !Number.isFinite(delay) || delay<=0)throw new Error(message||"整链未返回有效延迟");
          resolve(delay);
        }catch(error){reject(error);}
      });
    });
    request.on("error",err=>reject(request.destroyed && !signal.aborted && err.name==="AbortError"?new Error("整链探测超时"):err));
  });
}
export type ExitCheck = { signal: AbortSignal; run: (port:number)=>Promise<void> };
export interface Measurement {
  latencyMs: number;
  speedMBps: number | null;
  error: string | null;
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
class WireGuardTransportError extends Error {}

// Both back-to-back curl transfers can fail before WireGuard's next handshake.
// Keep the same core alive, including its UDP socket and handshake state.
export async function wireGuardLatency(
  timeoutMs: number,
  request: (remainingMs: number) => Promise<string>,
  deadline = Date.now() + 2 * timeoutMs,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("WireGuard 测速超时");
      return await request(remaining);
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; killed?: boolean };
      if (failure.killed || ![28, 35, 52, 56, 97].includes(failure.code ?? 0)) throw error;
      // curl exits with the last transfer's status, even if the first succeeded.
      if (failure.stdout && parseCurlLatencySamples(failure.stdout).length) return failure.stdout;
      if (attempt >= 1 || deadline - Date.now() < 2000)
        throw new WireGuardTransportError(String(error));
      await new Promise(resolve => setTimeout(resolve, 750));
    }
  }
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

async function freePort() {
  const s = net.createServer();
  await new Promise<void>((r, e) =>
    s.listen(0, "127.0.0.1", r).once("error", e),
  );
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

export type CloudflareEdgeProbeSample = {
  httpStatus: number;
  tcpMs: number;
  tlsMs: number | null;
  ttfbMs: number;
  totalMs: number;
};

type CloudflareProbeNode = Pick<
  ProxyNode,
  "address" | "port" | "sni" | "host" | "tls" | "insecure"
>;

export function buildCloudflareEdgeProbeArgs(
  node: CloudflareProbeNode,
  address: string,
  timeoutMs: number,
  nonce: string,
): string[] {
  const family = net.isIP(address);
  if (!family || address.includes("%")) throw new Error("候选地址必须是 IPv4 或 IPv6");
  const candidate = family === 6 ? `[${address}]` : address;
  const sni = node.sni || node.host || node.address;
  const urlHost = net.isIPv6(sni) ? `[${sni}]` : sni;
  const host = node.host || sni;
  const hostHeader = net.isIPv6(host) ? `[${host}]` : host;
  const scheme = node.tls ? "https" : "http";
  const url = new URL(scheme + "://" + urlHost + ":" + node.port + "/");
  url.searchParams.set("gungun_probe", nonce);
  const args = [
    "--silent",
    "--show-error",
    "--connect-timeout",
    String(Math.max(3, timeoutMs / 1000)),
    "--max-time",
    String(Math.max(3, timeoutMs / 1000)),
    "--output",
    "/dev/null",
    "--write-out",
    "%{http_code} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}\\n",
    "--resolve",
    urlHost + ":" + node.port + ":" + candidate,
    "--noproxy",
    "*",
    "--proxy",
    "",
    "--header",
    "Host: " + hostHeader,
    "--header",
    "Cache-Control: no-cache",
    "--header",
    "Pragma: no-cache",
    "--user-agent",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ];
  if (node.insecure) args.push("--insecure");
  args.push("--", url.toString());
  return args;
}

export function parseCloudflareEdgeProbeOutput(
  output: string,
): CloudflareEdgeProbeSample | null {
  const values = output.trim().split(/\s+/).map(Number);
  if (values.length < 5 || values.some((value) => !Number.isFinite(value)))
    return null;
  const [httpStatus, connectSeconds, appConnectSeconds, startTransferSeconds, totalSeconds] = values;
  if (httpStatus < 100 || httpStatus > 599 || connectSeconds < 0 || totalSeconds < 0)
    return null;
  return {
    httpStatus,
    tcpMs: connectSeconds * 1000,
    tlsMs: appConnectSeconds > 0
      ? Math.round(Math.max(0, appConnectSeconds - connectSeconds) * 1000000) / 1000
      : null,
    ttfbMs: startTransferSeconds * 1000,
    totalMs: totalSeconds * 1000,
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

export class Benchmark {
  constructor(
    private corePath: string | ((engine: LocalCore) => Promise<string>),
    private ssh: SSH,
    private tunActive: () => boolean = () => false,
    private record?: RecordEgress,
  ) {}

  async probeCloudflareEdge(
    node: ProxyNode,
    address: string,
    settings: Settings,
    source: VPS | null,
    signal?: AbortSignal,
  ): Promise<{
    latencyMs: number | null;
    tcpMs: number | null;
    tlsMs: number | null;
    speedMBps: null;
    httpStatus: number | null;
    error: string | null;
    status: "success" | "partial" | "failed";
  }> {
    if (node.access !== "cdn" && node.access !== "argo")
      throw new Error("Cloudflare Edge 探测仅支持 CDN 或 Argo 节点");
    const samples: CloudflareEdgeProbeSample[] = [];
    const errors: string[] = [];
    let lastHttpStatus: number | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted)
        throw Object.assign(new Error("任务已取消"), { name: "AbortError" });
      const args = buildCloudflareEdgeProbeArgs(
        node,
        address,
        settings.timeoutMs,
        randomUUID(),
      );
      try {
        let output: string;
        if (source) {
          const command = "curl " + args.map(shellQuote).join(" ");
          output = await this.ssh.run(
            source,
            command,
            "",
            settings.timeoutMs + 3000,
            1024 * 1024,
            signal,
          );
        } else {
          const result = await exec("/usr/bin/curl", args, {
            timeout: settings.timeoutMs + 3000,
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
          });
          output = result.stdout;
        }
        const sample = parseCloudflareEdgeProbeOutput(output);
        if (!sample)
          throw new Error("curl 未返回有效的 HTTP/TLS 计时数据：" + output.trim());
        lastHttpStatus = sample.httpStatus;
        if (sample.httpStatus !== 200) {
          return {
            latencyMs: sample.ttfbMs,
            tcpMs: sample.tcpMs,
            tlsMs: sample.tlsMs,
            speedMBps: null,
            httpStatus: sample.httpStatus,
            error: "Cloudflare / 源站返回 HTTP " + sample.httpStatus,
            status: "partial",
          };
        }
        samples.push(sample);
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError"))
          throw error;
        errors.push(String(error));
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (!samples.length) {
      return {
        latencyMs: null,
        tcpMs: null,
        tlsMs: null,
        speedMBps: null,
        httpStatus: lastHttpStatus,
        error: errors.join(" | ") || "无法连接 Cloudflare Edge",
        status: "failed",
      };
    }
    const complete = samples.length === 3;
    return {
      latencyMs: median(samples.map((sample) => sample.ttfbMs)),
      tcpMs: median(samples.map((sample) => sample.tcpMs)),
      tlsMs: samples[0].tlsMs === null
        ? null
        : median(samples.map((sample) => sample.tlsMs ?? 0)),
      speedMBps: null,
      httpStatus: 200,
      error: complete ? null : "仅 " + samples.length + "/3 次请求成功" + (errors.length ? "：" + errors.join(" | ") : ""),
      status: complete ? "success" : "partial",
    };
  }

  private async withProbeCore<T>(
    path: string,
    engine: LocalCore,
    config: Record<string, unknown>,
    signals: AbortSignal[],
    run: (controller: string) => Promise<T>,
    controllerEnabled = false,
    log?: (chunk: Buffer) => void,
  ): Promise<T> {
    const dir = await mkdtemp(join(controllerEnabled ? "/tmp" : tmpdir(), "gungun-bench-"));
    const controller = join(dir,"delay.sock");
    if(controllerEnabled) config["external-controller-unix"]=controller;
    let child: ReturnType<typeof spawn> | undefined;
    let readiness: Awaited<ReturnType<typeof createCoreReadiness>> | undefined;
    try {
      readiness = await createCoreReadiness(config, engine);
      const command = coreCommand(engine, dir);
      await writeFile(command.configPath, JSON.stringify(config), { mode: 0o600 });
      child = spawn(path, command.start, {
        env: command.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const stream of [child.stdout, child.stderr])
        stream?.on("data", (b: Buffer) => {
          log?.(b);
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
      await readiness.wait(() => exited || signals.some(signal => signal.aborted));
      for (const signal of signals) signal.throwIfAborted();
      if (processError) throw processError;
      return await run(controller);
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

  // The isolated core has a single outbound, never the running policy or its DNS.
  async withDirectNode<T>(node: ProxyNode, signal: AbortSignal, run: (port: number) => Promise<T>) {
    signal.throwIfAborted();
    const egress = await probeEgress(true);
    const port = await freePort();
    const path = typeof this.corePath === "string" ? this.corePath : await this.corePath("mihomo");
    const config = { ...localCoreConfig.mihomo([node], undefined, port), ...egress };
    signal.throwIfAborted();
    return this.withProbeCore(path, "mihomo", config, [signal], () => run(port));
  }

  async measure(
    nodes: ProxyNode[],
    chain: Chain | undefined,
    source: VPS | null,
    settings: Settings,
    speed: boolean,
    customConfig?: (port:number)=>Record<string,unknown>,
    probe?: {
      signal: AbortSignal;
      proxyName?: string;
      downloadTimeoutMs: number;
      download: (latencyMs:number, run:()=>Promise<number>)=>Promise<number>;
    },
    siteProbe?: (port: number) => Promise<number>,
    latencyDeadline?: number,
    exitCheck?: ExitCheck,
    healthProbe?: (request: (target: string, ms: number) => Promise<string>) => Promise<number>,
  ): Promise<Measurement> {
    const downloadURL = new URL(settings.downloadUrl);
    if (
      downloadURL.hostname === "speed.cloudflare.com" &&
      downloadURL.pathname === "/__down"
    )
      downloadURL.searchParams.set("bytes", String(settings.downloadBytes));
    const snellNode =
      !chain && nodes.length === 1 && nodes[0].protocol === "snell"
        ? nodes[0]
        : undefined;
    let snellTcpReachable = false;
    const egress = await probeEgress(!source && settings.localCore === "mihomo" && this.tunActive());
    // The raw TCP preflight cannot bind to the selected interface. Let Mihomo dial.
    if (!source && snellNode && !egress) {
      try {
        await probeTcpEndpoint(snellNode.address, snellNode.port);
        snellTcpReachable = true;
      } catch (error) {
        throw new Error(
          `${snellNode.name}：Snell v6 TCP ${snellNode.address}:${snellNode.port} 无法连接。请检查 VPS 上该端口是否监听 TCP、NAT 映射和防火墙。底层错误：${String(error)}`,
        );
      }
    }
    const port = await freePort();
    if (source) {
      const config = singboxConfig(nodes, chain, port);
      if (snellNode || process.env.GUNGUN_CORE_DEBUG) config.log.level = "debug";
      return this.ssh.fq<Measurement>(source, "bench", {
        config,
        latencyUrl: settings.latencyUrl,
        downloadUrl: downloadURL.toString(),
        downloadBytes: settings.downloadBytes,
        timeoutMs: settings.timeoutMs,
        speed,
      });
    }
    const engine = settings.localCore;
    const path = typeof this.corePath === "string" ? this.corePath : await this.corePath(engine);
    const config: Record<string, unknown> = customConfig ? customConfig(port) : localCoreConfig[engine](nodes, chain, port);
    if (egress) Object.assign(config, egress);
    if (snellNode || process.env.GUNGUN_CORE_DEBUG) {
      if (engine === "mihomo") config["log-level"] = "debug";
      else config.log = { level: "debug", timestamp: true };
    }
    let runtimeLog = "";
    const signals = [exitCheck?.signal, probe?.signal].filter((s): s is AbortSignal => !!s);
    const run = async (controller: string): Promise<Measurement> => {
      if (siteProbe) return { latencyMs: await siteProbe(port), speedMBps: null, error: null };
      let latencyMs:number;
      if (healthProbe) {
        latencyMs = await healthProbe(async (target, ms) => (await exec("/usr/bin/curl", [
          "-q", "-sS", "--proxy", "socks5h://127.0.0.1:" + port, "--noproxy", "",
          "--max-time", String(ms / 1000), "--output", "/dev/null",
          "--write-out", "%{http_code} %{time_total}", "--", target,
        ], { timeout: ms + 500 })).stdout);
      } else if(probe?.proxyName){
        latencyMs=await nativeDelay(controller,probe.proxyName,settings.latencyUrl,settings.timeoutMs,probe.signal);
      }else{
        // Reuse the proxy connection and report the faster successful sample.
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
        const request = async (budgetMs: number) => (await exec(
          "/usr/bin/curl",
          [...latencyCommon, ...(probe ? [] : ["--output", "/dev/null"]),
            "--", settings.latencyUrl, ...(probe ? [] : [settings.latencyUrl])],
          {
            signal: probe?.signal ?? exitCheck?.signal,
            timeout: budgetMs + 2000,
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
        )).stdout;
        const latencyOutput = !probe && !chain && nodes[0]?.protocol === "wireguard"
          ? await wireGuardLatency(settings.timeoutMs, request, latencyDeadline)
          : await request(settings.timeoutMs * (probe ? 1 : 2));
        const latencySamples = parseCurlLatencySamples(latencyOutput);
        if (!latencySamples.length)
          throw new Error(`延迟测试未获得有效 HTTP 响应：${latencyOutput.trim() || "无响应"}`);
        latencyMs = Math.min(...latencySamples);
      }
      if (exitCheck) await exitCheck.run(port);
      const downloadTimeout = probe?.downloadTimeoutMs ?? settings.timeoutMs;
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
        String(downloadTimeout / 1000),
        "--output",
        "/dev/null",
        "--write-out",
        "%{http_code} %{time_total} %{size_download}",
      ];
      let speedMBps: number | null = null;
      if (speed) {
        try {
          const download = async () => {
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
                signal: probe?.signal ?? exitCheck?.signal,
                timeout: downloadTimeout + 2000,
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
            return size / duration / 1000000;
          };
          speedMBps = await (probe ? probe.download(latencyMs,download) : download());
        } catch (downloadError) {
          const detail = downloadError && typeof downloadError === "object"
            ? String((downloadError as { stderr?: string }).stderr || (downloadError as Error).message || downloadError)
            : String(downloadError);
          return { latencyMs, speedMBps: null, error: "延迟成功，下载失败：" + detail };
        }
      }
      return { latencyMs, speedMBps, error: null };
    };
    const started = Date.now();
    const route = egress ? "独立内核 · " + egress["interface-name"] : "独立内核 · 网卡未验证";
    try {
      const measurement = await this.withProbeCore(path, engine, config, signals, run, !!probe?.proxyName, chunk => {
        runtimeLog = (runtimeLog + chunk.toString()).slice(-8000);
      });
      this.record?.("本机检测", route, started, measurement.error ? "部分失败" : "成功");
      return measurement;
    } catch (e) {
      this.record?.("本机检测", route, started, "失败");
      const secrets = nodes.flatMap(({ wireguard, username, password }) => [
        username ?? "", password ?? "", wireguard?.privateKey ?? "", wireguard?.preSharedKey ?? "",
      ]);
      secrets.push(...masqueSecrets(config));
      const detail = redactLog(`${String(e)}${runtimeLog ? `\n核心日志：${runtimeLog}` : ""}`, secrets);
      if (
        snellNode &&
        snellTcpReachable &&
        (String(e).includes("curl: (28)") || /timed out/i.test(String(e)))
      ) {
        throw new Error(
          `${snellNode.name}：TCP 端口可达，但 Snell v6 代理握手或后续请求超时。请核对客户端与服务端 PSK、Snell v6 mode（当前默认 default），并检查服务端 sing-box 日志。\n${detail}`,
        );
      }
      if (e instanceof WireGuardTransportError) throw new WireGuardTransportError(detail);
      throw new Error(detail);
    }
  }
  async test(
    subject: ProxyNode | Chain,
    nodes: ProxyNode[],
    source: VPS | null,
    settings: Settings,
    speed: boolean,
    exitCheck?: ExitCheck,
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
      } else {
        const deadline = Date.now() + 2 * settings.timeoutMs;
        try {
          Object.assign(result, await this.measure([subject], undefined, source, settings, speed, undefined, undefined, undefined, undefined, exitCheck));
        } catch (error) {
          // A stale DNS result or silent UDP path may persist for the core's
          // lifetime. Reopen once after cleanup, within the original budget.
          const remaining = deadline - Date.now();
          if (!(error instanceof WireGuardTransportError) || remaining < 6000) throw error;
          Object.assign(result, await this.measure(
            [subject], undefined, source, settings, speed, undefined, undefined, undefined, deadline,
          ));
        }
      }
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

