import { stringify } from "yaml";
import { z } from "zod";
import type { Account, Endpoint } from "./warp-account";
import {
  dnsOptions,
  sniOptions,
  testUrls,
  type ExportSettings,
} from "../warp-sources";

export const exportSchema = z.object({
  dns: z.enum(
    Object.keys(dnsOptions) as [
      keyof typeof dnsOptions,
      ...(keyof typeof dnsOptions)[],
    ],
  ),
  sni: z.enum(sniOptions),
  url: z.enum(testUrls),
  rule: z.enum(["全部代理", "中国大陆直连"]),
  resolution: z.enum(["fake-ip", "redir-host"]),
  cc: z.enum(["bbr", "cubic", "reno"]),
  interval: z.number().int().min(60).max(3600),
  tolerance: z.number().int().min(0).max(500),
});

export function generateNodes(
  pool: Endpoint[],
  kind: Account["type"],
  settings: ExportSettings,
) {
  return pool.map((e) => {
    const name = [
      kind === "WARP" ? "WARP" : "ZT",
      e.protocol,
      e.region,
      e.ip.includes(":") ? "[" + e.ip + "]" : e.ip,
      e.port,
    ]
      .filter(Boolean)
      .join(" · ");
    const sni =
      settings.sni === "账户默认"
        ? kind === "WARP"
          ? "consumer-masque.cloudflareclient.com"
          : "zt-masque.cloudflareclient.com"
        : settings.sni === "随机组合"
          ? sniOptions[2 + Math.floor(Math.random() * (sniOptions.length - 2))]
          : settings.sni;
    return { ...e, sni, name, dns: [...dnsOptions[settings.dns]] };
  });
}
export type Generated = ReturnType<typeof generateNodes>[number];

export function buildWarpYaml(
  account: Account,
  nodes: Generated[],
  settings: ExportSettings,
) {
  if (!nodes.length) throw new Error("请先生成节点配置");
  const names = nodes.map((n) => n.name);
  const dns = [...dnsOptions[settings.dns]];
  const ipv6 =
    nodes.some((e) => e.ip.includes(":")) || dns.some((ip) => ip.includes(":"));
  const peer = account.endpoint_pub_key.replace(/-----[^-]+-----|\s/g, "");
  return stringify(
    {
      "mixed-port": 7890,
      "allow-lan": false,
      mode: "rule",
      ipv6,
      dns: {
        enable: true,
        ipv6,
        "enhanced-mode": settings.resolution,
        nameserver: [...dns],
      },
      proxies: nodes.map((e) => ({
        name: e.name,
        type: "masque",
        server: e.ip,
        port: e.port,
        "private-key": account.private_key,
        "public-key": peer,
        ip: account.ipv4 || undefined,
        ipv6: account.ipv6 || undefined,
        uri: "https://cloudflareaccess.com",
        mtu: 1280,
        udp: true,
        "remote-dns-resolve": true,
        dns: [...dns],
        sni: e.sni,
        ...(e.protocol === "H2"
          ? { network: "h2" }
          : { "congestion-controller": settings.cc }),
      })),
      "proxy-groups": [
        { name: "WARP 选择", type: "select", proxies: ["自动优选", ...names] },
        {
          name: "自动优选",
          type: "url-test",
          url: settings.url,
          interval: settings.interval,
          tolerance: settings.tolerance,
          proxies: names,
        },
      ],
      rules: [
        ...(settings.rule === "中国大陆直连"
          ? ["GEOSITE,cn,DIRECT", "GEOIP,CN,DIRECT"]
          : []),
        "MATCH,WARP 选择",
      ],
    },
    { lineWidth: 0 },
  );
}
