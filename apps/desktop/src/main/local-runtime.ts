import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtemp,
  writeFile,
  mkdir,
  chmod,
  rm,
  readdir,
} from "node:fs/promises";
import { join } from "node:path";
import { createServer, createConnection, type AddressInfo } from "node:net";
import { settingsDefaults, vpnGateConfig, type ActiveProxy, type Chain, type LocalCore, type ProxyNode, type VpnGateRoute, type Policy, type ServiceConnections } from "@gungun/domain";
import { applyBypass } from "./bypass";
import { tunConfig, verifyTun, type TunSSHHost } from "./tun";
import { gateController } from "./gate-controller";
import { createCoreReadiness } from "./core-readiness";
import { checkCoreVersion, coreCommand, localCoreConfig } from "./local-core";
const exec = promisify(execFile);
export type { ActiveProxy } from "@gungun/domain";
export type RuntimeRoute = VpnGateRoute | { build: (port: number) => Record<string,unknown>; secrets?: string[]; exitLabels?: Record<string,string>;exitRefs?:Record<string,string> };
export interface RuntimeStatus {
  tun?: boolean;
  state: "stopped" | "starting" | "running" | "switching" | "error";
  port: number;
  active: ActiveProxy | null;
  error: string;
  logs: string[];
  version: string;
  core: LocalCore | null;
}
export async function availablePort(port = 0) {
  const server = createServer();
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(port, "127.0.0.1", resolve),
  );
  const bound = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return bound;
}
export function masqueSecrets(config: Record<string,unknown>):string[]{
  return Array.isArray(config.proxies) ? config.proxies.flatMap(p=>p.type==="masque" && typeof p["private-key"]==="string"?[p["private-key"]]:[]) : [];
}
export function redactLog(line: string, secrets: string[] = []) {
  for (const secret of secrets
    .filter((s) => s.length > 2)
    .sort((a, b) => b.length - a.length))
    line = line.split(secret).join("[redacted]");
  return line
    .replace(
      /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi,
      "[uuid]",
    )
    .replace(
      /((?:password|token|private_key|psk|uuid)["'\s:=]+)[^\s,}"']+/gi,
      "$1[redacted]",
    );
}
interface Running {
  tunHelper?: string;
  engine: LocalCore;
  child: ChildProcess;
  dir: string;
  config: Record<string, unknown>;
  stopProbe: () => Promise<void>;
  active: ActiveProxy;
  port: number;
  secrets: string[];
  exitLabels?: Record<string,string>;
  exitRefs?: Record<string,string>;
  controller?: Awaited<ReturnType<typeof gateController>>;
  intentional: boolean;
  exited: Promise<void>;
}
export class LocalRuntime {
  private running?: Running;
  private queue: Promise<unknown> = Promise.resolve();
  private status: RuntimeStatus = {
    state: "stopped",
    port: settingsDefaults.localProxyPort,
    active: null,
    error: "",
    logs: [],
    version: "",
    core: null,
  };
  private initialized = false;
  onUnexpected: () => Promise<void> = async () => {};
  constructor(
    private core: (engine: LocalCore) => Promise<string>,
    private directory: string,
    private notify = () => {},
    private supervisor?: string,
    private selectedCore: () => LocalCore = () => "sing-box",
    private sshHosts: () => TunSSHHost[] = () => [],
    private warpBinaries: string[] = [],
    private bypass: () => string[] = () => [],
  ) {}
  captureSession() {
    const run = this.running;
    if (!run || this.status.state !== "running") return;
    return { port: run.port, valid: () => run === this.running && this.status.state === "running" };
  }
  siteSession() {
    const run = this.running;
    if (!run || this.status.state !== "running" || run.active.kind !== "policy") return;
    return { port: run.port, activeSites: run.controller?.activeSites,
      valid: () => run === this.running && this.status.state === "running" };
  }
  async liveTraffic(presets?:Policy["presets"]){
    const run=this.running;
    if(!run || this.status.state!=="running")return {state:"stopped"};
    if(!run.controller || !run.exitLabels)return {state:"unsupported"};
    const result=await run.controller.traffic(run.exitLabels,run.exitRefs??{},presets);
    return this.running===run?result:{state:"unavailable"};
  }
  updateSite(route:Extract<RuntimeRoute,{build:unknown}>,nodes:ProxyNode[],matches:(host:string)=>boolean,commit:()=>void){
    return this.exclusive(async()=>{
      const run=this.running;
      if(!run?.controller || run.engine!=="mihomo" || this.status.state!=="running")throw new Error("请先启动 Mihomo 规则代理");
      const controller=run.controller;
      const base=route.build(run.port);
      const config=(value:Record<string,unknown>)=>applyBypass(structuredClone(run.tunHelper?tunConfig(value,this.sshHosts(),this.warpBinaries):value), "mihomo", this.bypass(), !!run.tunHelper);
      const ids=await controller.matchingIds(matches,run.exitLabels??{},run.exitRefs??{});
      const changed=JSON.stringify(base)!==JSON.stringify(run.config);
      const extra=nodes.flatMap(n=>[n.password,n.uuid,n.obfsPassword,n.publicKey,n.wireguard?.privateKey??"",n.wireguard?.preSharedKey??""]);
      run.secrets.push(...[...new Set([...extra,...masqueSecrets(base),...(route.secrets??[])])].filter(s=>s&&!run.secrets.includes(s)));
      try {
        if(changed){
          await controller.reload(config(base));
          if(run.tunHelper)await verifyTun();
        }
        if(run!==this.running)throw new Error("本机代理已变化");
        commit();
      }catch(e){
        if(changed && run===this.running)await controller.reload(config(run.config));
        throw e;
      }
      run.config=base;
      run.exitLabels=route.exitLabels;
      run.exitRefs=route.exitRefs;
      return changed ? controller.disconnect(ids) : 0;
    });
  }
  async serviceConnections(presets?: Policy["presets"]): Promise<ServiceConnections> {
    const run = this.running;
    const empty = { video: [], youtube: [], ai: [] };
    if (!run || this.status.state !== "running") return {state:"stopped", ...empty};
    if (!run.controller || !run.exitLabels) return {state:"unsupported", ...empty};
    try {
      const current = await run.controller.connections(run.exitLabels, presets);
      if (run === this.running && this.status.state === "running") return current;
    } catch { /* Do not expose controller responses or stale results. */ }
    return {state:"unavailable", ...empty};
  }
  async gateSelections() {
    const run = this.running;
    if (!run?.controller || this.status.state !== "running") return {};
    const selections = await run.controller.read();
    return run===this.running ? selections : {};
  }
  snapshot(): RuntimeStatus {
    return { ...this.status, tun: !!this.running?.tunHelper, logs: [...this.status.logs] };
  }
  exclusive<T>(job: () => Promise<T>): Promise<T> {
    const task = this.queue.then(job);
    this.queue = task.catch(() => {});
    return task;
  }
  start(
    active: ActiveProxy,
    nodes: ProxyNode[],
    chain: Chain | undefined,
    port: number,
    route?: RuntimeRoute,
  ) {
    return this.exclusive(() => this.switch(active, nodes, chain, port, route, this.running?.tunHelper));
  }
  setTun(active: ActiveProxy, nodes: ProxyNode[], chain: Chain | undefined, port: number, route: RuntimeRoute | undefined, helper?: string) {
    return this.exclusive(() => this.switch(active, nodes, chain, port, route, helper));
  }
  private emit() {
    this.notify();
  }
  async initialize() {
    if (this.initialized) return;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    for (const entry of await readdir(this.directory, {
      withFileTypes: true,
    })) {
      if (entry.name.startsWith("run-"))
        await rm(join(this.directory, entry.name), {
          recursive: true,
          force: true,
        });
    }
    this.initialized = true;
  }
  private async prepare(
    engine: LocalCore,
    config: Record<string, unknown>,
    active: ActiveProxy,
    port: number,
    secrets: string[],
    exitLabels?: Record<string,string>,
    tunHelper?: string,
    exitRefs?:Record<string,string>,
  ) {
    await this.initialize();
    const core = await this.core(engine);
    const version = await checkCoreVersion(core, engine);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const dir = await mkdtemp(join(this.directory, "run-"));
    let probe: Awaited<ReturnType<typeof createCoreReadiness>> | undefined;
    let controller: Running["controller"];
    try {
      const runtimeConfig: Record<string, unknown> = structuredClone(tunHelper ? tunConfig(config, this.sshHosts(), this.warpBinaries) : config);
      applyBypass(runtimeConfig, engine, this.bypass(), !!tunHelper);
      const baseRuleCount=Array.isArray(runtimeConfig.rules)?runtimeConfig.rules.length:0;
      probe = await createCoreReadiness(runtimeConfig, engine);
      if(engine==="mihomo" && active.kind==="policy") controller=await gateController(runtimeConfig,baseRuleCount);
      const command = coreCommand(engine, dir);
      // JSON is a YAML subset and keeps configuration serialization identical across engines.
      await writeFile(command.configPath, JSON.stringify(runtimeConfig), {
        mode: 0o600,
      });
      await exec(core, command.check, {
        env: command.env,
        timeout: 15000,
        maxBuffer: 65536,
      }).catch(() => {
        throw new Error(`${engine} 配置校验失败；当前正常代理保持运行`);
      });
      return {
        core,
        engine,
        version,
        command,
        dir,
        config,
        exitLabels,exitRefs,
        tunHelper,
        controller,
        stopProbe: async () => {await Promise.all([probe?.close(),controller?.close()]);},
        waitReady: probe.wait,
        active,
        port,
        secrets,
      };
    } catch (error) {
      await controller?.close();
      await probe?.close();
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
  private async launch(prepared: Awaited<ReturnType<LocalRuntime["prepare"]>>) {
    const { start: args, env } = prepared.command;
    const executable = prepared.tunHelper ?? prepared.core;
    const parameters = prepared.tunHelper ? ["tun", prepared.core, ...args] : args;
    const child = this.supervisor
      ? spawn(process.execPath, [this.supervisor, executable, ...parameters], {
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
          stdio: ["pipe", "pipe", "pipe"],
        })
      : spawn(executable, parameters, { env, stdio: ["pipe", "pipe", "pipe"] });
    const run: Running = {
      ...prepared,
      child,
      intentional: false,
      exited: Promise.resolve(),
    };
    let exited = false;
    run.exited = new Promise<void>((resolve) => {
      child.once("close", () => {
        exited = true;
        resolve();
      });
      child.once("error", () => {
        exited = true;
        resolve();
      });
    });
    let tunnelError: string | undefined;
    for (const stream of [child.stdout, child.stderr]) {
      let pending = "";
      stream?.on("data", (b: Buffer) => {
        pending += b.toString();
        const lines = pending.split("\n");
        pending = lines.pop() || "";
        // Core logs are line-based; keep fragments together so split credentials are redacted.
        if (lines.length) {
          if (prepared.tunHelper && stream === child.stderr) {
            const message = lines.find(line => line.startsWith("TUN: "));
            if (message) tunnelError = redactLog(message, prepared.secrets);
          }
          this.status.logs = [
            ...this.status.logs,
            ...lines.map((line) => redactLog(line + "\n", prepared.secrets)),
          ].slice(-160);
          this.emit();
        }
        if (pending.length > 65536)
          pending = "[oversized core log line omitted]";
      });
      stream?.on("end", () => {
        if (pending) {
          this.status.logs = [
            ...this.status.logs,
            redactLog(pending, prepared.secrets),
          ].slice(-160);
          this.emit();
        }
      });
    }
    void run.exited.then(async () => {
      if (run.intentional || this.running !== run) return;
      this.running = undefined;
      this.status.state = "error";
      this.status.error = `本机 ${run.engine} 意外退出`;
      this.emit();
      try {
        await this.onUnexpected();
      } catch (error) {
        this.status.error += `；网络恢复失败：${String(error)}`;
      }
      await prepared.stopProbe();
      await rm(prepared.dir, { recursive: true, force: true });
      this.emit();
    });
    try {
      await prepared.waitReady(() => exited);
      if (prepared.tunHelper) await verifyTun();
      // The private direct probe checks routing independently from an unreachable node.
      const deadline = Date.now() + 5000;
      while (true) {
        if (exited)
          throw new Error(`${run.engine} 启动失败，请查看已脱敏的运行日志`);
        try {
          await this.socksGreeting(prepared.port);
          break;
        } catch {
          if (Date.now() >= deadline) throw new Error("本机 mixed 端口未就绪");
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      if (exited) throw new Error("核心在启动验证期间退出");
      return run;
    } catch (error) {
      await this.dispose(run);
      if (tunnelError) throw new Error(tunnelError);
      throw error;
    }
  }
  private socksGreeting(port: number) {
    return new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let response = Buffer.alloc(0);
      socket.setTimeout(250, () => socket.destroy(new Error("SOCKS 握手超时")));
      socket.once("connect", () => socket.write(Buffer.from([5, 1, 0])));
      socket.on("data", (b) => {
        response = Buffer.concat([response, b]);
        if (response.length < 2) return;
        socket.destroy();
        if (response[0] === 5 && response[1] === 0) resolve();
        else reject(new Error("mixed inbound 握手失败"));
      });
      socket.once("error", reject);
    });
  }
  private async dispose(run: Running) {
    run.intentional = true;
    run.child.stdin?.end();
    run.child.kill("SIGTERM");
    const timer = setTimeout(() => run.child.kill("SIGKILL"), 2500);
    await run.exited;
    clearTimeout(timer);
    await run.stopProbe();
    await rm(run.dir, { recursive: true, force: true });
  }
  private async switch(
    active: ActiveProxy,
    nodes: ProxyNode[],
    chain: Chain | undefined,
    port: number,
    route?: RuntimeRoute,
    tunHelper?: string,
  ) {
    const engine = this.selectedCore();
    if (tunHelper && (engine !== "mihomo" || process.platform !== "darwin" || process.arch !== "arm64"))
      throw new Error("TUN 模式需要 Apple Silicon macOS 和 Mihomo");
    const vpnGate = route && "profile" in route ? route : undefined;
    if (vpnGate && engine !== "mihomo") throw new Error("请先在「设置 → 本机代理」选择 mihomo");
    const base = route && "build" in route ? route.build(port) : vpnGate
      ? vpnGateConfig(vpnGate.profile, nodes[0], vpnGate.exit, port)
      : localCoreConfig[engine](nodes, chain, port);
    const secrets = nodes.flatMap((n) => [
      n.password,
      n.uuid,
      n.obfsPassword,
      n.publicKey,
      n.wireguard?.privateKey ?? "",
      n.wireguard?.preSharedKey ?? "",
    ]);
    secrets.push(...masqueSecrets(base));
    if (route && "build" in route && route.secrets) secrets.push(...route.secrets);
    if (vpnGate) secrets.push(...vpnGate.profile.candidates.flatMap(({ proxy }) => proxy.key?.split(/\r?\n/) ?? []));
    const old = this.running;
    this.status.state = old ? "switching" : "starting";
    this.status.error = "";
    this.emit();
    let candidate: Awaited<ReturnType<LocalRuntime["prepare"]>> | undefined;
    try {
      // Check the final config before stopping the old core. Only local readiness
      // gates startup. Remote reachability belongs to explicit probes and groups.
      candidate = await this.prepare(engine, base, active, port, secrets, route && "build" in route ? route.exitLabels : undefined, tunHelper,route && "build" in route ? route.exitRefs : undefined);
      if (!old || old.port !== port) await availablePort(port);
      if (old) {
        old.intentional = true;
        await this.dispose(old);
        this.running = undefined;
      }
      const run = await this.launch(candidate);
      const version = candidate.version;
      candidate = undefined;
      this.running = run;
      this.status = {
        ...this.status,
        state: "running",
        active,
        port,
        core: engine,
        version,
        error: "",
      };
      this.emit();
      return this.snapshot();
    } catch (error) {
      if (candidate) {
        await candidate.stopProbe();
        await rm(candidate.dir, { recursive: true, force: true });
      }
      this.status.error = String(
        error instanceof Error ? error.message : error,
      );
      if (old && this.running !== old) {
        try {
          // Old files were removed only after keeping the in-memory config and secrets.
          const restored = await this.launch(
            await this.prepare(
              old.engine,
              structuredClone(old.config),
              old.active,
              old.port,
              old.secrets,
              old.exitLabels,
              old.tunHelper,old.exitRefs,
            ),
          );
          this.running = restored;
          this.status.active = old.active;
          this.status.port = old.port;
        } catch (restoreError) {
          this.status.error += `；旧配置恢复失败：${String(restoreError)}`;
          await this.onUnexpected().catch((e) => {
            this.status.error += `；网络恢复失败：${String(e)}`;
          });
        }
      }
      this.status.state = this.running ? "running" : "error";
      this.emit();
      throw new Error(this.status.error);
    }
  }
  stop() {
    return this.exclusive(async () => {
      if (this.running) {
        const run = this.running;
        this.running = undefined;
        await this.dispose(run);
      }
      this.status.state = "stopped";
      this.status.active = null;
      this.status.core = null;
      this.status.version = "";
      this.emit();
    });
  }
}
