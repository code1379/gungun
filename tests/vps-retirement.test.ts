import { describe, expect, it } from "vitest";
import { createVpsResourceManifest } from "../apps/desktop/src/main/vps-retirement";
import type { RemoteState, VPS } from "@gungun/domain";

const vps: VPS = {
  id: "20bdac8c-4889-470c-8c68-f49d071348f7",
  name: "de",
  kind: "nat",
  address: "192.0.2.10",
  publicAddress: "192.0.2.20",
  sshPort: 10022,
  username: "root",
  auth: "password",
  keyPath: "",
  password: "secret",
  jumpId: null,
  tailscale: false,
  namespace: "a7k2p",
  zoneId: "zone",
  zoneName: "pangu.qzz.io",
  accountId: "account",
  tunnelId: "tunnel",
};

const state: RemoteState = {
  schemaVersion: 1,
  hostId: vps.id,
  hostName: "de",
  kind: "nat",
  publicAddress: vps.publicAddress,
  namespace: vps.namespace,
  zoneName: vps.zoneName,
  services: [
    {
      id: "vless-cdn",
      protocol: "vless-ws",
      port: 18880,
      backendPort: 18881,
      publicPort: 45516,
      edgeScheme: "https",
      edgePort: 443,
      access: "cdn",
      egress: "DIRECT",
      domain: "cdn.a7k2p.pangu.qzz.io",
      password: "secret",
      uuid: "6644ab83-68fd-453f-a717-6e7df8a81c3e",
      path: "/ws",
      realityServer: "www.microsoft.com",
      realityPort: 443,
    },
    {
      id: "vless-argo",
      protocol: "vless-ws",
      port: 18880,
      backendPort: 18881,
      publicPort: 0,
      edgeScheme: "https",
      edgePort: 443,
      access: "argo",
      egress: "DIRECT",
      domain: "vless-ws-argo.a7k2p.pangu.qzz.io",
      password: "secret",
      uuid: "6644ab83-68fd-453f-a717-6e7df8a81c3e",
      path: "/ws",
      realityServer: "www.microsoft.com",
      realityPort: 443,
    },
  ],
  websites: [
    {
      id: "site",
      domain: "web.a7k2p.pangu.qzz.io",
      target: "127.0.0.1",
      targetPort: 10010,
      upstreamTLS: false,
      access: "argo",
      port: 18080,
      publicPort: 0,
      edgePort: 443,
    },
  ],
  camouflage: { domain: "web-a7k2p.pangu.qzz.io", port: 18081 },
  tunnelToken: "secret",
  certificate: {
    notAfter: "2027-01-01T00:00:00Z",
    domain: "a7k2p.pangu.qzz.io",
    domains: ["a7k2p.pangu.qzz.io", "*.a7k2p.pangu.qzz.io", "cdn.a7k2p.pangu.qzz.io"],
  },
};

describe("VPS 资源退役清单", () => {
  it("按当前 VPS 远端状态记录 DNS、Origin、Tunnel 与证书域名", () => {
    const manifest = createVpsResourceManifest(vps, state);
    expect(manifest.dnsHosts).toEqual([
      "cdn.a7k2p.pangu.qzz.io",
      "vless-ws-argo.a7k2p.pangu.qzz.io",
      "web.a7k2p.pangu.qzz.io",
      "web-a7k2p.pangu.qzz.io",
    ]);
    expect(manifest.originHosts).toEqual(["cdn.a7k2p.pangu.qzz.io"]);
    expect(manifest.tunnelHosts).toEqual([
      "vless-ws-argo.a7k2p.pangu.qzz.io",
      "web.a7k2p.pangu.qzz.io",
      "web-a7k2p.pangu.qzz.io",
    ]);
    expect(manifest.certificateDomains).toContain("*.a7k2p.pangu.qzz.io");
    expect(manifest.tunnelId).toBe("tunnel");
  });

  it("去重域名，避免共享 VLESS-WS 入口重复登记", () => {
    const manifest = createVpsResourceManifest(vps, {
      ...state,
      services: [state.services[0], { ...state.services[0], id: "vless-cdn-2" }],
    });
    expect(manifest.dnsHosts).toEqual(["cdn.a7k2p.pangu.qzz.io"]);
    expect(manifest.originHosts).toEqual(["cdn.a7k2p.pangu.qzz.io"]);
  });
});
