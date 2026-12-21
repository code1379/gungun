import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { preferredIPConnection } from "@gungun/domain";

type Job =
  | {
      mode: "internal";
      operation: string;
      url: string;
      method: string;
      email?: string;
      key?: string;
      data?: string;
      proxyPort?: number;
    }
  | { mode: "ur"; operation: string; key: string; payload?: unknown }
  | { mode: "source" | "preflight"; url: string }
  | { mode: "latency"; addresses: string[] }
  | {
      mode: "ws";
      addresses: string[];
      profiles: NonNullable<ReturnType<typeof preferredIPConnection>>[];
    }
  | { mode: "download"; addresses: string[]; url: string; seconds: number };

type Result = {
  Bytes?: string;
  RetryAfter?: string;
  Index: number;
  Received: number;
  Latency: number;
  Speed: number;
  Colo: string;
  Status: number;
  Size: number;
  Body: string;
};

export function physicalDevice(route: string) {
  const name = /^\s*interface:\s*(en\d+)\s*$/m.exec(route)?.[1];
  if (!name)
    throw new Error(
      "无法确认本机物理出口，已停止直连请求。请检查默认网卡和 VPN",
    );
  return name;
}

export async function directScanner(binary: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const { stdout } = await promisify(execFile)(
    "/sbin/route",
    ["-n", "get", "default"],
    { timeout: 3000, signal },
  );
  const device = physicalDevice(stdout);
  return {
    device,
    run: (job: Job, progress?: (result: Result, completed: number) => void) =>
      runDirect(binary, device, job, signal, progress),
  };
}

export function runDirect(
  binary: string,
  device: string,
  job: Job,
  signal: AbortSignal,
  progress?: (result: Result, completed: number) => void,
) {
  return new Promise<Result[]>((resolve, reject) => {
    signal.throwIfAborted();
    const count =
      "addresses" in job
        ? job.addresses.length * (job.mode === "ws" ? job.profiles.length : 1)
        : 1;
    // Only the bound helper may dial. Do not inherit system proxy/environment overrides.
    const child = spawn(binary, [], {
      env: {},
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stop = () => {
      child.kill("SIGKILL");
    };
    signal.addEventListener("abort", stop, { once: true });
    let buffer = "",
      error = "",
      completed = 0;
    const rows: Result[] = [];
    child.once("error", reject);
    child.stdin.once("error", () => {
      stop();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      error = (error + chunk).slice(-500);
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (!chunk.includes("\n")) {
        buffer += chunk;
        return;
      }
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop()!;
      try {
        for (const line of lines) {
          const row: Result = JSON.parse(line);
          if (
            !Number.isInteger(row.Index) ||
            row.Index < 0 ||
            row.Index >= count ||
            rows[row.Index]
          )
            throw new Error("直连工具返回无效结果");
          rows[row.Index] = row;
          completed++;
          progress?.(row, completed);
        }
      } catch (e) {
        stop();
        reject(e);
      }
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted)
        reject(
          Object.assign(new Error("直连请求已取消"), { name: "AbortError" }),
        );
      else if (code !== 0 || completed !== count || buffer)
        reject(new Error(error.trim() || "本机直连检测未完成"));
      else resolve(rows);
    });
    child.stdin.on("error", stop);
    child.stdin.end(JSON.stringify({ ...job, device }));
  });
}

export type DirectScanner = Awaited<ReturnType<typeof directScanner>>;
