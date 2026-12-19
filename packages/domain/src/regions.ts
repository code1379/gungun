import { resolveTag, type ProxyNode } from "./model";
import type { Catalog, Policy, PolicyGroup, PolicyRule } from "./policy";

export const services = {
  youtube: {
    name: "YouTube",
    region: "HK",
    domains: [
      "youtube.com",
      "youtu.be",
      "youtube-nocookie.com",
      "googlevideo.com",
      "ytimg.com",
      "youtubei.googleapis.com",
      "youtube.googleapis.com",
      "yt.be",
      "yt3.ggpht.com",
      "yt4.ggpht.com",
      "youtubekids.com",
    ],
  },
  ai: {
    name: "国外 AI",
    region: "US",
    domains: [
      "openai.com",
      "chatgpt.com",
      "oaistatic.com",
      "oaiusercontent.com",
      "claude.ai",
      "claude.com",
      "anthropic.com",
      "claudeusercontent.com",
      "gemini.google.com",
      "aistudio.google.com",
      "generativelanguage.googleapis.com",
      "perplexity.ai",
      "grok.com",
      "x.ai",
      "copilot.microsoft.com",
      "mistral.ai",
      "muse.ai",
      "poe.com",
    ],
  },
  cn: { name: "中国大陆", domains: [] },
} as const;
export const serviceKeys = Object.keys(services) as (keyof typeof services)[];
const regions = [
  ["HK", "香港", /香港|🇭🇰|hong[ -]?kong|\bhkg?\d*\b/i],
  ["JP", "日本", /日本|东京|東京|大阪|🇯🇵|\b(jp|jpn|japan|tokyo|osaka)\d*\b/i],
  [
    "US",
    "美国",
    /美国|美國|洛杉矶|西雅图|硅谷|纽约|🇺🇸|\b(us|usa|united states|seattle|los angeles)\d*\b/i,
  ],
  ["SG", "新加坡", /新加坡|狮城|🇸🇬|\b(sg|singapore)\d*\b/i],
  ["TW", "台湾", /台湾|台灣|臺灣|台北|🇹🇼|\b(tw|taiwan)\d*\b/i],
  ["IT", "意大利", /意大利|義大利|米兰|🇮🇹|\b(it|italy)\d*\b/i],
  ["DE", "德国", /德国|德國|法兰克福|🇩🇪|\b(de|germany|frankfurt)\d*\b/i],
  ["KR", "韩国", /韩国|韓國|首尔|🇰🇷|\b(kr|korea|seoul)\d*\b/i],
  ["GB", "英国", /英国|英國|伦敦|🇬🇧|\b(uk|gb|london)\d*\b/i],
  ["AU", "澳大利亚", /澳大利亚|澳洲|悉尼|🇦🇺|\b(au|australia|sydney)\d*\b/i],
  ["CA", "加拿大", /加拿大|🇨🇦|\b(ca|canada)\d*\b/i],
  ["FR", "法国", /法国|巴黎|🇫🇷|\b(fr|france|paris)\d*\b/i],
  ["OTHER", "其他地区", /./],
] as const;

export const regionNames = Object.fromEntries(regions.map(([code, name]) => [code, name]));
export type ServiceConnections = { state: "running" | "stopped" | "unsupported" | "unavailable"; video: string[]; youtube: string[]; ai: string[] };

export function regionOf(node: ProxyNode, data: Catalog) {
  if (
    node.preferredIPSourceId ||
    /剩余|重置|到期|流量|官网|续费|订阅地址|traffic|expire|subscription/i.test(
      node.name,
    )
  )
    return;
  const tag = data.tags.find((t) => t.id === node.tagId);
  for (const name of [tag?.kind === "vps" ? tag.name : "", node.name]) {
    const normalized = name.replaceAll("_", " ");
    const match = regions.find(
      ([code, , pattern]) => code !== "OTHER" && pattern.test(normalized),
    );
    if (match) return match[0];
  }
  return "OTHER";
}

export function regionalMembers(group: PolicyGroup, data: Catalog) {
  const available =
    group.source === "all"
      ? data.nodes
      : data.tags.some((t) => t.id === group.source)
        ? resolveTag(group.source, data.nodes, data.tags)
        : [];
  const tags = new Map(data.tags.map((t) => [t.id, t.kind]));
  const matches = (node: ProxyNode) => {
    const kind = tags.get(node.tagId);
    return (
      (!group.origin || group.origin === kind) &&
      regionOf(node, data) === group.region &&
      (!group.filter ||
        group.filter
          .toLowerCase()
          .split(/[,，]/)
          .some((s) => node.name.toLowerCase().includes(s.trim())))
    );
  };
  const nodes = available.filter(matches);
  const exits = new Set(nodes.map((n) => n.id));
  const refs = [
    ...nodes.map((n) => "node:" + n.id),
    ...data.chains
      .filter((c) => exits.has(c.nodeIds.at(-1)!))
      .map((c) => "chain:" + c.id),
  ];
  const order = new Map(group.priority?.map((id, i) => [id, i]));
  return refs
    .filter((id) => !group.excluded.includes(id))
    .sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
}

export function withRegions(plan: Policy, data: Catalog): Policy {
  const presets = {
    youtube: plan.presets?.youtube ?? { enabled: true, target: "region-HK" },
    ai: plan.presets?.ai ?? { enabled: true, target: "region-US" },
    cn: plan.presets?.cn ?? { enabled: true, target: "DIRECT" },
  };
  const found = new Set<string | undefined>(data.nodes.map((n) => regionOf(n, data)));
  const groups = [...plan.groups];
  for (const [region, label] of regions) {
    const id = "region-" + region;
    if (
      !found.has(region) &&
      !serviceKeys.some((k) => presets[k].target === id)
    )
      continue;
    if (groups.some((g) => g.id === id)) continue;
    let name: string = label;
    while (groups.some((g) => g.name === name)) name += " · 地区";
    groups.push({
      id,
      name,
      region,
      strategy: "url-test",
      source: "all",
      filter: "",
      members: [],
      excluded: [],
      selected: "",
      favorite: false,
    });
  }
  const root = groups.find((g) => g.id === "default");
  if (root?.strategy === "select") {
    const refs = groups
      .filter((g) => g.region && regionalMembers(g, data).length)
      .map((g) => "group:" + g.id);
    const missing = groups.some(
      (g) =>
        g.region &&
        root.selected === "group:" + g.id &&
        !refs.includes(root.selected),
    );
    const fallback = missing
      ? data.nodes.find(
          (n) => regionOf(n, data) && !root.excluded.includes("node:" + n.id),
        )
      : undefined;
    groups[groups.indexOf(root)] = {
      ...root,
      selected: fallback ? "node:" + fallback.id : root.selected,
      members: [
        ...new Set([
          ...root.members.filter(
            (ref) => !groups.some((g) => g.region && ref === "group:" + g.id),
          ),
          ...refs,
        ]),
      ],
    };
  }
  // Only prune untouched, generated regions. The default group's generated
  // links were refreshed above. Other references must survive a missing exit.
  const referenced = new Set([
    plan.global,
    ...plan.rules.map(r => r.target),
    ...serviceKeys.map(k => presets[k].target),
  ]);
  for (const g of groups) {
    for (const ref of [g.selected, ...g.members, ...g.excluded, ...(g.priority ?? []), g.gate?.frontId]) {
      if (ref?.startsWith("group:")) referenced.add(ref.slice(6));
    }
  }
  const retained = groups.filter(g => {
    if (!g.region || g.id !== "region-" + g.region || referenced.has(g.id)) return true;
    if (g.name !== regionNames[g.region] || g.favorite || g.strategy !== "url-test" ||
        g.source !== "all" || g.filter || g.origin || g.selected || g.gate ||
        g.members.length || g.excluded.length || g.priority?.length) return true;
    return found.has(g.region);
  });
  return { ...plan, groups: retained, presets };
}

export function policyRules(plan: Policy): PolicyRule[] {
  const custom = plan.rules.filter(rule => rule.enabled !== false).flatMap(({ additionalDomains, ...rule }) => [
    rule,
    ...(additionalDomains ?? []).map((value, i) => ({ ...rule, id: rule.id + "-" + i, value })),
  ]);
  const rules: PolicyRule[] = [...custom];
  for (const key of serviceKeys) {
    if (key === "cn") continue;
    const preset = plan.presets?.[key];
    if (!preset?.enabled) continue;
    for (const value of preset.domains ?? services[key].domains) {
      if (
        custom.some(
          (r) =>
            r.type === "suffix" &&
            (value === r.value || value.endsWith("." + r.value)),
        )
      )
        continue;
      rules.push({
        id: key + "-" + rules.length,
        type: "suffix",
        value,
        target: preset.target,
      });
    }
  }
  return rules;
}
