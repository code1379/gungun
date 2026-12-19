import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createConnection, isIP } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { toSingBox, type ProxyNode } from "@gungun/domain";
import { availablePort } from "./local-runtime";
import type { Account, Endpoint } from "./warp-account";

export type Result = Endpoint & {
  ms?: number;
  speed?: number;
  exit?: string;
  country?: string;
  error?: string;
};
const exec = promisify(execFile);
export function bridgeConfig(node: ProxyNode, e: Endpoint, port: number) {
  if (e.protocol !== "H2") throw new Error("指定前置节点时仅支持 H2");
  if (
    node.id.startsWith("warp-") ||
    (isIP(node.address) && node.address.startsWith("127."))
  )
    throw new Error("不能用本机代理作为 WARP 前置");
  return {
    inbounds: [
      {
        type: "direct",
        listen: "127.0.0.1",
        listen_port: port,
        network: "tcp",
        override_address: e.ip,
        override_port: e.port,
      },
    ],
    outbounds: [toSingBox(node, "front")],
    route: { final: "front" },
  };
}
export function tunnelInput(
  a: Account,
  e: Endpoint,
  port: number,
  password: string,
) {
  const v6 = isIP(e.ip) === 6;
  const args = [
    "socks",
    "-c",
    "/dev/fd/0",
    "-b",
    "127.0.0.1",
    "-p",
    String(port),
    "-P",
    String(e.port),
    "-u",
    "gungun",
    "-w",
    password,
  ];
  if (a.type === "Zero Trust")
    args.push("-s", "zt-masque.cloudflareclient.com");
  if (v6) args.push("-6");
  if (!a.ipv4) args.push("-F");
  if (!a.ipv6) args.push("-S");
  if (e.protocol === "H2") args.push("--http2");
  const field =
    "endpoint_" + (e.protocol === "H2" ? "h2_" : "") + (v6 ? "v6" : "v4");
  return {
    args,
    config: {
      [field]: e.ip,
      private_key: a.private_key,
      endpoint_pub_key: a.endpoint_pub_key,
      ipv4: a.ipv4,
      ipv6: a.ipv6,
    },
  };
}
export function trace(text: string) {
  const data = Object.fromEntries(
    text
      .trim()
      .split(/\r?\n/)
      .map((line) => line.split("=")),
  );
  if (!["on", "plus"].includes(data.warp) || !isIP(data.ip))
    throw new Error("出口未验证为 WARP");
  return { exit: data.ip, country: data.loc };
}
export class Tunnel {
  private children = new Set<ChildProcess>();
  private controller = new AbortController();
  constructor(
    private resources: string,
    readonly port: number,
    private password: string,
  ) {}
  get stopped() {
    return this.controller.signal.aborted;
  }
  close() {
    this.controller.abort();
    for (const child of this.children)
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
  }
  private async start(
    file: string,
    args: string[],
    input: object,
    port: number,
  ) {
    if (this.stopped) throw new Error("已停止");
    await availablePort(port);
    if (this.stopped) throw new Error("已停止");
    const child = spawn(join(this.resources, file), args, {
      stdio: ["pipe", "ignore", "ignore"],
    });
    this.children.add(child);
    let failed = false;
    child.once("error", () => {
      failed = true;
      this.close();
    });
    child.once("exit", () => {
      this.children.delete(child);
      this.close();
    });
    child.stdin.on("error", () => this.close());
    child.stdin.end(JSON.stringify(input));
    for (let i = 0; i < 75; i++) {
      await delay(120);
      if (failed)
        throw new Error("未找到 " + file + "，请运行 pnpm prepare:dev");
      if (this.stopped) throw new Error("隧道进程退出，请检查配置和端点");
      const ready = await new Promise<boolean>((resolve) => {
        const socket = createConnection(port, "127.0.0.1");
        socket
          .on("connect", () => {
            socket.destroy();
            resolve(true);
          })
          .on("error", () => resolve(false));
      });
      if (ready) return;
    }
    throw new Error("隧道连接超时");
  }
  async open(a: Account, e: Endpoint, front?: ProxyNode) {
    if (front) {
      const p = await availablePort();
      await this.start(
        "sing-box-darwin-arm64",
        ["run", "-c", "stdin"],
        bridgeConfig(front, e, p),
        p,
      );
      e = { ip: "127.0.0.1", port: p, protocol: "H2" };
    }
    const { args, config } = tunnelInput(a, e, this.port, this.password);
    await this.start("usque", args, config, this.port);
    return this.verify();
  }
  private async curl(url: string, args: string[] = []) {
    try {
      return (
        await exec(
          "/usr/bin/curl",
          [
            "-q",
            "-sS",
            "--max-time",
            "10",
            "--noproxy",
            "",
            "--proxy",
            "socks5h://127.0.0.1:" + this.port,
            "--proxy-user",
            "gungun:" + this.password,
            ...args,
            url,
          ],
          { signal: this.controller.signal, timeout: 12000, maxBuffer: 65536 },
        )
      ).stdout;
    } catch {
      throw new Error("经 WARP 请求失败或超时");
    }
  }
  async verify() {
    const start = Date.now();
    return {
      ...trace(
        await this.curl("https://www.cloudflare.com/cdn-cgi/trace", ["-f"]),
      ),
      ms: Date.now() - start,
    };
  }
  async download() {
    return Math.round(
      Number(
        await this.curl("https://speed.cloudflare.com/__down?bytes=1000000", [
          "-f",
          "-o",
          "/dev/null",
          "-w",
          "%{speed_download}",
        ]),
      ) / 1024,
    );
  }
  async diagnose(host: string) {
    if (!/^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/i.test(host))
      throw new Error("请输入网站域名");
    return this.curl("https://" + host + "/", [
      "-I",
      "-o",
      "/dev/null",
      "-w",
      "HTTP %{response_code} · %{time_total} s",
    ]);
  }
}
