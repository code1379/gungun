import { chinaProviders, chinaSingBoxRules, matchesChina, type ChinaRules } from "./china";
import { policyRules, regionalMembers, serviceKeys, regionOf, regionNames } from "./regions";
import { z } from "zod";
import {
  resolveTag,
  type ActiveProxy,
  type Chain,
  type LocalCore,
  type ProxyNode,
  type Tag,
} from "./model";
import { vpnGateHealthCheck, type Candidate } from "./vpn-gate";
import { mihomoConfig } from "./mihomo";
import { singboxConfig } from "./singbox";

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const ref = z.string().min(1).max(256);
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    "请填写域名，不含协议、路径和通配符",
  );
export const gateFilterSchema = z.enum([
  "all",
  "residential",
  "exclude-public",
]);
export type GateFilter = z.infer<typeof gateFilterSchema>;
export type GateClass = "residential" | "public" | "unknown";
export function classifyGate(node: Candidate): GateClass {
  const host =
    node.stats?.host ??
    (node.proxy.name ?? "").replace(/^[A-Z]{2}-[0-9]+-/, "");
  if (/^(public-vpn|pubvpn)/i.test(host)) return "public";
  return /^vpn(?:[0-9]{5,}|v[0-9]+)/i.test(host) ? "residential" : "unknown";
}
export function acceptsGate(
  filter: GateFilter = "all",
  kind: GateClass = "unknown",
) {
  return (
    filter === "all" ||
    (filter === "residential" ? kind === "residential" : kind !== "public")
  );
}
export function gateRankKey(
  country: string,
  filter: GateFilter = "all",
  speed = false,
) {
  return (
    country +
    (filter === "all" ? "" : ":" + filter) +
    (speed ? ":download" : "")
  );
}
export const policyGroupSchema = z.object({
  id: key,
  name: z.string().trim().min(1).max(80),
  strategy: z.enum(["select", "url-test", "fallback", "load-balance"]),
  region: z.string().regex(/^[A-Z]{2}$|^OTHER$/).optional(),
  priority: z.array(ref).max(10000).optional(),
  origin: z.enum(["vps","subscription"]).optional(),
  source: z.string().max(200),
  filter: z.string().max(100),
  members: z.array(ref).max(10000),
  excluded: z.array(ref).max(10000).default([]),
  selected: z.string().max(256),
  gate: z
    .object({
      frontId: ref,
      routing: z.enum(["url-test", "fallback"]).optional(),
      filter: gateFilterSchema.optional(),
      pinned: z.string().min(1).max(300).optional(),
      country: z.string().regex(/^[A-Z]{2}$/),
      metric: z.enum(["latency", "download"]),
    })
    .optional(),
  favorite: z.boolean().default(false),
});
const preset = z.object({
  enabled: z.boolean(),
  target: key,
  domains: z.array(domain).min(1, "至少保留一个域名，或直接关闭该规则")
    .max(500, "最多支持 500 个域名").optional(),
});
export const policySchema = z.object({
  presets: z.object({ youtube: preset, ai: preset, cn: preset.omit({ domains: true }).default({ enabled: true, target: "DIRECT" }) }).optional(),
  mode: z.enum(["rule", "global", "direct"]),
  groups: z.array(policyGroupSchema).min(1).max(100),
  global: key,
  rules: z
    .array(
      z.object({
        id: key,
        type: z.enum(["domain", "suffix"]),
        enabled: z.boolean().optional(),
        name: z.string().trim().max(80).optional(),
        value: domain,
        additionalDomains: z.array(domain).max(499).optional(),
        target: z.union([key,z.string().max(256).regex(/^node:.+$/)]),
      }),
    )
    .max(1000),
});
export type Policy = z.infer<typeof policySchema>;
export type PolicyGroup = Policy["groups"][number];
export type PolicyRule = Policy["rules"][number];
export type Catalog = { nodes: ProxyNode[]; chains: Chain[]; tags: Tag[] };
export type Entry = {
  nodeId: string;
  address: string;
  mode: "fixed" | "auto";
  profile: string;
};
export type GateScore = {
  address: string;
  latencyMs: number;
  speedMBps: number | null;
};
export const gateGroupLimit = 8;
export const gateSampleBytes = 1_000_000;
export const gateDownloadTimeout = 10000;
export function isProbeTimeout(error: string) {
  return /curl: \(28\)|timed?\s*out|ETIMEDOUT|deadline exceeded|超时/i.test(
    error,
  );
}
export type GateProbe = {
  running: boolean;
  items: Record<
    string,
    {
      state:
        | "queued"
        | "running"
        | "waiting"
        | "downloading"
        | "done"
        | "failed"
        | "cancelled";
      score?: GateScore;
      error?: string;
    }
  >;
};
export type GateSelections = Record<
  string,
  { address: string; routing: "url-test" | "fallback" }
>;
export type GateSummary = {
  names?: Record<string, string>;
  source?: string;
  classes?: Record<string, GateClass>;
  probes?: Record<string, GateProbe>;
  probeMessages?: Record<string, string>;
  frontId: string;
  updatedAt: string;
  countries: Record<string, string[]>;
  results: Record<string, { testedAt: string; scores: GateScore[] }>;
};
export type GateSource = (
  front: ProxyNode,
  country: string,
  filter?: GateFilter,
) => { candidates: Candidate[]; scores: GateScore[]; latency?: GateScore[] };
// Older groups coupled the test metric to the core's routing strategy.
export function gateRouting(gate: NonNullable<PolicyGroup["gate"]>) {
  return gate.routing ?? (gate.metric === "download" ? "fallback" : "url-test");
}
export function gateAddress(c: Candidate) {
  return c.proxy.server + ":" + c.proxy.port;
}
export type Member = { id: string; name: string; detail: string };
export function defaultPolicy(): Policy {
  return {
    mode: "rule",
    global: "default",
    rules: [],
    groups: [
      {
        id: "default",
        name: "默认代理",
        strategy: "select",
        source: "all",
        filter: "",
        members: [],
        excluded: [],
        selected: "",
        favorite: true,
      },
    ],
  };
}
export function policyMembers(group: PolicyGroup, data: Catalog) {
  if (group.gate) return [];
  if (group.region) return regionalMembers(group,data);
  const members = new Set<string>();
  if (group.source) {
    const words = group.filter
      .toLowerCase()
      .split(/[,，]/)
      .map((w) => w.trim())
      .filter(Boolean);
    for (const node of resolveTag(group.source, data.nodes, data.tags)) {
      if (
        node.preferredIPSourceId ||
        /剩余流量|套餐到期|下次重置/.test(node.name)
      )
        continue;
      if (
        !words.length ||
        words.some((w) => node.name.toLowerCase().includes(w))
      )
        members.add("node:" + node.id);
    }
  }
  for (const id of group.members) members.add(id);
  for (const id of group.excluded) members.delete(id);
  return [...members];
}
export function syncDefaultSelection(plan: Policy, active: ActiveProxy | null | undefined, data: Catalog): Policy {
  return selectionPolicy(plan, active, data) ?? plan;
}

// An already selected member can still require activation of the policy.
export function selectionPolicy(plan: Policy, active: ActiveProxy | null | undefined, data: Catalog): Policy | undefined {
  if (!active || (active.kind !== "node" && active.kind !== "chain")) return undefined;
  const root = plan.groups.find(g => g.id === "default");
  const selected = active.kind + ":" + active.id;
  if (!root || root.strategy !== "select" || root.gate) return undefined;
  try {
    if (!policyMembers(root, data).includes(selected)) return undefined;
  } catch {
    // A broken tag in an inactive plan must not prevent single-node use.
    return undefined;
  }
  if (root.selected === selected) return plan;
  return { ...plan, groups: plan.groups.map(g => g === root ? { ...g, selected } : g) };
}

export function policyMatch(plan: Policy, host: string, chinaMatch?: boolean) {
  if (plan.mode === "direct") return "DIRECT";
  if (plan.mode === "global") return plan.global;
  const name = host.trim().toLowerCase().replace(/\.$/, "");
  return (
    policyRules(plan).find(
      (r) =>
        name === r.value ||
        (r.type === "suffix" && name.endsWith("." + r.value)),
    )?.target ?? (plan.presets?.cn?.enabled && (chinaMatch ?? matchesChina(name)) ? plan.presets.cn.target : "default")
  );
}
export function validatePolicy(plan: Policy) {
  const groups = new Map(plan.groups.map((g) => [g.id, g]));
  if (
    !groups.has("default") ||
    groups.size !== plan.groups.length ||
    groups.has("DIRECT") ||
    groups.has("REJECT")
  )
    throw new Error("默认代理缺失或代理组标识重复");
  if (new Set(plan.groups.map((g) => g.name)).size !== groups.size)
    throw new Error("代理组名称不能重复");
  const done = new Set<string>();
  function visit(id: string, path: string[]) {
    if (done.has(id)) return;
    const g = groups.get(id);
    if (!g) throw new Error("仍有策略引用已删除的代理组，请先修改引用");
    if (path.includes(id))
      throw new Error(
        "代理组循环引用 · " +
          [...path, id].map((k) => groups.get(k)?.name).join(" → "),
      );
    for (const m of g.members)
      if (m.startsWith("group:")) visit(m.slice(6), [...path, id]);
    done.add(id);
  }
  for (const g of plan.groups) visit(g.id, []);
  visit(plan.global, []);
  if (plan.presets) for (const key of serviceKeys) {
    const target = plan.presets[key]?.target;
    if (key === "cn" && (!target || target === "DIRECT")) continue;
    visit(target, []);
  }
  const seen = new Set<string>();
  for (const r of plan.rules) {
    if (!r.target.startsWith("node:") && !["DIRECT", "REJECT"].includes(r.target)) visit(r.target, []);
    for (const value of [r.value, ...(r.additionalDomains ?? [])]) {
      const id = r.type + ":" + value;
      if (seen.has(id)) throw new Error("重复规则 · " + value);
      seen.add(id);
      if (seen.size > 1000) throw new Error("自定义规则最多支持 1000 个域名");
    }
  }
}

// OpenVPN resolves the destination locally. Resolve over its front to avoid
// poisoned system answers and a second cold VPN dial within the DNS deadline.
export function gatePolicyDns(
  fronts: Map<string, string>,
  fallback: string,
  rules: PolicyRule[],
) {
  const servers = (target: string) => {
    const via = fronts.get(target);
    return via
      ? ["https://1.1.1.1/dns-query#" + via, "https://8.8.8.8/dns-query#" + via]
      : ["system"];
  };
  const policy: Record<string, string[]> = Object.create(null);
  const suffixes = new Set<string>();
  for (const rule of rules) {
    const labels = rule.value.split(".");
    // An earlier suffix rule already owns all of its descendants.
    if (labels.some((_, i) => suffixes.has(labels.slice(i).join("."))))
      continue;
    if (rule.type === "suffix") suffixes.add(rule.value);
    policy[(rule.type === "suffix" ? "+." : "") + rule.value] = servers(
      rule.target,
    );
  }
  return {
    enable: true,
    ipv6: false,
    nameserver: servers(fallback),
    "proxy-server-nameserver": ["system"],
    "direct-nameserver": ["system"],
    ...(Object.keys(policy).length ? { "nameserver-policy": policy } : {}),
  };
}
export function compilePolicy(
  plan: Policy,
  data: Catalog,
  engine: LocalCore,
  port: number,
  url: string,
  gateSource?: GateSource,
  china?: ChinaRules,
) {
  validatePolicy(plan);
  const mihomo = engine === "mihomo";
  const proxies: Record<string, unknown>[] = [];
  const groups: Record<string, unknown>[] = [];
  const names = new Map<string, string>();
  const exitRefs:Record<string,string>={};
  const exitLabels: Record<string,string> = { DIRECT: "直连" };
  const used = new Set<string>();
  const gates = new Set<string>();
  const gateTargets = new Map<string, string>();
  const nodeMap = new Map(data.nodes.map((n) => [n.id, n]));
  const chainMap = new Map(data.chains.map((c) => [c.id, c]));
  function member(ref: string): string {
    if (ref === "DIRECT") return "DIRECT";
    if (ref.startsWith("group:")) return group(ref.slice(6));
    const known = names.get(ref);
    if (known) return known;
    const chain = ref.startsWith("chain:")
      ? chainMap.get(ref.slice(6))
      : undefined;
    const node = ref.startsWith("node:")
      ? nodeMap.get(ref.slice(5))
      : undefined;
    if (!chain && !node) throw new Error("成员已失效，请重新选择节点或链路");
    const nodes = node ? [node] : data.nodes;
    for (const id of chain?.nodeIds ?? [node!.id]) used.add(id);
    const parts: Record<string, unknown>[] = mihomo
      ? mihomoConfig(nodes, chain, port).proxies
      : singboxConfig(nodes, chain, port).outbounds;
    let last = "";
    for (const part of parts) {
      const name = "path-" + proxies.length;
      part[mihomo ? "name" : "tag"] = name;
      if (last) part[mihomo ? "dialer-proxy" : "detour"] = last;
      proxies.push(part);
      last = name;
    }
    const exit = node ?? nodeMap.get(chain!.nodeIds.at(-1)!)!;
    const region = regionOf(exit, data);
    exitRefs[last]=ref;
    exitLabels[last] = [region && region !== "OTHER" ? regionNames[region] : "", chain?.name, exit.name].filter(Boolean).join(" · ");
    names.set(ref, last);
    return last;
  }
  const resolving = new Set<string>();
  function group(id: string): string {
    if (resolving.has(id)) throw new Error("代理组回退形成循环，请检查默认出口");
    resolving.add(id);
    try { return buildGroup(id); } finally { resolving.delete(id); }
  }
  function buildGroup(id: string): string {
    if (id === "DIRECT" || id === "REJECT") return id;
    const known = names.get("group:" + id);
    if (known) return known;
    const g = plan.groups.find((x) => x.id === id)!;
    if (g.gate) {
      if (!mihomo) throw new Error("VPN Gate 需要 Mihomo");
      const { frontId, country, metric, pinned } = g.gate;
      const front = nodeMap.get(frontId);
      if (!front || front.preferredIPSourceId || !gateSource)
        throw new Error(g.name + " 的前置节点已失效");
      const via = member("node:" + front.id);
      const pool = gateSource(front, country, g.gate.filter);
      const candidates = pool.candidates.filter(
        (c) =>
          c.country === country && acceptsGate(g.gate?.filter, classifyGate(c)),
      );
      if (!candidates.length)
        throw new Error(g.name + " 暂无可用出口，请刷新清单");
      gates.add(frontId);
      const name = "policy-" + id;
      const ranked =
        metric === "download"
          ? pool.scores
              .filter((r) => r.speedMBps !== null && r.speedMBps > 0)
              .sort((a, b) => b.speedMBps! - a.speedMBps!)
          : [...(pool.latency ?? [])].sort((a, b) => a.latencyMs - b.latencyMs);
      const sorted = pinned
        ? candidates.filter((c) => gateAddress(c) === pinned)
        : ranked
            .flatMap((score) =>
              candidates.filter((c) => gateAddress(c) === score.address),
            )
            .slice(0, gateGroupLimit);
      if (!sorted.length)
        throw new Error(
          g.name +
            (pinned
              ? " 固定出口已移出清单，请重新选择出口"
              : " 请先通过当前前置完成整链测速"),
        );
      const targets = sorted.map((c, index) => {
        const hop = name + "-gate-" + index;
        exitLabels[hop] = g.name + " · " + (c.proxy.name || gateAddress(c));
        proxies.push({
          ...c.proxy,
          name: hop,
          udp: false,
          "dialer-proxy": via,
        });
        return hop;
      });
      gateTargets.set(pinned ? targets[0] : name, via);
      if (pinned) {
        names.set("group:" + id, targets[0]);
        return targets[0];
      }
      groups.push({
        name,
        type: gateRouting(g.gate),
        proxies: targets,
        ...vpnGateHealthCheck,
        interval: 30,
        lazy: false,
        "max-failed-times": 1,
      });
      names.set("group:" + id, name);
      return name;
    }
    const refs = policyMembers(g, data).filter(ref => {
      if (!ref.startsWith("group:")) return true;
      const child = plan.groups.find(item => ref === "group:" + item.id);
      return !child?.region || policyMembers(child, data).length > 0;
    });
    if (!refs.length && (g.region || (g.id !== "default" && g.members.some(ref => plan.groups.some(child => child.region && ref === "group:" + child.id))))) {
      if (resolving.has("default")) throw new Error("默认代理没有可用出口，请重新选择");
      return group("default");
    }
    if (!refs.length) throw new Error(g.name + " 暂无成员");
    let name = "policy-" + id;
    const strategy = g.region && g.strategy === "select" && !refs.includes(g.selected) ? "url-test" : g.strategy;
    if (strategy === "select") {
      if (!refs.includes(g.selected))
        throw new Error("请为「" + g.name + "」选择有效成员");
      name = member(g.selected);
    } else {
      if (!mihomo && strategy !== "url-test")
        throw new Error(g.name + " 的策略需要 Mihomo");
      const targets = [...new Set(refs.map(member))];
      groups.push(
        mihomo
          ? {
              name,
              type: strategy,
              proxies: targets,
              url,
              interval: 300,
              ...(strategy === "url-test" ? { tolerance: 50 } : {}),
              ...(strategy === "load-balance"
                ? { strategy: "consistent-hashing" }
                : {}),
            }
          : {
              type: "urltest",
              tag: name,
              outbounds: targets,
              url,
              interval: "5m",
              tolerance: 50,
            },
      );
    }
    names.set("group:" + id, name);
    return name;
  }
  const last =
    plan.mode === "direct"
      ? "DIRECT"
      : group(plan.mode === "global" ? plan.global : "default");
  const rules =
    plan.mode === "rule"
      ? policyRules(plan).map((r) => ({ ...r, target: r.target.startsWith("node:") ? member(r.target) : group(r.target) }))
      : [];
  const cn = plan.mode === "rule" && plan.presets?.cn?.enabled
    ? group(plan.presets.cn.target) : undefined;
  const config: Record<string, unknown> = mihomo
    ? {
        "mixed-port": port,
        "allow-lan": false,
        "bind-address": "127.0.0.1",
        "log-level": "warning",
        mode: "rule",
        ...(gateTargets.size
          ? { dns: gatePolicyDns(gateTargets, last, rules) }
          : {}),
        ...(proxies.some((p) => p.type === "wireguard" && p.ipv6)
          ? { ipv6: true }
          : {}),
        proxies,
        "proxy-groups": groups,
        ...(cn ? { "rule-providers": chinaProviders(china) } : {}),
        rules: [
          ...rules.map((r) =>
            [
              r.type === "domain" ? "DOMAIN" : "DOMAIN-SUFFIX",
              r.value,
              r.target,
            ].join(","),
          ),
          ...(cn ? [`RULE-SET,cn-domain,${cn}`, `RULE-SET,cn-ip,${cn},no-resolve`] : []),
          "MATCH," + last,
        ],
      }
    : {
        log: { level: "warn", timestamp: true },
        dns: { servers: [{ type: "local", tag: "local" }] },
        inbounds: [
          {
            type: "mixed",
            tag: "gungun",
            listen: "127.0.0.1",
            listen_port: port,
          },
        ],
        outbounds: [{ type: "direct", tag: "DIRECT" }, ...proxies, ...groups],
        route: {
          default_domain_resolver: "local",
          final: last,
          rules: [...rules.map((r) => ({
            [r.type === "domain" ? "domain" : "domain_suffix"]: [r.value],
            ...(r.target === "REJECT"
              ? { action: "reject" }
              : { action: "route", outbound: r.target }),
          })), ...(cn ? chinaSingBoxRules(cn, china) : [])],
        },
      };
  return {
    config,
    exitLabels,exitRefs,
    gates: [...gates],
    secrets: proxies.flatMap((p) =>
      typeof p.key === "string" ? p.key.split(/\r?\n/) : [],
    ),
    nodes: [...used].map((id) => nodeMap.get(id)!),
  };
}
