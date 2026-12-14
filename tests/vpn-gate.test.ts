import { rootCertificates } from "node:tls";
import { describe, expect, it } from "vitest";
import { nodeSchema, orderVpnGateExport, parseVpnGate, vpnGateConfig, vpnGateSummary } from "../packages/domain/src";

const proxy = (name: string, port: number, proto = "tcp") => ({
  name, port, proto, type: "openvpn", server: "127.0.0.1", username: "vpn", password: "vpn",
  ca: rootCertificates[0], cipher: "AES-128-CBC", "data-ciphers": ["AES-128-CBC"],
  "data-ciphers-fallback": "AES-128-CBC", auth: "SHA1",
});

describe("VPN Gate 导入与策略", () => {
  it("只导入日韩 TCP 节点、归一化 tcp-client，忽略外部路由和前置引用", () => {
    const config = {
      proxies: [
        { ...proxy("JP-main", 10001, "tcp-client"), "dialer-proxy": "wrong", "tls-auth": "/tmp/key" },
        proxy("KR-main", 10002), proxy("JP-udp", 10003, "udp"), proxy("RU-main", 10004),
        { ...proxy("JP-path", 10005), ca: "/tmp/ca.pem" },
      ],
      rules: ["MATCH,DIRECT"], "external-controller": "0.0.0.0:9090",
    };
    const candidates = parseVpnGate(JSON.stringify(config));
    expect(candidates.map((node) => [node.country, node.proxy.proto])).toEqual([["JP", "tcp"], ["KR", "tcp"]]);
    expect(candidates[0].proxy).not.toHaveProperty("dialer-proxy");
    expect(candidates[0].proxy).not.toHaveProperty("tls-auth");
    expect(() => parseVpnGate("proxies: []")).toThrow("--tcp-only");
  });

  it("用相符的带宽和会话报告排序，且只有总出口包含前置兜底", () => {
    const source = [proxy("JP-busy", 10001), proxy("JP-free", 10002), proxy("KR-main", 10003), proxy("JP-spare", 10004)];
    const report = source.map(({ name, server, port }, index) => ({
      name, server, port, speed_mbps: [600, 300, 180, 1000][index], sessions: [30, 2, 1, 0][index],
      tier: index === 3 ? "spare" : "main",
    }));
    const profile = {
      frontId: "front", updatedAt: "2026-12-15T00:00:00Z",
      candidates: parseVpnGate(JSON.stringify({ proxies: source }), `diagnostics\n${JSON.stringify(report)}\n`),
    };
    expect(vpnGateSummary(profile).JP.map((node) => node.name)).toEqual(["JP-free", "JP-busy", "JP-spare"]);
    const front = nodeSchema.parse({ id: "front", name: "front", address: "127.0.0.1", port: 443, protocol: "snell", tagId: "test" });
    const config = vpnGateConfig(profile, front, "KR");
    const groups = config["proxy-groups"];
    expect(groups[0].proxies).toEqual(["VPN Gate JP 1", "VPN Gate JP 2", "VPN Gate JP 3", "REJECT"]);
    expect(groups[1].proxies).toEqual(["VPN Gate KR 1", "REJECT"]);
    expect(groups[2].proxies.slice(-2)).toEqual(["VPN Gate 前置", "REJECT"]);
    expect(groups[3].proxies[0]).toBe("韩国家宽");
    expect(config.proxies.slice(1).map((node) => node["dialer-proxy"])).toEqual(Array(4).fill("VPN Gate 前置"));
    expect(config.proxies[1].port).toBe(10002);
    const tested = new Set(["VPN Gate JP 2", "VPN Gate JP 3", "VPN Gate 前置"]);
    const exported = orderVpnGateExport(vpnGateConfig(profile, front, "JP"), "JP", tested);
    expect(exported.profile["store-selected"]).toBe(false);
    expect(exported["proxy-groups"][0].proxies).toEqual(["VPN Gate JP 2", "VPN Gate JP 3", "VPN Gate JP 1", "REJECT"]);
    expect(exported["proxy-groups"][1].proxies).toEqual(["REJECT", "VPN Gate KR 1"]);
    expect(exported["proxy-groups"][2].proxies.slice(0, 3)).toEqual(["VPN Gate JP 2", "VPN Gate JP 3", "VPN Gate 前置"]);
    expect(() => orderVpnGateExport(config, "KR", tested)).toThrow("没有可用节点");
    expect(() => parseVpnGate(JSON.stringify({ proxies: source }), JSON.stringify([{ ...report[0], server: "other.example" }]))).toThrow("不匹配");
  });
});
