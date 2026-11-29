import { describe, expect, it } from "vitest";
import {
  canDeleteManagedDNS,
  canDeleteManagedOrigin,
  generatedDNS,
  isGeneratedForVps,
  isPotentialVpsDNSRecord,
  planTunnelRetirement,
  type ExpectedDNSRecord,
} from "../apps/desktop/src/main/vps-retirement";
import type { DNSRecord, OriginRule, TunnelIngress } from "../apps/desktop/src/main/cloudflare";

const expected: ExpectedDNSRecord = {
  hostname: "cdn.a7k2p.pangu.qzz.io",
  type: "A",
  content: "192.0.2.10",
  proxied: true,
};

const record: DNSRecord = {
  id: "dns-1",
  name: expected.hostname,
  type: "A",
  content: "192.0.2.10",
  proxied: true,
  ttl: 1,
  comment: "Gungun managed",
};

describe("VPS 退役资源归属检查", () => {
  it("只删除目标 VPS 独占且值未被修改的 Gungun DNS", () => {
    expect(canDeleteManagedDNS(record, expected, false, []).action).toBe("delete");
    expect(canDeleteManagedDNS(record, expected, true, []).action).toBe("keep");
    expect(canDeleteManagedDNS(record, expected, false, ["VPS B"]).action).toBe("keep");
    expect(canDeleteManagedDNS({ ...record, content: "192.0.2.99" }, expected, false, []).action).toBe("keep");
    expect(canDeleteManagedDNS({ ...record, comment: "manual" }, expected, false, []).action).toBe("keep");
  });

  it("Origin Rule 必须同时满足 Gungun ref、描述和精确域名表达式", () => {
    const rule: OriginRule = {
      id: "origin-1",
      ref: "gungun_cdn_a7k2p_pangu_qzz_io",
      description: "Gungun cdn.a7k2p.pangu.qzz.io",
      expression: '(http.host eq "cdn.a7k2p.pangu.qzz.io")',
      action: "route",
      action_parameters: { origin: { port: 45516 } },
      enabled: true,
    };
    expect(canDeleteManagedOrigin(rule, expected.hostname, false, []).action).toBe("delete");
    expect(canDeleteManagedOrigin(rule, expected.hostname, true, []).action).toBe("keep");
    expect(canDeleteManagedOrigin({ ...rule, expression: "true" }, expected.hostname, false, []).action).toBe("keep");
  });

  it("共享 Tunnel 只移除确认属于目标 VPS 的路由，保留其他主机路由", () => {
    const ingress: TunnelIngress[] = [
      { hostname: "argo.a7k2p.pangu.qzz.io", service: "http://127.0.0.1:18880" },
      { hostname: "argo.b9k3m.pangu.qzz.io", service: "http://127.0.0.1:18880" },
      { service: "http_status:404" },
    ];
    const plan = planTunnelRetirement({
      namespace: "a7k2p",
      tunnelId: "tunnel-1",
      tunnelName: "gungun-de-a7k2p-tunnel",
      sharedWith: ["VPS B"],
      unknownPeers: [],
      unknownHosts: [],
      externalDNSHosts: [],
      externalRouteReferences: [],
      ingress,
      ownedHosts: ["argo.a7k2p.pangu.qzz.io"],
      peerHosts: ["argo.b9k3m.pangu.qzz.io"],
    });
    expect(plan.action).toBe("remove-routes");
    expect(plan.removeRoutes).toEqual(["argo.a7k2p.pangu.qzz.io"]);
    expect(plan.keepRoutes).toEqual([]);
  });

  it("其他 VPS 无法核验时不删除任何 Tunnel 路由", () => {
    const ingress: TunnelIngress[] = [
      { hostname: "argo.a7k2p.pangu.qzz.io", service: "http://127.0.0.1:18880" },
    ];
    const plan = planTunnelRetirement({
      namespace: "a7k2p",
      tunnelId: "tunnel-1",
      tunnelName: "gungun-de-a7k2p-tunnel",
      sharedWith: [],
      unknownPeers: ["VPS B"],
      unknownHosts: [],
      externalDNSHosts: [],
      externalRouteReferences: [],
      ingress,
      ownedHosts: ["argo.a7k2p.pangu.qzz.io"],
      peerHosts: [],
    });
    expect(plan.action).toBe("keep");
    expect(plan.removeRoutes).toEqual([]);
    expect(plan.keepRoutes).toEqual(["argo.a7k2p.pangu.qzz.io"]);
  });

  it("只有专属 Tunnel 且没有未知路由时才删除整个 Tunnel", () => {
    const ingress: TunnelIngress[] = [
      { hostname: "argo.a7k2p.pangu.qzz.io", service: "http://127.0.0.1:18880" },
      { service: "http_status:404" },
    ];
    const plan = planTunnelRetirement({
      namespace: "a7k2p",
      tunnelId: "tunnel-1",
      tunnelName: "gungun-de-a7k2p-tunnel",
      sharedWith: [],
      unknownPeers: [],
      unknownHosts: [],
      externalDNSHosts: [],
      externalRouteReferences: [],
      ingress,
      ownedHosts: ["argo.a7k2p.pangu.qzz.io"],
      peerHosts: [],
    });
    expect(plan.action).toBe("delete");
  });

  it("Tunnel 含外部自定义路由时保留 Tunnel，只清理目标主机路由", () => {
    const ingress: TunnelIngress[] = [
      { hostname: "argo.a7k2p.pangu.qzz.io", service: "http://127.0.0.1:18880" },
      { hostname: "manual.example.net", service: "http://127.0.0.1:9000" },
      { service: "http_status:404" },
    ];
    const plan = planTunnelRetirement({
      namespace: "a7k2p",
      tunnelId: "tunnel-1",
      tunnelName: "gungun-de-a7k2p-tunnel",
      sharedWith: [],
      unknownPeers: [],
      unknownHosts: [],
      externalDNSHosts: [],
      externalRouteReferences: [],
      ingress,
      ownedHosts: ["argo.a7k2p.pangu.qzz.io"],
      peerHosts: [],
    });
    expect(plan.action).toBe("remove-routes");
    expect(plan.removeRoutes).toEqual(["argo.a7k2p.pangu.qzz.io"]);
  });
  it("离线退役可重建当前和旧版本的自动域名，且不会误认自定义域名", () => {
    const host = {
      id: "20bdac8c-4889-470c-8c68-f49d071348f7",
      name: "de",
      kind: "nat" as const,
      address: "192.0.2.10",
      publicAddress: "192.0.2.20",
      sshPort: 10022,
      username: "root",
      auth: "password" as const,
      keyPath: "",
      password: "",
      jumpId: null,
      tailscale: false,
      namespace: "a7k2p",
      zoneId: "zone",
      zoneName: "pangu.qzz.io",
      accountId: "account",
      tunnelId: "tunnel-1",
    };
    for (const name of [
      "hy2-direct.a7k2p.pangu.qzz.io",
      "vless-ws-cdn.a7k2p.pangu.qzz.io",
      "vless-ws-argo.a7k2p.pangu.qzz.io",
      "node.a7k2p.pangu.qzz.io",
      "cdn.a7k2p.pangu.qzz.io",
      "argo.a7k2p.pangu.qzz.io",
      "web.a7k2p.pangu.qzz.io",
      "cdn-a7k2p.pangu.qzz.io",
      "argo-a7k2p.pangu.qzz.io",
      "web-a7k2p.pangu.qzz.io",
    ]) expect(isGeneratedForVps(host, name)).toBe(true);
    expect(isGeneratedForVps(host, "custom.example.net")).toBe(false);
    expect(generatedDNS(host, "vless-ws-argo.a7k2p.pangu.qzz.io")).toEqual({
      hostname: "vless-ws-argo.a7k2p.pangu.qzz.io",
      type: "CNAME",
      content: "tunnel-1.cfargotunnel.com",
      proxied: true,
    });
    expect(generatedDNS(host, "cdn-a7k2p.pangu.qzz.io")).toEqual({
      hostname: "cdn-a7k2p.pangu.qzz.io",
      type: "A",
      content: "192.0.2.20",
      proxied: true,
    });
  });

  it("其他 DNS 别名仍引用 Tunnel 时，保留 Tunnel 和对应路由", () => {
    const ingress: TunnelIngress[] = [
      { hostname: "argo.a7k2p.pangu.qzz.io", service: "http://127.0.0.1:18880" },
      { service: "http_status:404" },
    ];
    const plan = planTunnelRetirement({
      namespace: "a7k2p",
      tunnelId: "tunnel-1",
      tunnelName: "gungun-de-a7k2p-tunnel",
      sharedWith: [],
      unknownPeers: [],
      unknownHosts: [],
      externalDNSHosts: ["alias.example.net"],
      externalRouteReferences: ["argo.a7k2p.pangu.qzz.io"],
      ingress,
      ownedHosts: ["argo.a7k2p.pangu.qzz.io"],
      peerHosts: [],
    });
    expect(plan.action).toBe("keep");
    expect(plan.keepRoutes).toEqual(["argo.a7k2p.pangu.qzz.io"]);
    expect(plan.externalDNSHosts).toEqual(["alias.example.net"]);
  });

  it("Tunnel ID 仍有其他 CNAME 记录引用时，保留所有路由", () => {
    const ingress: TunnelIngress[] = [
      { hostname: "argo.a7k2p.pangu.qzz.io", service: "http://127.0.0.1:18880" },
      { service: "http_status:404" },
    ];
    const plan = planTunnelRetirement({
      namespace: "a7k2p",
      tunnelId: "tunnel-1",
      tunnelName: "gungun-de-a7k2p-tunnel",
      sharedWith: [],
      unknownPeers: [],
      unknownHosts: [],
      externalDNSHosts: ["legacy-alias.example.net"],
      externalRouteReferences: [],
      ingress,
      ownedHosts: ["argo.a7k2p.pangu.qzz.io"],
      peerHosts: [],
    });
    expect(plan.action).toBe("keep");
    expect(plan.removeRoutes).toEqual([]);
    expect(plan.keepRoutes).toEqual(["argo.a7k2p.pangu.qzz.io"]);
  });

  it("离线时将手动添加但指向 VPS 公网 IP 的 DNS 列为待核验并保留", () => {
    const host = {
      id: "20bdac8c-4889-470c-8c68-f49d071348f7",
      name: "de",
      kind: "nat" as const,
      address: "192.0.2.10",
      publicAddress: "192.0.2.20",
      sshPort: 10022,
      username: "root",
      auth: "password" as const,
      keyPath: "",
      password: "",
      jumpId: null,
      tailscale: false,
      namespace: "a7k2p",
      zoneId: "zone",
      zoneName: "pangu.qzz.io",
      accountId: "account",
      tunnelId: "tunnel-1",
    };
    const manualRecord = { ...record, id: "manual-1", name: "custom.example.net", content: "192.0.2.20", comment: "manual" };
    expect(isPotentialVpsDNSRecord(manualRecord, host, new Set())).toBe(true);
    expect(isPotentialVpsDNSRecord(
      { ...manualRecord, content: "192.0.2.99" },
      host,
      new Set(),
    )).toBe(false);
  });

});