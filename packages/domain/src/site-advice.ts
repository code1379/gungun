import adList from "./site-ads.json";
import { regionOf, regionNames } from "./regions";
import { policyMembers, type Catalog, type Policy } from "./policy";

const ads = new Set([
  ...adList,
  "imasdk.googleapis.com",
  "pagead2.googlesyndication.com",
  "+.googletagmanager.com",
  "+.googlesyndication.com",
  "+.cloudflareinsights.com",
  "+.clarity.ms",
  "+.sentry.io",
  "+.hotjar.com",
  "+.segment.io",
  "+.mixpanel.com",
  "+.scorecardresearch.com",
  "+.app-measurement.com",
  "+.bugsnag.com",
  "+.newrelic.com",
]);
export function isSiteTracker(host: string) {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  return (
    ads.has(labels.join(".")) ||
    labels.some((_, i) => ads.has("+." + labels.slice(i).join(".")))
  );
}

export type SiteKind = "video" | "api" | "page" | "static";
export function siteKind(site: CapturedSite): SiteKind {
  if (site.kinds.includes("音视频")) return "video";
  if (site.kinds.includes("主站") || site.kinds.includes("页面")) return "page";
  return site.kinds.includes("接口") ? "api" : "static";
}
export type ProbeStatus = {
  tcp: boolean;
  tlsMs?: number;
  code?: number;
  error?: string;
};
export type MediaMeasurement = { speeds: number[]; reason?: string };
export interface SiteResult {
  currentMedia?: MediaMeasurement;
  kind?: SiteKind;
  currentStatus?: ProbeStatus[];
  host: string;
  currentName: string;
  current: number[];
  candidates: {
    groupId: string;
    group: string;
    node: string;
    samples: number[];
    status?: ProbeStatus[];
    media?: MediaMeasurement;
    sameRoute?: boolean;
  }[];
  best?: string;
  recommended?: string;
}

export function siteHost(input: string) {
  const value = input.trim();
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : "https://" + value);
  } catch {
    throw new Error("请输入有效的网址或域名");
  }
  if (url.username || url.password || url.port || value.includes("\\"))
    throw new Error("网址不能包含凭据或自定义端口");
  const host = url.hostname.replace(/\.$/, "");
  if (
    host.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) ||
    /\.(?:local|localhost|internal|home|lan|arpa|invalid|test|onion)$/.test(
      host,
    )
  )
    throw new Error("请输入公网域名，不含协议、端口或路径");
  return host;
}

// A dynamic strategy can change exits between requests. Only reuse known selections.
export function selectedSiteRoute(
  plan: Policy,
  data: Catalog,
  current: string,
) {
  if(current.startsWith("node:"))return current;
  const seen = new Set<string>();
  let group = plan.groups.find((g) => g.id === current);
  while (group?.strategy === "select" && !group.gate && !seen.has(group.id)) {
    seen.add(group.id);
    const ref = group.selected;
    if (!policyMembers(group, data).includes(ref)) return;
    if (!ref.startsWith("group:")) return ref;
    group = plan.groups.find((g) => g.id === ref.slice(6));
  }
}

export function siteCurrentName(plan: Policy, data: Catalog, current: string) {
  const name = plan.groups.find((g) => g.id === current)?.name ?? "直连";
  const ref = selectedSiteRoute(plan, data, current);
  const node = data.nodes.find((n) => "node:" + n.id === ref);
  if (node && current.startsWith("node:")) return node.name;
  const region = node && regionOf(node, data);
  return region && region !== "OTHER" && name !== regionNames[region]
    ? name + " · " + regionNames[region]
    : name;
}

export function siteCandidates(
  plan: Policy,
  data: Catalog,
  current: string,
  includeExternal = false,
) {
  const nodes = new Map(
    data.nodes
      .filter(
        (n) =>
          !n.preferredIPSourceId && (includeExternal || n.source === "vps"),
      )
      .map((n) => ["node:" + n.id, n]),
  );
  const selected = selectedSiteRoute(plan, data, current);
  return plan.groups.flatMap((group) => {
    if (!group.region || group.gate) return [];
    const members = policyMembers(group, data);
    const pinned =
      group.strategy === "select" && members.includes(group.selected);
    const eligible = members.flatMap((ref) => nodes.get(ref) ?? []);
    const own = eligible.filter((n) => n.source === "vps");
    const pool = own.length ? own : eligible;
    const node = pinned
      ? nodes.get(group.selected)
      : (pool.find((n) => "node:" + n.id === selected) ??
        pool.find((n) => n.protocol === "hysteria2" && n.access === "direct") ??
        pool.find((n) => n.access === "direct") ??
        pool[0]);
    if (node)
      return [
        {
          group,
          node,
          sameRoute: selected === "node:" + node.id,
          chain: undefined as Catalog["chains"][number] | undefined,
        },
      ];
    const chain = data.chains.find(
      (c) =>
        (pinned
          ? group.selected === "chain:" + c.id
          : members.includes("chain:" + c.id)) &&
        c.nodeIds.every((id) => nodes.has("node:" + id)),
    );
    const exit = chain && nodes.get("node:" + chain.nodeIds.at(-1));
    return chain && exit
      ? [
          {
            group,
            node: exit,
            chain,
            sameRoute: selected === "chain:" + chain.id,
          },
        ]
      : [];
  });
}

export function siteStats(samples: number[]) {
  if (!samples.length) return;
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    median: Math.round(
      (sorted[Math.floor((sorted.length - 1) / 2)] +
        sorted[Math.floor(sorted.length / 2)]) /
        2,
    ),
    spread: sorted[sorted.length - 1] - sorted[0],
  };
}

// Rank reliability first, then worst response and median. Never label a failed test best.
export function rankSites(rows: SiteResult["candidates"]) {
  return [...rows].sort(
    (a, b) =>
      b.samples.length - a.samples.length ||
      Math.max(0, ...a.samples) - Math.max(0, ...b.samples) ||
      (siteStats(a.samples)?.median ?? 0) - (siteStats(b.samples)?.median ?? 0),
  );
}

// A quick block/error page can confirm connectivity but cannot justify a switch.
function comparable(
  status: ProbeStatus[] | undefined,
  baseline: ProbeStatus[] | undefined,
) {
  return !status?.some(
    ({ code }) =>
      code !== undefined &&
      code >= 400 &&
      !(
        (code === 404 || code === 405) &&
        baseline?.some((s) => s.code === code) &&
        baseline.every((s) => !s.code || s.code === code)
      ),
  );
}
export function recommendSite(result: SiteResult) {
  const baseline = siteStats(result.current);
  const first = rankSites(result.candidates)[0];
  if (
    !baseline ||
    result.current.length < 2 ||
    !first ||
    first.sameRoute ||
    !comparable(first.status, result.currentStatus) ||
    first.samples.length !== 3
  )
    return;
  if (
    Math.max(...first.samples) <=
    baseline.median - Math.max(100, baseline.median * 0.25)
  )
    return first.groupId;
}

export function existingSiteRule(plan: Policy, value: string) {
  return plan.rules.find((r) =>
    [r.value, ...(r.additionalDomains ?? [])].some(
      (d) => d === value || (r.type === "suffix" && value.endsWith("." + d)),
    ),
  );
}

export function siteRule(
  plan: Policy,
  host: string,
  target: string,
  id: string,
): Policy {
  const value = siteHost(host);
  if (
    plan.mode !== "rule" ||
    !plan.groups.some((g) => g.id === target && g.region)
  )
    throw new Error("请确认当前为规则模式，且地区组仍可用");
  if (existingSiteRule(plan, value))
    throw new Error("已有匹配的自定义规则，请直接编辑该规则");
  return {
    ...plan,
    rules: [{ id, type: "domain", value, target }, ...plan.rules],
  };
}

export interface CapturedSite {
  host: string;
  requests: number;
  kinds: string[];
  selected: boolean;
  filtered?: boolean;
}

export function siteBatchRule(
  plan: Policy,
  hosts: string[],
  target: string,
  id: string,
) {
  const domains = [...new Set(hosts.map(siteHost))];
  if (!domains.length || domains.length > 500)
    throw new Error("请选择 1 至 500 个域名");
  const hits = domains.map((host) => existingSiteRule(plan, host));
  if (hits.some((rule) => rule && rule.target !== target))
    throw new Error("有域名已匹配其他自定义规则，请取消勾选或编辑原规则");
  const missing = domains.filter((_, i) => !hits[i]);
  if (!missing.length) throw new Error("所选域名已添加");
  const next = siteRule(plan, missing[0], target, id);
  const original = hits.find((rule) => rule?.type === "domain");
  if (
    original &&
    1 + (original.additionalDomains?.length ?? 0) + missing.length <= 500
  ) {
    return {
      ...plan,
      rules: plan.rules.map((rule) =>
        rule === original
          ? {
              ...rule,
              additionalDomains: [
                ...(rule.additionalDomains ?? []),
                ...missing,
              ],
            }
          : rule,
      ),
    };
  }
  if (missing.length > 1) next.rules[0].additionalDomains = missing.slice(1);
  return next;
}

// Compare the same set of sites in every group. Mixing raw response times
// from different sites would make their normal differences look like jitter.
export function summarizeSites(results: SiteResult[]) {
  if (!results.length) throw new Error("暂无测速结果");
  const weights = { video: 60, api: 20, page: 15, static: 5 };
  const kinds = results.map((r) => r.kind ?? "page");
  const shares = kinds.map(
    (k) => weights[k] / kinds.filter((v) => v === k).length,
  );
  const weighted = (values: (number | undefined)[]) => {
    let sum = 0,
      total = 0;
    values.forEach((value, i) => {
      if (value !== undefined) {
        sum += shares[i] * value;
        total += shares[i];
      }
    });
    return total ? Math.round(sum / total) : undefined;
  };
  const stats = (
    samples: number[][],
    statuses: (ProbeStatus[] | undefined)[],
  ) => {
    const measurements = samples.map(siteStats).filter((s) => s !== undefined);
    return {
      covered: measurements.length,
      successes: samples.reduce((n, s) => n + s.length, 0),
      latency: weighted(samples.map((s) => siteStats(s)?.median)),
      score: weighted(
        samples.map((s) => {
          const stats = siteStats(s);
          return stats && stats.median + stats.spread / 2;
        }),
      ),
      comparable: statuses.every((status, i) =>
        comparable(status, results[i].currentStatus),
      ),
      restricted: statuses
        .flatMap((s) => s ?? [])
        .filter((s) => s.code && s.code >= 400).length,
      spread: samples.some((s) => s.length >= 2)
        ? Math.max(...measurements.map((m) => m.spread))
        : undefined,
      worst: Math.max(0, ...samples.flat()),
    };
  };
  const video = results.filter(
    (r) => r.currentMedia || r.candidates.some((c) => c.media),
  );
  const speedStats = (groupId?: string) => {
    const measurements = video.map((r) =>
      groupId
        ? r.candidates.find((c) => c.groupId === groupId)?.media
        : r.currentMedia,
    );
    const speeds = measurements.flatMap((m) => m?.speeds ?? []);
    const medians = measurements.flatMap((m) =>
      m?.speeds.length
        ? [siteStats(m.speeds.map((n) => n * 10000))!.median / 10000]
        : [],
    );
    const lowest = medians.length ? Math.min(...medians) : undefined;
    return {
      speed: lowest,
      speedMin: speeds.length ? Math.min(...speeds) : undefined,
      speedMax: speeds.length ? Math.max(...speeds) : undefined,
      downloads: speeds.length,
      mediaError: measurements.find((m) => m?.reason)?.reason,
      stableSpeed:
        lowest === undefined ? 0 : (lowest + Math.min(...speeds)) / 2,
    };
  };
  const current = {
    ...speedStats(),
    ...stats(
      results.map((r) => r.current),
      results.map((r) => r.currentStatus),
    ),
    groupId: "",
    group: results.length === 1 ? results[0].currentName : "当前线路",
    node: results.length === 1 ? "当前线路" : "按各域名现有规则",
    sameRoute: false,
  };
  const candidates = results[0].candidates
    .map((c) => {
      const entries = results.map((r) =>
        r.candidates.find((x) => x.groupId === c.groupId),
      );
      return {
        group: c.group,
        groupId: c.groupId,
        ...speedStats(c.groupId),
        node:
          new Set(entries.map((x) => x?.node)).size > 1 ? "按域名采样" : c.node,
        sameRoute: entries.every((x) => x?.sameRoute),
        ...stats(
          entries.map((x) => x?.samples ?? []),
          entries.map((x) => x?.status),
        ),
      };
    })
    .sort(
      (a, b) =>
        b.downloads - a.downloads ||
        b.stableSpeed - a.stableSpeed ||
        b.covered - a.covered ||
        b.successes - a.successes ||
        Number(b.comparable) - Number(a.comparable) ||
        (a.score ?? Infinity) - (b.score ?? Infinity) ||
        a.worst - b.worst ||
        (a.latency ?? 0) - (b.latency ?? 0),
    );
  const best = video.length
    ? candidates[0]?.downloads === video.length * 3
      ? candidates[0]
      : undefined
    : candidates[0]?.comparable &&
        candidates[0].successes === results.length * 3
      ? candidates[0]
      : undefined;
  const recommend = video.length
    ? best &&
      !best.sameRoute &&
      current.downloads === video.length * 3 &&
      best.stableSpeed >= current.stableSpeed * 1.2
    : best &&
      !best.sameRoute &&
      current.score !== undefined &&
      best.score !== undefined &&
      results.every((r) => r.current.length >= 2) &&
      best.score <= current.score - Math.max(100, current.score * 0.25) &&
      results.every(
        (r) =>
          r.kind !== "video" ||
          (siteStats(
            r.candidates.find((c) => c.groupId === best.groupId)?.samples ?? [],
          )?.median ?? Infinity) <= (siteStats(r.current)?.median ?? 0),
      );
  return {
    rows: [current, ...candidates],
    best,
    recommend,
    mediaCount: video.length,
  };
}
