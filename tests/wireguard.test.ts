import { describe, expect, it } from "vitest";
import {
  exportMihomo, formatWireGuardConfig, mihomoConfig, parseSubscription,
  parseWireGuardConfig, singboxConfig, toMihomo,
} from "../packages/domain/src/index";

const privateKey = Buffer.alloc(32, 1).toString("base64");
const publicKey = Buffer.alloc(32, 2).toString("base64");
const route64 = `[Interface]
PrivateKey = ${privateKey}
Address = 2001:db8::2/64

[Peer]
PublicKey = ${publicKey}
AllowedIPs = ::/1, 8000::/1
Endpoint = 192.0.2.10:51820
PersistentKeepalive = 15`;

describe("WireGuard nodes", () => {
  it("imports an IPv6 tunnel with an IPv4 endpoint and retains split routes", () => {
    const [node] = parseSubscription(route64, "local", () => "test");
    expect(node).toMatchObject({ protocol: "wireguard", address: "192.0.2.10", port: 51820 });
    const config = mihomoConfig([node]);
    expect(config.ipv6).toBe(true);
    expect(config.proxies[0]).toMatchObject({
      type: "wireguard", ipv6: "2001:db8::2/64", "ip-version": "ipv6-prefer", "persistent-keepalive": 15,
      "remote-dns-resolve": true, dns: ["2606:4700:4700::1111"],
      peers: [{ server: "192.0.2.10", port: 51820, "allowed-ips": ["::/1", "8000::/1"] }],
    });
    expect(() => singboxConfig([node])).toThrow(/mihomo/i);
  });

  it("prefers IPv6 inside an IPv6-only tunnel with a hostname peer", () => {
    const config = route64.replace("192.0.2.10", "peer.example.org")
      .replace("[Peer]", "DNS = 2001:db8::53\n[Peer]");
    const node = parseWireGuardConfig(config, "local", "test");
    expect(mihomoConfig([node]).proxies[0]).toMatchObject({
      "ip-version": "ipv6-prefer", "remote-dns-resolve": true, dns: ["2001:db8::53"],
      peers: [{ server: "peer.example.org", port: 51820 }],
    });
    const dual = config.replace("Address = ", "Address = 10.0.0.2/32, ")
      .replace("AllowedIPs = ", "AllowedIPs = 0.0.0.0/0, ");
    expect(toMihomo(parseWireGuardConfig(dual, "local", "test"))["ip-version"]).toBeUndefined();
  });

  it("round-trips edits to DNS, MTU and an IPv6 endpoint through YAML", () => {
    const node = parseWireGuardConfig(route64, "local", "test", "Route64");
    const edited = formatWireGuardConfig(node)
      .replace("\n[Peer]", "DNS = 2001:db8::53, 2001:db8::54\nMTU = 1280\n\n[Peer]")
      .replace("192.0.2.10:51820", "[2001:db8:1::1]:51821");
    const updated = parseWireGuardConfig(edited, node.tagId, node.id, node.name);
    expect(updated).toMatchObject({
      id: node.id, name: node.name, address: "2001:db8:1::1", port: 51821,
      wireguard: { dns: ["2001:db8::53", "2001:db8::54"], mtu: 1280, privateKey, publicKey },
    });
    const [reimported] = parseSubscription(exportMihomo([updated]), node.tagId, () => "copy");
    expect(reimported.wireguard).toEqual(updated.wireguard);
    expect(toMihomo(reimported, node.name)).toEqual(toMihomo(updated, node.name));
  });

  it("rejects malformed or multiple peers with an error that omits key values", () => {
    expect(() => parseWireGuardConfig(`${route64}\n[Peer]\n`, "local", "test")).toThrow("一个 Peer");
    expect(() => parseWireGuardConfig(route64.replace(publicKey, "invalid"), "local", "test"))
      .toThrow(/^WireGuard 配置的密钥、地址、AllowedIPs 或其他参数无效$/);
  });
});
