import type { ProxyNode, RemoteState, VPS } from "./model";

export function recoveryZone(
  vps: Pick<VPS, "id" | "namespace" | "zoneName" | "zoneId" | "zoneUnbound">,
  nodes: Pick<ProxyNode, "vpsId" | "source" | "preferredIPSourceId" | "host" | "sni" | "address">[],
  remote?: Pick<RemoteState, "hostId" | "namespace" | "zoneName"> | null,
) {
  if (vps.zoneUnbound) return "";
  if (vps.zoneName || vps.zoneId) return vps.zoneName;
  if (remote?.hostId === vps.id && remote.namespace === vps.namespace && remote.zoneName)
    return remote.zoneName;

  // Only recognize generated service names belonging to this host.
  const candidates = new Set<string>();
  for (const node of nodes) {
    if (node.source !== "vps" || node.vpsId !== vps.id || node.preferredIPSourceId) continue;
    for (const value of [node.host, node.sni, node.address]) {
      const match = value?.toLowerCase().match(
        /^(?:(?:hy2|tuic|anytls|snell|vless-ws|reality)-(?:direct|argo|cdn)\.|(?:argo|cdn)-|(?:node|argo|cdn)\.)([a-z0-9]+)\.((?:[a-z0-9-]+\.)+[a-z0-9-]+)$/,
      );
      if (match?.[1] === vps.namespace) candidates.add(match[2]!);
    }
  }
  return candidates.size === 1 ? [...candidates][0]! : "";
}

export function matchingZone<T extends { name: string }>(name: string, zones: T[]) {
  const matches = zones.filter(zone => zone.name.toLowerCase() === name.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}
