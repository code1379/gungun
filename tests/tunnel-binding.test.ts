import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, vi, afterEach } from "vitest";
import {
  serviceSchema,
  vpsSchema,
  type RemoteState,
  type VPS,
} from "@gungun/domain";
import { API } from "../apps/desktop/src/main/api";
import { Cloudflare } from "../apps/desktop/src/main/cloudflare";
import { Store } from "../apps/desktop/src/main/store";
import { verifiedTunnelId } from "../apps/desktop/src/main/tunnel-binding";

const host = vpsSchema.parse({
  id: randomUUID(),
  name: "US",
  namespace: "abcde",
  zoneName: "example.org",
  zoneId: "z",
  accountId: "a",
  kind: "public",
  auth: "key",
  username: "root",
  address: "localhost",
  publicAddress: "localhost",
});
const tunnel = randomUUID();
const domain = "argo-abcde.example.org";
const state: RemoteState = {
  kind: host.kind,
  publicAddress: host.publicAddress,
  schemaVersion: 1,
  hostId: host.id,
  namespace: host.namespace,
  zoneName: host.zoneName,
  services: [
    serviceSchema.parse({
      id: "ws",
      publicPort: 0,
      domain,
      port: 45501,
      protocol: "vless-ws",
      access: "argo",
    }),
  ],
  websites: [],
};
function mockCloudflare() {
  const dns = [
    {
      type: "CNAME",
      name: domain,
      proxied: true,
      content: tunnel + ".cfargotunnel.com.",
      ttl: 60,
      id: "r",
    },
  ];
  const ingress = [
    {
      hostname: domain,
      service: "https://127.0.0.1:45501",
      originRequest: { originServerName: domain, noTLSVerify: false },
    },
  ];
  const records = vi
    .spyOn(Cloudflare.prototype, "dnsRecords")
    .mockResolvedValue(dns);
  const request = vi
    .spyOn(Cloudflare.prototype, "request")
    .mockImplementation(async (path, method = "GET") => {
      if (method !== "GET") throw Error("unexpected write");
      if (path === "/zones/z")
        return { id: "z", account: { id: "a" }, name: host.zoneName };
      if (path === "/accounts/a/cfd_tunnel/" + tunnel + "/configurations")
        return { config: { ingress } };
      throw Error("unexpected path");
    });
  return { dns, ingress, request, records };
}
afterEach(() => {
  vi.restoreAllMocks();
});

it("手动同步只读核对已有 Tunnel，持久化 ID 并防止旧表单清空绑定", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tunnel-"));
  const store = new Store(join(dir, "test.db"));
  try {
    const api = new API(
      store,
      () => {},
      dir,
      dir,
      () => {},
    );
    store.saveSettings({
      cloudflareEmail: "user@example.org",
      cloudflareKey: "fixture",
    });
    store.saveVps(host);
    const { request } = mockCloudflare();
    vi.spyOn(api.ssh, "state").mockResolvedValue(state);
    vi.spyOn(api.ssh, "fq").mockResolvedValue({
      schemaVersion: 1,
      hostId: host.id,
      nodes: [],
    });
    await api.orchestrator.sync(
      host,
      async (_, fn) => fn(() => {}, new AbortController().signal),
      true,
    );
    const read = () => store.get<VPS>("vps", host.id);
    expect(read()).toEqual({ ...host, tunnelId: tunnel });
    await api.orchestrator.restoreTunnelBinding(read());
    expect(request.mock.calls.map((c) => c[0])).toEqual([
      "/zones/z",
      "/accounts/a/cfd_tunnel/" + tunnel + "/configurations",
    ]);
    vi.spyOn(api.ssh, "run").mockResolvedValue(
      JSON.stringify({ ...state, kind: "public", publicAddress: "localhost" }),
    );
    await api.invoke("saveVps", { ...host, name: "edited" });
    expect(read().tunnelId).toBe(tunnel);
    await api.invoke("saveVps", {
      ...read(),
      zoneId: "",
      zoneUnbound: true,
      accountId: "",
      zoneName: "",
    });
    expect(read().tunnelId).toBe("");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("拒绝跨主机、跨 Tunnel、错误回源端口、错误 SNI 和禁用校验的绑定", async () => {
  const { dns, ingress, request } = mockCloudflare();
  const cf = new Cloudflare({
    cloudflareEmail: "user@example.org",
    cloudflareKey: "fixture",
  });
  await expect(
    verifiedTunnelId(host, { ...state, hostId: randomUUID() }, cf),
  ).rejects.toThrow("主机");
  expect(request).not.toHaveBeenCalled();
  dns.push({
    ...dns[0],
    name: "web.example.org",
    content: randomUUID() + ".cfargotunnel.com",
  });
  await expect(
    verifiedTunnelId(
      host,
      { ...state, camouflage: { domain: "web.example.org", port: 8080 } },
      cf,
    ),
  ).rejects.toThrow("不同 Tunnel");
  ingress[0].originRequest.noTLSVerify = true;
  await expect(verifiedTunnelId(host, state, cf)).rejects.toThrow("TLS");
  ingress[0].originRequest = {
    originServerName: "other.example.org",
    noTLSVerify: false,
  };
  await expect(verifiedTunnelId(host, state, cf)).rejects.toThrow("TLS");
  ingress[0].service = "https://127.0.0.1:45502";
  await expect(verifiedTunnelId(host, state, cf)).rejects.toThrow("回源");
  dns.length = 0;
  await expect(verifiedTunnelId(host, state, cf)).rejects.toThrow("CNAME");
});
