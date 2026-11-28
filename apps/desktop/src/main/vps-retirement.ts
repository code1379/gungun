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
  type TunnelIngress,
} from "./cloudflare";
import type { SSH } from "./ssh";
import type { Store } from "./store";

export interface VpsResourceManifest {
  version: 1;
  zoneId: string;
  accountId: string;
  tunnelId: string;
  dnsHosts: string[];
  originHosts: string[];
  tunnelHosts: string[];
  certificateDomains: string[];
  updatedAt: string;
}

export function createVpsResourceManifest(
  vps: VPS,
  state: RemoteState,
): VpsResourceManifest {
  const dnsHosts = [
    ...state.services
      .filter((service) => service.access !== "direct" || !!service.domain)
      .map((service) => service.domain),
    ...state.websites
      .filter((website) => website.access !== "direct" || !!website.domain)
      .map((website) => website.domain),
    ...(state.camouflage ? [state.camouflage.domain] : []),
  ];
  const originHosts = [
    ...state.services
      .filter(
        (service) =>
          service.access === "cdn" &&
          service.edgePort !== service.publicPort &&
          !!service.domain,
      )
      .map((service) => service.domain),
    ...state.websites
      .filter(
        (website) =>
          website.access === "cdn" &&
          website.edgePort !== website.publicPort,
      )
      .map((website) => website.domain),
  ];
  const tunnelHosts = [
    ...state.services
      .filter((service) => service.access === "argo" && !!service.domain)
      .map((service) => service.domain),
    ...state.websites
      .filter((website) => website.access === "argo")
      .map((website) => website.domain),
    ...(state.camouflage ? [state.camouflage.domain] : []),
  ];
  return {
    version: 1,
    zoneId: vps.zoneId,
    accountId: vps.accountId,
    tunnelId: vps.tunnelId,
    dnsHosts: uniqueDomains(dnsHosts),
    originHosts: uniqueDomains(originHosts),
    tunnelHosts: uniqueDomains(tunnelHosts),
    certificateDomains: uniqueDomains(state.certificate?.domains || []),
    updatedAt: new Date().toISOString(),
  };
}

type ResourceItem = {
  id: string;
  name: string;
  detail: string;
  action: "delete" | "keep";
  reason: string;
  revision?: string;
};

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
    dns: ResourceItem[];
    origins: ResourceItem[];
    tunnel: {
      id: string;
      name: string;
      action: "delete" | "remove-routes" | "keep" | "missing" | "none";
      sharedWith: string[];
      removeRoutes: string[];
      keepRoutes: string[];
      reason: string;
      revision?: string;
    };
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

type ManifestLike = Partial<VpsResourceManifest> | null | undefined;
type RemoteInspector = {
  sshReachable: boolean;
  fqInstalled: boolean;
  stateAvailable: boolean;
  identityMatches: boolean;
  state?: RemoteState;
  error: string;
};

const uniqueDomains = (values: string[]) =>
  [...new Set(values.map(normalizeDomain).filter(Boolean))];

function normalizeDomain(value: string) {
  const parsed = domainSchema.safeParse(value.trim().toLowerCase());
  return parsed.success ? parsed.data : "";
}

function manifestDomains(manifest: ManifestLike) {
  if (!manifest) return [];
  return uniqueDomains([
    ...(manifest.dnsHosts || []),
    ...(manifest.originHosts || []),
    ...(manifest.tunnelHosts || []),
    ...(manifest.certificateDomains || []),
  ]);
}

function generatedDomains(vps: VPS) {
  if (!vps.zoneName) return [];
  const root = `${vps.namespace}.${vps.zoneName}`;
  const prefixes = ["hy2", "tuic", "anytls", "snell", "vless-ws", "reality"];
  const access = ["direct", "cdn", "argo"];
  return uniqueDomains([
    root,
    ...prefixes.flatMap((prefix) =>
      access.map((mode) => `${prefix}-${mode}.${root}`),
    ),
    `node.${root}`,
    `cdn.${root}`,
    `argo.${root}`,
    `web-${vps.namespace}.${vps.zoneName}`,
  ]);
}

function isGeneratedForVps(vps: VPS, hostname: string) {
  if (!vps.zoneName) return false;
  const root = `${vps.namespace}.${vps.zoneName}`.toLowerCase();
  const host = hostname.toLowerCase();
  return host === root || host.endsWith(`.${root}`) ||
    host === `web-${vps.namespace}.${vps.zoneName}`.toLowerCase();
}

function nodeDomains(nodes: ProxyNode[]) {
  return uniqueDomains(
    nodes.flatMap((node) => [node.address, node.sni, node.host]),
  );
}

function stateDomains(state?: RemoteState) {
  if (!state) return [];
  return uniqueDomains([
    ...state.services.map((service) => service.domain),
    ...state.websites.map((website) => website.domain),
    ...(state.camouflage ? [state.camouflage.domain] : []),
  ]);
}

function stateManifest(vps: VPS, state?: RemoteState) {
  return state ? createVpsResourceManifest(vps, state) : null;
}

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function managedTunnelName(name: string, namespace: string) {
  return name.startsWith("gungun-") && name.endsWith(`-${namespace}-tunnel`);
}

export class VpsRetirement {
  constructor(
    private store: Store,
    private ssh: SSH,
    private notify: () => void,
    private client = () => new Cloudflare(store.settings()),
  ) {}

  private async inspectRemote(vps: VPS): Promise<RemoteInspector> {
    const result: RemoteInspector = {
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
      if (!result.fqInstalled) return result;
      const state = await this.ssh.state(vps);
      if (state.hostId !== vps.id) {
        result.error = state.hostId
          ? "远程 fq 主机 ID 与本地 VPS 不一致，已禁止远程卸载"
          : "远程 fq 配置没有主机 ID，无法安全确认归属";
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

  async preview(vpsId: string): Promise<VpsRemovalPreview> {
    const vps = this.store.get<VPS>("vps", vpsId);
    const allVps = this.store.all<VPS>("vps");
    const nodes = this.store.all<ProxyNode>("nodes");
    const chains = this.store
      .all<Chain>("chains")
      .filter((chain) =>
        chain.nodeIds.some((nodeId) =>
          nodes.some((node) => node.vpsId === vps.id && node.id === nodeId),
        ),
      );
    const jumpDependents = allVps
      .filter((host) => host.jumpId === vps.id)
      .map((host) => host.name);
    const activeTasks = this.store
      .all<Task>("tasks")
      .filter(
        (task) =>
          task.vpsId === vps.id &&
          ["queued", "running", "cancelling"].includes(task.state),
      )
      .map((task) => `${task.type}（${task.state}）`);
    const blockers = [
      ...(jumpDependents.length
        ? [`仍被以下主机用作跳板机：${jumpDependents.join("、")}`]
        : []),
      ...(activeTasks.length
        ? [`仍有任务正在执行：${activeTasks.join("、")}`]
        : []),
    ];

    const currentRemote = await this.inspectRemote(vps);
    const storedManifest = this.store.local<VpsResourceManifest>(
      `vpsResources:${vps.id}`,
    );
    const currentManifest =
      stateManifest(vps, currentRemote.state) || storedManifest || null;
    const currentNodes = nodes.filter((node) => node.vpsId === vps.id);
    const currentHosts = uniqueDomains([
      ...generatedDomains(vps),
      ...manifestDomains(currentManifest),
      ...nodeDomains(currentNodes),
      ...stateDomains(currentRemote.state),
    ]);

    const peers = allVps.filter(
      (host) =>
        host.id !== vps.id &&
        ((vps.zoneId && host.zoneId === vps.zoneId) ||
          (vps.zoneName && host.zoneName === vps.zoneName)),
    );
    const peerOwners = new Map<string, Set<string>>();
    const peerUnknown: string[] = [];
    const addPeerHosts = (host: VPS, values: string[]) => {
      for (const domain of uniqueDomains(values)) {
        const owners = peerOwners.get(domain) || new Set<string>();
        owners.add(host.name);
        peerOwners.set(domain, owners);
      }
    };
    for (const peer of peers) {
      const peerNodes = nodes.filter((node) => node.vpsId === peer.id);
      const peerManifest = this.store.local<VpsResourceManifest>(
        `vpsResources:${peer.id}`,
      );
      let peerState: RemoteState | undefined;
      try {
        const candidate = await this.ssh.state(peer);
        if (candidate.hostId === peer.id) peerState = candidate;
        else peerUnknown.push(peer.name);
      } catch {
        peerUnknown.push(peer.name);
      }
      addPeerHosts(peer, [
        ...generatedDomains(peer),
        ...manifestDomains(peerManifest),
        ...nodeDomains(peerNodes),
        ...stateDomains(peerState),
      ]);
    }

    const sharedReason = (hostname: string) => {
      const owners = [...(peerOwners.get(hostname) || [])];
      if (owners.length) return `仍被其他 VPS 引用：${owners.join("、")}`;
      if (peerUnknown.length && !isGeneratedForVps(vps, hostname))
        return `无法核验其他 VPS（${peerUnknown.join("、")}）是否共用此自定义域名，安全起见保留`;
      return "";
    };

    const configured =
      !!this.store.settings().cloudflareKey && !!vps.zoneId;
    const cloudflare: VpsRemovalPreview["cloudflare"] = {
      configured,
      verified: false,
      zoneName: vps.zoneName,
      dns: [],
      origins: [],
      tunnel: {
        id: vps.tunnelId,
        name: "",
        action: vps.tunnelId ? "keep" : "none",
        sharedWith: [],
        removeRoutes: [],
        keepRoutes: [],
        reason: configured ? "尚未完成资源核验" : "未配置 Cloudflare 凭据或未绑定 Zone",
      },
      edgeCertificate: "保留：Edge 证书属于 Zone，可能被其他 VPS 共用",
      warnings: [],
    };

    if (!configured) {
      cloudflare.warnings.push("Cloudflare 未配置 API 凭据或当前 VPS 未绑定 Zone，云端资源不会自动删除");
    } else {
      try {
        const cf = this.client();
        const zone = (await cf.zones()).find((item) => item.id === vps.zoneId);
        if (!zone) throw new Error("当前 Cloudflare 账号无法访问此 VPS 绑定的 Zone");
        const accountId = vps.accountId || zone.account.id;
        const [records, rules] = await Promise.all([
          cf.dnsRecords(vps.zoneId),
          cf.originRules(vps.zoneId),
        ]);

        const dnsCandidates = new Set(currentHosts);
        for (const record of records) {
          const hostname = normalizeDomain(record.name);
          if (!hostname || !dnsCandidates.has(hostname)) continue;
          const shared = sharedReason(hostname);
          const managed = record.comment === "Gungun managed";
          cloudflare.dns.push({
            id: record.id,
            name: hostname,
            detail: `${record.type} → ${record.content}`,
            action: !shared && managed ? "delete" : "keep",
            reason: shared || (managed ? "Gungun 管理且仅属于当前 VPS" : "不是 Gungun 明确标记的记录，保留"),
            revision: hash(record),
          });
        }

        const originCandidates = new Set(
          uniqueDomains([
            ...(currentManifest?.originHosts || []),
            ...(currentRemote.state
              ? createVpsResourceManifest(vps, currentRemote.state).originHosts
              : []),
            ...currentNodes
              .filter((node) => node.access === "cdn")
              .flatMap((node) => [node.address, node.sni, node.host]),
          ]),
        );
        for (const rule of rules.rules) {
          const hostname = [...originCandidates].find(
            (candidate) => rule.ref === originRef(candidate),
          );
          if (!hostname) continue;
          const shared = sharedReason(hostname);
          const managed = managedRule(rule);
          cloudflare.origins.push({
            id: rule.id || "",
            name: hostname,
            detail: rule.description || rule.expression,
            action: !shared && managed ? "delete" : "keep",
            reason: shared || (managed ? "Gungun 管理且仅属于当前 VPS" : "不是 Gungun 管理的 Origin Rule，保留"),
            revision: hash(rule),
          });
        }

        if (vps.tunnelId && accountId) {
          const tunnels = await cf.pages<{
            id: string;
            name: string;
            status?: string;
            deleted_at?: string;
          }>(`/accounts/${accountId}/cfd_tunnel?is_deleted=false`);
          const tunnel = tunnels.find((item) => item.id === vps.tunnelId);
          if (!tunnel) {
            cloudflare.tunnel = {
              ...cloudflare.tunnel,
              action: "missing",
              reason: "Cloudflare 中已不存在此 Tunnel",
            };
          } else {
            cloudflare.tunnel.name = tunnel.name;
            const sharedWith = peers.filter(
              (peer) =>
                peer.tunnelId === vps.tunnelId &&
                (!peer.accountId || peer.accountId === accountId),
            );
            cloudflare.tunnel.sharedWith = sharedWith.map((peer) => peer.name);
            {
              const path = `/accounts/${accountId}/cfd_tunnel/${vps.tunnelId}/configurations`;
              const config = await cf.request<{
                config?: { ingress?: TunnelIngress[]; [key: string]: unknown };
              }>(path);
              const ingress = config.config?.ingress || [];
              const tunnelCandidates = new Set(
                uniqueDomains([
                  ...(currentManifest?.tunnelHosts || []),
                  ...(currentRemote.state
                    ? createVpsResourceManifest(vps, currentRemote.state).tunnelHosts
                    : []),
                  ...currentNodes
                    .filter((node) => node.access === "argo")
                    .flatMap((node) => [node.address, node.sni, node.host]),
                  ...generatedDomains(vps).filter(
                    (host) =>
                      host.startsWith("vless-ws-argo.") ||
                      host.startsWith("argo.") ||
                      host.startsWith("web-"),
                  ),
                ]),
              );
              const counts = new Map<string, number>();
              for (const entry of ingress) {
                if (entry.hostname)
                  counts.set(entry.hostname, (counts.get(entry.hostname) || 0) + 1);
              }
              for (const hostname of tunnelCandidates) {
                const matches = ingress.filter(
                  (entry) => entry.hostname === hostname,
                );
                if (!matches.length) continue;
                const shared = sharedReason(hostname);
                if (
                  !shared &&
                  matches.length === 1 &&
                  !matches[0].path &&
                  counts.get(hostname) === 1
                ) {
                  cloudflare.tunnel.removeRoutes.push(hostname);
                } else {
                  cloudflare.tunnel.keepRoutes.push(hostname);
                }
              }
              const unknownRoutes = ingress.filter(
                (entry) =>
                  !!entry.hostname &&
                  !entry.path &&
                  !tunnelCandidates.has(entry.hostname),
              );
              if (sharedWith.length || unknownRoutes.length) {
                cloudflare.tunnel.action = cloudflare.tunnel.removeRoutes.length
                  ? "remove-routes"
                  : "keep";
                cloudflare.tunnel.reason = sharedWith.length
                  ? `Tunnel 仍被 ${sharedWith.map((peer) => peer.name).join("、")} 共用，只移除已确认属于当前 VPS 的路由`
                  : `Tunnel 含有无法归属的自定义路由（${unknownRoutes.map((entry) => entry.hostname).join("、")}），只清理已确认属于当前 VPS 的路由`;
              } else if (managedTunnelName(tunnel.name, vps.namespace)) {
                cloudflare.tunnel.action = "delete";
                cloudflare.tunnel.reason = "Tunnel 独占且其中没有其他未识别路由";
              } else {
                cloudflare.tunnel.action = "keep";
                cloudflare.tunnel.reason = "Tunnel 名称无法确认由 Gungun 创建，保留";
              }
              cloudflare.tunnel.revision = hash(config);
            } else if (managedTunnelName(tunnel.name, vps.namespace)) {
              cloudflare.tunnel.action = "delete";
              cloudflare.tunnel.reason = "Tunnel 仅被当前 VPS 引用，且名称匹配 Gungun 创建规则";
            } else {
              cloudflare.tunnel.action = "keep";
              cloudflare.tunnel.reason = "Tunnel 名称无法确认由 Gungun 创建，保留";
            }
          }
        }

        cloudflare.verified = true;
      } catch (error) {
        cloudflare.warnings.push(`Cloudflare 资源核验失败，所有云端资源均不会自动删除：${String(error)}`);
        cloudflare.dns = [];
        cloudflare.origins = [];
        cloudflare.tunnel.action = vps.tunnelId ? "keep" : "none";
        cloudflare.tunnel.reason = "资源核验失败，安全起见保留";
      }
    }

    return {
      vps: {
        id: vps.id,
        name: vps.name,
        address: `${vps.address}:${vps.sshPort}`,
        zoneName: vps.zoneName,
      },
      local: {
        nodes: currentNodes.length,
        chains: chains.map((chain) => chain.name),
        jumpDependents,
        activeTasks,
        blockers,
      },
      cloudflare,
      remote: {
        sshReachable: currentRemote.sshReachable,
        fqInstalled: currentRemote.fqInstalled,
        stateAvailable: currentRemote.stateAvailable,
        identityMatches: currentRemote.identityMatches,
        canUninstall: currentRemote.identityMatches && currentRemote.fqInstalled,
        serviceCount: currentRemote.state?.services.length || 0,
        websiteCount: currentRemote.state?.websites.length || 0,
        hasCamouflage: !!currentRemote.state?.camouflage,
        certificateDomains: currentRemote.state?.certificate?.domains || [],
        error: currentRemote.error,
      },
    };
  }

  async retire(
    vpsId: string,
    options: { removeCloudflare: boolean; uninstallRemote: boolean },
  ) {
    return withCloudflareMutation(async () => {
      const preview = await this.preview(vpsId);
      if (preview.local.blockers.length)
        throw new Error(`当前 VPS 暂时不能删除：${preview.local.blockers.join("；")}`);
      if (options.removeCloudflare && !preview.cloudflare.verified)
        throw new Error("Cloudflare 资源未能完整核验。请刷新重试，或明确选择保留云端资源");
      if (options.uninstallRemote && !preview.remote.canUninstall)
        throw new Error("远程 SSH / fq 身份核验未通过，不能安全卸载远程服务");

      const vps = this.store.get<VPS>("vps", vpsId);
      const summary = {
        dnsDeleted: 0,
        originsDeleted: 0,
        tunnelDeleted: false,
        tunnelRoutesRemoved: 0,
        remoteUninstalled: false,
        warnings: [] as string[],
      };

      if (options.removeCloudflare) {
        const cf = this.client();
        for (const item of preview.cloudflare.dns.filter((entry) => entry.action === "delete")) {
          const path = `/zones/${vps.zoneId}/dns_records/${item.id}`;
          const current = await cf.request<DNSRecord>(path);
          if (
            hash(current) !== item.revision ||
            current.comment !== "Gungun managed" ||
            current.name.toLowerCase() !== item.name
          )
            throw new Error(`DNS ${item.name} 已发生变化，停止删除；请重新检查资源`);
          await cf.request(path, "DELETE");
          this.store.audit("vpsRetireDns", `${vps.id}/${item.name}`, true);
          summary.dnsDeleted++;
        }

        for (const item of preview.cloudflare.origins.filter((entry) => entry.action === "delete")) {
          const rules = await cf.originRules(vps.zoneId);
          const rule = rules.rules.find((entry) => entry.id === item.id);
          if (!rule || hash(rule) !== item.revision || !managedRule(rule))
            throw new Error(`Origin Rule ${item.name} 已发生变化，停止删除；请重新检查资源`);
          if (
            rules.name === "Gungun origin ports" &&
            rules.rules.length === 1
          ) {
            await cf.request(`/zones/${vps.zoneId}/rulesets/${rules.id}`, "DELETE");
          } else {
            await cf.request(
              `/zones/${vps.zoneId}/rulesets/${rules.id}/rules/${item.id}`,
              "DELETE",
            );
          }
          this.store.audit("vpsRetireOrigin", `${vps.id}/${item.name}`, true);
          summary.originsDeleted++;
        }

        const tunnel = preview.cloudflare.tunnel;
        if (tunnel.action === "delete") {
          const cfTunnels = await cf.pages<{ id: string; name: string }>(
            `/accounts/${vps.accountId}/cfd_tunnel?is_deleted=false`,
          );
          const current = cfTunnels.find((item) => item.id === vps.tunnelId);
          const shared = this.store
            .all<VPS>("vps")
            .some(
              (host) =>
                host.id !== vps.id &&
                host.accountId === vps.accountId &&
                host.tunnelId === vps.tunnelId,
            );
          if (shared || !current || !managedTunnelName(current.name, vps.namespace))
            throw new Error("Tunnel 引用关系或归属已变化，停止删除；请重新检查资源");
          await cf.request(
            `/accounts/${vps.accountId}/cfd_tunnel/${vps.tunnelId}`,
            "DELETE",
          );
          this.store.removeLocal(`tunnelRoutes:${vps.accountId}:${vps.tunnelId}`);
          summary.tunnelDeleted = true;
          this.store.audit("vpsRetireTunnel", `${vps.id}/${vps.tunnelId}`, true);
        } else if (tunnel.action === "remove-routes") {
          const accountId = vps.accountId;
          const path = `/accounts/${accountId}/cfd_tunnel/${vps.tunnelId}/configurations`;
          const current = await cf.request<{
            config?: { ingress?: TunnelIngress[]; [key: string]: unknown };
          }>(path);
          if (hash(current) !== tunnel.revision)
            throw new Error("Tunnel 路由配置已发生变化，停止修改；请重新检查资源");
          const removeSet = new Set(tunnel.removeRoutes);
          const ingress = current.config?.ingress || [];
          const next = ingress.filter(
            (entry) =>
              !entry.hostname ||
              entry.path ||
              !removeSet.has(entry.hostname),
          );
          const removed = ingress.length - next.length;
          if (removed > 0) {
            await cf.request(path, "PUT", {
              config: { ...current.config, ingress: next },
            });
            this.store.saveLocal(
              `tunnelRoutes:${accountId}:${vps.tunnelId}`,
              next.flatMap((entry) => entry.hostname ? [entry.hostname] : []),
            );
            summary.tunnelRoutesRemoved = removed;
            this.store.audit("vpsRetireTunnelRoutes", `${vps.id}/${vps.tunnelId}`, true);
          }
        }
      }

      if (options.uninstallRemote) {
        const sudo = vps.username === "root" ? "" : "sudo -n ";
        await this.ssh.run(
          vps,
          `${sudo}/usr/local/bin/fq uninstall --yes --purge && ${sudo}rm -f /usr/local/bin/fq /usr/local/lib/gungun/sing-box /usr/local/lib/gungun/caddy /usr/local/lib/gungun/cloudflared`,
          "",
          120000,
        );
        summary.remoteUninstalled = true;
      }

      this.store.remove("vps", vps.id, true);
      this.store.removeLocal(`vpsResources:${vps.id}`);
      if (
        !this.store.all<VPS>("vps").some(
          (host) => host.address === vps.address && host.sshPort === vps.sshPort,
        )
      ) {
        this.store.forgetHostKey(`${vps.address}:${vps.sshPort}`);
      }
      try {
        await this.ssh.refreshConfigIfPresent();
      } catch (error) {
        summary.warnings.push(`VPS 已删除，但独立 SSH config 更新失败：${String(error)}`);
      }
      this.store.audit("vpsRetire", vps.id, true);
      this.notify();
      return summary;
    });
  }
}
