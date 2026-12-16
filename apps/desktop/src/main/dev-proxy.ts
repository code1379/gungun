import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readMacNetworkServices } from "./network-services";
import type { ProxyAdapter } from "./system-proxy";

// Keep the authorization session and watchdog alive across requests. The only
// channel is the child's inherited pipes. Closing stdin triggers recovery.
export class DevelopmentProxyAdapter implements ProxyAdapter {
  private connection?: ReturnType<DevelopmentProxyAdapter["connect"]>;
  constructor(
    private source: string,
    private journal: string,
  ) {}
  authorize(): Promise<never> {
    return Promise.reject(
      new Error("开发模式在开启系统代理时直接向 macOS 申请授权"),
    );
  }
  request<T>(action: string, input: Record<string, unknown> = {}): Promise<T> {
    if (action === "services") return readMacNetworkServices() as Promise<T>;
    this.connection ??= this.connect();
    return this.connection.send({ ...input, action }) as Promise<T>;
  }
  close() {
    this.connection?.end();
  }
  private connect() {
    const child = spawn(
      "/usr/bin/xcrun",
      ["swift", "-D", "DEVELOPMENT_PROXY", this.source, this.journal],
      {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const waiting: Array<{
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }> = [];
    let diagnostic = "";
    child.stderr.on("data", (chunk) => {
      diagnostic = (diagnostic + chunk).slice(-1024);
    });
    const connection = {
      end: () => child.stdin.end(),
      send: (request: object) =>
        new Promise<unknown>((resolve, reject) => {
          waiting.push({ resolve, reject });
          child.stdin.write(JSON.stringify(request) + "\n");
        }),
    };
    const close = (reason: Error) => {
      if (this.connection === connection) this.connection = undefined;
      child.stdin.end();
      for (const item of waiting.splice(0)) item.reject(reason);
    };
    child.on("error", close);
    child.stdin.on("error", close);
    child.once("close", () =>
      close(
        new Error(
          "开发代理进程已退出，请检查 Xcode 命令行工具。" + diagnostic.trim(),
        ),
      ),
    );
    createInterface({ input: child.stdout }).on("line", (line) => {
      const current = waiting.shift();
      if (!current) return;
      try {
        const reply = JSON.parse(line);
        if (!reply.ok) throw new Error(reply.error || "开发代理请求失败");
        current.resolve(reply.value);
      } catch (error) {
        current.reject(
          error instanceof Error ? error : new Error("开发代理响应无效"),
        );
      }
    });
    return connection;
  }
}
