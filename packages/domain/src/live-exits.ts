import type { Catalog, Policy, PolicyRule } from "./policy";
import { existingSiteRule, siteHost } from "./site-advice";
import { policyMembers } from "./policy";

export type LiveRoute = { host: string; ruleId?: string; target: string };
export type LiveRow = {
  host: string;
  exit: string;
  ref?: string;
  group?: string;
  rule: string;
  down: number;
  up: number;
  count: number;
  direct: boolean;
};
export type Traffic = {
  rows: LiveRow[];
  down: number;
  up: number;
  count: number;
};

export function scopeFor(plan: Policy, host: string) {
  const rule = existingSiteRule(plan, host);
  return { host, ruleId: rule?.id };
}
export function matchesRoute(
  plan: Policy,
  route: Pick<LiveRoute, "host" | "ruleId">,
  host: string,
) {
  return route.ruleId
    ? existingSiteRule(plan, host)?.id === route.ruleId
    : host === route.host;
}
export function routeAvailable(plan: Policy, data: Catalog, target: string) {
  if (target.startsWith("node:"))
    return data.nodes.some(
      (n) => !n.preferredIPSourceId && "node:" + n.id === target,
    );
  const group = plan.groups.find((g) => g.id === target);
  return !!group && (!!group.gate || policyMembers(group, data).length > 0);
}
export function applyLiveRoutes(plan: Policy, overrides: LiveRoute[]): Policy {
  if (plan.mode !== "rule" || !overrides.length) return plan;
  const rules = plan.rules.map((rule) => {
    const replacement = overrides.find((o) => o.ruleId === rule.id);
    return replacement ? { ...rule, target: replacement.target } : rule;
  });
  const extra = overrides.flatMap((o, i): PolicyRule[] =>
    o.ruleId || existingSiteRule(plan, o.host)
      ? []
      : [
          {
            id: "temporary-" + i,
            type: "domain",
            value: o.host,
            target: o.target,
          },
        ],
  );
  return { ...plan, rules: [...extra, ...rules] };
}
export function switchSite(
  plan: Policy,
  prior: LiveRoute[],
  host: string,
  action: "temporary" | "save" | "restore",
  target: string,
  id: string,
) {
  if (plan.mode !== "rule") throw new Error("请先开启规则模式");
  const scope = scopeFor(plan, siteHost(host));
  if (
    action !== "restore" &&
    existingSiteRule(plan, scope.host)?.enabled === false
  )
    throw new Error("请先启用该网站的自定义规则");
  const overrides = prior.filter((o) => !matchesRoute(plan, o, scope.host));
  if (action === "restore") return { plan, overrides, scope };
  if (action === "temporary")
    return { plan, overrides: [...overrides, { ...scope, target }], scope };
  const rules: PolicyRule[] = scope.ruleId
    ? plan.rules.map((r) => (r.id === scope.ruleId ? { ...r, target } : r))
    : [{ id, type: "domain", value: scope.host, target }, ...plan.rules];
  return { plan: { ...plan, rules }, overrides, scope };
}

// Explicit edits to a site's saved rule take precedence over session overrides.
export function reconcileLiveRoutes(
  previous: Policy,
  plan: Policy,
  overrides: LiveRoute[],
) {
  return overrides.filter((o) => {
    const before = existingSiteRule(previous, o.host),
      after = existingSiteRule(plan, o.host);
    return (
      after?.id === o.ruleId &&
      before?.id === o.ruleId &&
      before?.enabled === after?.enabled &&
      before?.target === after?.target &&
      before?.type === after?.type &&
      before?.value === after?.value &&
      JSON.stringify(before?.additionalDomains) ===
        JSON.stringify(after?.additionalDomains) &&
      (o.target.startsWith("node:") ||
        plan.groups.some((g) => g.id === o.target))
    );
  });
}
