import { internalRequest } from "./internal-request";
import { checkHealth } from "./node-health";
import { needsOriginCertificate, originTLSHosts } from "./certificates";
import {MediaCache,type MediaTarget,measureMedia} from "./site-media";
import { captureSites } from "./site-capture";
import { diagnoseSite } from "./site-diagnosis";
import { z } from "zod";
import { inspectVps, recoverVps, type RecoveryPreview } from "./vps-recovery";
import { GeoFiles } from "./geo-files";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, writeFile, chmod } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isIP } from "node:net";
import { stringify } from "yaml";
import { Warp } from "./warp";
import { createWarpProbe, warpExitCheck } from "./warp-probe";
import { EgressHistory } from "./egress";
import { UrNetwork, createUrProbe, createUrApi } from "./urnetwork";
import { clipboard, dialog, shell } from "electron";
import {
  type LiveRoute, reconcileLiveRoutes, applyLiveRoutes, switchSite, matchesRoute,routeAvailable,
  siteHost, siteCandidates, siteCurrentName, policyMatch,
  matchesChina, type ChinaRules,
  chainSchema, compilePolicy, defaultPolicy, withRegions, selectionPolicy, policySchema, validatePolicy, type Policy, type Entry,
  canonicalNode,
  exportBase64,
  exportMihomo,
  shareLink,
  hostSchema,
  localCoreSchema,
  nodeSchema,
  gateRankKey, gateFilterSchema,
  orderVpnGateExport,
  parseSubscription,
  parseExternalSubscription,
  resolveTag,
  serviceSchema,
  recoveryZone,
  matchingZone,
  settingsDefaults,
  settingsSchema,
  tagSchema,
  vpsSchema,
  vpnGateConfig,
  vpnGateCountrySchema,
  vpnGateExitSchema,
  vpnGateSummary,
  websiteSchema,
  type Chain,
  type LocalCore,
  type NodeTestProgress,
  type TestResult, type ProxyNode,
  type PreferredIPPoolEntry,
  type Service,
  type SubscriptionExportPreview,
  type Tag,
  type Task,
  type VPS,
  type VpnGateProfile,
  type VpnGateCountry,
} from "@gungun/domain";
import type { Store } from "./store";
import { resolveSSHKeyPath, SSH } from "./ssh";
import { TaskCenter, pooled, ConcurrencyGate, type Step } from "./tasks";
import { Cloudflare, type Zone } from "./cloudflare";
import { Orchestrator } from "./orchestrator";
import { Benchmark } from "./benchmark";
import { CloudflareResources } from "./cloudflare-resources";
import { VpsRetirement } from "./vps-retirement";
import { LocalRuntime, type ActiveProxy } from "./local-runtime";
import { developmentService, type DevelopmentService } from "./dev-service";
import { ProxyController, MacProxyAdapter } from "./system-proxy";
import { readMacProxyServiceStatus } from "./macos-registration";
import { ensureLocalCore } from "./core-download";
import { coreReleases } from "./local-core";
import {GatePools} from "./gate-pools";
import { generateVpnGate } from "./vpn-gate-generator";
import { testVpnGateExport } from "./vpn-gate-export";
import { CloudflareIPOptimizer, comparePreferredIPs, MAX_IP_SOURCE_BYTES, verifiedCandidatesForNode } from "./cloudflare-ip-optimizer";
import { preferredIPProbeProfile, withPreferredAddress } from "./preferred-ip-probe";
import { preferredIPName } from "./preferred-ip-name";
function preferredIPProbeProfileForId(nodes:ProxyNode[],id:string){
  const node=nodes.find(item=>item.id===id);
  return node && preferredIPProbeProfile(node)?.key;
}
const id = z.string().min(1).max(200);
const exportSelection = z.object({
  tagId: id,
  tagIds: z.array(id).min(1).optional(),
  subjectIds: z.array(id).min(1).max(10000)
    .refine((ids) => new Set(ids).size === ids.length, "所选项目不能重复").optional(),
  options: z.object({
    source: z.enum(["preferred", "pool-only", "original"]),
    entriesPerNode: z.number().int().min(1).max(30).default(1),
  }).optional(),
});
const DEFAULT_SSH_KEY_PATH = settingsDefaults.sshKeyPath;
const NAMESPACE_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
function createNamespace(existing: Set<string>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const bytes = randomBytes(5);
    const value = Array.from(bytes, (byte) => NAMESPACE_ALPHABET[byte % NAMESPACE_ALPHABET.length]).join("");
    if (!existing.has(value)) return value;
  }
  throw new Error("无法生成唯一域名空间标识，请重试");
}
export class API {
  private proxyLane: Promise<unknown> = Promise.resolve();
  private testGate: ConcurrencyGate;
  readonly ssh: SSH;
  readonly tasks: TaskCenter;
  readonly warp: Warp;
  readonly ur: UrNetwork;
  readonly egress: EgressHistory;
  readonly orchestrator: Orchestrator;
  readonly benchmark: Benchmark;
  readonly cloudflare: CloudflareResources;
  readonly retirement: VpsRetirement;
  readonly cloudflareIPOptimizer: CloudflareIPOptimizer;
  readonly proxy: ProxyController;
  private readonly geoFiles: GeoFiles;
  private localCore: (core: LocalCore, download?: boolean) => Promise<string>;
  private readonly coreHelpers: string;
  private capturing?: {id:string; controller:AbortController};
  private readonly siteMedia=new MediaCache();
  private liveRoutes: LiveRoute[]=[];
  private diagnosingSite = false;
  private generatingVpnGate = false;
  private readonly gates: GatePools;
  private refreshingGates=false;
  constructor(
    readonly store: Store,
    private notify: () => void,
    resources: string,
    dataDir: string,
    private openWindow: (type: string, id: string) => void,
    private readonly helperBinary?: string,
    private readonly devProxySource?: string,
  ) {
    this.geoFiles = new GeoFiles(store);
    this.cloudflare = new CloudflareResources(store);
    this.localCore = (core, download) => ensureLocalCore(resources, dataDir, download, core);
    this.coreHelpers = join(dirname(resources), "helpers");
    if (devProxySource) this.devService = developmentService(devProxySource, join(dataDir, "development-proxy"));
    this.egress = new EgressHistory(notify);
    this.proxy = new ProxyController(new LocalRuntime(
      this.localCore, join(dataDir, "local-runtime"), notify,
      join(this.coreHelpers, "core-supervisor.cjs"),
      () => store.settings().localCore,
      () => store.all<VPS>("vps"),
      [join(resources, "usque")],
      () => store.settings().bypass,
    ), this.devService ?? new MacProxyAdapter(helperBinary), notify);
    this.cloudflareIPOptimizer = new CloudflareIPOptimizer(join(resources, "ip-direct"), store, () => {
      const runtime = this.proxy.runtime.snapshot();
      return runtime.state === "running" ? runtime.port : undefined;
    });
    this.testGate = new ConcurrencyGate(() => store.settings().concurrency);
    this.ssh = new SSH(store);
    this.retirement = new VpsRetirement(store, this.ssh, notify, (vpsId) => {
      if (this.proxy.runtime.snapshot().state !== "running") return false;
      const active = this.proxy.runtime.snapshot().active;
      if (!active) return false;
      if (active.kind === "vpnGate") {
        const profile = store.local<VpnGateProfile>("vpnGate");
        return store.all<ProxyNode>("nodes").some((node) => node.id === profile?.frontId && node.vpsId === vpsId);
      }
      if (active.kind === "policy") return this.policyTarget().nodes.some(node => node.vpsId === vpsId);
      if (active.kind === "node") return store.get<ProxyNode>("nodes", active.id).vpsId === vpsId;
      const chain = store.get<Chain>("chains", active.id);
      return chain.nodeIds.some((nodeId) => store.get<ProxyNode>("nodes", nodeId).vpsId === vpsId);
    });
    this.tasks = new TaskCenter(store, notify);

    const tunActive = () => !!this.proxy.runtime.snapshot().tun;
    this.benchmark = new Benchmark(
      this.localCore,
      this.ssh,
      tunActive,
      this.egress.record,
    );
    this.ur = new UrNetwork(store, notify, (id) => {
      const runtime = this.proxy.runtime.snapshot();
      if (runtime.state === "running" && runtime.active && this.runtimeTarget(runtime.active).nodes.some(n => n.id === id))
        throw new Error("该节点正在使用，请先停止本机代理");
    }, createUrApi(join(resources, "ip-direct"), this.egress.record), createUrProbe(this.benchmark, tunActive));
    this.orchestrator = new Orchestrator(
      store,
      this.ssh,
      resources,
      notify,
      join(dataDir, "acme"),
    );
    const probeWarp = createWarpProbe(this.benchmark, () => store.settings());
    this.warp = new Warp(store, resources, notify, dataDir, (...args) => this.testGate.run(() => probeWarp(...args)));
    this.gates=new GatePools(store,id=>this.proxyTarget({kind:"node",id}).nodes[0],()=>this.localCore("mihomo",true),this.coreHelpers,this.benchmark,notify,()=>{
      const runtime=this.proxy.runtime.snapshot();
      if(runtime.active?.kind==="policy" && runtime.state==="running") this.policyTarget();
    }, tunActive);
    // A subscription sync can write hundreds of nodes in one transaction.
    // Compare the effective routes once after the synchronous batch commits.
    let queued = false;
    store.beforeCatalogChange = () => {
      if (queued) return;
      const snapshot = this.proxy.runtime.snapshot();
      if (snapshot.state !== "running" || snapshot.active?.kind !== "policy") return;
      let before: string | undefined;
      try { before = JSON.stringify(this.policyTarget().route.build(0)); }
      catch { /* A catalog edit can repair an invalid selection. */ }
      queued = true;
      queueMicrotask(() => {
        void this.serializeProxy(async () => {
          queued = false;
          const runtime = this.proxy.runtime.snapshot();
          if (runtime.state !== "running" || runtime.active?.kind !== "policy") return;
          const next = this.policyTarget();
          if (before === JSON.stringify(next.route.build(0))) return;
          await this.proxy.switch(runtime.active, next.nodes, undefined, store.settings().localProxyPort, next.route);
        }).catch(error => {
          store.audit("更新代理组成员", "代理组", false, String(error));
          notify();
        });
      });
    };
  }
  private serializeProxy<T>(run: () => Promise<T>): Promise<T> {
    const job = this.proxyLane.then(run);
    this.proxyLane = job.catch(() => {});
    return job;
  }
  async restoreZoneBindings(hostId?: string, supplied?: Zone[]) {
    const s = this.store;
    const pending = () => s.all<VPS>("vps").filter(v =>
      (!hostId || v.id === hostId) && !v.zoneUnbound && !v.zoneId && !v.accountId && !v.tunnelId);
    const hosts = pending();
    if (!hosts.length) return;
    const nodes = s.all<ProxyNode>("nodes");
    let changed = false;
    for (const v of hosts) {
      const zoneName = recoveryZone(v, nodes);
      if (!v.zoneName && zoneName) {
        s.saveVps({ ...v, zoneName });
        changed = true;
      }
    }
    if (changed) this.notify();
    const settings = s.settings();
    if (!settings.cloudflareEmail || !settings.cloudflareKey || !pending().some(v => v.zoneName)) return;
    // A failed lookup must not turn a committed host recovery into a failed one.
    const zones = supplied ?? await new Cloudflare(settings).zones().catch(() => null);
    const current = s.settings();
    if (!zones || current.cloudflareEmail !== settings.cloudflareEmail || current.cloudflareKey !== settings.cloudflareKey) return;
    let restored = false;
    for (const v of pending()) {
      if (!v.zoneName) continue;
      const zone = matchingZone(v.zoneName, zones);
      if (!zone?.id || !zone.account?.id) continue;
      s.saveVps({ ...v, zoneId: zone.id, accountId: zone.account.id, zoneName: zone.name });
      restored = true;
    }
    if (restored) this.notify();
  }
  invoke(operation: string, input: unknown): Promise<unknown> {
    const run = () => this.execute(operation, input);
    const serialized = ["switchSite","savePolicy", "discardPolicyDraft", "applyPolicy", "importPreferredIPNodes", "applyIP", "clearEntry", "clearEntries", "delete", "activateProxy", "localProxyAction", "saveSettings", "importData", "remove", "retireVps", "setVpnGateChoice"].includes(operation);
    const job = serialized ? this.serializeProxy(run) : run();
    const recorded = new Set([
      "saveVps", "saveNode", "saveTag", "saveChain", "delete", "saveSettings",
      "generateKey", "rotateKey", "activateSSHKey", "installSSHKey", "trustHost",
      "sshTest", "activateProxy", "localProxyAction", "importData", "applyIP", "backfillPreferredIPs",
      "importSubscription", "export", "candidateIPs",
      "importPreferredIPNodes",
    ]);
    const manualRead = operation === "remoteRead" && !!(input && typeof input === "object" && (input as Record<string, unknown>).manual === true);
    if (!recorded.has(operation) && !manualRead) return job;
    const started = Date.now();
    const resource = (() => {
      if (input && typeof input === "object") {
        const value = input as Record<string, unknown>;
        return String(value.name || value.vpsId || value.id || value.kind || "本机");
      }
      return typeof input === "string" ? input : "本机";
    })();
    const vpsId = input && typeof input === "object" && typeof (input as Record<string, unknown>).vpsId === "string"
      ? String((input as Record<string, unknown>).vpsId) : null;
    return job.then(
      (value) => {
        if (value === null) return value;
        this.store.recordOperation(operation, resource, true, undefined, Date.now() - started, vpsId);
        this.notify();
        return value;
      },
      (error) => {
        this.store.recordOperation(operation, resource, false, String(error instanceof Error ? error.message : error), Date.now() - started, vpsId);
        this.notify();
        throw error;
      },
    );
  }
  private cloudflareIPScanId: string | null = null;
  private readonly nodeTests = new Map<string, NodeTestProgress>();
  startCloudflareIPScan(label = "手动扫描 Cloudflare IP") {
    if (this.cloudflareIPScanId) {
      const existing = this.store.all<Task>("tasks").find((task) => task.id === this.cloudflareIPScanId);
      if (existing && ["queued", "running", "cancelling"].includes(existing.state)) return existing.id;
    }
    let taskId = "";
    taskId = this.tasks.submit(label, null, async (_step, signal) => {
      this.cloudflareIPOptimizer.markAttempt();
      const started = Date.now();
      let device = "未确认";
      try {
        // Scanning must never launch a node proxy, even for previously auto-selected entries.
        const scan = await this.cloudflareIPOptimizer.scan(signal, (progress) => this.tasks.report(taskId, progress.progress, 100, progress), (nic) => { device = nic; });
        this.egress.record("IP 优选", device, started, "成功");
        return scan;
      } catch (error) {
        this.egress.record("IP 优选", device, started, signal.aborted ? "已取消" : "失败");
        if (!(error instanceof Error && error.name === "AbortError")) this.cloudflareIPOptimizer.markFailure(String(error));
        throw error;
      } finally { this.cloudflareIPScanId = null; }
    });
    this.cloudflareIPScanId = taskId;
    return taskId;
  }
  private async updateGateRoutes(update:()=>Promise<void>,frontId?:string){
    const current=()=>{
      const runtime=this.proxy.runtime.snapshot();
      if(runtime.active?.kind!=="policy" || runtime.state!=="running") return;
      const target=this.policyTarget();
      if(!target.gates.length || (frontId && !target.gates.includes(frontId))) return;
      return {active:runtime.active,target};
    };
    const before=current();
    try {
      await update();
    } finally {
      // The user can activate a group as soon as the first probe succeeds.
      // Re-read the active plan after probing so the core receives its backups.
      await this.serializeProxy(async()=>{
        const after=current();
        if(!after) return;
        const {active,target}=after;
        if(!before || JSON.stringify(before.target.route.build(0))!==JSON.stringify(target.route.build(0)))
          await this.proxy.switch(active,target.nodes,undefined,this.store.settings().localProxyPort,target.route);
      });
    }
  }
  startGateScheduler(){
    let nextAttempt = 0;
    setInterval(async()=>{
      if(this.refreshingGates||this.proxy.runtime.snapshot().active?.kind!=="policy"||this.proxy.runtime.snapshot().state!=="running")return;
      this.refreshingGates=true;
      try{
        const plan=this.store.local<Policy>("policy");
        if(!plan?.groups.some(group=>group.gate))return;
        const target=this.policyTarget(plan);
        const id = target.gates[0];
        if (!id || Date.now() < nextAttempt) return;
        const pool = this.gates.get(target.nodes.find(node => node.id === id)!);
        if (!pool || Date.now() < Date.parse(pool.updatedAt) + 1800000) return;
        nextAttempt = Date.now() + 300000;
        const groups = plan.groups.filter(group => group.gate && target.gates.includes(group.gate.frontId));
        await this.updateGateRoutes(() => this.gates.refresh(id, groups));
      }catch(error){
        this.store.audit("VPN Gate 自动刷新","代理组",false,String(error));
        this.notify();
      }finally{this.refreshingGates=false}
    },60000).unref();
  }
  startCloudflareIPScheduler() {
    this.cloudflareIPOptimizer.startScheduler(() => { void this.startCloudflareIPScan("自动扫描 Cloudflare IP 候选池"); });
  }
  private subscriptionExport(selection: z.infer<typeof exportSelection>) {
    const allNodes = this.store.all<ProxyNode>("nodes");
    const isChain = selection.tagId === "chains";
    const tags = isChain ? [] : this.store.all<Tag>("tags");
    let chains = isChain ? this.store.all<Chain>("chains") : [];
    let nodes: ProxyNode[];
    if (selection.tagIds) {
      if (isChain || selection.subjectIds || selection.tagIds.some((id) => id === "chains" || id === "all"))
        throw new Error("多分组导出需要选择实际的节点分组");
      const ids = new Set(selection.tagIds.flatMap((tagId) => resolveTag(tagId, allNodes, tags).map((node) => node.id)));
      nodes = allNodes.filter((node) => ids.has(node.id));
    } else {
      nodes = isChain ? allNodes : resolveTag(selection.tagId, allNodes, tags);
    }
    if (selection.subjectIds) {
      const ids = new Set(selection.subjectIds);
      if (isChain) {
        chains = chains.filter((chain) => ids.has(chain.id));
        if (chains.length !== ids.size) throw new Error("所选代理链已发生变化，请重新选择");
      } else {
        nodes = nodes.filter((node) => ids.has(node.id));
        if (nodes.length !== ids.size) throw new Error("所选节点已发生变化，请重新选择");
      }
    }
    const preferred = new Map<string, { ip: PreferredIPPoolEntry; sourceName: string }>();
    const options = selection.options;
    if (options && !isChain) {
      if (!selection.tagIds && !selection.subjectIds)
        nodes = nodes.filter((node) => !node.preferredIPSourceId);
      if (options.source !== "original") {
        const pool = this.cloudflareIPOptimizer.getPool().sort(comparePreferredIPs);
        nodes = nodes.flatMap((node) => {
          const key = preferredIPProbeProfile(node)?.key;
          const matches = key ? pool.filter((ip) => ip.verifiedProfiles[node.id] === key).slice(0, options.entriesPerNode) : [];
          if (!matches.length) return options.source === "preferred" ? [node] : [];
          return matches.map((ip) => {
            const nodeId = node.id + ":preferred:" + ip.address;
            preferred.set(nodeId, { ip, sourceName: node.name });
            return { ...withPreferredAddress(node, ip.address), id: nodeId, preferredIPSourceId: node.id };
          });
        });
      }
    }
    const preferredNames = new Map<string, string>();
    const hasPreferredName = (node: ProxyNode) => preferred.has(node.id);
    if (!isChain && nodes.some(hasPreferredName)) {
      const usedNames = new Set(nodes.filter((node) => !hasPreferredName(node))
        .flatMap(({ name, id }) => [name, `${name} [${id}]`]));
      nodes = nodes.map((node) => {
        if (!hasPreferredName(node)) return node;
        const entry = preferred.get(node.id);
        let name = entry ? preferredIPName(entry.sourceName, entry.ip) : node.name;
        for (let suffix = 2; usedNames.has(name); suffix++) {
          name = entry ? preferredIPName(entry.sourceName, entry.ip, suffix) : `${node.name} (${suffix})`;
        }
        usedNames.add(name);
        preferredNames.set(node.id, name);
        return { ...node, name };
      });
    }
    const preview: SubscriptionExportPreview = {
      revision: createHash("sha256").update(JSON.stringify({
        nodes, chains, speeds: [...preferred.values()].map(({ ip }) => ip.speedMBps),
      })).digest("hex"),
      entries: isChain ? [] : nodes.map(({ id, name, address, port }) => ({
        name, address, port, speedMBps: preferred.get(id)?.ip.speedMBps,
      })),
      chainNames: chains.map((chain) => chain.name),
    };
    return { nodes, chains, preview, preferredNames };
  }

  private readonly devService?: DevelopmentService;
  private async execute(operation: string, input: unknown): Promise<unknown> {
    const s = this.store;
    let value: unknown;
    switch (operation) {
      case "cloudflare": return this.cloudflare.invoke(input);
      case "proxyStatus": {
        const options = z.object({ includeRegistration: z.boolean().optional() }).optional().parse(input);
        const status = {
          runtime: this.proxy.runtime.snapshot(),
          system: this.proxy.snapshot(),
          supportsTun: process.platform === "darwin" && process.arch === "arm64" && !!(this.helperBinary || this.devProxySource),
          supportsSystemProxy: !!this.helperBinary || !!this.devProxySource,
          developmentProxy: !!this.devProxySource,
        };
        if (options?.includeRegistration && this.devService)
          return { ...status, registration: { state: this.devService.state } };
        if (!options?.includeRegistration || !this.helperBinary) return status;
        try {
          return { ...status, registration: { state: readMacProxyServiceStatus(this.helperBinary) } };
        } catch (error) {
          return { ...status, registration: { state: "unknown", error: String(error instanceof Error ? error.message : error) } };
        }
      }
      case "networkServices": return this.proxy.services();
      case "checkProxyHelper": return this.proxy.checkHelper();
      case "authorizeProxy": return this.proxy.authorize();
      case "matchGeoFiles":
        return matchesChina(z.string().max(255).parse(input), this.geoFiles.rules);
      case "updateGeoFiles":
        return this.geoFiles.update(z.boolean().parse(input), (rules, save) =>
          this.serializeProxy(async () => {
            const runtime = this.proxy.runtime.snapshot();
            const plan = s.local<Policy>("policy") ?? defaultPolicy();
            const active = runtime.active;
            const reload = async (china: ChinaRules) => {
              if (runtime.state !== "running" || active?.kind !== "policy" ||
                  plan.mode !== "rule" || plan.presets?.cn?.enabled === false) return;
              const target = this.policyTarget(plan, this.entries(), china);
              await this.proxy.switch(active, target.nodes, undefined, runtime.port, target.route);
            };
            await reload(rules);
            try {
              save();
            } catch (error) {
              await reload(this.geoFiles.rules);
              throw error;
            }
            this.notify();
          }));
      case "downloadLocalCore": {
        const core = localCoreSchema.optional().parse(input) ?? s.settings().localCore;
        await this.localCore(core, true);
        return { core, version: coreReleases[core].version };
      }
      case "acknowledgeProxyConflict": await this.proxy.acknowledge(z.literal(true).parse(input)); return true;
      case "showChromeCapture": {
        shell.showItemInFolder(join(dirname(this.coreHelpers), "chrome-capture"));
        return true;
      }
      case "clearSiteMedia": {
        this.siteMedia.clear(z.string().uuid().parse(input));
        return true;
      }
      case "stopSiteCapture": {
        if (this.capturing && this.capturing.id === input) this.capturing.controller.abort();
        return true;
      }
      case "captureSites": {
        const {id,url}=z.object({id:z.string().uuid(),url:z.string().max(8192)}).parse(input);
        if (this.capturing || this.diagnosingSite) throw new Error("请等当前网站采集或诊断完成");
        const session = this.proxy.runtime.captureSession();
        if (!session) throw new Error("请先启动 Gungun 本机代理，再打开采集窗口");
        const controller = new AbortController();
        this.capturing = {id, controller};
        try {
          this.siteMedia.clear();
          const targets=new Map<string,MediaTarget>();
          const sites=await captureSites(url,session,controller.signal,targets);
          this.siteMedia.save(id,targets);
          return sites;
        } finally { this.capturing = undefined; }
      }
      case "activeSites": {
        const session = this.proxy.runtime.siteSession();
        if (!session?.activeSites) throw new Error("查看当前连接需要运行 Mihomo 规则代理");
        const hosts = await session.activeSites();
        return session.valid() ? hosts : [];
      }
      case "diagnoseSite": {
        if (this.diagnosingSite || this.capturing) throw new Error("请等当前网站采集或诊断完成");
        const request = z.object({ host: z.string().max(253), includeExternal: z.boolean(), mediaId:z.string().uuid().optional() }).parse(typeof input === "string" ? {host:input,includeExternal:false}:input);
        const host = siteHost(request.host);
        const session = this.proxy.runtime.siteSession();
        if (!session) throw new Error("请先启动规则代理");
        const data = { nodes: this.effectiveNodes(), tags: s.all<Tag>("tags"), chains: s.all<Chain>("chains") };
        const regional=withRegions(s.local<Policy>("policy") ?? defaultPolicy(), data);
        const plan = applyLiveRoutes(regional,this.liveRoutes.filter(o=>routeAvailable(regional,data,o.target)));
        if (plan.mode !== "rule") throw new Error("请先切换到规则模式");
        const target = policyMatch(plan, host, matchesChina(host, this.geoFiles.rules));
        if (target === "REJECT") throw new Error("此域名已被规则拦截");
        const current = siteCurrentName(plan, data, target);
        const candidates = siteCandidates(plan, data, target, request.includeExternal);
        const settings = s.settings();
        const media=request.mediaId ? this.siteMedia.take(request.mediaId,host) : undefined;
        this.diagnosingSite = true;
        try {
          return await diagnoseSite(host, current, session, candidates, ({node,chain}, probe) =>
            this.testGate.run(() => this.benchmark.measure(
              chain ? data.nodes : [node], chain, null, settings, false, undefined, undefined, probe,
            )), request.mediaId ? port=>media ? measureMedia(port,media,session.valid) :
              Promise.resolve({speeds:[],reason:"无可用分片，需重新采集"}) : undefined);
        } finally {
          this.diagnosingSite = false;
        }
      }
      case "liveTraffic": {
        const plan=s.local<Policy>("policy")??defaultPolicy();
        const live=await this.proxy.runtime.liveTraffic(plan.presets);
        const expanded=z.object({expanded:z.boolean()}).optional().parse(input)?.expanded;
        if(!expanded && "rows" in live)live.rows=live.rows.slice(0,1);
        return {...live,overrides:plan.mode==="rule"?this.liveRoutes:[]};
      }
      case "switchSite": {
        const q=z.object({host:z.string().max(253),ruleId:z.string().optional(),target:z.string().max(256), action:z.enum(["temporary","restore","save"])}).parse(input);
        const snapshot=s.snapshot();
        const plan=withRegions(s.local<Policy>("policy")??defaultPolicy(),snapshot);
        if(q.action!=="restore" && !routeAvailable(plan,snapshot,q.target))throw new Error("所选节点或代理组不可用");
        if(q.action==="save" && s.local("policyDraft"))throw new Error("请先处理未应用的分流草稿");
        const next=switchSite(plan,this.liveRoutes,q.host,q.action,q.target,randomUUID());
        if(next.scope.ruleId!==q.ruleId)throw new Error("网站规则已变化，请重新选择");
        const saved=policySchema.parse(next.plan);
        validatePolicy(saved);
        const target=this.policyTarget(saved,this.entries(),this.geoFiles.rules,next.overrides);
        const match=(host:string)=>matchesRoute(plan,next.scope,host);
        const failed=await this.proxy.runtime.updateSite(target.route,target.nodes,match,()=>{
          if(q.action==="save")s.saveLocal("policy",saved);
          this.liveRoutes=next.overrides;
        });
        this.notify();
        return {failed};
      }
      case "serviceConnections": return this.proxy.runtime.serviceConnections(this.store.local<Policy>("policy")?.presets);
      case "gateSelections": return this.proxy.runtime.gateSelections();
      case "probeGateExit": {
        const q=z.object({groupId:id,address:z.string().min(1).max(300)}).parse(input);
        const gate=s.local<Policy>("policy")?.groups.find(g=>g.id===q.groupId)?.gate;
        if(!gate)throw new Error("VPN Gate 代理组已移除");
        return this.gates.probeExit(gate.frontId,gate.country,q.address,gate.filter);
      }
      case "refreshGatePool": {
        await this.updateGateRoutes(()=>this.gates.refresh(id.optional().parse(input)));
        return true;
      }
      case "cancelGateProbe": this.gates.cancel(id.parse(input)); return true;
      case "measureGatePool": {
        const q=z.object({frontId:id,filter:gateFilterSchema.optional(),country:z.string().regex(/^[A-Z]{2}$/),speed:z.boolean(),address:z.string().min(1).max(300).optional()}).parse(input);
        await this.updateGateRoutes(()=>this.gates.measure(q.frontId,q.country,q.speed,q.address,q.filter),q.frontId);
        return true;
      }
      case "vpnGateStatus": {
        const profile = s.local<VpnGateProfile>("vpnGate");
        return profile ? vpnGateSummary(profile) : null;
      }
      case "setVpnGateChoice": {
        const { country, nodeId } = z.object({ country: vpnGateCountrySchema, nodeId: z.string().max(260).nullable() }).parse(input);
        const profile = s.local<VpnGateProfile>("vpnGate");
        if (!profile) throw new Error("请先生成日韩家宽节点池");
        if (nodeId !== null && !vpnGateSummary(profile)[country].some((node) => node.id === nodeId))
          throw new Error("这个节点已离开当前节点池，请重新选择");
        const manual = { ...profile.manual };
        if (nodeId === null) delete manual[country];
        else manual[country] = nodeId;
        return this.saveVpnGate({ ...profile, manual }, country);
      }
      case "refreshVpnGate": {
        const frontId = id.parse(input);
        const front = this.proxyTarget({kind:"node",id:frontId}).nodes[0];
        if (this.generatingVpnGate) throw new Error("日韩家宽正在生成，请稍后重试");
        this.generatingVpnGate = true;
        try {
          const candidates = await generateVpnGate(front, () => this.localCore("mihomo", true), this.coreHelpers, undefined, false, !!this.proxy.runtime.snapshot().tun);
          return await this.serializeProxy(async () => {
            if (canonicalNode(front) !== canonicalNode(this.proxyTarget({kind:"node",id:frontId}).nodes[0]))
              throw new Error("前置节点配置已变化，请重新生成");
            const manual = s.local<VpnGateProfile>("vpnGate")?.manual;
            return this.saveVpnGate({ frontId, updatedAt: new Date().toISOString(), candidates, manual });
          });
        } finally {
          this.generatingVpnGate = false;
        }
      }
      case "exportVpnGate": {
        const exit = vpnGateExitSchema.parse(input);
        const target = this.proxyTarget({ kind: "vpnGate", id: exit });
        const config = vpnGateConfig(target.vpnGate!.profile, target.nodes[0], exit, s.settings().localProxyPort);
        const result = await dialog.showSaveDialog({
          defaultPath: "gungun-vpngate.yaml",
          filters: [{ name: "Mihomo 配置", extensions: ["yaml", "yml"] }],
        });
        if (result.canceled || !result.filePath) return null;
        const reachable = await testVpnGateExport(config, await this.localCore("mihomo", true), join(this.coreHelpers, "core-supervisor.cjs"), !!this.proxy.runtime.snapshot().tun);
        await writeFile(result.filePath, stringify(orderVpnGateExport(config, exit, reachable)), { mode: 0o600 });
        await chmod(result.filePath, 0o600);
        return result.filePath;
      }
      case "discardPolicyDraft":
        s.removeLocal("policyDraft");
        this.notify();
        return true;
      case "savePolicy":
      case "applyPolicy": {
        const plan = policySchema.parse(input);
        validatePolicy(plan);
        const overrides = reconcileLiveRoutes(s.local<Policy>("policy")??defaultPolicy(),plan,this.liveRoutes);
        const selected = s.local<ActiveProxy>("activeProxy")?.kind === "policy";
        if (!selected && operation === "savePolicy") {
          // Editing an inactive plan must not replace the current single-node proxy.
          s.transaction(() => {
            s.saveLocal("policy", plan);
            s.removeLocal("policyDraft");
          });
          this.liveRoutes=overrides;
          this.notify();
          return true;
        }
        // Publish only after the core accepts the route. Failed selections must not shadow the working policy.
        try {
          const active: ActiveProxy = { kind: "policy", id: "main" };
          const target = this.policyTarget(plan,this.entries(),this.geoFiles.rules,overrides);
          const port = s.settings().localProxyPort;
          let unchanged = false;
          if (selected) {
            try {
              unchanged = JSON.stringify(this.policyTarget().route.build(port)) === JSON.stringify(target.route.build(port));
            } catch {
              // An edit may repair a stale reference in the previous policy.
            }
          }
          if (!unchanged) await this.proxy.switch(active, target.nodes, undefined, port, target.route);
          s.transaction(() => {
            s.saveLocal("policy", plan);
            s.saveLocal("activeProxy", active);
            s.removeLocal("policyDraft");
          });
          this.liveRoutes=overrides;
          return true;
        } catch (error) {
          throw new Error("切换失败，未保存本次修改。" + (error instanceof Error ? error.message : String(error)));
        } finally {
          this.notify();
        }
      }
      case "activateProxy": {
        const active = z.object({ kind: z.enum(["node", "chain", "vpnGate"]), id }).parse(input);
        if (active.kind === "vpnGate" && s.settings().localCore !== "mihomo")
          throw new Error("请先在「设置 → 本机代理」选择 mihomo");
        const plan = this.selectionPlan(active);
        if (plan) return this.execute("applyPolicy", plan);
        const target = this.runtimeTarget(active);
        await this.proxy.switch(active, target.nodes, target.chain, s.settings().localProxyPort, target.route);
        s.saveLocal("activeProxy", active);
        this.notify();
        return true;
      }
      case "localProxyAction": {
        const q = z.object({ action: z.enum(["start", "stop", "restart", "enableSystem", "disableSystem", "enableTun", "disableTun"]), serviceId: z.string().optional() }).parse(input);
        if (q.action === "stop") { await this.proxy.stop(); return true; }
        if (q.action === "disableTun") {
          await this.proxy.disableTun(() => {
            const active = s.local<ActiveProxy>("activeProxy");
            if (!active) throw new Error("未选择活动节点");
            const target = this.runtimeTarget(active);
            return [active, target.nodes, target.chain, s.settings().localProxyPort, target.route];
          });
          return true;
        }
        if (q.action === "disableSystem") { await this.proxy.disable(); return true; }
        const active = s.local<ActiveProxy>("activeProxy");
        if (!active) throw new Error("请先在节点或链路右键菜单中设为活动节点");
        const target = this.runtimeTarget(active);
        if (q.action === "enableTun") {
          if (s.settings().localCore !== "mihomo") throw new Error("请先在「设置 → 本机代理」选择 Mihomo 内核");
          return this.proxy.enableTun(active, target.nodes, target.chain, s.settings().localProxyPort, target.route);
        }
        if (q.action === "enableSystem") return this.proxy.enable(active, target.nodes, target.chain, s.settings().localProxyPort, q.serviceId, target.route);
        await this.proxy.start(active, target.nodes, target.chain, s.settings().localProxyPort, target.route);
        return true;
      }
      case "snapshot": {
        const snapshot = s.snapshot();
        const urIds = new Set(this.ur.list().map(k => k.id));
        return {
          ...snapshot,
          urKeys: this.ur.list(),
          egress: this.egress.events,
          results: snapshot.results.map(result => {
            if (result.kind !== "node" || result.sourceId !== "local" || !urIds.has(result.subjectId)) return result;
            const node = snapshot.nodes.find(n => n.id === result.subjectId);
            if (node && result.contextId === this.healthContext(node)) return result;
            return { ...result, health: { state: "历史", attempts: ["配置已变化或来自旧版本，请重新检测"], target: "" } };
          }),
          geoFiles: this.geoFiles.status,
          policy: withRegions(s.local<Policy>("policy") ?? defaultPolicy(), snapshot),
          policyDraft: s.local<Policy>("policyDraft"),
          entries: this.entries().filter(e=>e.profile===preferredIPProbeProfileForId(snapshot.nodes,e.nodeId)),
          gatePools:this.gates.summaries(this.effectiveNodes()),
          nodeTests: [...this.nodeTests.values()],
          tasks: snapshot.tasks.map((task) => ({
            ...task,
            canRetry: this.tasks.canRetry(task.id),
          })),
        };
      }
      case "openExternal": {
        const url = z.string().url().max(2048).parse(input);
        const parsed = new URL(url);
        const allowed = [
          "cloudflare.com",
          "developers.cloudflare.com",
          "letsencrypt.org",
          "tailscale.com",
          "openssh.com",
          "nodejs.org",
          "pnpm.io",
          "github.com",
          "go.dev",
          "sing-box.sagernet.org",
        ];
        if (
          parsed.protocol !== "https:" ||
          parsed.username ||
          parsed.password ||
          !allowed.some((host) => parsed.hostname === host || parsed.hostname.endsWith("." + host))
        )
          throw new Error("仅允许打开受信任的官方 HTTPS 文档与控制台");
        await shell.openExternal(parsed.toString());
        return true;
      }
      case "newVps":
        return {
          id: randomUUID(),
          name: "新 VPS",
          kind: "public",
          address: "",
          publicAddress: "",
          sshPort: 22,
          username: "root",
          auth: "password",
          keyPath: "",
          password: "",
          jumpId: null,
          tailscale: false,
          namespace: createNamespace(new Set(s.all<VPS>("vps").map((v) => v.namespace))),
          zoneId: "",
          zoneName: "",
          accountId: "",
          tunnelId: "",
        };
      case "newNamespace":
        return createNamespace(new Set(s.all<VPS>("vps").map((v) => v.namespace)));
      case "saveVps": {
        const raw = z.record(z.string(), z.unknown()).parse(input);
        const address = z.string().min(1).parse(raw.address);
        const q = vpsSchema.parse({
          ...raw,
          publicAddress: raw.publicAddress || address,
        });
        const existing = s.all<VPS>("vps").find(host => host.id === q.id);
        const recovery = await inspectVps(this.ssh, q);
        if (recovery && recovery.hostId !== existing?.id) return { recovery };
        if (JSON.stringify(existing) !== JSON.stringify(s.all<VPS>("vps").find(host => host.id === q.id)))
          throw new Error("主机信息已变化，请刷新列表");
        // A VPS edit opened before automatic recovery must not undo the binding.
        if (existing?.zoneId && !q.zoneId && !q.zoneUnbound) {
          q.zoneId = existing.zoneId;
          q.zoneName = existing.zoneName;
          q.accountId = existing.accountId;
        }
        if (q.zoneId) q.zoneUnbound = false;
        // Tunnel ownership comes from verified recovery or deployment, never
        // from a stale edit form. Unbinding or changing zones invalidates it.
        if (existing) q.tunnelId = !q.zoneUnbound && existing.zoneId === q.zoneId &&
          existing.accountId === q.accountId ? existing.tunnelId : "";
        value = s.saveVps(q);
        break;
      }
      case "warp": return this.warp.invoke(input);
      case "urQuota": return this.ur.quota(id.parse(input));
      case "urDiscover": return this.ur.discover(id.parse(input));
      case "urImport": {
        const q = z.object({ id, fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).parse(input);
        await this.ur.discover(q.id, q.fingerprint);
        break;
      }
      case "urHealth": {
        await this.checkSavedNode(id.parse(input), false, true);
        return true;
      }
      case "urPools": return this.ur.pools();
      case "urAdd": value = this.ur.add(input); break;
      case "urRemove": this.ur.remove(id.parse(input)); break;
      case "urRelease": await this.ur.release(id.parse(input)); break;
      case "urStart": value = this.ur.start(input); break;
      case "saveNode":
        value = s.saveNode(input);
        break;
      case "saveTag":
        value = s.saveTag(input);
        break;
      case "saveChain":
        value = s.saveChain(input);
        break;
      case "vpsRemovalPreview": {
        const q = z.object({ vpsId: id }).parse(input);
        return this.retirement.preview(q.vpsId);
      }
      case "retireVps": {
        const q = z.object({ vpsId: id, removeCloudflare: z.boolean(), uninstallRemote: z.boolean() }).parse(input);
        const target = s.get<VPS>("vps", q.vpsId);
        return this.tasks.submit(
          "退役 VPS",
          q.vpsId,
          (step) => this.retirement.retire(q.vpsId, q, step),
          undefined,
          undefined,
          target.name,
        );
      }
      case "delete": {
        const q = z
          .object({
            kind: z.enum(["vps", "nodes", "tags", "chains"]),
            id,
            confirmAffected: z.boolean().default(false),
          })
          .parse(input);
        if (q.kind === "vps") throw new Error("请使用 VPS 退役流程检查并清理关联资源");
        if (this.proxy.runtime.snapshot().state === "running") {
          const active = s.local<ActiveProxy>("activeProxy");
          const target = active ? this.runtimeTarget(active) : null;
          if ((active?.id === q.id) || target?.nodes.some((n) => n.id === q.id || (q.kind === "tags" && n.tagId === q.id) || (q.kind === "vps" && n.vpsId === q.id))) throw new Error("该资源正被本机代理使用，请先停止本机核心再删除");
        }
        value = s.remove(q.kind, q.id, q.confirmAffected);
        this.pruneEmptyRegions();
        break;
      }
      case "affectedChains":
        return s.affectedChains(id.parse(input));
      case "saveSettings": {
        const q = settingsSchema.parse(input);
        const previous = s.settings();
        if (q.cloudflareKey === "********")
          q.cloudflareKey = previous.cloudflareKey;
        if (this.proxy.runtime.snapshot().state === "running") {
          if (JSON.stringify(q.bypass) !== JSON.stringify(previous.bypass)) throw new Error("请先停止本机代理，再修改直连规则");
          if (q.localProxyPort !== previous.localProxyPort) throw new Error("请先停止本机核心，再修改监听端口");
          if (q.localCore !== previous.localCore) throw new Error("请先停止本机代理，再更改内核");
        }
        value = s.saveSettings(q);
        if (q.cloudflareEmail !== previous.cloudflareEmail || q.cloudflareKey !== previous.cloudflareKey)
          await this.restoreZoneBindings();
        value = { ...q, cloudflareKey: q.cloudflareKey ? "********" : "" };
        break;
      }
      case "zones": {
        const settings = s.settings();
        const zones = await new Cloudflare(settings).zones();
        const current = s.settings();
        if (settings.cloudflareEmail === current.cloudflareEmail && settings.cloudflareKey === current.cloudflareKey)
          await this.restoreZoneBindings(undefined, zones);
        return zones;
      }
      case "sshKeyProtection":
      case "forgetSSHKey":
      case "unlockSSHKey": {
        const path = resolveSSHKeyPath(z.object({ path: z.string().min(1).max(1024) }).parse(input).path);
        if (operation === "sshKeyProtection") return this.ssh.keys.status(path);
        if (operation === "forgetSSHKey") return this.ssh.keys.forget(path);
        const q = z.object({ password: z.string().min(1).max(4096), remember: z.boolean() }).parse(input);
        return this.ssh.keys.save(path, q.password, q.remember);
      }
      case "sshKeyStatus": {
        const q = z.object({ path: z.string().min(1).max(1024).optional() }).optional().parse(input);
        return this.ssh.keyStatus(q?.path || s.settings().sshKeyPath || DEFAULT_SSH_KEY_PATH);
      }
      case "tailscale":
        return this.ssh.localTailscale();
      case "generateKey": {
        const q = z.object({ path: z.string().min(1).max(1024).optional() }).optional().parse(input);
        const generated = await this.ssh.generateKey(q?.path || s.settings().sshKeyPath || DEFAULT_SSH_KEY_PATH);
        s.saveSettings({ ...s.settings(), sshKeyPath: generated.path });
        this.notify();
        return generated;
      }
      case "rotateKey": {
        const q = z.object({ path: z.string().min(1).max(1024).optional() }).optional().parse(input);
        const activePath = resolveSSHKeyPath(q?.path || s.settings().sshKeyPath || DEFAULT_SSH_KEY_PATH);
        const candidatePath = join(
          dirname(activePath),
          `${basename(activePath)}_rotation_${Date.now()}_${randomBytes(3).toString("hex")}`,
        );
        return this.ssh.generateKey(candidatePath);
      }
      case "activateSSHKey": {
        const q = z.object({ path: z.string().min(1).max(1024) }).parse(input);
        const candidate = await this.ssh.keyStatus(q.path);
        if (!candidate.exists) throw new Error("新密钥文件不完整，无法设为默认密钥");
        const settings = s.settings();
        const oldPath = settings.sshKeyPath || DEFAULT_SSH_KEY_PATH;
        const oldResolved = resolveSSHKeyPath(oldPath);
        let updatedHosts = 0;
        s.transaction(() => {
          for (const host of s.all<VPS>("vps")) {
            if (host.auth !== "key") continue;
            const hostPath = resolveSSHKeyPath(host.keyPath || oldPath);
            if (hostPath === oldResolved) {
              s.putRaw("vps", { ...host, keyPath: candidate.path });
              updatedHosts++;
            }
          }
          s.saveSettings({ ...settings, sshKeyPath: candidate.path });
        });
        this.notify();
        return { path: candidate.path, updatedHosts };
      }
      case "recoverVps": {
        const q = z.object({ draft: vpsSchema, expected: z.custom<RecoveryPreview>(v => !!v && typeof v === "object") }).parse(input);
        const result = await recoverVps(s, this.ssh, q.draft, q.expected);
        this.notify();
        await this.restoreZoneBindings(result.id);
        const recovered = s.get<VPS>("vps", result.id);
        if (q.expected.hasTunnel && recovered.zoneId && recovered.accountId) {
          // Host recovery is already committed. Manual sync retries failed lookups.
          await this.orchestrator.restoreTunnelBinding(recovered).catch(() =>
            console.warn("未能恢复 Tunnel 绑定，请核对 Cloudflare 配置后手动同步节点"),
          );
        }
        return result;
      }
      case "sshCheck": {
        const host = s.get<VPS>("vps", id.parse(input));
        await this.ssh.run(host, "true", "", 10000);
        return true;
      }
      case "sshTest": {
        const v = vpsSchema.parse(input);
        const result = await this.ssh.test(v);
        try {
          const recovery = await inspectVps(this.ssh, v);
          return { ...result, recovery: recovery?.hostId === v.id ? null : recovery };
        } catch {
          return { ...result, warning: "无法读取 fq 配置，请检查版本和权限后重试。检测成功后才能保存。" };
        }
      }
      case "installSSHKey": {
        const q = z.object({ vpsId: id }).parse(input);
        const vps = s.get<VPS>("vps", q.vpsId);
        if (vps.auth !== "password" || !vps.password)
          throw new Error("安装主密钥需要先使用 SSH 密码认证连接此 VPS");
        const keyPath = s.settings().sshKeyPath || DEFAULT_SSH_KEY_PATH;
        const installed = await this.ssh.installPublicKey(vps, keyPath);
        s.saveVps({ ...vps, auth: "key", keyPath: installed.path, password: "" });
        this.notify();
        return installed;
      }
      case "trustHost": {
        const q = z
          .object({
            address: z.string().min(1).max(300),
            fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
          })
          .parse(input);
        s.trust(q.address, q.fingerprint);
        return true;
      }
      case "sshConfig":
        return this.ssh.exportConfig(s.get<VPS>("vps", id.parse(input)));
      case "openWindow": {
        const q = z
          .object({ type: z.enum(["terminal", "logs", "task"]), id })
          .parse(input);
        if (q.type === "task") s.get("tasks", q.id);
        else s.get("vps", q.id);
        this.openWindow(q.type, q.id);
        return true;
      }
      case "installFq": {
        const v = s.get<VPS>("vps", id.parse(input));
        const createRun = () => (step: Step, signal: AbortSignal) =>
          this.orchestrator.install(v, step, signal);
        return this.tasks.submit("安装 fq 与核心", v.id, createRun(), undefined, createRun);
      }
      case "cancelTask": {
        const q = z.object({ id }).parse(input);
        const cancelled = this.ur.tasks.cancel(q.id) || this.tasks.cancel(q.id);
        if (cancelled && this.nodeTests.has(q.id) && s.get<Task>("tasks", q.id).state === "cancelled")
          this.nodeTests.delete(q.id);
        if (cancelled && q.id === this.cloudflareIPScanId)
          this.cloudflareIPOptimizer.markCancelled();
        return cancelled;
      }
      case "retryTask": {
        const q = z.object({ id }).parse(input);
        return this.tasks.retry(q.id);
      }
      case "syncVps": {
        const v = s.get<VPS>("vps", id.parse(input));
        const createRun = () => (step: Step) => this.orchestrator.sync(s.get<VPS>("vps", v.id), step, true);
        return this.tasks.submit("手动同步 VPS 节点", v.id, createRun(), undefined, createRun);
      }
      case "deploy": {
        const q = z
          .object({
            vpsId: id,
            services: z.array(serviceSchema).min(1).max(18).optional(),
            service: serviceSchema.optional(),
            website: websiteSchema.optional(),
          })
          .refine((value) => {
            const hasServices = !!value.services?.length || !!value.service;
            return Number(hasServices) + Number(!!value.website) === 1;
          }, "请选择一组协议服务或一个网站");
        const parsed = q.parse(input);
        const services = parsed.services ?? (parsed.service ? [parsed.service] : undefined);
        const v = s.get<VPS>("vps", parsed.vpsId);
        const activeDeployment = s.all<Task>("tasks").find(
          (task) =>
            task.vpsId === v.id &&
            (task.type === "部署网站" || task.type.startsWith("批量部署协议服务")) &&
            ["queued", "running", "cancelling"].includes(task.state),
        );
        if (activeDeployment) {
          throw new Error(
            `${v.name} 已有部署任务正在执行（${activeDeployment.type}），请等待完成后再提交`,
          );
        }
        const protocolNames: Record<Service["protocol"], string> = {
          hysteria2: "Hysteria2",
          tuic: "TUIC",
          anytls: "AnyTLS",
          snell: "Snell v6",
          "vless-ws": "VLESS + WS",
          "vless-reality": "VLESS + Reality",
        };
        const accessNames: Record<Service["access"], string> = {
          direct: "直连",
          cdn: "Cloudflare CDN",
          argo: "Argo Tunnel",
        };
        const summary = services
          ?.map(
            (service) =>
              `${protocolNames[service.protocol]} · ${accessNames[service.access]}`,
          )
          .join("、");
        const createRun = () => (step: Step, signal: AbortSignal) =>
          this.orchestrator.deploy(
            v,
            services ? structuredClone(services) : undefined,
            parsed.website ? structuredClone(parsed.website) : undefined,
            step,
            signal,
          );
        return this.tasks.submit(
          parsed.website ? "部署网站" : `批量部署协议服务（${services?.length || 0} 项）`,
          v.id,
          createRun(),
          summary,
          createRun,
        );
      }
      case "deployCamouflage": {
        const q = z.object({ vpsId: id }).parse(input);
        const v = s.get<VPS>("vps", q.vpsId);
        const active = s.all<Task>("tasks").find(
          (task) => task.vpsId === v.id && task.type === "部署共享伪装站" &&
            ["queued", "running", "cancelling"].includes(task.state),
        );
        if (active) throw new Error(`${v.name} 的共享伪装站任务正在执行，请勿重复提交`);
        const createRun = () => (step: Step) => this.orchestrator.deployCamouflage(v, step);
        return this.tasks.submit(
          "部署共享伪装站",
          v.id,
          createRun(),
          `共享伪装站：web-${v.namespace}.${v.zoneName}`,
          createRun,
        );
      }
      case "remoteRead": {
        const q = z
          .object({
            vpsId: id,
            action: z.enum(["status", "config", "list", "log", "backups"]),
            unit: z
              .enum(["gungun-sing-box", "gungun-caddy", "gungun-tunnel"])
              .optional(),
          })
          .parse(input);
        const v = s.get<VPS>("vps", q.vpsId);
        if (q.action === "backups") {
          const out = await this.ssh.run(
            v,
            `${v.username === "root" ? "" : "sudo -n "}/usr/local/bin/fq backup list --json`,
          );
          return JSON.parse(out) as unknown;
        }
        return this.ssh.fq(
          v,
          q.action === "log" ? `log ${q.unit || "gungun-sing-box"}` : q.action,
        );
      }
      case "remoteAction": {
        const q = z
          .object({
            vpsId: id,
            action: z.enum([
              "restart",
              "backup",
              "restore",
              "warp install",
              "warp connect",
              "warp disconnect",
              "warp status",
              "renew",
              "core update sing-box",
              "core update cloudflared",
              "core update caddy",
            ]),
            backupId: z
              .string()
              .regex(/^[0-9TZ.]+$/)
              .optional(),
          })
          .parse(input);
        const v = s.get<VPS>("vps", q.vpsId);
        const createRun = () => (step: Step) =>
          step(q.action, async () => {
            if (q.action === "renew")
              return this.orchestrator.certificates.issue(v);
            if (q.action === "restore") {
              if (!q.backupId) throw new Error("请选择备份");
              return this.ssh.run(
                v,
                `${v.username === "root" ? "" : "sudo -n "}/usr/local/bin/fq restore '${q.backupId}' --json`,
              );
            }
            return this.ssh.fq(v, q.action);
          });
        return this.tasks.submit(q.action, v.id, createRun(), undefined, createRun);
      }
      case "restartRemoteService": {
        const q = z.object({
          vpsId: id,
          unit: z.enum(["gungun-sing-box", "gungun-caddy", "gungun-tunnel"]),
        }).parse(input);
        const v = s.get<VPS>("vps", q.vpsId);
        const name = q.unit.replace(/^gungun-/, "");
        const title = `重启 ${name}`;
        if (s.all<Task>("tasks").some((task) => task.vpsId === v.id && task.type === title &&
          ["queued", "running", "cancelling"].includes(task.state)))
          throw new Error(`${name} 的重启任务已提交`);
        const sudo = v.username === "root" ? "" : "sudo -n ";
        // Use the init manager directly so existing VPS installations do not need a new fq.
        const command = [
          "if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then",
          `  ${sudo}systemctl restart ${q.unit}`,
          "elif command -v rc-service >/dev/null 2>&1; then",
          `  ${sudo}rc-service ${q.unit} restart || ${sudo}rc-service ${q.unit} start`,
          "else",
          "  echo '未找到受支持的 systemd 或 OpenRC' >&2; exit 1",
          "fi",
        ].join("\n");
        const createRun = () => async (step: Step) => {
          await step(title, (_report, signal) => this.ssh.run(v, command, "", 45000, 8192, signal));
          await step("复查服务状态", async (_report, signal) => {
            const remote = await this.ssh.fq<{ services: Record<string, { active: boolean; status: string }> }>(
              v, "status", undefined, 20000, signal,
            );
            const state = remote.services[q.unit];
            if (!state?.active) throw new Error(`${name} 重启后仍未运行：${state?.status || "未返回状态"}`);
          });
        };
        return this.tasks.submit(title, v.id, createRun(), undefined, createRun);
      }
      case "removeRemote": {
        const q = z
          .object({ vpsId: id, kind: z.enum(["service", "website"]), id })
          .parse(input);
        const v = s.get<VPS>("vps", q.vpsId);
        const createRun = () => (step: Step) => this.orchestrator.remove(v, q.kind, q.id, step);
        return this.tasks.submit("删除远程服务", v.id, createRun(), undefined, createRun);
      }
      case "importSubscription": {
        const q = z
          .object({
            tagId: id,
            text: z
              .string()
              .min(1)
              .max(8 * 1024 * 1024),
            replace: z.boolean().default(false),
          })
          .parse(input);
        s.get<Tag>("tags", q.tagId);
        value = s.importNodes(
          q.tagId,
          parseSubscription(q.text, q.tagId, randomUUID),
          q.replace,
        );
        this.pruneEmptyRegions();
        break;
      }
      case "updateSubscription": {
        const tag = s.get<Tag>("tags", id.parse(input));
        if (tag.kind !== "subscription") throw new Error("请选择外部订阅");
        const createRun = () => {
          const current = s.get<Tag>("tags", tag.id);
          if (current.kind !== "subscription") throw new Error("请选择外部订阅");
          const url = z.url().parse(current.url);
          if (!/^https?:/.test(url)) throw new Error("订阅地址仅支持 HTTP/HTTPS");
          return (step: Step) => step("下载并原子更新订阅", async (_report, signal) => {
            const r = await internalRequest("subscription", url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
            if (!r.ok) throw new Error(`订阅 HTTP ${r.status}`);
            if (Number(r.headers.get("content-length")) > 8 * 1024 * 1024)
              throw new Error("订阅超过 8 MB");
            if (!r.body) throw new Error("订阅响应为空");
            const reader = r.body.getReader();
            const chunks: Uint8Array[] = [];
            let size = 0;
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.length;
                if (size > 8 * 1024 * 1024) throw new Error("订阅超过 8 MB");
                chunks.push(value);
              }
            } finally {
              await reader.cancel();
            }
            signal.throwIfAborted();
            const { nodes, summary } = parseExternalSubscription(
              Buffer.concat(chunks).toString(), tag.id, randomUUID,
            );
            const latest = s.get<Tag>("tags", tag.id);
            if (latest.kind !== "subscription" || latest.url !== current.url)
              throw new Error("订阅已更改，请重新更新");
            const imported = s.importNodes(tag.id, nodes, true);
            this.pruneEmptyRegions();
            this.notify();
            return { imported, skipped: summary };
          });
        };
        return this.tasks.submit("更新外部订阅", null, createRun(), undefined, createRun, tag.name, tag.id);
      }
      case "previewSubscriptionExport":
        return this.subscriptionExport(exportSelection.parse(input)).preview;
      case "importPreferredIPNodes": {
        const q = exportSelection.pick({ tagId: true, subjectIds: true }).extend({
          entriesPerNode: z.number().int().min(1).max(30).default(1),
          previewRevision: z.string().length(64),
        }).parse(input);
        const { nodes, preview } = this.subscriptionExport({
          ...q, options: { source: "pool-only", entriesPerNode: q.entriesPerNode },
        });
        if (q.previewRevision !== preview.revision) throw new Error("节点或优选 IP 池已更新，请重新预览后导入");
        if (!preview.entries.length) throw new Error("没有可导入的已验证优选入口");
        if(q.entriesPerNode!==1)throw new Error("每个原始节点只能绑定一个入口");
        const entries=nodes.map(node=>{
          const nodeId=node.preferredIPSourceId!;
          const profile=preferredIPProbeProfile(s.get<ProxyNode>("nodes",nodeId))!.key;
          return {nodeId,address:node.address,mode:"fixed" as const,profile};
        });
        await this.saveEntries(entries.map(e=>e.nodeId),entries);
        return true;
      }
      case "shareNode": {
        const nodeId = id.parse(input);
        const node = s.get<ProxyNode>("nodes", nodeId);
        let uri = "";
        let uriError = "";
        try {
          uri = shareLink(node);
        } catch (error) {
          uriError = String(error instanceof Error ? error.message : error);
        }
        const mihomo = exportMihomo(this.warp.bindLocal([node]), []);
        let surge = "";
        let surgeError = "";
        const host = node.address.includes(":") ? `[${node.address}]` : node.address;
        const name = node.name.replace(/[=,]/g, " ");
        if (node.protocol === "snell") {
          surge = `${name} = snell, ${host}, ${node.port}, psk=${node.password}, version=6`;
        } else if (node.protocol === "hysteria2") {
          surge = `${name} = hysteria2, ${host}, ${node.port}, password=${node.password}` +
            (node.sni ? `, sni=${node.sni}` : "") +
            (node.insecure ? ", skip-cert-verify=true" : "");
        } else if (node.protocol === "tuic") {
          surge = `${name} = tuic, ${host}, ${node.port}, token=${node.password}, uuid=${node.uuid}` +
            (node.sni ? `, sni=${node.sni}` : "") +
            (node.insecure ? ", skip-cert-verify=true" : "");
        } else if (node.protocol === "anytls") {
          surge = `${name} = anytls, ${host}, ${node.port}, password=${node.password}` +
            (node.sni ? `, sni=${node.sni}` : "") +
            (node.insecure ? ", skip-cert-verify=true" : "");
        } else if (node.protocol === "trojan") {
          surge = `${name} = trojan, ${host}, ${node.port}, password=${node.password}` +
            (node.sni ? `, sni=${node.sni}` : "") +
            (node.insecure ? ", skip-cert-verify=true" : "");
        } else if (node.protocol === "vmess" && node.vmess && node.vmess.network !== "grpc") {
          surge = `${name} = vmess, ${host}, ${node.port}, username=${node.uuid}` +
            (node.vmess.network === "ws" ? `, ws=true, ws-path=${node.path || "/"}` + (node.host ? `, ws-headers=Host:${node.host}` : "") : "") +
            (node.tls ? `, tls=true` + (node.sni ? `, sni=${node.sni}` : "") + (node.insecure ? ", skip-cert-verify=true" : "") : "");
        } else if (node.protocol === "http" || node.protocol === "https" || node.protocol === "socks5") {
          const auth = node.username ? `, ${node.username}, ${node.password}` : "";
          surge = `${name} = ${node.protocol}, ${host}, ${node.port}${auth}` +
            (node.protocol === "https" && node.sni ? `, sni=${node.sni}` : "");
        } else {
          surgeError = `Surge 暂不直接支持该 ${node.protocol} 配置，请使用 Clash / Mihomo YAML 或通用链接。`;
        }
        return {
          id: node.id,
          name: node.name,
          protocol: node.protocol,
          address: `${node.address}:${node.port}`,
          host: node.address,
          port: node.port,
          username: node.username || "",
          password: node.password || "",
          uri,
          uriError,
          mihomo,
          surge,
          surgeError,
        };
      }
      case "copyText": {
        const text = z.string().min(1).max(200000).parse(input);
        clipboard.writeText(text);
        return true;
      }
      case "export": {
        const q = exportSelection.extend({
          format: z.enum(["mihomo", "base64"]),
          previewRevision: z.string().length(64).optional(),
        }).parse(input);
        const { nodes, chains, preview, preferredNames } = this.subscriptionExport(q);
        if (q.options && q.previewRevision !== preview.revision)
          throw new Error("节点或优选 IP 池已更新，请重新预览后导出");
        if (q.options && !preview.entries.length && !preview.chainNames.length)
          throw new Error("没有可导出的节点");
        const content =
          q.format === "mihomo"
            ? exportMihomo(this.warp.bindLocal(nodes), chains, preferredNames)
            : exportBase64(nodes, chains.length > 0);
        if (q.format === "base64") {
          clipboard.writeText(content);
          return { copied: true };
        }
        const result = await dialog.showSaveDialog({
          defaultPath: q.format === "mihomo" ? "gungun.yaml" : "gungun.txt",
          filters: [
            {
              name: "订阅文件",
              extensions: [q.format === "mihomo" ? "yaml" : "txt"],
            },
          ],
        });
        if (result.canceled || !result.filePath) return null;
        await writeFile(result.filePath, content, { mode: 0o600 });
        await chmod(result.filePath, 0o600);
        return result.filePath;
      }
      case "test": {
        const q = z
          .object({
            tagId: id,
            sourceIds: z.array(id).min(1).max(20),
            speed: z.boolean(),
            subjectIds: z.array(id).optional(),
          })
          .parse(input);
        const nodes = s.all<ProxyNode>("nodes");
        const subjects: (ProxyNode | Chain)[] =
          q.tagId === "chains"
            ? s.all("chains")
            : resolveTag(q.tagId, nodes, s.all("tags"));
        const localNodes = this.effectiveNodes();
        const urIds = new Set(this.ur.list().map(k => k.id));
        const selected = q.subjectIds
          ? subjects.filter((n) => q.subjectIds!.includes(n.id))
          : subjects;
        const sources = [...new Set(q.sourceIds)].map((source) =>
          source === "local" ? null : s.get<VPS>("vps", source),
        );
        const jobs = selected.flatMap((subject) =>
          sources
            .filter(
              (source) =>
                !source ||
                ("nodeIds" in subject
                  ? !subject.nodeIds.some(
                      (n) => nodes.find((x) => x.id === n)?.vpsId === source.id,
                    )
                  : subject.vpsId !== source.id),
            )
            .map((source) => {
              const item: NodeTestProgress["items"][number] = {
                subjectId: subject.id, sourceId: source?.id ?? "local", state: "queued",
              };
              return { subject, source, item };
            }),
        );
        if (!jobs.length)
          throw new Error("没有可测试项，VPS 不能测试自己部署的节点");
        let completed = 0, failed = 0;
        const taskId = this.tasks.submit(
          q.speed ? "多主机延迟和速度测试" : "真连接延迟测试",
          null,
          async (step) => {
            try {
              return await step(
                `测试 ${jobs.length} 项，最大并发 ${s.settings().concurrency}`,
                async (_report, signal) => {
                  await pooled(jobs, s.settings().concurrency, async ({ subject, source, item }) => {
                    if (signal.aborted) return;
                    if (!source && !("nodeIds" in subject) && urIds.has(subject.id)) {
                      item.state = "running";
                      this.notify();
                      try {
                        const result = await this.checkSavedNode(subject.id, q.speed, false, signal);
                        if (result.error) failed++;
                      } catch {
                        if (signal.aborted) return;
                        failed++;
                      }
                      item.state = "completed";
                      this.tasks.report(taskId, ++completed, jobs.length);
                      return;
                    }
                    const check = !source && "masque" in subject && subject.masque ? warpExitCheck(signal) : undefined;
                    const result = await this.testGate.run(async () => {
                      if (signal.aborted) return null;
                      item.state = "running";
                      this.notify();
                      const localSubject = !source && !("nodeIds" in subject) ? localNodes.find(n=>n.id===subject.id)! : subject;
                      return this.benchmark.test(localSubject, source ? nodes : localNodes, source, s.settings(), q.speed, check);
                    });
                    if (!result || signal.aborted) return;
                    if (check && "masque" in subject) {
                      if (!this.warp.recordRetest(subject,result,check.info)) return;
                    } else s.result(result);
                    item.state = "completed";
                    if (result.error) failed++;
                    completed++;
                    this.tasks.report(taskId, completed, jobs.length);
                  });
                  return { tested: completed, passed: completed - failed, failed };
                },
              );
            } finally {
              this.nodeTests.delete(taskId);
            }
          },
        );
        this.nodeTests.set(taskId, {
          taskId, kind: q.tagId === "chains" ? "chain" : "node", speed: q.speed, items: jobs.map(({ item }) => item),
        });
        return taskId;
      }
      case "cloudflareIPStatus":
        return this.cloudflareIPOptimizer.getStatusForUI();
      case "saveCloudflareIPSettings": {
        const q = z.object({
          autoScanEnabled: z.boolean(),
          intervalDays: z.literal(3),
          downloadUrl: z.string().max(2048).default(""),
          addressFamily: z.enum(["ipv4", "ipv6", "both"]).default("ipv4"),
          customIPList: z.string().refine((value) => Buffer.byteLength(value) <= MAX_IP_SOURCE_BYTES, "IP 清单超过 512 KiB").default(""),
          customIPUrl: z.string().max(2048).default(""),
          retainCount: z.number().int().min(1).max(30).nullable().default(null),
          downloadDurationSeconds: z.number().int().min(1).max(60).nullable().default(null),
        }).parse(input);
        return this.cloudflareIPOptimizer.getStatusForUI(this.cloudflareIPOptimizer.saveSettings(q));
      }
      case "scanCloudflareIPs":
        return this.startCloudflareIPScan();
      case "candidateIPs": {
        const contents = await this.cloudflareIPOptimizer.officialIPv4(AbortSignal.timeout(15000));
        const ranges = contents.trim().split(/\s+/);
        const candidates: string[] = [];
        for (const range of ranges) {
          const [base, bits] = range.split("/");
          if (isIP(base) !== 4 || Number(bits) < 8 || Number(bits) > 32)
            throw new Error("无效 Cloudflare IP 段");
          const octets = base.split(".").map(Number);
          const integer = octets.reduce((a, n) => (a * 256 + n) >>> 0, 0);
          const span = 2 ** (32 - Number(bits));
          for (let i = 0; i < 3; i++) {
            const value =
              (integer +
                1 +
                Math.floor(Math.random() * Math.max(1, span - 2))) >>>
              0;
            candidates.push(
              [
                value >>> 24,
                (value >>> 16) & 255,
                (value >>> 8) & 255,
                value & 255,
              ].join("."),
            );
          }
        }
        return candidates;
      }
      case "optimize": {
        const q = z.object({
          nodeId: id,
          addresses: z.array(hostSchema).min(1).max(100),
          sourceId: id.default("local"),
        }).parse(input);
        const node = s.get<ProxyNode>("nodes", q.nodeId);
        if (node.access !== "cdn" && node.access !== "argo")
          throw new Error("优选 IP 仅用于 CDN 或 Argo 节点");
        if (node.protocol !== "vless-ws")
          throw new Error("当前 Cloudflare Edge 探测仅支持 VLESS + WS 节点");
        const source = q.sourceId === "local" ? null : s.get<VPS>("vps", q.sourceId);
        const cfstScan = this.cloudflareIPOptimizer.getStatus().latest;
        const cfstByAddress = new Map((cfstScan?.candidates || []).map((item) => [item.address, item]));
        const targetHost = node.sni || node.host || node.address;
        const reportBase = {
          kind: "proxy-ip-optimization" as const,
          testMode: "cloudflare-edge-http" as const,
          nodeId: node.id,
          nodeName: node.name,
          originalAddress: node.address,
          targetHost,
          targetPort: node.port,
          scheme: node.tls ? "https" : "http",
          sourceId: q.sourceId,
          sourceName: source?.name || "Mac 本机",
          cfstScanId: cfstScan?.id || null,
          cfstScannedAt: cfstScan?.scannedAt || null,
          addresses: [...q.addresses],
          testedAt: new Date().toISOString(),
        };
        let taskId = "";
        taskId = this.tasks.submit(
          "Cloudflare Edge 接入测试",
          null,
          (step) => step("逐个探测 " + q.addresses.length + " 个候选 IP", async (_report, signal) => {
            const results: {
              address: string;
              latencyMs: number | null;
              tcpMs: number | null;
              tlsMs: number | null;
              speedMBps: number | null;
              cfstLatencyMs: number | null;
              cfstLossRate: number | null;
              httpStatus: number | null;
              error: string | null;
              status: "success" | "partial" | "failed";
            }[] = [];
            await pooled(q.addresses, Math.min(4, s.settings().concurrency), async (address) => {
              try {
                const measurement = await this.testGate.run(() =>
                  this.benchmark.probeCloudflareEdge(node, address, s.settings(), source, signal),
                );
                const cfst = cfstByAddress.get(address);
                results.push({
                  ...measurement,
                  address,
                  speedMBps: cfst?.speedMBps ?? null,
                  cfstLatencyMs: cfst?.latencyMs ?? null,
                  cfstLossRate: cfst?.lossRate ?? null,
                });
              } catch (error) {
                results.push({
                  address,
                  latencyMs: null,
                  tcpMs: null,
                  tlsMs: null,
                  speedMBps: cfstByAddress.get(address)?.speedMBps ?? null,
                  cfstLatencyMs: cfstByAddress.get(address)?.latencyMs ?? null,
                  cfstLossRate: cfstByAddress.get(address)?.lossRate ?? null,
                  httpStatus: null,
                  error: String(error),
                  status: "failed",
                });
              }
              const succeeded = results.filter((item) => item.status === "success").length;
              const partial = results.filter((item) => item.status === "partial").length;
              const failed = results.filter((item) => item.status === "failed").length;
              this.tasks.report(taskId, results.length, q.addresses.length, {
                kind: "proxy-ip-optimization-progress",
                testMode: "cloudflare-edge-http",
                nodeId: node.id,
                nodeName: node.name,
                targetHost,
                sourceName: reportBase.sourceName,
                completed: results.length,
                total: q.addresses.length,
                succeeded,
                partial,
                failed,
                latest: results[results.length - 1],
                results: [...results],
              });
            });
            const succeeded = results.filter((item) => item.status === "success").length;
            const partial = results.filter((item) => item.status === "partial").length;
            const failed = results.filter((item) => item.status === "failed").length;
            const report = {
              ...reportBase,
              completedAt: new Date().toISOString(),
              resultStatus: succeeded === results.length ? "success" : succeeded + partial > 0 ? "partial" : "failed",
              succeeded,
              partial,
              failed,
              results: [...results],
            };
            if (succeeded + partial === 0) {
              this.tasks.report(taskId, q.addresses.length, q.addresses.length, {
                kind: "proxy-ip-optimization-progress",
                testMode: "cloudflare-edge-http",
                completed: results.length,
                total: q.addresses.length,
                succeeded,
                partial,
                failed,
                results: [...results],
              });
              throw new Error("全部 " + failed + " 个候选 IP 均无法完成 Cloudflare Edge HTTP 探测。请查看每个 IP 的 TCP/TLS 失败原因。");
            }
            return report;
          }),
          "节点：" + node.name + " · 目标：" + targetHost + " · 测试来源：" + (source?.name || "Mac 本机"),
          undefined,
          node.name,
        );
        return taskId;
      }
      case "autoEntries": {
        if (this.cloudflareIPScanId) throw new Error("请等待扫描完成");
        const running = s.all<Task>("tasks").find(t => t.type === "一键自动优选" &&
          ["queued", "running", "cancelling"].includes(t.state));
        if (running) return running.id;
        const taskId = this.tasks.submit("一键自动优选", null, async (_step, signal) =>
          this.optimizeEntries(signal, (done, total) => this.tasks.report(taskId, done, total)));
        return taskId;
      }
      case "autoEntry": return this.autoEntry(id.parse(input),false);
      case "applyIP": {
        const q = z.object({ nodeId: id, scanId: id, address: hostSchema }).parse(input);
        const { scan, candidates } = this.cloudflareIPOptimizer.candidatesFor(q.scanId, [q.address]);
        const node = s.get<ProxyNode>("nodes", q.nodeId);
        const [candidate] = verifiedCandidatesForNode(scan, candidates, node);
        if (!candidate) throw new Error("该 IP 未通过当前节点配置的验证，请重新扫描");
        await this.saveEntries([node.id], [{nodeId:node.id,address:candidate.address,mode:"fixed",profile:preferredIPProbeProfile(node)!.key}]);
        return true;
      }
      case "clearEntry": {
        await this.saveEntries([id.parse(input)],[]);
        return true;
      }
      case "clearEntries": {
        const ids = this.entries().map(entry => entry.nodeId);
        if (ids.length) await this.saveEntries(ids, []);
        return ids.length;
      }
      case "backfillPreferredIPs": {
        const q = z.object({
          scanId: id,
          addresses: z.array(hostSchema).min(1).max(30),
          mode: z.enum(["append", "replace"]),
        }).parse(input);
        value = this.cloudflareIPOptimizer.backfillPool(q.scanId, q.addresses, q.mode);
        break;
      }
      case "chooseKey": {
        const result = await dialog.showOpenDialog({
          title: "选择 SSH 私钥",
          properties: ["openFile"],
        });
        return result.canceled ? null : result.filePaths[0];
      }
      case "importFile": {
        const result = await dialog.showOpenDialog({
          properties: ["openFile"],
          filters: [{ name: "节点或订阅", extensions: ["txt", "yaml", "yml", "conf", "json"] }],
        });
        if (result.canceled) return null;
        const content = await readFile(result.filePaths[0], "utf8");
        if (content.length > 8 * 1024 * 1024) throw new Error("文件超过 8 MB");
        return content;
      }
      case "exportData": {
        const result = await dialog.showSaveDialog({
          defaultPath: "gungun-backup.json",
        });
        if (result.canceled || !result.filePath) return null;
        const data = { ...s.snapshot(), settings: s.settings() };
        await writeFile(result.filePath, JSON.stringify(data, null, 2), {
          mode: 0o600,
        });
        await chmod(result.filePath, 0o600);
        return result.filePath;
      }
      case "importData": {
        if (this.proxy.runtime.snapshot().state === "running") throw new Error("导入备份前请先停止本机代理，避免覆盖正在使用的节点和端口设置");
        const result = await dialog.showOpenDialog({
          properties: ["openFile"],
          filters: [{ name: "Gungun backup", extensions: ["json"] }],
        });
        if (result.canceled) return null;
        const raw = await readFile(result.filePaths[0], "utf8");
        const data = z
          .object({
            vps: z.array(vpsSchema),
            nodes: z.array(nodeSchema),
            tags: z.array(tagSchema),
            chains: z.array(chainSchema),
            settings: settingsSchema,
          })
          .parse(JSON.parse(raw));
        s.transaction(() => {
          for (const v of data.vps) s.putRaw("vps", v);
          for (const v of data.vps) s.saveVps(v);
          for (const t of data.tags) s.putRaw("tags", t);
          for (const t of data.tags) s.saveTag(t);
          for (const n of data.nodes) s.saveNode(n);
          for (const c of data.chains) s.saveChain(c);
          s.saveSettings(data.settings);
        });
        value = true;
        break;
      }
      default:
        throw new Error("不支持的操作");
    }
    this.notify();
    return value;
  }
  private async saveVpnGate(profile: VpnGateProfile, changedChoice?: VpnGateCountry) {
    const front = this.proxyTarget({kind:"node",id:profile.frontId}).nodes[0];
    const runtime = this.proxy.runtime.snapshot();
    const summary = vpnGateSummary(profile);
    if (runtime.state === "running" && runtime.active?.kind === "vpnGate" && (!changedChoice || changedChoice === runtime.active.id)) {
      const exit = vpnGateExitSchema.parse(runtime.active.id);
      if (exit !== "auto" && !profile.candidates.some((node) => node.country === exit))
        throw new Error("本轮未生成当前使用的国家节点，已保留原节点池");
      if (exit !== "auto" && summary.manual[exit] && !summary[exit].some((node) => node.id === summary.manual[exit]))
        throw new Error("本轮未找到正在使用的手动节点，已保留原节点池");
      await this.proxy.switch(runtime.active, [front], undefined, runtime.port, { profile, exit });
    }
    this.store.saveLocal("vpnGate", profile);
    this.notify();
    return summary;
  }
  private async optimizeEntries(signal: AbortSignal, progress: (done: number, total: number) => void, single?: string, background = false) {
    const previous = new Map(this.entries().map(e => [e.nodeId, e]));
    const latest = this.cloudflareIPOptimizer.getStatus().latest;
    const pool = this.cloudflareIPOptimizer.getPool().sort(comparePreferredIPs);
    const nodes = this.store.all<ProxyNode>("nodes").filter(n => single ? n.id === single : !!preferredIPProbeProfile(n));
    const jobs = nodes.flatMap(node => {
      const profile = preferredIPProbeProfile(node)?.key;
      const old = previous.get(node.id);
      if (!profile || (!single && old?.mode === "fixed" && old.profile === profile)) return [];
      const verified = pool.filter(ip => ip.verifiedProfiles[node.id] === profile);
      const scanned = latest ? verifiedCandidatesForNode(latest, latest.candidates, node)
        .filter(c => c.speedMBps > 0).sort(comparePreferredIPs) : [];
      const candidates = background ? [...scanned, ...verified] : verified.length ? verified : scanned;
      const addresses = [...new Set([
        ...(background && old?.profile === profile ? [old.address] : []),
        ...candidates.map(c => c.address),
      ])].slice(0, 3);
      return addresses.length ? [{ node, profile, addresses }] : [];
    });
    if (!jobs.length) throw new Error("没有可自动优选的入口，请先扫描并确认节点已通过验证。手动固定的入口将保留。");
    const updated: Entry[] = [];
    let kept = false;
    let done = 0;
    const total = jobs.reduce((sum, j) => sum + j.addresses.length, 0);
    const settings = this.store.settings();
    await pooled(jobs, Math.min(4, settings.concurrency), async ({ node, profile, addresses }) => {
      let best: { latency: number; address: string } | undefined;
      for (const address of addresses) {
        if (signal.aborted) return;
        const candidate = withPreferredAddress(node, address);
        const result = await this.testGate.run(() => signal.aborted ? Promise.resolve(null) :
          this.benchmark.test(candidate, [candidate], null, settings, false)).catch(() => null);
        progress(++done, total);
        if (!result || result.error || result.latencyMs == null) continue;
        if (background && address === previous.get(node.id)?.address) { kept = true; return; }
        if (!best || result.latencyMs < best.latency) best = { latency: result.latencyMs, address };
      }
      if (best) updated.push({ nodeId: node.id, address: best.address, mode: "auto", profile });
    });
    signal.throwIfAborted();
    return this.serializeProxy(async () => {
      signal.throwIfAborted();
      const current = new Map(this.store.all<ProxyNode>("nodes").map(n => [n.id, n]));
      const entries = new Map(this.entries().map(e => [e.nodeId, e]));
      const valid = updated.filter(e => {
        const node = current.get(e.nodeId);
        return node && canonicalNode(node) === canonicalNode(nodes.find(n => n.id === e.nodeId)!) &&
          JSON.stringify(previous.get(e.nodeId)) === JSON.stringify(entries.get(e.nodeId));
      });
      if (valid.length) await this.saveEntries(valid.map(e => e.nodeId), valid);
      else if (!kept) throw new Error("没有可应用的优选结果，原设置已保留");
      return { applied: valid.length, failed: jobs.length - valid.length, skipped: nodes.length - jobs.length };
    });
  }

  private async autoEntry(nodeId: string, background: boolean) {
    await this.optimizeEntries(new AbortController().signal, () => {}, nodeId, background);
    return true;
  }
  private readonly healthGate = new ConcurrencyGate(() => 3);
  private readonly healthChecks = new Map<string, Promise<TestResult>>();
  private healthContext(node: ProxyNode) {
    const { localCore, latencyUrl, timeoutMs } = this.store.settings();
    return createHash("sha256").update(JSON.stringify([node, localCore, latencyUrl, timeoutMs, !!this.proxy.runtime.snapshot().tun])).digest("hex");
  }
  private async checkSavedNode(id: string, speed: boolean, automatic: boolean, signal?: AbortSignal): Promise<TestResult> {
    const node = this.ur.healthNode(id);
    const contextId = this.healthContext(node);
    const settings = this.store.settings();
    const previous = this.store.results().find(r => r.subjectId === id && r.kind === "node" && r.sourceId === "local" && r.contextId === contextId);
    const key = contextId + (speed ? ":speed" : "");
    const pending = this.healthChecks.get(contextId + ":speed") ?? this.healthChecks.get(key);
    if (pending) return pending;
    if (automatic && previous && Date.now() - Date.parse(previous.testedAt) < 60000) return previous;
    if (speed && this.healthChecks.has(contextId)) {
      await this.healthChecks.get(contextId);
      signal?.throwIfAborted();
      return this.checkSavedNode(id, true, false, signal);
    }
    const run = () => this.testGate.run(async () => {
      const current = () => {
        signal?.throwIfAborted();
        if (this.healthContext(this.ur.healthNode(id)) !== contextId) throw new Error("节点或检测配置已变化");
      };
      current();
      const result: TestResult = {
        subjectId: id, kind: "node", sourceId: "local", latencyMs: null, speedMBps: previous?.speedMBps ?? null,
        speedAt: previous?.speedAt, lastSuccess: previous?.lastSuccess, contextId, error: null, testedAt: "",
      };
      try {
        const sample = await this.benchmark.measure([node], undefined, null, settings, speed,
          undefined, undefined, undefined, undefined, undefined, async request => {
            const { latencyMs, ...health } = await checkHealth(settings.latencyUrl, settings.timeoutMs, async (url, ms) => {
              current();
              return request(url, ms);
            });
            result.health = health;
            if (latencyMs === null) throw new Error(health.state);
            return latencyMs;
          });
        result.latencyMs = sample.latencyMs;
        result.lastSuccess = new Date().toISOString();
        if (sample.speedMBps != null) {
          result.speedMBps = sample.speedMBps;
          result.speedAt = result.lastSuccess;
        }
        if (sample.error) result.error = "延迟成功，下载失败";
      } catch {
        result.health ??= { state: "检测异常", attempts: ["本机代理内核或配置异常"], target: new URL(settings.latencyUrl).hostname };
        result.error = result.health.attempts.join(" · ");
      }
      current();
      result.testedAt = new Date().toISOString();
      this.store.result(result);
      this.notify();
      return result;
    });
    const promise = automatic ? this.healthGate.run(run) : run();
    this.healthChecks.set(key, promise);
    try { return await promise; } finally { this.healthChecks.delete(key); }
  }

  private entries() {
    return this.store.local<Entry[]>("nodeEntries") ?? [];
  }
  private effectiveNodes(entries = this.entries()) {
    const byId = new Map(entries.map(entry => [entry.nodeId,entry]));
    return this.warp.bindLocal(this.store.all<ProxyNode>("nodes")).map(node=>{
      const entry=byId.get(node.id);
      if(!entry || entry.profile!==preferredIPProbeProfile(node)?.key) return node;
      return withPreferredAddress(node,entry.address);
    });
  }
  private async saveEntries(ids:string[],updated:Entry[]) {
    const changed=new Set(ids);
    const entries=[...this.entries().filter(item=>!changed.has(item.nodeId)),...updated];
    const active=this.store.local<ActiveProxy>("activeProxy");
    if(active && this.proxy.runtime.snapshot().state==="running"){
      const target=this.runtimeTarget(active,entries);
      if(target.nodes.some(node=>changed.has(node.id)))
        await this.proxy.switch(active,target.nodes,target.chain,this.store.settings().localProxyPort,target.route);
    }
    this.store.saveLocal("nodeEntries",entries);
    this.notify();
  }
  private selectionPlan(active: ActiveProxy) {
    if (active.kind !== "node" && active.kind !== "chain") return;
    const s = this.store;
    return selectionPolicy(s.local<Policy>("policy") ?? defaultPolicy(), active, {
      nodes: s.all<ProxyNode>("nodes"), tags: s.all<Tag>("tags"), chains: s.all<Chain>("chains"),
    });
  }

  pruneEmptyRegions() {
    const s = this.store;
    const plan = s.local<Policy>("policy");
    if (!plan?.groups.some(g => g.region)) return;
    const resolved = withRegions(plan, {
      nodes: s.all<ProxyNode>("nodes"), tags: s.all<Tag>("tags"), chains: s.all<Chain>("chains"),
    });
    const remaining = new Set(resolved.groups.map(g => g.id));
    if (plan.groups.some(g => !remaining.has(g.id))) s.saveLocal("policy", resolved);
  }

  restoreRuleSelection() {
    const s = this.store;
    const active = s.local<ActiveProxy>("activeProxy");
    if (!active) return;
    const plan = this.selectionPlan(active);
    if (plan?.mode !== "rule") return;
    try {
      validatePolicy(plan);
      this.policyTarget(plan);
    } catch {
      // Keep a usable legacy selection if its saved rules cannot be compiled.
      return;
    }
    s.transaction(() => {
      s.saveLocal("policy", plan);
      s.saveLocal("activeProxy", { kind: "policy", id: "main" });
    });
  }

  private policyTarget(plan=this.store.local<Policy>("policy") ?? defaultPolicy(),entries=this.entries(),china=this.geoFiles.rules,overrides=this.liveRoutes) {
    const settings=this.store.settings();
    const data={nodes:this.effectiveNodes(entries),chains:this.store.all<Chain>("chains"),tags:this.store.all<Tag>("tags")};
    const regional=withRegions(plan,data);
    const resolved = applyLiveRoutes(regional,overrides.filter(o=>routeAvailable(regional,data,o.target)));
    const compile=(port:number)=>compilePolicy(resolved,data,settings.localCore,port,settings.latencyUrl,(front,country,filter)=>{
      const pool=this.gates.get(front);
      if(!pool)throw new Error("VPN Gate 国家清单缺失，请先刷新");
      return {candidates:pool.candidates,scores:pool.results[gateRankKey(country,filter,true)]?.scores??[],latency:pool.results[gateRankKey(country,filter)]?.scores??[]};
    },china);
    const {nodes,gates,secrets,config,exitLabels,exitRefs}=compile(settings.localProxyPort);
    const build=(port:number)=>settings.localCore==="mihomo"?{...config,"mixed-port":port}:
      {...config,inbounds:(config.inbounds as object[]).map(item=>({...item,listen_port:port}))};
    return {nodes,gates,chain:undefined,route:{build,secrets,exitLabels,exitRefs}};
  }
  private runtimeTarget(active:ActiveProxy,entries=this.entries()){
    if(active.kind==="policy")return this.policyTarget(undefined,entries);
    const target=this.proxyTarget(active,entries);
    return {...target,route:target.vpnGate};
  }
  private proxyTarget(active: ActiveProxy, entries=this.entries()) {
    const all=this.effectiveNodes(entries);
    const getNode=(id:string)=>all.find(n=>n.id===id) ?? this.store.get<ProxyNode>("nodes",id);
    if (active.kind === "vpnGate") {
      const profile = this.store.local<VpnGateProfile>("vpnGate");
      if (!profile) throw new Error("请先选一个前置节点生成日韩家宽");
      const exit = vpnGateExitSchema.parse(active.id);
      if (exit !== "auto" && !profile.candidates.some((node) => node.country === exit)) throw new Error("该国家暂无可用节点");
      if (exit !== "auto" && profile.manual?.[exit] && !vpnGateSummary(profile)[exit].some((node) => node.id === profile.manual?.[exit]))
        throw new Error("手动指定的节点已离开节点池，请重新选择或切回自动切换");
      return { nodes: [getNode(profile.frontId)], chain: undefined, vpnGate: { profile, exit } };
    }
    const chain = active.kind === "chain" ? this.store.get<Chain>("chains", active.id) : undefined;
    const nodes = chain ? all.filter(n=>chain.nodeIds.includes(n.id)) : [getNode(active.id)];
    return { nodes, chain, vpnGate: undefined };
  }
  async renewDue() {
    for (const v of this.store.all<VPS>("vps"))
      if (v.zoneId) {
        try {
          const state = await this.ssh.state(v);
          if (
            state.certificate &&
            needsOriginCertificate(state.certificate, originTLSHosts(state))
          )
            this.tasks.submit("自动续期证书", v.id, (step) =>
              step("续期并部署证书", () =>
                this.orchestrator.certificates.issue(v),
              ),
            );
        } catch {
          /* 离线 VPS 下次检查，任务由用户手动重试 */
        }
      }
  }
}

