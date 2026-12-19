import { execFile, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { readMacNetworkServices } from "./network-services";
import { readMacProxyServiceStatus, registerMacProxyService, type MacProxyRegistration } from "./macos-registration";
import type { Chain, ProxyNode } from "@gungun/domain";
import type { ActiveProxy, LocalRuntime } from "./local-runtime";
import type { RuntimeRoute } from "./local-runtime";
export interface NetworkService {
  id: string;
  name: string;
  active: boolean;
  proxies: Record<string, unknown>;
}
export interface SystemProxyStatus {
  enabled: boolean;
  conflict: boolean;
  serviceId: string;
  port: number;
  error: string;
}
const systemStatusSchema = z.object({
  enabled: z.boolean(),
  conflict: z.boolean(),
  serviceId: z.string(),
  port: z.number().int().min(0).max(65535),
  error: z.string(),
});
const networkServiceSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  active: z.boolean(),
  proxies: z.record(z.string(), z.unknown()),
});
export interface ProxyAdapter {
  tunBinary?(): string | undefined;
  close?(): void;
  request<T>(action: string, input?: Record<string, unknown>): Promise<T>;
  repairStale?(): Promise<boolean>;
  authorize(repairIfUnloaded?: boolean, manual?: boolean): Promise<MacProxyRegistration>;
}
export class ProxyHelperUnavailable extends Error {}

// A registered job can stay in EX_CONFIG after an external volume was
// unavailable at login. Never unregister a running job or an unrelated copy.
export function failedProxyJob(output: string, binary: string) {
  if (!/^\s*job state = spawn failed\s*$/m.test(output) ||
      !/^\s*last exit code = 78(?:\s*: EX_CONFIG)?\s*$/m.test(output) ||
      /^\s*pid = \d+/m.test(output)) return false;
  const path = output.match(/"Executable" => "([^"]+)"/)?.[1];
  if (!path) return false;
  const suffix = "Gungun.app/Contents/MacOS/gungun-proxy-helper";
  const installed = ["/Applications", join(homedir(), "Applications")]
    .some(dir => binary === join(dir, suffix));
  return path === binary || (installed && path.startsWith("/Volumes/") &&
    path.endsWith("/release/mac-arm64/" + suffix));
}

export async function proxyJobNeedsRepair(binary: string) {
  try {
    const { stdout } = await promisify(execFile)("/bin/launchctl",
      ["print", "system/io.gungun.proxy-helper"], { timeout: 2000 });
    return failedProxyJob(stdout, binary);
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === 113;
  }
}

// KeepAlive lets a previous build outlive its app. Only consider replacing
// an installed daemon after its signed client has failed to connect.
export function installedHelperPid(job: string, binary: string) {
  const relative = "Contents/MacOS/gungun-proxy-helper";
  if (!["/Applications", join(homedir(), "Applications")].some(dir =>
    binary === join(dir, "Gungun.app", relative))) return;
  const lines = job.split("\n").map(line => line.trim());
  if (!lines.includes("parent bundle identifier = io.gungun.desktop") ||
      !lines.includes("program identifier = " + relative + " (mode: 2)") ||
      !lines.includes("state = running")) return;
  return job.match(/^\s*pid = (\d+)$/m)?.[1];
}

export function predatesInstallation(row: string, changedMs: number) {
  const started = row.trim().match(/^(.+?)\s+gungun-proxy-helper$/)?.[1];
  // ps only reports whole seconds. Don't replace a same-second launch.
  return !!started && Date.parse(started) + 1000 <= changedMs;
}

async function installedHelperNeedsCheck(binary: string, manual = false) {
  const run = promisify(execFile);
  try {
    const job = await run("/bin/launchctl", ["print", "system/io.gungun.proxy-helper"], { timeout: 2000 });
    const pid = installedHelperPid(job.stdout, binary);
    if (!pid) return false;
    if (manual) return true;
    const file = await stat(binary);
    const processInfo = await run("/bin/ps", ["-ww", "-p", pid, "-o", "lstart=,comm="],
      { timeout: 2000, env: { ...process.env, LC_ALL: "C" } });
    return predatesInstallation(processInfo.stdout, file.ctimeMs);
  } catch { return false; }
}

export class MacProxyAdapter implements ProxyAdapter {
  constructor(
    private binary: string | undefined,
    private readServices: () => Promise<
      NetworkService[]
    > = readMacNetworkServices,
  ) {}
  tunBinary() { return this.binary; }
  private call<T>(mode: string, input?: unknown): Promise<T> {
    if (process.platform !== "darwin")
      return Promise.reject(
        new Error("系统代理仅支持 macOS；当前平台无法验收"),
      );
    if (!this.binary)
      return Promise.reject(
        new Error(
          "系统代理需要安装已签名的 Gungun.app；开发模式可使用本机核心，但不能注册特权辅助程序",
        ),
      );
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary!, [mode], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "";
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error("系统代理辅助程序请求超时"));
      }, 20000);
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        if (output.length > 2 * 1024 * 1024) child.kill();
      });
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("close", () => {
        clearTimeout(timeout);
        try {
          const reply = JSON.parse(output) as {
            ok: boolean;
            value: T;
            error: string;
            code?: string;
          };
          if (!reply.ok && reply.code === "helperUnavailable") throw new ProxyHelperUnavailable(reply.error);
          if (!reply.ok) throw new Error(reply.error);
          resolve(reply.value);
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(input || {}));
    });
  }
  request<T>(action: string, input: Record<string, unknown> = {}) {
    if (action === "services") {
      // Consult the same SystemConfiguration session source used for enable.
      // Diagnostics must also work before the helper has been registered.
      if (!this.binary) return this.readServices() as Promise<T>;
      return this.call<T>("request", { action }).catch((error: unknown) => {
        if (error instanceof ProxyHelperUnavailable) return this.readServices() as Promise<T>;
        throw error;
      });
    }
    return this.call<T>("request", { ...input, action });
  }
  private async register(repair: boolean) {
    try {
      return registerMacProxyService(this.binary, process.platform, undefined, repair);
    } catch (error) {
      // ServiceManagement can briefly reject registration after unregister.
      if (!repair || !this.binary || readMacProxyServiceStatus(this.binary) !== "notRegistered") throw error;
      await delay(500);
      return registerMacProxyService(this.binary);
    }
  }
  async repairStale() {
    if (process.platform !== "darwin" || !this.binary ||
        !await installedHelperNeedsCheck(this.binary) ||
        readMacProxyServiceStatus(this.binary) !== "enabled") return false;
    return (await this.register(true)).status === "enabled";
  }
  async authorize(repairIfUnloaded = false, manual = false) {
    if (repairIfUnloaded && process.platform === "darwin" && this.binary) {
      if (await proxyJobNeedsRepair(this.binary)) return this.register(true);
      if (await installedHelperNeedsCheck(this.binary, manual)) {
        // The registration CLI can also be invoked without a prior probe.
        try { await this.request("status"); }
        catch (error) {
          if (error instanceof ProxyHelperUnavailable) return this.register(true);
          throw error;
        }
      }
    }
    return this.register(false);
  }
}
export class ProxyController {
  private queue: Promise<unknown> = Promise.resolve();
  private heartbeat?: ReturnType<typeof setInterval>;
  private independent = false;
  private leaseBusy = false;
  private status: SystemProxyStatus = {
    enabled: false,
    conflict: false,
    serviceId: "",
    port: 0,
    error: "",
  };
  constructor(
    readonly runtime: LocalRuntime,
    private adapter: ProxyAdapter,
    private notify = () => {},
  ) {
    runtime.onUnexpected = async () => {
      await this.restore();
    };
  }
  snapshot() {
    return { ...this.status };
  }
  private exclusive<T>(fn: () => Promise<T>) {
    const task = this.queue.then(fn);
    this.queue = task.catch(() => {});
    return task;
  }
  initialize() {
    return this.exclusive(async () => {
      try {
        await this.runtime.initialize();
        // A previous application session's lease must never be adopted silently.
        const status = await this.readStatus().catch(async (error: unknown) => {
          if (!(error instanceof ProxyHelperUnavailable) || !await this.adapter.repairStale?.()) throw error;
          return this.waitForHelper();
        });
        this.status = status;
        if (status.enabled && !status.conflict) await this.restore();
      } catch (error) {
        this.status.error = String(
          error instanceof Error ? error.message : error,
        );
      }
      this.notify();
    });
  }
  private readStatus() {
    return this.adapter
      .request<unknown>("status")
      .then((value) => systemStatusSchema.parse(value));
  }
  services() {
    return this.adapter
      .request<unknown>("services")
      .then((value) => networkServiceSchema.array().parse(value));
  }
  checkHelper() {
    return this.exclusive(async () => {
      try {
        this.status = await this.readStatus();
        return true;
      } catch (error) {
        if (!(error instanceof ProxyHelperUnavailable)) throw error;
        this.status.error = error.message;
        return false;
      }
    });
  }
  authorize() {
    return this.exclusive(async () => {
      if (this.runtime.snapshot().tun || this.status.enabled)
        throw new Error("请先关闭系统代理和 TUN 再修复辅助程序");
      const result = await this.adapter.authorize(true, true);
      if (result.status === "enabled") {
        this.status = await this.waitForHelper();
        this.notify();
      }
      return result;
    });
  }
  private beginLease() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => {
      if (this.leaseBusy) return;
      this.leaseBusy = true;
      void this.readStatus()
        .then(async (status) => {
          this.status = status;
          if (!status.enabled || status.conflict) {
            this.endLease();
            return;
          }
          const services = await this.services();
          const active = services.find((service) => service.active);
          if (active && active.id !== status.serviceId) {
            await this.restore();
            this.status.error =
              "活动网络服务已切换，已恢复之前的代理配置；请为当前网络重新开启";
            return;
          }
          await this.adapter.request("lease", {
            switching: ["starting", "switching"].includes(
              this.runtime.snapshot().state,
            ),
          });
        })
        .catch(async (error) => {
          this.status.error = String(
            error instanceof Error ? error.message : error,
          );
          this.endLease();
          try {
            await this.restore();
          } catch (restoreError) {
            this.status.error += `；恢复失败：${String(restoreError)}`;
          }
        })
        .finally(() => {
          this.leaseBusy = false;
          this.notify();
        });
    }, 2000);
    this.heartbeat.unref();
  }
  private endLease() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }
  private async restore() {
    this.endLease();
    try {
      await this.adapter.request("disable");
      const status = await this.readStatus();
      this.status = status;
      if (status.enabled || status.conflict)
        throw new Error(status.error || "恢复状态验证失败");
    } catch (error) {
      this.status.error = String(
        error instanceof Error ? error.message : error,
      );
      this.notify();
      throw error;
    }
    this.notify();
  }
  private async waitForHelper() {
    const waits = [200, 500];
    for (;;) {
      try { return await this.readStatus(); }
      catch (error) {
        if (!(error instanceof ProxyHelperUnavailable)) throw error;
        const wait = waits.shift();
        if (!wait) throw new Error("macOS 已允许辅助程序，但仍无法连接。请在设置中修复辅助程序。", { cause: error });
        await delay(wait);
      }
    }
  }
  private authorizedStatus() {
    return this.readStatus().catch(async (error: unknown) => {
      if (!(error instanceof ProxyHelperUnavailable)) throw error;
      const registration = await this.adapter.authorize(true);
      if (registration.status === "requiresApproval") return null;
      return this.waitForHelper();
    });
  }
  enableTun(active: ActiveProxy, nodes: ProxyNode[], chain: Chain | undefined, port: number, route?: RuntimeRoute) {
    return this.exclusive(async (): Promise<"enabled" | "requiresApproval"> => {
      if (this.runtime.snapshot().tun) return "enabled";
      const current = await this.authorizedStatus();
      if (!current) return "requiresApproval";
      this.status = current;
      if (current.conflict || current.enabled) throw new Error("请先关闭系统代理并处理代理冲突");
      const helper = this.adapter.tunBinary?.();
      if (!helper || await this.adapter.request("tunSupport").catch(() => false) !== true)
        throw new Error("后台助手不支持 TUN，请更新已安装的 Gungun.app 并重新启动后台助手");
      await this.runtime.setTun(active, nodes, chain, port, route, helper);
      return "enabled";
    });
  }
  disableTun(target: () => [ActiveProxy, ProxyNode[], Chain | undefined, number, RuntimeRoute?]) {
    return this.exclusive(async () => {
      if (!this.runtime.snapshot().tun) return;
      if (!this.independent) return this.runtime.stop();
      try {
        await this.runtime.setTun(...target());
      } catch (error) {
        this.independent = false;
        await this.runtime.stop();
        throw new Error("已关闭 TUN，无法恢复本机监听：" + String(error));
      }
    });
  }
  enable(
    active: ActiveProxy,
    nodes: ProxyNode[],
    chain: Chain | undefined,
    port: number,
    requestedServiceId?: string,
    route?: RuntimeRoute,
  ) {
    return this.exclusive(async (): Promise<"enabled" | "requiresApproval"> => {
      if (this.runtime.snapshot().tun) throw new Error("请先关闭 TUN 模式");
      const current = await this.authorizedStatus();
      if (!current) return "requiresApproval";
      this.status = current;
      if (current.conflict)
        throw new Error("系统代理存在外部修改冲突，请先在设置中核验");
      if (current.enabled) {
        if ((!requestedServiceId || current.serviceId === requestedServiceId) && current.port === port) return "enabled";
        throw new Error("请先关闭当前系统代理，再切换服务或端口");
      }
      // macOS may briefly publish no primary service while changing networks.
      let service: NetworkService | undefined;
      for (const wait of [0, 200, 500]) {
        if (wait) await delay(wait);
        const candidates = (await this.services()).filter(item => item.active);
        if (candidates.length === 1) {
          service = candidates[0];
          break;
        }
      }
      if (!service) throw new Error("macOS 未提供唯一的活动网络服务，请在设置的代理诊断中检查网络连接");
      if (requestedServiceId && service.id !== requestedServiceId)
        throw new Error("所选服务不是当前活动网络服务，请刷新后重试");
      const serviceId = service.id;
      const alreadyRunning = this.runtime.snapshot().state === "running";
      if (
        !alreadyRunning ||
        JSON.stringify(this.runtime.snapshot().active) !==
          JSON.stringify(active) ||
        this.runtime.snapshot().port !== port
      )
        await this.runtime.start(active, nodes, chain, port, route);
      try {
        await this.adapter.request("enable", {
          serviceId,
          port,
        });
        const status = await this.readStatus();
        this.status = status;
        if (
          !status.enabled ||
          status.conflict ||
          status.serviceId !== serviceId ||
          status.port !== port
        )
          throw new Error("系统代理设置验证失败");
        this.beginLease();
        this.notify();
      } catch (error) {
        let rollback = "";
        try {
          await this.restore();
        } catch (e) {
          rollback = `；回滚失败：${String(e)}`;
        }
        // Keep a usable core while rollback is unresolved; the daemon keeps its recovery record.
        if (!rollback && !alreadyRunning && !this.independent)
          await this.runtime.stop();
        throw new Error(`${String(error)}${rollback}`);
      }
      return "enabled";
    });
  }
  disable() {
    return this.exclusive(async () => {
      if (this.runtime.snapshot().tun) return;
      await this.restore();
      if (!this.independent) await this.runtime.stop();
    });
  }
  private async changeCore(
    active: ActiveProxy,
    nodes: ProxyNode[],
    chain: Chain | undefined,
    port: number,
    route?: RuntimeRoute,
  ) {
    const managed = this.status.enabled && !this.status.conflict;
    if (managed) await this.adapter.request("beginSwitch");
    let failure: unknown;
    try {
      await this.runtime.start(active, nodes, chain, port, route);
    } catch (error) {
      failure = error;
    }
    if (managed) {
      try {
        await this.adapter.request("endSwitch");
      } catch (error) {
        this.status.error = `切换后系统代理监测恢复失败：${String(error)}`;
        this.notify();
        throw new Error(
          `${failure ? `${String(failure)}；` : ""}${this.status.error}`,
        );
      }
    }
    if (failure) throw failure;
  }
  start(
    active: ActiveProxy,
    nodes: ProxyNode[],
    chain: Chain | undefined,
    port: number,
    route?: RuntimeRoute,
  ) {
    return this.exclusive(async () => {
      if (this.status.enabled && this.status.port !== port)
        throw new Error("修改监听端口前请先关闭系统代理");
      await this.changeCore(active, nodes, chain, port, route);
      this.independent = true;
    });
  }
  switch(
    active: ActiveProxy,
    nodes: ProxyNode[],
    chain: Chain | undefined,
    port: number,
    route?: RuntimeRoute,
  ) {
    return this.exclusive(async () => {
      if (this.runtime.snapshot().state === "running") {
        if (this.status.enabled && this.status.port !== port)
          throw new Error("修改端口前请先关闭系统代理");
        await this.changeCore(active, nodes, chain, port, route);
      }
    });
  }
  stop() {
    return this.exclusive(async () => {
      if (this.status.enabled || this.status.conflict) await this.restore();
      this.independent = false;
      await this.runtime.stop();
    });
  }
  acknowledge(confirm: boolean) {
    return this.exclusive(async () => {
      z.literal(true).parse(confirm);
      await this.adapter.request("acknowledgeConflict", { confirm });
      this.status = await this.readStatus();
      this.notify();
    });
  }
  async shutdown() {
    await this.exclusive(async () => {
      try {
        if (this.status.enabled || this.status.conflict) await this.restore();
      } finally {
        this.endLease();
        this.adapter.close?.();
        await this.runtime.stop();
      }
    });
  }
}
