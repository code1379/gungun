import { z } from "zod";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, writeFile, chmod } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isIP } from "node:net";
import { stringify } from "yaml";
import { clipboard, dialog, shell } from "electron";
import {
  chainSchema,
  canonicalNode,
  exportBase64,
  exportMihomo,
  hostSchema,
  localCoreSchema,
  nodeSchema,
  orderVpnGateExport,
  parseSubscription,
  preferredIPTag,
  resolveTag,
  serviceSchema,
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
  type ProxyNode,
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
import { Cloudflare } from "./cloudflare";
import { Orchestrator } from "./orchestrator";
import { Benchmark } from "./benchmark";
import { CloudflareResources } from "./cloudflare-resources";
import { VpsRetirement } from "./vps-retirement";
import { LocalRuntime, type ActiveProxy } from "./local-runtime";
import { ProxyController, MacProxyAdapter } from "./system-proxy";
import { readMacProxyServiceStatus } from "./macos-registration";
import { ensureLocalCore } from "./core-download";
import { coreReleases } from "./local-core";
import { generateVpnGate } from "./vpn-gate-generator";
import { testVpnGateExport } from "./vpn-gate-export";
import { CloudflareIPOptimizer, comparePreferredIPs, MAX_IP_SOURCE_BYTES, verifiedCandidatesForNode } from "./cloudflare-ip-optimizer";
import { preferredIPProbeProfile, withPreferredAddress } from "./preferred-ip-probe";
import { preferredIPName } from "./preferred-ip-name";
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
  readonly orchestrator: Orchestrator;
  readonly benchmark: Benchmark;
  readonly cloudflare: CloudflareResources;
  readonly retirement: VpsRetirement;
  readonly cloudflareIPOptimizer: CloudflareIPOptimizer;
  readonly proxy: ProxyController;
  private localCore: (core: LocalCore, download?: boolean) => Promise<string>;
  private readonly coreHelpers: string;
  private generatingVpnGate = false;
  constructor(
    readonly store: Store,
    private notify: () => void,
    resources: string,
    dataDir: string,
    private openWindow: (type: string, id: string) => void,
    private readonly helperBinary?: string,
  ) {
    this.cloudflare = new CloudflareResources(store);
    this.cloudflareIPOptimizer = new CloudflareIPOptimizer(dataDir, store);
    this.localCore = (core, download) => ensureLocalCore(resources, dataDir, download, core);
    this.coreHelpers = join(dirname(resources), "helpers");
    this.proxy = new ProxyController(new LocalRuntime(
      this.localCore, join(dataDir, "local-runtime"), notify,
      join(this.coreHelpers, "core-supervisor.cjs"), () => store.settings().latencyUrl,
      () => store.settings().localCore,
    ), new MacProxyAdapter(helperBinary), notify);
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
      if (active.kind === "node") return store.get<ProxyNode>("nodes", active.id).vpsId === vpsId;
      const chain = store.get<Chain>("chains", active.id);
      return chain.nodeIds.some((nodeId) => store.get<ProxyNode>("nodes", nodeId).vpsId === vpsId);
    });
    this.tasks = new TaskCenter(store, notify);
    this.orchestrator = new Orchestrator(
      store,
      this.ssh,
      resources,
      notify,
      join(dataDir, "acme"),
    );
    this.benchmark = new Benchmark(
      this.localCore,
      this.ssh,
    );
  }
  private serializeProxy<T>(run: () => Promise<T>): Promise<T> {
    const job = this.proxyLane.then(run);
    this.proxyLane = job.catch(() => {});
    return job;
  }
  invoke(operation: string, input: unknown): Promise<unknown> {
    const run = () => this.execute(operation, input);
    const serialized = ["activateProxy", "localProxyAction", "saveSettings", "importData", "remove", "retireVps", "setVpnGateChoice"].includes(operation);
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
      try {
        return await this.cloudflareIPOptimizer.scan(signal, (progress) => this.tasks.report(taskId, progress.progress, 100, progress));
      } catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) this.cloudflareIPOptimizer.markFailure(String(error));
        throw error;
      } finally { this.cloudflareIPScanId = null; }
    });
    this.cloudflareIPScanId = taskId;
    return taskId;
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
      if (!selection.tagIds && !selection.subjectIds && selection.tagId !== preferredIPTag.id)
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
    const hasPreferredName = (node: ProxyNode) => preferred.has(node.id) ||
      (options && node.tagId === preferredIPTag.id && !!node.preferredIPSourceId);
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
          supportsTun: process.platform === "darwin" && process.arch === "arm64" && !!this.helperBinary,
          supportsSystemProxy: !!this.helperBinary,
        };
        if (!options?.includeRegistration || !this.helperBinary) return status;
        try {
          return { ...status, registration: { state: readMacProxyServiceStatus(this.helperBinary) } };
        } catch (error) {
          return { ...status, registration: { state: "unknown", error: String(error instanceof Error ? error.message : error) } };
        }
      }
      case "networkServices": return this.proxy.services();
      case "authorizeProxy": return this.proxy.authorize();
      case "downloadLocalCore": {
        const core = localCoreSchema.optional().parse(input) ?? s.settings().localCore;
        await this.localCore(core, true);
        return { core, version: coreReleases[core].version };
      }
      case "acknowledgeProxyConflict": await this.proxy.acknowledge(z.literal(true).parse(input)); return true;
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
        const front = s.get<ProxyNode>("nodes", frontId);
        if (this.generatingVpnGate) throw new Error("日韩家宽正在生成，请稍后重试");
        this.generatingVpnGate = true;
        try {
          const candidates = await generateVpnGate(front, () => this.localCore("mihomo", true), this.coreHelpers);
          return await this.serializeProxy(async () => {
            if (canonicalNode(front) !== canonicalNode(s.get<ProxyNode>("nodes", frontId)))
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
        const reachable = await testVpnGateExport(config, await this.localCore("mihomo", true), join(this.coreHelpers, "core-supervisor.cjs"));
        await writeFile(result.filePath, stringify(orderVpnGateExport(config, exit, reachable)), { mode: 0o600 });
        await chmod(result.filePath, 0o600);
        return result.filePath;
      }
      case "activateProxy": {
        const active = z.object({ kind: z.enum(["node", "chain", "vpnGate"]), id }).parse(input);
        if (active.kind === "vpnGate" && s.settings().localCore !== "mihomo")
          throw new Error("请先在「设置 → 本机代理」选择 mihomo");
        const target = this.proxyTarget(active);
        await this.proxy.switch(active, target.nodes, target.chain, s.settings().localProxyPort, target.vpnGate);
        s.saveLocal("activeProxy", active); this.notify(); return true;
      }
      case "localProxyAction": {
        const q = z.object({ action: z.enum(["start", "stop", "restart", "enableSystem", "disableSystem", "enableTun", "disableTun"]), serviceId: z.string().optional() }).parse(input);
        if (q.action === "stop") { await this.proxy.stop(); return true; }
        if (q.action === "disableTun") {
          await this.proxy.disableTun(() => {
            const active = s.local<ActiveProxy>("activeProxy");
            if (!active) throw new Error("未选择活动节点");
            const target = this.proxyTarget(active);
            return [active, target.nodes, target.chain, s.settings().localProxyPort, target.vpnGate];
          });
          return true;
        }
        if (q.action === "disableSystem") { await this.proxy.disable(); return true; }
        const active = s.local<ActiveProxy>("activeProxy");
        if (!active) throw new Error("请先在节点或链路右键菜单中设为活动节点");
        const target = this.proxyTarget(active);
        if (q.action === "enableTun") {
          if (s.settings().localCore !== "mihomo") throw new Error("请先在「设置 → 本机代理」选择 Mihomo 内核");
          return this.proxy.enableTun(active, target.nodes, target.chain, s.settings().localProxyPort, target.vpnGate);
        }
        if (q.action === "enableSystem") return this.proxy.enable(active, target.nodes, target.chain, s.settings().localProxyPort, q.serviceId, target.vpnGate);
        await this.proxy.start(active, target.nodes, target.chain, s.settings().localProxyPort, target.vpnGate);
        return true;
      }
      case "snapshot": {
        const snapshot = s.snapshot();
        return {
          ...snapshot,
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
        value = s.saveVps(q);
        break;
      }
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
          const target = active ? this.proxyTarget(active) : null;
          if ((active?.id === q.id) || target?.nodes.some((n) => n.id === q.id || (q.kind === "tags" && n.tagId === q.id) || (q.kind === "vps" && n.vpsId === q.id))) throw new Error("该资源正被本机代理使用，请先停止本机核心再删除");
        }
        value = s.remove(q.kind, q.id, q.confirmAffected);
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
          if (q.localProxyPort !== previous.localProxyPort) throw new Error("请先停止本机核心，再修改监听端口");
          if (q.localCore !== previous.localCore) throw new Error("请先停止本机代理，再更改内核");
        }
        value = s.saveSettings(q);
        value = { ...q, cloudflareKey: q.cloudflareKey ? "********" : "" };
        break;
      }
      case "zones":
        return new Cloudflare(s.settings()).zones();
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
      case "sshTest": {
        const v = vpsSchema.parse(input);
        return this.ssh.test(v);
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
        const cancelled = this.tasks.cancel(q.id);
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
        const createRun = () => (step: Step) => this.orchestrator.sync(v, step);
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
        break;
      }
      case "updateSubscription": {
        const tag = s.get<Tag>("tags", id.parse(input));
        if (tag.kind !== "subscription") throw new Error("请选择外部订阅");
        const url = z.url().parse(tag.url);
        if (!/^https?:/.test(url)) throw new Error("订阅地址仅支持 HTTP/HTTPS");
        return this.tasks.submit("更新外部订阅", null, (step) =>
          step("下载并原子更新订阅", async (_report, signal) => {
            const r = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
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
            const imported = s.importNodes(
              tag.id,
              parseSubscription(
                Buffer.concat(chunks).toString(),
                tag.id,
                randomUUID,
              ),
              true,
            );
            this.notify();
            return { imported };
          }),
        );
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
        value = s.importPreferredIPNodes(nodes);
        break;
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
            ? exportMihomo(nodes, chains, preferredNames)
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
                    const result = await this.testGate.run(async () => {
                      if (signal.aborted) return null;
                      item.state = "running";
                      this.notify();
                      return this.benchmark.test(subject, nodes, source, s.settings(), q.speed);
                    });
                    if (!result || signal.aborted) return;
                    s.result(result);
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
        const r = await fetch("https://www.cloudflare.com/ips-v4", {
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) throw new Error("候选 IP 获取失败");
        const ranges = (await r.text()).trim().split(/\s+/);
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
      case "applyIP": {
        const q = z.object({ nodeId: id, scanId: id, address: hostSchema }).parse(input);
        const { scan, candidates } = this.cloudflareIPOptimizer.candidatesFor(q.scanId, [q.address]);
        const node = s.get<ProxyNode>("nodes", q.nodeId);
        const [candidate] = verifiedCandidatesForNode(scan, candidates, node);
        if (!candidate) throw new Error("该 IP 未通过当前节点配置的验证，请重新扫描");
        value = s.applyPreferredIP(q.nodeId, candidate.address);
        break;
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
          filters: [{ name: "节点或订阅", extensions: ["txt", "yaml", "yml", "conf"] }],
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
    const front = this.store.get<ProxyNode>("nodes", profile.frontId);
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
  private proxyTarget(active: ActiveProxy) {
    if (active.kind === "vpnGate") {
      const profile = this.store.local<VpnGateProfile>("vpnGate");
      if (!profile) throw new Error("请先选一个前置节点生成日韩家宽");
      const exit = vpnGateExitSchema.parse(active.id);
      if (exit !== "auto" && !profile.candidates.some((node) => node.country === exit)) throw new Error("该国家暂无可用节点");
      if (exit !== "auto" && profile.manual?.[exit] && !vpnGateSummary(profile)[exit].some((node) => node.id === profile.manual?.[exit]))
        throw new Error("手动指定的节点已离开节点池，请重新选择或切回自动切换");
      return { nodes: [this.store.get<ProxyNode>("nodes", profile.frontId)], chain: undefined, vpnGate: { profile, exit } };
    }
    const all = this.store.all<ProxyNode>("nodes");
    const chain = active.kind === "chain" ? this.store.get<Chain>("chains", active.id) : undefined;
    const nodes = chain ? all : [this.store.get<ProxyNode>("nodes", active.id)];
    return { nodes, chain, vpnGate: undefined };
  }
  async renewDue() {
    for (const v of this.store.all<VPS>("vps"))
      if (v.zoneId) {
        try {
          const state = await this.ssh.state(v);
          if (
            state.certificate &&
            Date.parse(state.certificate.notAfter) < Date.now() + 30 * 86400000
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

