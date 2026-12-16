import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { readMacNetworkServices } from "./network-services";
import { registerMacProxyService, type MacProxyRegistration } from "./macos-registration";
import type { Chain, ProxyNode } from "@gungun/domain";
import type { ActiveProxy, LocalRuntime } from "./local-runtime";
import type { VpnGateRoute } from "@gungun/domain";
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
  request<T>(action: string, input?: Record<string, unknown>): Promise<T>;
  authorize(repairIfUnloaded?: boolean): Promise<MacProxyRegistration>;
}
export class ProxyHelperUnavailable extends Error {}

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
    if (action === "services") return this.readServices() as Promise<T>;
    return this.call<T>("request", { ...input, action });
  }
  async authorize(repairIfUnloaded = false) {
    let repair = false;
    if (repairIfUnloaded && process.platform === "darwin" && this.binary) {
      try {
        await promisify(execFile)("/bin/launchctl", ["print", "system/io.gungun.proxy-helper"], { timeout: 2000 });
      } catch (error) {
        // A loaded job might belong to another copy of Gungun. Only repair
        // when launchd explicitly reports that no job exists with this label.
        repair = error instanceof Error && "code" in error && error.code === 113;
      }
    }
    return registerMacProxyService(this.binary, process.platform, undefined, repair);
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
        const status = await this.readStatus();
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
  async authorize() {
    const result = await this.adapter.authorize();
    if (result.status === "enabled") {
      this.status = await this.readStatus();
      this.notify();
    }
    return result;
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
  private authorizedStatus() {
      return this.readStatus().catch(async (error: unknown) => {
        if (!(error instanceof ProxyHelperUnavailable)) throw error;
        const registration = await this.adapter.authorize(true);
        if (registration.status === "requiresApproval") return null;
        try {
          return await this.readStatus();
        } catch (error) {
          if (!(error instanceof ProxyHelperUnavailable)) throw error;
          throw new Error("macOS 已允许辅助程序，但仍无法连接。请确认登记的 Gungun.app 所在磁盘已挂载，再到设置中修复辅助程序。", { cause: error });
        }
      });
  }
  enableTun(active: ActiveProxy, nodes: ProxyNode[], chain: Chain | undefined, port: number, route?: VpnGateRoute) {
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
  disableTun(target: () => [ActiveProxy, ProxyNode[], Chain | undefined, number, VpnGateRoute?]) {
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
    vpnGate?: VpnGateRoute,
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
      const service = (await this.services()).find((service) =>
        service.active && (!requestedServiceId || service.id === requestedServiceId),
      );
      if (!service) throw new Error("无法确定当前活动网络服务，请检查 macOS 网络连接");
      const serviceId = service.id;
      const alreadyRunning = this.runtime.snapshot().state === "running";
      if (
        !alreadyRunning ||
        JSON.stringify(this.runtime.snapshot().active) !==
          JSON.stringify(active) ||
        this.runtime.snapshot().port !== port
      )
        await this.runtime.start(active, nodes, chain, port, vpnGate);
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
    vpnGate?: VpnGateRoute,
  ) {
    const managed = this.status.enabled && !this.status.conflict;
    if (managed) await this.adapter.request("beginSwitch");
    let failure: unknown;
    try {
      await this.runtime.start(active, nodes, chain, port, vpnGate);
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
    vpnGate?: VpnGateRoute,
  ) {
    return this.exclusive(async () => {
      if (this.status.enabled && this.status.port !== port)
        throw new Error("修改监听端口前请先关闭系统代理");
      await this.changeCore(active, nodes, chain, port, vpnGate);
      this.independent = true;
    });
  }
  switch(
    active: ActiveProxy,
    nodes: ProxyNode[],
    chain: Chain | undefined,
    port: number,
    vpnGate?: VpnGateRoute,
  ) {
    return this.exclusive(async () => {
      if (this.runtime.snapshot().state === "running") {
        if (this.status.enabled && this.status.port !== port)
          throw new Error("修改端口前请先关闭系统代理");
        await this.changeCore(active, nodes, chain, port, vpnGate);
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
        await this.runtime.stop();
      }
    });
  }
}
