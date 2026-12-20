import { masqueOutbound } from "@gungun/domain";
import { stringify } from "yaml";
import { z } from "zod";
import type { Account, Endpoint } from "./warp-account";
import {
  dnsOptions,
  randomSni,
  ruleOptions,
  ccOptions,
  usesIPv6,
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
  rule: z.enum(ruleOptions),
  resolution: z.enum(["fake-ip", "redir-host"]),
  cc: z.enum(ccOptions),
  interval: z.number().int().min(60).max(3600),
  tolerance: z.number().int().min(0).max(500),
});

export function endpointName(
  kind: Account["type"],
  e: Endpoint,
  region = e.region,
) {
  return [
    kind === "WARP" ? "WARP" : "ZT",
    e.protocol,
    region,
    e.ip.includes(":") ? "[" + e.ip + "]" : e.ip,
    e.port,
  ]
    .filter(Boolean)
    .join(" · ");
}
export function generateNodes(
  pool: Endpoint[],
  kind: Account["type"],
  settings: ExportSettings,
) {
  return pool.map((e) => {
    const name = endpointName(kind, e);
    const sni =
      settings.sni === "账户默认"
        ? kind === "WARP"
          ? "consumer-masque.cloudflareclient.com"
          : "zt-masque.cloudflareclient.com"
        : settings.sni === "随机组合"
          ? randomSni[Math.floor(Math.random() * randomSni.length)]
          : settings.sni;
    return { ...e, sni, name, dns: [...dnsOptions[settings.dns]] };
  });
}
export type Generated = ReturnType<typeof generateNodes>[number];

function routing(rule: ExportSettings["rule"]) {
  if (rule === "全部代理") return {};
  if (rule === "中国大陆直连") return {};
  const cdn = "https://cdn.jsdelivr.net/gh/";
  const meta = cdn + "MetaCubeX/meta-rules-dat@release/";
  const sources = {
    [ruleOptions[0]]: cdn + "Loyalsoldier/v2ray-rules-dat@release/",
    [ruleOptions[1]]: meta,
    [ruleOptions[2]]: cdn + "DustinWin/ruleset_geodata@mihomo-geodata/",
    [ruleOptions[3]]: meta,
    [ruleOptions[4]]:
      "https://github.com/Loyalsoldier/v2ray-rules-dat/releases/latest/download/",
  };
  const base = sources[rule];
  return {
    "geodata-mode": true,
    "geox-url": {
      geoip:
        base +
        ([ruleOptions[1], ruleOptions[2]].some((x) => x === rule)
          ? "geoip-lite.dat"
          : "geoip.dat"),
      geosite: base + "geosite.dat",
      ...(rule === ruleOptions[3]
        ? { mmdb: meta + "country-lite.mmdb", asn: meta + "GeoLite2-ASN.mmdb" }
        : {}),
    },
    "rule-providers": {
      cn: {
        type: "http",
        behavior: "domain",
        format: "mrs",
        interval: 86400,
        path: "./ruleset/cn.mrs",
        url: cdn + "MetaCubeX/meta-rules-dat@meta/geo/geosite/cn.mrs",
      },
    },
  };
}
export function buildWarpYaml(
  account: Account,
  nodes: Generated[],
  settings: ExportSettings,
) {
  if (!nodes.length) throw new Error("请先生成节点配置");
  const names = nodes.map((n) => n.name);
  const dns = [...dnsOptions[settings.dns]];
  const ipv6 = usesIPv6(
    dns,
    nodes.map((e) => e.ip),
  );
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
      proxies: nodes.map((e) =>
        masqueOutbound(account, { ...e, dns, cc: settings.cc }),
      ),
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
      ...routing(settings.rule),
      rules: [
        ...(settings.rule === "中国大陆直连"
          ? ["GEOSITE,cn,DIRECT", "GEOIP,CN,DIRECT"]
          : settings.rule === "全部代理"
            ? []
            : [
                "RULE-SET,cn,DIRECT",
                "GEOSITE,cn,DIRECT",
                "GEOIP,CN,DIRECT,no-resolve",
              ]),
        "MATCH,WARP 选择",
      ],
    },
    { lineWidth: 0 },
  );
}
