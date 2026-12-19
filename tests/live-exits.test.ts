import { expect, it } from "vitest";
import {
  applyLiveRoutes,
  compilePolicy,
  defaultPolicy,
  matchesRoute,
  nodeSchema,
  policyMatch,
  policySchema,
  reconcileLiveRoutes,
  switchSite,
} from "../packages/domain/src";
import { TrafficMeter } from "../apps/desktop/src/main/live-traffic";
const plan = defaultPolicy();
plan.groups[0].selected = "node:a";
plan.rules.push({
  id: "movie",
  type: "domain",
  value: "www.example.org",
  additionalDomains: ["cdn.example.net"],
  target: "default",
});
it("按整条自定义规则临时切换，恢复和保存不会影响其他网站", () => {
  const { overrides, scope } = switchSite(
    plan,
    [],
    "cdn.example.net",
    "temporary",
    "node:a",
    "tmp",
  );
  expect(matchesRoute(plan, scope, "www.example.org")).toBe(true);
  expect(matchesRoute(plan, scope, "ad.example.org")).toBe(false);
  expect(policyMatch(applyLiveRoutes(plan, overrides), "www.example.org")).toBe(
    "node:a",
  );
  expect(policyMatch(plan, "www.example.org")).toBe("default");
  expect(
    switchSite(plan, overrides, "www.example.org", "restore", "", "x")
      .overrides,
  ).toEqual([]);
  const saved = switchSite(
    plan,
    overrides,
    "www.example.org",
    "save",
    "node:a",
    "x",
  );
  expect(saved.overrides).toEqual([]);
  expect(saved.plan.rules[0].additionalDomains).toEqual(["cdn.example.net"]);
  expect(reconcileLiveRoutes(plan, saved.plan, overrides)).toEqual([]);
  const nodes = [
    nodeSchema.parse({
      name: "hk",
      id: "a",
      tagId: "t",
      source: "vps",
      protocol: "anytls",
      port: 443,
      address: "example.org",
    }),
  ];
  const compiled = compilePolicy(
    policySchema.parse(saved.plan),
    { nodes, tags: [], chains: [] },
    "mihomo",
    12345,
    "https://example.org",
  );
  expect(compiled.exitRefs["path-0"]).toBe("node:a");
  expect(compiled.config.rules).toContain("DOMAIN,cdn.example.net,path-0");
});
it("未命中自定义规则时仅调整当前域名", () => {
  const { overrides } = switchSite(
    plan,
    [],
    "api.example.org",
    "temporary",
    "node:b",
    "x",
  );
  const live = applyLiveRoutes(plan, overrides);
  expect(policyMatch(live, "api.example.org")).toBe("node:b");
  expect(policyMatch(live, "sub.api.example.org")).toBe("default");
  expect(applyLiveRoutes({ ...plan, mode: "global" }, overrides).rules).toEqual(
    plan.rules,
  );
});
it("速率按时间差聚合，重载后保留原连接出口，空列表移除旧样本", () => {
  const m = new TrafficMeter();
  const row = {
    metadata: { host: "a.example.org" },
    chains: ["path-0"],
    upload: 10,
    download: 16,
    id: "1",
  };
  const labels = { "path-0": "香港" },
    refs = { "path-0": "node:a" };
  const read = (time: number, connections: (typeof row)[]) =>
    m.read({ connections }, labels, refs, time);
  expect(read(1000, [row]).down).toBe(0);
  expect(
    read(3000, [{ ...row, download: 36, upload: 16 }]).rows[0],
  ).toMatchObject({ down: 10, up: 3 });
  labels["path-0"] = "日本";
  expect(
    read(4000, [row, { ...row, id: "2" }])
      .rows.map((r) => r.exit)
      .sort(),
  ).toEqual(["日本", "香港"].sort());
  expect(read(5000, []).rows).toEqual([]);
  expect(read(6000, [row, { ...row, id: "2" }]).rows[0]).toMatchObject({
    count: 2,
    exit: "日本",
    down: 0,
  });
  expect(read(26000, [{ ...row, download: 700 }]).down).toBe(0);
});

it("跳过关闭的规则及其关联域名，重新启用后恢复原出口", () => {
  const enabled = switchSite(
    plan,
    [],
    "www.example.org",
    "save",
    "node:a",
    "x",
  ).plan;
  const disabled = policySchema.parse({
    ...enabled,
    rules: enabled.rules.map((rule) => ({ ...rule, enabled: false })),
  });
  for (const host of ["www.example.org", "cdn.example.net"]) {
    expect(policyMatch(disabled, host)).toBe("default");
    expect(policyMatch(enabled, host)).toBe("node:a");
  }
});
