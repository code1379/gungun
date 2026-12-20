import { describe, it, expect } from "vitest";
import {
  challengePublished,
  certificateExtraDomains,
  needsOriginCertificate,
  originTLSHosts,
} from "../apps/desktop/src/main/certificates";

describe("Let's Encrypt SAN 规划", () => {
  it("过滤被 namespace 通配符覆盖的域名，并保留通配符无法覆盖的入口", () => {
    expect(
      certificateExtraDomains("s2cp2.pangu.qzz.io", [
        "s2cp2.pangu.qzz.io",
        "hy2-direct.s2cp2.pangu.qzz.io",
        "vless-ws-direct.s2cp2.pangu.qzz.io",
        "cdn-s2cp2.pangu.qzz.io",
        "argo-s2cp2.pangu.qzz.io",
        "cdn-s2cp2.pangu.qzz.io",
        "deep.host.s2cp2.pangu.qzz.io",
      ]),
    ).toEqual([
      "cdn-s2cp2.pangu.qzz.io",
      "argo-s2cp2.pangu.qzz.io",
      "deep.host.s2cp2.pangu.qzz.io",
    ]);
  });
});

it("新增 Panel、CPA 或自动续期时保留已有 Argo WS，排除 HTTP 回源与独立密钥协议", () => {
  const remote = {
    services: [
      { protocol: "vless-ws", access: "argo", domain: "argo-s.example.com" },
      { protocol: "vless-ws", access: "cdn", domain: "cdn-s.example.com" },
      {
        protocol: "vless-ws",
        access: "direct",
        domain: "direct.s.example.com",
      },
      { protocol: "tuic", access: "direct", domain: "node-s.example.com" },
      { protocol: "snell", domain: "snell.example.com" },
      { protocol: "vless-reality", domain: "reality.example.com" },
    ],
    websites: [
      { access: "argo", domain: "http.example.com" },
      { access: "direct", domain: "panel.example.com" },
    ],
  } as const;
  const pending = {
    services: [],
    websites: [{ access: "direct", domain: "cpa.example.com" }],
  } as const;
  const hosts = originTLSHosts(remote, pending);
  const domains = certificateExtraDomains("s.example.com", hosts);
  expect(domains).toEqual([
    "argo-s.example.com",
    "cdn-s.example.com",
    "node-s.example.com",
    "panel.example.com",
    "cpa.example.com",
  ]);
  const cert = {
    domain: "s.example.com",
    notAfter: "2099-01-01",
    domains: ["*.s.example.com", ...domains.slice(1)],
  };
  expect(needsOriginCertificate(cert, originTLSHosts(remote))).toBe(true);
  cert.domains.push(domains[0]);
  expect(needsOriginCertificate(cert, hosts)).toBe(false);
});

it("本地 DNS 返回 NXDOMAIN 时仅接受同名且内容匹配的 DoH TXT", async () => {
  const resolver = {
    resolveTxt: async () => {
      throw new Error("NXDOMAIN");
    },
  };
  const name = "_acme-challenge.argo-s.example.com";
  const request = async () =>
    Response.json({
      Status: 0,
      Answer: [{ name: name + ".", type: 16, data: '"right"' }],
    });
  expect(await challengePublished(resolver, name, "right", request)).toBe(true);
  expect(await challengePublished(resolver, name, "wrong", request)).toBe(
    false,
  );
  expect(
    await challengePublished(resolver, name + ".other", "right", request),
  ).toBe(false);
});
