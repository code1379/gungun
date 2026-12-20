import type { RemoteState, VPS } from "@gungun/domain";
import type { Cloudflare, Zone } from "./cloudflare";

export function tunnelIngress(
  state: Pick<RemoteState, "services" | "websites" | "camouflage">,
) {
  return [
    ...state.services
      .filter((service) => service.access === "argo")
      .map((service) => ({
        hostname: service.domain,
        service:
          service.protocol === "vless-ws"
            ? `https://127.0.0.1:${service.port}`
            : `http://127.0.0.1:${service.port}`,
        ...(service.protocol === "vless-ws"
          ? { originRequest: { originServerName: service.domain } }
          : {}),
      })),
    ...state.websites
      .filter((website) => website.access === "argo")
      .map((website) => ({
        hostname: website.domain,
        service: `http://127.0.0.1:${website.port}`,
      })),
    ...(state.camouflage
      ? [
          {
            hostname: state.camouflage.domain,
            service: `http://127.0.0.1:${state.camouflage.port}`,
          },
        ]
      : []),
  ];
}

const tunnelTarget =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.cfargotunnel\.com\.?$/i;

// Only adopt a tunnel when every existing origin agrees. This lookup must
// never call Cloudflare.tunnel(), which creates a tunnel or retrieves a token.
export async function verifiedTunnelId(
  vps: VPS,
  state: RemoteState,
  cf: Cloudflare,
) {
  const routes = tunnelIngress(state);
  if (!routes.length || vps.tunnelId) return vps.tunnelId;
  if (
    !vps.zoneId ||
    !vps.accountId ||
    vps.zoneUnbound ||
    !vps.zoneName ||
    state.hostId !== vps.id ||
    state.namespace !== vps.namespace ||
    state.zoneName !== vps.zoneName ||
    state.disableTunnel
  )
    throw new Error("无法核对远端主机与 Tunnel 的域名绑定");
  const zone = await cf.request<Zone>(`/zones/${vps.zoneId}`);
  if (
    zone.id !== vps.zoneId ||
    zone.account.id !== vps.accountId ||
    zone.name !== vps.zoneName
  )
    throw new Error("Cloudflare Zone 与主机账户不一致");
  const records = await cf.dnsRecords(zone.id);
  let id = "";
  const seen = new Set<string>();
  for (const { hostname } of routes) {
    const matches = records.filter(
      (r) => r.name === hostname && r.type === "CNAME" && r.proxied,
    );
    const target =
      matches.length === 1 && matches[0].content.match(tunnelTarget);
    if (
      !target ||
      seen.has(hostname) ||
      !(hostname === zone.name || hostname.endsWith("." + zone.name))
    )
      throw new Error(`无法唯一确认 Tunnel CNAME：${hostname}`);
    seen.add(hostname);
    const candidate = target[1].toLowerCase();
    if (id && candidate !== id)
      throw new Error("同一主机的入口指向不同 Tunnel");
    id = candidate;
  }
  type Origin = { originServerName?: string; noTLSVerify?: boolean };
  const { config } = await cf.request<{
    config: {
      originRequest?: Origin;
      ingress: {
        hostname?: string;
        service: string;
        path?: string;
        originRequest?: Origin;
      }[];
    };
  }>(`/accounts/${zone.account.id}/cfd_tunnel/${id}/configurations`);
  for (const route of routes) {
    const matches = config.ingress.filter((r) => r.hostname === route.hostname);
    const actual = matches[0];
    if (matches.length !== 1 || actual.path || actual.service !== route.service)
      throw new Error(`Tunnel 回源与 fq 不一致：${route.hostname}`);
    if (route.service.startsWith("https://")) {
      const origin = { ...config.originRequest, ...actual.originRequest };
      if (origin.originServerName !== route.hostname || origin.noTLSVerify)
        throw new Error(`Tunnel TLS 配置与 fq 不一致：${route.hostname}`);
    }
  }
  return id;
}
