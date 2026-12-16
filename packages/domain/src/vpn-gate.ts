import { parse } from "yaml";
import { z } from "zod";
import { hostSchema, portSchema, settingsDefaults, type ProxyNode } from "./model";
import { toMihomo } from "./mihomo";

export const vpnGateExitSchema = z.enum(["JP", "KR", "auto"]);
export type VpnGateExit = z.infer<typeof vpnGateExitSchema>;
export const vpnGateExitNames: Record<VpnGateExit, string> = {
  JP: "日本家宽", KR: "韩国家宽", auto: "总出口",
};
const countries = ["JP", "KR"] as const;
export const vpnGateCountrySchema = z.enum(countries);
export type VpnGateCountry = z.infer<typeof vpnGateCountrySchema>;
const autoGroup = (country: VpnGateCountry) => `${vpnGateExitNames[country]} · 自动切换`;
const certificate = z.string().trim().max(65536).regex(/^-----BEGIN CERTIFICATE-----\r?\n[\s\S]+\r?\n-----END CERTIFICATE-----$/);
const privateKey = z.string().trim().max(65536).regex(/^-----BEGIN ((?:RSA |EC )?PRIVATE KEY)-----\r?\n[\s\S]+\r?\n-----END \1-----$/);
const cipher = z.enum(["AES-CBC", "AES-128-CBC", "AES-256-CBC", "AES-128-GCM", "AES-256-GCM", "CHACHA20-POLY1305"]);
const proxySchema = z.object({
  name: z.string().max(120),
  type: z.literal("openvpn"),
  server: hostSchema,
  port: portSchema,
  proto: z.string().regex(/^tcp[46]?(?:-client)?$/).transform(() => "tcp" as const),
  username: z.literal("vpn"),
  password: z.literal("vpn"),
  ca: certificate,
  cert: certificate.optional(),
  key: privateKey.optional(),
  cipher: cipher.optional(),
  "data-ciphers": z.array(cipher).max(8).optional(),
  "data-ciphers-fallback": cipher.optional(),
  auth: z.enum(["MD5", "SHA1", "SHA256", "SHA384", "SHA512"]).optional(),
  "comp-lzo": z.literal("no").default("no"),
}).refine((node) => !!node.cert === !!node.key);
const statSchema = z.object({
  host: z.string().optional(),
  name: z.string(), server: hostSchema, port: portSchema,
  speed_mbps: z.number().nonnegative(), sessions: z.number().int().nonnegative(),
  tier: z.enum(["main", "spare"]).optional(),
});
type Stats = z.infer<typeof statSchema>;
export type Candidate = { country: string; proxy: z.infer<typeof proxySchema>; stats?: Stats };
const candidateId = (proxy: Candidate["proxy"]) => `${proxy.server.toLowerCase()}:${proxy.port}`;
export type VpnGateProfile = {
  frontId: string;
  updatedAt: string;
  candidates: Candidate[];
  manual?: Partial<Record<VpnGateCountry, string>>;
};
export type VpnGateRoute = { profile: VpnGateProfile; exit: VpnGateExit };
export type VpnGateSummary = ReturnType<typeof vpnGateSummary>;
export const vpnGateMaxBytes = 2 * 1024 * 1024;
export const vpnGateHealthCheck = { url: "https://1.1.1.1/cdn-cgi/trace", "expected-status": 200, timeout: 10000 };

function parseStats(text: string, limit:number): Map<string, Stats> {
  // The upstream generator writes the candidate report as a JSON array on stderr.
  for (const line of [text.trim(), ...text.split(/\r?\n/).filter((line) => line.startsWith("["))]) {
    let records: unknown;
    try { records = JSON.parse(line); } catch { continue; }
    const report = z.array(statSchema).max(limit).safeParse(records);
    if (report.success) return new Map(report.data.map((entry) => [entry.name, entry]));
  }
  throw new Error("统计文件需要包含 vpngate-auto-sub 输出的节点报告 JSON 数组");
}

export function parseVpnGate(text: string, report?: string, allowed:readonly string[]=countries,limit=256) {
  let document: unknown;
  try { document = parse(text, { maxAliasCount: 20 }); } catch { throw new Error("无法读取 VPN Gate YAML"); }
  const source = z.object({ proxies: z.array(z.unknown()).max(limit) }).safeParse(document);
  if (!source.success) throw new Error("请选择包含 proxies 的 vpngate-auto-sub 节点文件");
  const stats = report === undefined ? undefined : parseStats(report,limit);
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const entry of source.data.proxies) {
    const result = proxySchema.safeParse(entry);
    if (!result.success) continue;
    const proxy = result.data;
    const country = allowed.find((code) => proxy.name.startsWith(`${code}-`));
    const endpoint = candidateId(proxy);
    if (!country || seen.has(endpoint)) continue;
    seen.add(endpoint);
    const details = stats?.get(proxy.name);
    candidates.push({ country, proxy, stats: details?.server === proxy.server && details.port === proxy.port ? details : undefined });
  }
  if (!candidates.length) throw new Error("未找到可用的 TCP OpenVPN 节点，请使用 --tcp-only 生成文件");
  if (stats && !candidates.some((node) => node.stats)) throw new Error("统计报告与此节点文件不匹配");
  return candidates;
}

function rankedPool(profile: VpnGateProfile, country: VpnGateCountry) {
  return profile.candidates.filter((node) => node.country === country).sort((a, b) => {
    const spare = (node: Candidate) => node.stats?.tier === "spare" || node.proxy.name.endsWith("·备胎-已标记");
    const tier = Number(spare(a)) - Number(spare(b));
    if (tier) return tier;
    if (!a.stats || !b.stats) return Number(!a.stats) - Number(!b.stats);
    // Reported speed divided by active sessions plus this prospective client.
    return b.stats.speed_mbps / (b.stats.sessions + 1) - a.stats.speed_mbps / (a.stats.sessions + 1);
  });
}

export function vpnGateSummary(profile: VpnGateProfile) {
  const list = (country: VpnGateCountry) => rankedPool(profile, country).map(({ proxy, stats }) => ({
    id: candidateId(proxy), name: proxy.name,
    speedMbps: stats?.speed_mbps, sessions: stats?.sessions,
  }));
  const manual: NonNullable<VpnGateProfile["manual"]> = profile.manual ?? {};
  return { frontId: profile.frontId, updatedAt: profile.updatedAt, manual, JP: list("JP"), KR: list("KR") };
}

export function vpnGateConfig(profile: VpnGateProfile, front: ProxyNode, exit: VpnGateExit, port = settingsDefaults.localProxyPort) {
  const frontName = "VPN Gate 前置";
  const selector = "日韩出口选择";
  const proxies: Record<string, unknown>[] = [toMihomo(front, frontName)];
  const pools = countries.map((country) => rankedPool(profile, country).map(({ proxy }, index) => {
    const name = `VPN Gate ${country} ${index + 1}`;
    proxies.push({ ...proxy, name, udp: false, "dialer-proxy": frontName });
    return { name, id: candidateId(proxy) };
  }));
  const fallback = (name: string, members: string[]) => ({
    name, type: "fallback" as const, ...vpnGateHealthCheck,
    interval: 30, lazy: false, "max-failed-times": 1, proxies: [...members, "REJECT"],
  });
  const selected = vpnGateExitNames[exit];
  const groupNames = pools.map((pool) => pool.map(({ name }) => name));
  const select = (name: string, defaultSelected: string, members: string[]) => ({
    name, type: "select" as const, "default-selected": defaultSelected,
    proxies: [defaultSelected, ...members.filter((member) => member !== defaultSelected)],
  });
  const countryGroups = countries.map((country, index) => {
    const automatic = autoGroup(country);
    const pinned = profile.manual?.[country];
    const chosen = pinned ? pools[index].find(({ id }) => id === pinned)?.name ?? "REJECT" : automatic;
    return select(vpnGateExitNames[country], chosen, [automatic, ...groupNames[index]]);
  });
  return {
    "mixed-port": port, "allow-lan": false, "bind-address": "127.0.0.1", mode: "rule", "log-level": "warning",
    dns: {
      enable: true, ipv6: false,
      nameserver: [`https://1.1.1.1/dns-query#${selector}`, `https://8.8.8.8/dns-query#${selector}`],
      // Resolve proxy endpoints independently so bootstrapping a tunnel cannot depend on that tunnel.
      "proxy-server-nameserver": ["system"],
    },
    proxies,
    "proxy-groups": [
      ...countryGroups,
      ...countries.map((country, index) => fallback(autoGroup(country), groupNames[index])),
      fallback(vpnGateExitNames.auto, [...groupNames.flat(), frontName]),
      select(selector, selected, [...Object.values(vpnGateExitNames), frontName]),
    ],
    rules: [`MATCH,${selector}`, "MATCH,REJECT"],
  };
}

export function orderVpnGateExport(config: ReturnType<typeof vpnGateConfig>, exit: VpnGateExit, reachable: ReadonlySet<string>) {
  const selected = vpnGateExitNames[exit];
  const policy = config["proxy-groups"].find((group) => group.name === selected)!;
  const outbound = policy.type === "select" ? policy["default-selected"] : selected;
  const automatic = config["proxy-groups"].find((group) => group.type === "fallback" && group.name === outbound);
  if (!automatic && !reachable.has(outbound)) throw new Error(`${selected}手动指定的节点未通过测速，未更新导出文件`);
  const groups = config["proxy-groups"].map((group) => {
    if (group.type !== "fallback") return group;
    const healthy = group.proxies.filter((name) => reachable.has(name) && name !== "REJECT");
    if (!healthy.length && group === automatic)
      throw new Error(`${selected}本轮实测没有可用节点，未更新导出文件`);
    // Mihomo uses the first member before checks finish and when every check fails.
    const unverified = group.proxies.filter((name) => name !== "REJECT" && !reachable.has(name));
    return { ...group, proxies: healthy.length ? [...healthy, ...unverified, "REJECT"] : ["REJECT", ...unverified] };
  });
  return { ...config, profile: { "store-selected": false }, "proxy-groups": groups };
}
