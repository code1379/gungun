import { createHash } from "node:crypto";
import {
  domainSchema,
  type Chain,
  type ProxyNode,
  type RemoteState,
  type Task,
  type VPS,
} from "@gungun/domain";
import {
  Cloudflare,
  managedRule,
  originRef,
  withCloudflareMutation,
  type DNSRecord,
  type OriginRule,
  type TunnelIngress,
} from "./cloudflare";
import type { SSH } from "./ssh";
import type { Store } from "./store";
import { StepFallbackError, type Step } from "./tasks";

export interface ExpectedDNSRecord {
  hostname: string;
  type: "A" | "AAAA" | "CNAME";
  content: string;
  proxied: boolean;
}

export interface VpsResourceManifest {
  version: 1;
  vpsId: string;
  zoneId: string;
  zoneName: string;
  accountId: string;
  tunnelId: string;
  dns: ExpectedDNSRecord[];
  originHosts: string[];
  tunnelHosts: string[];
  certificateDomains: string[];
  updatedAt: string;
}

export interface RetirementResource {
  id: string;
  hostname: string;
  detail: string;
  action: "delete" | "keep";
  reason: string;
  revision: string;
}

export interface TunnelRetirementPlan {
  id: string;
  name: string;
  action: "delete" | "remove-routes" | "keep" | "missing" | "none";
  sharedWith: string[];
  removeRoutes: string[];
  keepRoutes: string[];
  ownedHosts: string[];
  externalDNSHosts: string[];
  externalRouteReferences: string[];
  reason: string;
  revision?: string;
}

export interface VpsRemovalPreview {
  vps: { id: string; name: string; address: string; zoneName: string };
  local: {
    nodes: number;
    chains: string[];
    jumpDependents: string[];
    activeTasks: string[];
    blockers: string[];
  };
  cloudflare: {
    configured: boolean;
    verified: boolean;
    zoneName: string;
    dns: RetirementResource[];
    unverifiedDNS: RetirementResource[];
    origins: RetirementResource[];
    unverifiedOrigins: RetirementResource[];
    tunnel: TunnelRetirementPlan;
    edgeCertificate: string;
    warnings: string[];
  };
  remote: {
    sshReachable: boolean;
    fqInstalled: boolean;
    stateAvailable: boolean;
    identityMatches: boolean;
    canUninstall: boolean;
    serviceCount: number;
    websiteCount: number;
    hasCamouflage: boolean;
    certificateDomains: string[];
    error: string;
  };
}

export interface VpsRetirementSummary {
  dnsDeleted: number;
  originRulesDeleted: number;
  tunnelDeleted: boolean;
  tunnelRoutesRemoved: number;
  remoteUninstalled: boolean;
  preservedDNS: number;
  preservedOriginRules: number;
  warnings: string[];
}

type RemoteInspection = {
  sshReachable: boolean;
  fqInstalled: boolean;
  stateAvailable: boolean;
  identityMatches: boolean;
  state?: RemoteState;
  error: string;
};

type PeerInspection = {
  domains: Set<string>;
  tunnelHosts: Set<string>;
  unknown: string[];
};

type TunnelPlanInput = {
  namespace: string;
  tunnelId: string;
  tunnelName: string;
  sharedWith: string[];
  unknownPeers: string[];
  unknownHosts: string[];
  externalDNSHosts: string[];
  externalRouteReferences: string[];
  ingress: TunnelIngress[];
  ownedHosts: string[];
  peerHosts: string[];
};

const keyForVps = (id: string) => `vpsResources:${id}`;
const normalizeDomain = (value: string) => {
  const result = domainSchema.safeParse(value.trim().toLowerCase());
  return result.success ? result.data : "";
};
const uniqueDomains = (values: string[]) =>
  [...new Set(values.map(normalizeDomain).filter(Boolean))];
const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function expectedDNSFromState(vps: VPS, state: RemoteState): ExpectedDNSRecord[] {
  const records: ExpectedDNSRecord[] = [];
  const addressType = vps.publicAddress.includes(":") ? "AAAA" : "A";
  const add = (
    hostname: string,
    type: ExpectedDNSRecord["type"],
    content: string,
    proxied: boolean,
  ) => {
    const normalized = normalizeDomain(hostname);
    if (normalized && content) records.push({ hostname: normalized, type, content, proxied });
  };
  for (const service of state.services) {
    if (service.access === "direct" && !service.domain) continue;
    if (service.access === "argo") {
      if (vps.tunnelId)
        add(service.domain, "CNAME", `${vps.tunnelId}.cfargotunnel.com`, true);
    } else {
      add(service.domain, addressType, vps.publicAddress, service.access === "cdn");
    }
  }
  for (const website of state.websites) {
    if (website.access === "direct" && !website.domain) continue;
    if (website.access === "argo") {
      if (vps.tunnelId)
        add(website.domain, "CNAME", `${vps.tunnelId}.cfargotunnel.com`, true);
    } else {
      add(website.domain, addressType, vps.publicAddress, website.access === "cdn");
    }
  }
  if (state.camouflage && vps.tunnelId)
    add(state.camouflage.domain, "CNAME", `${vps.tunnelId}.cfargotunnel.com`, true);
  return records;
}

function originHostsFromState(state: RemoteState) {
  return uniqueDomains([
    ...state.services
      .filter((service) => service.access === "cdn" && service.edgePort !== service.publicPort)
      .map((service) => service.domain),
    ...state.websites
      .filter((website) => website.access === "cdn" && website.edgePort !== website.publicPort)
      .map((website) => website.domain),
  ]);
}

function tunnelHostsFromState(state: RemoteState) {
  return uniqueDomains([
    ...state.services.filter((service) => service.access === "argo").map((service) => service.domain),
    ...state.websites.filter((website) => website.access === "argo").map((website) => website.domain),
    ...(state.camouflage ? [state.camouflage.domain] : []),
  ]);
}

export function createVpsResourceManifest(
  vps: VPS,
  state: RemoteState,
  previous?: VpsResourceManifest,
): VpsResourceManifest {
  const currentDNS = expectedDNSFromState(vps, state);
  const dnsByKey = new Map<string, ExpectedDNSRecord>();
  for (const record of previous?.dns || [])
    dnsByKey.set(`${record.hostname}|${record.type}`, record);
  for (const record of currentDNS)
    dnsByKey.set(`${record.hostname}|${record.type}`, record);
  return {
    version: 1,
    vpsId: vps.id,
    zoneId: vps.zoneId || previous?.zoneId || "",
    zoneName: vps.zoneName || previous?.zoneName || state.zoneName || "",
    accountId: vps.accountId || previous?.accountId || "",
    tunnelId: vps.tunnelId || previous?.tunnelId || "",
    dns: [...dnsByKey.values()],
    originHosts: uniqueDomains([
      ...(previous?.originHosts || []),
      ...originHostsFromState(state),
    ]),
    tunnelHosts: uniqueDomains([
      ...(previous?.tunnelHosts || []),
      ...tunnelHostsFromState(state),
    ]),
    certificateDomains: uniqueDomains([
      ...(previous?.certificateDomains || []),
      ...(state.certificate?.domains || []),
      ...(state.certificate?.domain ? [state.certificate.domain, `*.${state.certificate.domain}`] : []),
    ]),
    updatedAt: new Date().toISOString(),
  };
}

const GENERATED_PROTOCOL_PREFIXES = ["hy2", "tuic", "anytls", "snell", "vless-ws", "reality"] as const;
const GENERATED_ACCESS_MODES = ["direct", "cdn", "argo"] as const;
function generatedDomains(vps: VPS) {
  if (!vps.zoneName) return [];
  const root = `${vps.namespace}.${vps.zoneName}`;
  return uniqueDomains([
    ...GENERATED_PROTOCOL_PREFIXES.flatMap((prefix) => GENERATED_ACCESS_MODES.map((mode) => `${prefix}-${mode}.${root}`)),
    `node.${root}`, `cdn.${root}`, `argo.${root}`, `web.${root}`,
    `web-${vps.namespace}.${vps.zoneName}`,
    ...GENERATED_ACCESS_MODES.map((mode) => `${mode}-${vps.namespace}.${vps.zoneName}`),
  ]);
}
export function isGeneratedForVps(vps: VPS, hostname: string) {
  if (!vps.zoneName) return false;
  const host = normalizeDomain(hostname), zone = normalizeDomain(vps.zoneName);
  if (!host || !zone) return false;
  const suffix = `.${vps.namespace}.${zone}`;
  if (host.endsWith(suffix)) {
    const label = host.slice(0, -suffix.length);
    if (["node", "cdn", "argo", "web"].includes(label)) return true;
    return GENERATED_PROTOCOL_PREFIXES.some((prefix) => GENERATED_ACCESS_MODES.some((mode) => label === `${prefix}-${mode}`));
  }
  return GENERATED_ACCESS_MODES.some((mode) => host === `${mode}-${vps.namespace}.${zone}`) ||
    host === `web-${vps.namespace}.${zone}`;
}
export function generatedDNS(vps: VPS, hostname: string): ExpectedDNSRecord | undefined {
  if (!vps.zoneName) return undefined;
  const host = normalizeDomain(hostname);
  if (!host || !isGeneratedForVps(vps, host)) return undefined;
  const zone = normalizeDomain(vps.zoneName);
  const tunnelTarget = vps.tunnelId ? `${vps.tunnelId}.cfargotunnel.com` : "";
  const ipType = vps.publicAddress.includes(":") ? "AAAA" : "A";
  const suffix = `.${vps.namespace}.${zone}`;
  const namespaceLabel = host.endsWith(suffix) ? host.slice(0, -suffix.length) : "";
  const fallbackLabel = host.slice(0, -(zone.length + 1));
  const label = namespaceLabel || fallbackLabel;
  const isArgo = label === "argo" || label === "web" || label === `argo-${vps.namespace}` ||
    label === `web-${vps.namespace}` || label.endsWith("-argo");
  const isCDN = label === "cdn" || label === `cdn-${vps.namespace}` || label.endsWith("-cdn");
  const isDirect = label === "node" || label === `direct-${vps.namespace}` || label.endsWith("-direct");
  if (isArgo) {
    if (!tunnelTarget) return undefined;
    return { hostname: host, type: "CNAME", content: tunnelTarget, proxied: true };
  }
  if (isCDN || isDirect) return { hostname: host, type: ipType, content: vps.publicAddress, proxied: isCDN };
  return undefined;
}
export function isPotentialVpsDNSRecord(
  record: DNSRecord,
  vps: VPS,
  knownTargetHosts: Set<string>,
) {
  const hostname = normalizeDomain(record.name);
  if (!hostname || knownTargetHosts.has(hostname)) return false;
  const content = normalizeDomain(record.content);
  const tunnelTarget = vps.tunnelId
    ? normalizeDomain(`${vps.tunnelId}.cfargotunnel.com`)
    : "";
  const pointsAtVpsIP =
    (record.type === "A" || record.type === "AAAA") &&
    record.content === vps.publicAddress;
  const pointsAtTunnel =
    record.type === "CNAME" && !!tunnelTarget && content === tunnelTarget;
  const aliasesKnownHost =
    record.type === "CNAME" && knownTargetHosts.has(content);
  return pointsAtVpsIP || pointsAtTunnel || aliasesKnownHost;
}

function nodeDomainReferences(nodes: ProxyNode[]) {
  // SNI 经常是第三方伪装域名，不能当作 VPS 自己拥有的 DNS。
  return uniqueDomains(nodes.flatMap((node) => [node.address, node.host]));
}

function nodeExpectedDNS(vps: VPS, nodes: ProxyNode[]): ExpectedDNSRecord[] {
  const records: ExpectedDNSRecord[] = [];
  const type = vps.publicAddress.includes(":") ? "AAAA" : "A";
  for (const node of nodes) {
    const names = uniqueDomains([node.address, node.host]);
    for (const hostname of names) {
      if (node.access === "argo" && vps.tunnelId)
        records.push({ hostname, type: "CNAME", content: `${vps.tunnelId}.cfargotunnel.com`, proxied: true });
      else if (node.access === "cdn")
        records.push({ hostname, type, content: vps.publicAddress, proxied: true });
      else if (node.access === "direct")
        records.push({ hostname, type, content: vps.publicAddress, proxied: false });
    }
  }
  return records;
}

function stateDomains(state?: RemoteState) {
  if (!state) return [];
  return uniqueDomains([
    ...state.services.map((service) => service.domain),
    ...state.websites.map((website) => website.domain),
    ...(state.camouflage ? [state.camouflage.domain] : []),
  ]);
}

function stateManifest(vps: VPS, state?: RemoteState, previous?: VpsResourceManifest) {
  return state ? createVpsResourceManifest(vps, state, previous) : previous;
}

function managedTunnelName(name: string, namespace: string) {
  return new RegExp(`^gungun-.+-${namespace}-tunnel$`).test(name);
}

function loopbackIngress(entry: TunnelIngress) {
  return !!entry.hostname &&
    !entry.path &&
    /^https?:\/\/127\.0\.0\.1:\d{1,5}$/.test(entry.service);
}

export function planTunnelRetirement(input: TunnelPlanInput): TunnelRetirementPlan {
  const owned = new Set(uniqueDomains(input.ownedHosts));
  const peers = new Set(uniqueDomains(input.peerHosts));
  const unknown = new Set(uniqueDomains(input.unknownHosts));
  const externalDNS = new Set(uniqueDomains(input.externalDNSHosts));
  const externalRouteReferences = new Set(uniqueDomains(input.externalRouteReferences));
  const counts = new Map<string, number>();
  for (const entry of input.ingress) if (entry.hostname) counts.set(entry.hostname, (counts.get(entry.hostname) || 0) + 1);
  const removeRoutes: string[] = [], keepRoutes: string[] = [];
  for (const hostname of owned) {
    const matches = input.ingress.filter((entry) => entry.hostname === hostname);
    if (!matches.length) continue;
    if (input.unknownPeers.length > 0 || unknown.has(hostname) || peers.has(hostname) || externalDNS.size > 0 || externalRouteReferences.has(hostname) ||
      matches.length !== 1 || counts.get(hostname) !== 1 || !loopbackIngress(matches[0])) keepRoutes.push(hostname);
    else removeRoutes.push(hostname);
  }
  const unknownRoutes = input.ingress.filter((entry) => !!entry.hostname && !entry.path && !owned.has(entry.hostname));
  const shared = input.sharedWith.length > 0;
  const canDeleteTunnel = input.unknownPeers.length === 0 && unknown.size === 0 && !shared && keepRoutes.length === 0 && externalDNS.size === 0 &&
    externalRouteReferences.size === 0 && managedTunnelName(input.tunnelName, input.namespace) &&
    unknownRoutes.length === 0 && input.ingress.every((entry) => !entry.hostname || owned.has(entry.hostname)) &&
    input.ingress.filter((entry) => !!entry.hostname).every(loopbackIngress);
  if (canDeleteTunnel) return {
    id: input.tunnelId, name: input.tunnelName, action: "delete", sharedWith: [],
    removeRoutes: [], keepRoutes: [], ownedHosts: [...owned], externalDNSHosts: [], externalRouteReferences: [],
    reason: "Tunnel 仅由当前 VPS 引用，名称符合 Gungun 创建规则，所有路由均属于当前 VPS，且没有其他 DNS 记录引用",
  };
  const action = removeRoutes.length ? "remove-routes" : "keep";
  let reason = "Tunnel 路由存在重复、路径路由或非本机回源地址，安全起见保留";
  if (unknown.size) reason = `其他 VPS（${input.unknownPeers.join("、")}）无法核验；只保留可能被其引用的自定义域名路由`;
  else if (shared) reason = `Tunnel 仍被其他 VPS 共用（${input.sharedWith.join("、")}），只清理确认独属于当前 VPS 的路由`;
  else if (externalDNS.size) reason = `仍有其他 DNS 记录引用此 Tunnel（${[...externalDNS].join("、")}），保留 Tunnel，仅清理已确认独属于当前 VPS 的路由`;
  else if (externalRouteReferences.size) reason = `其他 DNS 别名仍指向这些路由（${[...externalRouteReferences].join("、")}），保留对应路由`;
  else if (unknownRoutes.length) reason = "Tunnel 含有无法确认归属的其他路由，保留 Tunnel，仅清理已确认属于当前 VPS 的路由";
  else if (!managedTunnelName(input.tunnelName, input.namespace)) reason = "Tunnel 名称无法确认由当前 VPS 的 Gungun 部署创建，保留 Tunnel";
  else if (keepRoutes.length) reason = "部分自定义路由可能被其他主机使用，保留这些路由";
  return { id: input.tunnelId, name: input.tunnelName, action, sharedWith: input.sharedWith,
    removeRoutes, keepRoutes, ownedHosts: [...owned], externalDNSHosts: [...externalDNS], externalRouteReferences: [...externalRouteReferences],
    reason, revision: digest(input.ingress) };
}

export function canDeleteManagedDNS(
  record: DNSRecord,
  expected: ExpectedDNSRecord | undefined,
  shared: boolean,
  unknownPeers: string[],
) {
  if (shared) return { action: "keep" as const, reason: "域名仍被其他 VPS 引用" };
  if (unknownPeers.length)
    return { action: "keep" as const, reason: `无法核验其他 VPS（${unknownPeers.join("、")}）是否引用此域名` };
  if (record.comment !== "Gungun managed")
    return { action: "keep" as const, reason: "不是 Gungun 明确标记的 DNS 记录" };
  if (!expected)
    return { action: "keep" as const, reason: "缺少该 DNS 记录的预期目标，无法确认归属" };
  if (
    record.name.toLowerCase() !== expected.hostname ||
    record.type !== expected.type ||
    record.content !== expected.content ||
    record.proxied !== expected.proxied
  )
    return { action: "keep" as const, reason: "DNS 记录当前值与 Gungun 部署时记录不一致，可能已被修改" };
  return { action: "delete" as const, reason: "Gungun 管理且目标值与当前 VPS 部署记录一致" };
}

export function canDeleteManagedOrigin(
  rule: OriginRule,
  hostname: string,
  shared: boolean,
  unknownPeers: string[],
) {
  if (shared) return { action: "keep" as const, reason: "域名仍被其他 VPS 引用" };
  if (unknownPeers.length)
    return { action: "keep" as const, reason: `无法核验其他 VPS（${unknownPeers.join("、")}）是否引用此域名` };
  if (
    !managedRule(rule) ||
    rule.action !== "route" ||
    rule.ref !== originRef(hostname) ||
    rule.expression !== `(http.host eq "${hostname}")`
  )
    return { action: "keep" as const, reason: "不是当前 VPS 明确管理的 Origin Rule" };
  return { action: "delete" as const, reason: "Gungun 管理且仅被当前 VPS 引用" };
}

export class VpsRetirement {
  constructor(
    private store: Store,
    private ssh: SSH,
    private notify: () => void,
    private runtimeUsesVps: (vpsId: string) => boolean = () => false,
    private client = () => new Cloudflare(store.settings()),
  ) {}

  private async inspectRemote(vps: VPS): Promise<RemoteInspection> {
    const result: RemoteInspection = {
      sshReachable: false,
      fqInstalled: false,
      stateAvailable: false,
      identityMatches: false,
      error: "",
    };
    try {
      const output = await this.ssh.run(
        vps,
        "if [ -x /usr/local/bin/fq ]; then printf FQ_PRESENT; else printf FQ_MISSING; fi",
        "",
        20000,
      );
      result.sshReachable = true;
      result.fqInstalled = output.includes("FQ_PRESENT");
      if (!result.fqInstalled) {
        result.error = "SSH 可连接，但没有找到 Gungun fq 管理器";
        return result;
      }
      const state = await this.ssh.state(vps);
      if (state.hostId !== vps.id || state.namespace !== vps.namespace) {
        result.error = state.hostId
          ? "远程 fq 主机 ID 或域名空间与本地 VPS 不一致，已禁止远程卸载"
          : "远程 fq 配置缺少主机 ID，无法安全确认归属";
        return result;
      }
      result.state = state;
      result.stateAvailable = true;
      result.identityMatches = true;
    } catch (error) {
      result.error = String(error);
    }
    return result;
  }

  private async inspectPeers(peers: VPS[]): Promise<PeerInspection> {
    const domains = new Set<string>();
    const tunnelHosts = new Set<string>();
    const unknown: string[] = [];
    const allNodes = this.store.all<ProxyNode>("nodes");
    for (const peer of peers) {
      const manifest = this.store.local<VpsResourceManifest>(keyForVps(peer.id));
      const peerNodes = allNodes.filter((node) => node.vpsId === peer.id);
      for (const domain of [
        ...(manifest?.dns.map((record) => record.hostname) || []),
        ...(manifest?.originHosts || []),
        ...(manifest?.tunnelHosts || []),
        ...nodeDomainReferences(peerNodes),
      ]) {
        const normalized = normalizeDomain(domain);
        if (normalized) domains.add(normalized);
      }
      for (const hostname of manifest?.tunnelHosts || [])
        tunnelHosts.add(hostname);
      for (const node of peerNodes.filter((item) => item.access === "argo")) {
        for (const hostname of uniqueDomains([node.address, node.host]))
          tunnelHosts.add(hostname);
      }

      try {
        const state = await this.ssh.state(peer);
        if (state.hostId !== peer.id || state.namespace !== peer.namespace) {
          unknown.push(peer.name);
          continue;
        }
        for (const domain of stateDomains(state)) domains.add(domain);
        for (const hostname of tunnelHostsFromState(state)) tunnelHosts.add(hostname);
      } catch {
        if (!manifest) unknown.push(peer.name);
      }
    }
    return { domains, tunnelHosts, unknown: [...new Set(unknown)] };
  }

  async preview(vpsId: string): Promise<VpsRemovalPreview> {
    const vps = this.store.get<VPS>("vps", vpsId);
    const allVps = this.store.all<VPS>("vps");
    const allNodes = this.store.all<ProxyNode>("nodes");
    const ownNodes = allNodes.filter((node) => node.vpsId === vps.id);
    const chains = this.store
      .all<Chain>("chains")
      .filter((chain) => chain.nodeIds.some((nodeId) => ownNodes.some((node) => node.id === nodeId)));
    const jumpDependents = allVps.filter((host) => host.jumpId === vps.id).map((host) => host.name);
    const activeTasks = this.store
      .all<Task>("tasks")
      .filter((task) => task.vpsId === vps.id && task.type !== "退役 VPS" && ["queued", "running", "cancelling"].includes(task.state))
      .map((task) => `${task.type}（${task.state}）`);
    const blockers = [
      ...(jumpDependents.length ? [`仍被以下 VPS 用作跳板机：${jumpDependents.join("、")}`] : []),
      ...(activeTasks.length ? [`仍有任务正在执行：${activeTasks.join("、")}`] : []),
      ...(this.runtimeUsesVps(vps.id) ? ["该 VPS 的节点正被本机代理核心使用，请先停止本机代理"] : []),
    ];

    const remote = await this.inspectRemote(vps);
    const savedManifest = this.store.local<VpsResourceManifest>(keyForVps(vps.id));
    const manifest = stateManifest(vps, remote.state, savedManifest);
    if (remote.state && manifest)
      this.store.saveLocal(keyForVps(vps.id), manifest);

    const targetDomains = new Set<string>([
      ...(manifest?.dns.map((record) => record.hostname) || []),
      ...(manifest?.originHosts || []),
      ...(manifest?.tunnelHosts || []),
      ...stateDomains(remote.state),
      ...nodeDomainReferences(ownNodes),
      ...generatedDomains(vps),
    ]);
    const expected = new Map<string, ExpectedDNSRecord[]>();
    const addExpected = (record: ExpectedDNSRecord) => {
      const list = expected.get(record.hostname) || [];
      if (!list.some((item) => JSON.stringify(item) === JSON.stringify(record)))
        list.push(record);
      expected.set(record.hostname, list);
    };
    for (const record of manifest?.dns || []) addExpected(record);
    if (remote.state)
      for (const record of expectedDNSFromState(vps, remote.state)) addExpected(record);
    for (const record of nodeExpectedDNS(vps, ownNodes)) addExpected(record);
    for (const hostname of generatedDomains(vps)) {
      const record = generatedDNS(vps, hostname);
      if (record) addExpected(record);
    }

    const cloudflare: VpsRemovalPreview["cloudflare"] = {
      configured: !!this.store.settings().cloudflareKey && !!vps.zoneId,
      verified: false,
      zoneName: vps.zoneName,
      dns: [],
      unverifiedDNS: [],
      origins: [],
      unverifiedOrigins: [],
      tunnel: {
        id: vps.tunnelId,
        name: "",
        action: vps.tunnelId ? "keep" : "none",
        sharedWith: [],
        removeRoutes: [],
        keepRoutes: [],
        ownedHosts: [],
        externalDNSHosts: [],
        externalRouteReferences: [],
        reason: vps.tunnelId ? "尚未完成资源核验" : "此 VPS 没有记录 Tunnel",
      },
      edgeCertificate: "保留：Edge 证书属于 Cloudflare Zone，可能被其他 VPS 共用",
      warnings: [],
    };

    if (!cloudflare.configured) {
      cloudflare.warnings.push("未配置 Cloudflare API 凭据或此 VPS 未绑定 Zone，Cloudflare 资源将保留");
    } else {
      try {
        const cf = this.client();
        const zones = await cf.zones();
        const zone = zones.find((item) => item.id === vps.zoneId);
        if (!zone) throw new Error("当前 Cloudflare 账号无法访问此 VPS 绑定的 Zone");
        const accountId = vps.accountId || zone.account.id;
        const peers = allVps.filter(
          (host) =>
            host.id !== vps.id &&
            ((host.zoneId === vps.zoneId && (!host.accountId || host.accountId === accountId)) ||
              (!!vps.tunnelId && host.tunnelId === vps.tunnelId && (!host.accountId || host.accountId === accountId))),
        );
        const peerRefs = await this.inspectPeers(peers);
        const [records, rules] = await Promise.all([
          cf.dnsRecords(vps.zoneId),
          cf.originRules(vps.zoneId),
        ]);
        const targetHosts = new Set(targetDomains);
        const recordsByName = new Map<string, DNSRecord[]>();
        for (const record of records) {
          const name = normalizeDomain(record.name);
          if (!name || !targetHosts.has(name)) continue;
          const list = recordsByName.get(name) || [];
          list.push(record);
          recordsByName.set(name, list);
        }
        for (const [hostname, matching] of recordsByName) {
          for (const record of matching) {
            const choices = expected.get(hostname) || [];
            const expectedRecord = choices.find((candidate) =>
              candidate.hostname === record.name.toLowerCase() &&
              candidate.type === record.type &&
              candidate.content === record.content &&
              candidate.proxied === record.proxied,
            );
            const decision = canDeleteManagedDNS(
              record,
              expectedRecord,
              peerRefs.domains.has(hostname),
              isGeneratedForVps(vps, hostname) ? [] : peerRefs.unknown,
            );
            const duplicate = matching.length > 1;
            cloudflare.dns.push({
              id: record.id,
              hostname,
              detail: `${record.type} → ${record.content}${record.proxied ? "（橙云）" : "（灰云）"}`,
              action: duplicate ? "keep" : decision.action,
              reason: duplicate ? "同名 DNS 存在多条记录，无法确认是否属于同一服务" : decision.reason,
              revision: digest(record),
            });
          }
        }

        const tunnelTarget = vps.tunnelId ? normalizeDomain(`${vps.tunnelId}.cfargotunnel.com`) : "";
        const knownTargetHosts = new Set(targetHosts);
        for (const record of records) {
          const hostname = normalizeDomain(record.name);
          if (!isPotentialVpsDNSRecord(record, vps, knownTargetHosts)) continue;
          cloudflare.unverifiedDNS.push({
            id: record.id, hostname,
            detail: `${record.type} → ${record.content}${record.proxied ? "（橙云）" : "（灰云）"}`,
            action: "keep",
            reason: record.comment === "Gungun managed"
              ? "记录目标指向此 VPS 的公网地址、Tunnel 或已知入口，但缺少本机节点/部署清单证明其归属；可能是共享 IP 或其他服务，安全起见保留"
              : "这是手动或外部 DNS 记录，目标指向此 VPS 的公网地址、Tunnel 或已知入口；没有部署清单证明归属，安全起见保留",
            revision: digest(record),
          });
        }

        const generatedCDNHosts = generatedDomains(vps).filter((hostname) => {
          const record = generatedDNS(vps, hostname);
          return !!record && record.type !== "CNAME" && record.proxied;
        });
        const originHosts = uniqueDomains([
          ...(manifest?.originHosts || []),
          ...(remote.state ? originHostsFromState(remote.state) : []),
          ...ownNodes.filter((node) => node.access === "cdn").flatMap((node) => [node.address, node.host]),
          ...generatedCDNHosts,
        ]);
        for (const hostname of originHosts) {
          const matches = rules.rules.filter((rule) => rule.ref === originRef(hostname));
          for (const rule of matches) {
            const decision = canDeleteManagedOrigin(
              rule,
              hostname,
              peerRefs.domains.has(hostname),
              isGeneratedForVps(vps, hostname) ? [] : peerRefs.unknown,
            );
            cloudflare.origins.push({
              id: rule.id || "",
              hostname,
              detail: rule.description || rule.expression,
              action: matches.length === 1 ? decision.action : "keep",
              reason: matches.length === 1 ? decision.reason : "同一域名存在多条 Origin Rule，无法确认归属",
              revision: digest(rule),
            });
          }
        }
        const knownOriginHosts = new Set(originHosts);
        for (const candidate of cloudflare.unverifiedDNS) {
          if (knownOriginHosts.has(candidate.hostname)) continue;
          for (const rule of rules.rules.filter((item) => item.ref === originRef(candidate.hostname))) {
            cloudflare.unverifiedOrigins.push({
              id: rule.id || "", hostname: candidate.hostname,
              detail: rule.description || rule.expression,
              action: "keep",
              reason: "虽然 DNS 指向当前 VPS 的公网地址或 Tunnel，但没有部署清单或节点记录证明 Origin Rule 属于此 VPS",
              revision: digest(rule),
            });
          }
        }

        if (vps.tunnelId) {
          const tunnels = await cf.pages<{
            id: string;
            name: string;
            status?: string;
          }>(`/accounts/${accountId}/cfd_tunnel?is_deleted=false`);
          const tunnel = tunnels.find((item) => item.id === vps.tunnelId);
          if (!tunnel) {
            cloudflare.tunnel = {
              ...cloudflare.tunnel,
              action: "missing",
              reason: "Cloudflare 中已不存在此 Tunnel",
            };
          } else {
            const sharedWith = peers
              .filter((peer) => peer.tunnelId === vps.tunnelId)
              .map((peer) => peer.name);
            const path = `/accounts/${accountId}/cfd_tunnel/${vps.tunnelId}/configurations`;
            const configuration = await cf.request<{
              config?: { ingress?: TunnelIngress[]; [key: string]: unknown };
            }>(path);
            const ingress = configuration.config?.ingress || [];
            const ownedTunnelHosts = uniqueDomains([
              ...(manifest?.tunnelHosts || []),
              ...(remote.state ? tunnelHostsFromState(remote.state) : []),
              ...ownNodes.filter((node) => node.access === "argo").flatMap((node) => [node.address, node.host]),
              ...generatedDomains(vps).filter((host) => generatedDNS(vps, host)?.type === "CNAME"),
            ]);
            const ownedTunnelSet = new Set(ownedTunnelHosts);
            const deletingDNSIds = new Set(cloudflare.dns.filter((item) => item.action === "delete").map((item) => item.id));
            const externalDNSHosts: string[] = [];
            const externalRouteReferences: string[] = [];
            for (const record of records) {
              if (record.type !== "CNAME" || deletingDNSIds.has(record.id)) continue;
              const recordName = normalizeDomain(record.name);
              const content = normalizeDomain(record.content);
              if (content === tunnelTarget && !ownedTunnelSet.has(recordName)) externalDNSHosts.push(recordName);
              if (content === tunnelTarget && ownedTunnelSet.has(recordName)) externalRouteReferences.push(recordName);
              if (ownedTunnelSet.has(content) && content !== recordName) externalRouteReferences.push(content);
            }
            const unknownHosts = peerRefs.unknown.length
              ? ownedTunnelHosts.filter((hostname) => !isGeneratedForVps(vps, hostname))
              : [];
            const plan = planTunnelRetirement({
              namespace: vps.namespace,
              tunnelId: vps.tunnelId,
              tunnelName: tunnel.name,
              sharedWith,
              unknownPeers: peerRefs.unknown,
              unknownHosts,
              externalDNSHosts,
              externalRouteReferences,
              ingress,
              ownedHosts: ownedTunnelHosts,
              peerHosts: [...peerRefs.tunnelHosts],
            });
            cloudflare.tunnel = { ...plan, revision: digest(configuration) };
          }
        }
        cloudflare.verified = true;
        if (peerRefs.unknown.length)
          cloudflare.warnings.push(
            `无法通过 SSH 或资源清单核验以下 VPS：${peerRefs.unknown.join("、")}。可能被它们引用的 DNS、Origin Rule 和 Tunnel 路由会保留`,
          );
        if (!remote.stateAvailable && !savedManifest)
          cloudflare.warnings.push("当前 VPS SSH 不可用，且没有历史资源清单。Gungun 自动生成的独立域名可按 namespace 重建；自定义网站域名或手动添加的 DNS 只能列为待核验资源并保留，无法远程卸载服务或源站证书");
      } catch (error) {
        cloudflare.warnings.push(`Cloudflare 资源核验失败，所有云端资源均不会删除：${String(error)}`);
        cloudflare.dns = [];
        cloudflare.unverifiedDNS = [];
        cloudflare.origins = [];
        cloudflare.unverifiedOrigins = [];
        cloudflare.tunnel.action = vps.tunnelId ? "keep" : "none";
        cloudflare.tunnel.reason = "资源核验失败，安全起见保留";
      }
    }

    return {
      vps: { id: vps.id, name: vps.name, address: `${vps.address}:${vps.sshPort}`, zoneName: vps.zoneName },
      local: {
        nodes: ownNodes.length,
        chains: chains.map((chain) => chain.name),
        jumpDependents,
        activeTasks,
        blockers,
      },
      cloudflare,
      remote: {
        sshReachable: remote.sshReachable,
        fqInstalled: remote.fqInstalled,
        stateAvailable: remote.stateAvailable,
        identityMatches: remote.identityMatches,
        canUninstall: remote.identityMatches && remote.fqInstalled,
        serviceCount: remote.state?.services.length || 0,
        websiteCount: remote.state?.websites.length || 0,
        hasCamouflage: !!remote.state?.camouflage,
        certificateDomains: remote.state?.certificate?.domains || [],
        error: remote.error,
      },
    };
  }

  async retire(
    vpsId: string,
    options: { removeCloudflare: boolean; uninstallRemote: boolean },
    taskStep: Step,
  ): Promise<VpsRetirementSummary> {
    return withCloudflareMutation(async () => {
      const preview = await taskStep("重新核验退役资源", async () => this.preview(vpsId));
      if (preview.local.blockers.length)
        throw new Error(`此 VPS 暂时不能删除：${preview.local.blockers.join("；")}`);
      if (options.removeCloudflare && !preview.cloudflare.verified)
        throw new Error("Cloudflare 资源未能完整核验。请刷新重试，或取消云端清理");
      if (options.uninstallRemote && !preview.remote.canUninstall)
        throw new Error("SSH / fq 主机身份核验未通过，不能安全卸载远程服务");

      const vps = this.store.get<VPS>("vps", vpsId);
      const summary: VpsRetirementSummary = {
        dnsDeleted: 0,
        originRulesDeleted: 0,
        tunnelDeleted: false,
        tunnelRoutesRemoved: 0,
        remoteUninstalled: false,
        preservedDNS: preview.cloudflare.dns.filter((item) => item.action === "keep").length,
        preservedOriginRules: preview.cloudflare.origins.filter((item) => item.action === "keep").length,
        warnings: [],
      };

      if (options.removeCloudflare) {
        const cf = this.client();
        for (const item of preview.cloudflare.dns.filter((entry) => entry.action === "delete")) {
          await taskStep(`删除 DNS：${item.hostname}`, async () => {
          const path = `/zones/${vps.zoneId}/dns_records/${item.id}`;
          const current = await cf.request<DNSRecord>(path);
          if (digest(current) !== item.revision || current.comment !== "Gungun managed")
            throw new Error(`DNS ${item.hostname} 已发生变化，停止删除；请重新检查资源`);
          await cf.request(path, "DELETE");
          summary.dnsDeleted++;
          });
        }

        for (const item of preview.cloudflare.origins.filter((entry) => entry.action === "delete")) {
          await taskStep(`删除 Origin Rule：${item.hostname}`, async () => {
          const rules = await cf.originRules(vps.zoneId);
          const rule = rules.rules.find((candidate) => candidate.id === item.id);
          if (!rule || digest(rule) !== item.revision || !managedRule(rule) || rule.ref !== originRef(item.hostname))
            throw new Error(`Origin Rule ${item.hostname} 已发生变化，停止删除；请重新检查资源`);
          if (rules.name === "Gungun origin ports" && rules.rules.length === 1) {
            await cf.request(`/zones/${vps.zoneId}/rulesets/${rules.id}`, "DELETE");
          } else {
            await cf.request(
              `/zones/${vps.zoneId}/rulesets/${rules.id}/rules/${item.id}`,
              "DELETE",
            );
          }
          summary.originRulesDeleted++;
          });
        }

        const tunnel = preview.cloudflare.tunnel;
        if (tunnel.action === "delete") {
          await taskStep(`删除 Cloudflare Tunnel：${tunnel.name}`, async () => {
          const accountId = vps.accountId || (await cf.zones()).find((zone) => zone.id === vps.zoneId)?.account.id;
          if (!accountId) throw new Error("无法确认 Cloudflare Account，停止删除 Tunnel");
          const currentTunnels = await cf.pages<{ id: string; name: string }>(
            `/accounts/${accountId}/cfd_tunnel?is_deleted=false`,
          );
          const currentTunnel = currentTunnels.find((item) => item.id === vps.tunnelId);
          const shared = this.store.all<VPS>("vps").some(
            (host) => host.id !== vps.id && host.accountId === accountId && host.tunnelId === vps.tunnelId,
          );
          const path = `/accounts/${accountId}/cfd_tunnel/${vps.tunnelId}/configurations`;
          const config = await cf.request(path);
          const currentDNS = await cf.dnsRecords(vps.zoneId);
          const tunnelTarget = normalizeDomain(`${vps.tunnelId}.cfargotunnel.com`);
          const ownedTunnelHosts = new Set(tunnel.ownedHosts);
          const remainingDNSReferences = currentDNS.filter((record) => {
            if (record.type !== "CNAME") return false;
            const content = normalizeDomain(record.content);
            return content === tunnelTarget || ownedTunnelHosts.has(content);
          });
          if (remainingDNSReferences.length)
            throw new Error(`仍有 DNS 记录引用此 Tunnel 或其入口（${remainingDNSReferences.map((record) => record.name).join("、")}），停止删除`);
          if (
            shared ||
            !currentTunnel ||
            currentTunnel.name !== tunnel.name ||
            !managedTunnelName(currentTunnel.name, vps.namespace) ||
            digest(config) !== tunnel.revision
          )
            throw new Error("Tunnel 归属、引用或路由配置已变化，停止删除；请重新检查资源");
          await cf.request(`/accounts/${accountId}/cfd_tunnel/${vps.tunnelId}`, "DELETE");
          this.store.removeLocal(`tunnelRoutes:${accountId}:${vps.tunnelId}`);
          summary.tunnelDeleted = true;
          });
        } else if (tunnel.action === "remove-routes") {
          await taskStep(`清理 Cloudflare Tunnel 路由：${tunnel.name || vps.tunnelId}`, async () => {
          const accountId = vps.accountId || (await cf.zones()).find((zone) => zone.id === vps.zoneId)?.account.id;
          if (!accountId) throw new Error("无法确认 Cloudflare Account，停止修改 Tunnel");
          const path = `/accounts/${accountId}/cfd_tunnel/${vps.tunnelId}/configurations`;
          const current = await cf.request<{
            config?: { ingress?: TunnelIngress[]; [key: string]: unknown };
          }>(path);
          if (digest(current) !== tunnel.revision)
            throw new Error("Tunnel 路由配置已发生变化，停止修改；请重新检查资源");
          const remove = new Set(tunnel.removeRoutes);
          const currentDNS = await cf.dnsRecords(vps.zoneId);
          const tunnelTarget = normalizeDomain(`${vps.tunnelId}.cfargotunnel.com`);
          const dnsReferences = currentDNS.filter((record) => {
            if (record.type !== "CNAME") return false;
            const name = normalizeDomain(record.name);
            const content = normalizeDomain(record.content);
            return (remove.has(name) && content === tunnelTarget) || remove.has(content);
          });
          if (dnsReferences.length)
            throw new Error(`待移除的 Tunnel 路由仍被 DNS 引用（${dnsReferences.map((record) => record.name).join("、")}），停止修改`);
          const ingress = current.config?.ingress || [];
          const next = ingress.filter(
            (entry) => !entry.hostname || entry.path || !remove.has(entry.hostname),
          );
          summary.tunnelRoutesRemoved = ingress.length - next.length;
          if (summary.tunnelRoutesRemoved > 0) {
            await cf.request(path, "PUT", { config: { ...current.config, ingress: next } });
            this.store.saveLocal(
              `tunnelRoutes:${accountId}:${vps.tunnelId}`,
              next.flatMap((entry) => entry.hostname ? [entry.hostname] : []),
            );
          }
        }
          });
        } else if (tunnel.action === "keep") {
          await taskStep("保留 Cloudflare Tunnel", async () => {
            throw new StepFallbackError(tunnel.reason);
          });
        }
      } else {
        summary.warnings.push("已选择保留 Cloudflare 资源");
        await taskStep("保留 Cloudflare 资源", async () => {
          throw new StepFallbackError("按用户选择保留 Cloudflare DNS、Origin Rules 和 Tunnel");
        });
      }

      if (options.uninstallRemote) {
        await taskStep("卸载远程 Gungun 服务并清理源站文件", async () => {
        const sudo = vps.username === "root" ? "" : "sudo -n ";
        const command = [
          "set -e",
          `${sudo}/usr/local/bin/fq uninstall --yes --purge`,
          `${sudo}rm -f /usr/local/bin/fq /usr/local/lib/gungun/sing-box /usr/local/lib/gungun/caddy /usr/local/lib/gungun/cloudflared`,
          `${sudo}rmdir /usr/local/lib/gungun 2>/dev/null || true`,
        ].join(" && ");
        await this.ssh.run(vps, command, "", 120000);
        summary.remoteUninstalled = true;
        });
      } else {
        const message = preview.remote.sshReachable
          ? "按用户选择保留远程 Gungun 服务、配置和源站证书"
          : "SSH 不可用，跳过远程卸载；远程服务、配置和源站证书无法清理";
        if (preview.remote.fqInstalled || !preview.remote.sshReachable) summary.warnings.push(message);
        await taskStep("跳过远程卸载", async () => {
          throw new StepFallbackError(message);
        });
      }

      await taskStep("清理本地 VPS、节点和 SSH 主机记录", async () => {
      const active = this.store.local<{ kind: "node" | "chain"; id: string }>("activeProxy");
      if (active) {
        const nodes = this.store.all<ProxyNode>("nodes");
        const activeNodes =
          active.kind === "node"
            ? nodes.filter((node) => node.id === active.id)
            : this.store.all<Chain>("chains").find((chain) => chain.id === active.id)?.nodeIds
                .map((nodeId) => nodes.find((node) => node.id === nodeId))
                .filter((node): node is ProxyNode => !!node) || [];
        if (activeNodes.some((node) => node.vpsId === vps.id))
          this.store.saveLocal("activeProxy", null);
      }

      this.store.remove("vps", vps.id, true);
      this.store.removeLocal(keyForVps(vps.id));
      if (
        !this.store.all<VPS>("vps").some(
          (host) => host.address === vps.address && host.sshPort === vps.sshPort,
        )
      )
        this.store.forgetHostKey(`${vps.address}:${vps.sshPort}`);
      });
      await taskStep("刷新本机 SSH config", async () => {
        try {
          await this.ssh.refreshConfigIfPresent();
        } catch (error) {
          const warning = `VPS 已删除，但独立 SSH config 更新失败：${String(error)}`;
          summary.warnings.push(warning);
          throw new StepFallbackError(warning);
        }
      });
      this.notify();
      return summary;
    });
  }
}
