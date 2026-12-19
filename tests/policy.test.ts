import { describe, expect, it } from "vitest";
import {
  nodeSchema,
  compilePolicy,
  policyMembers,
  policyMatch,
  validatePolicy,
  defaultPolicy,
  syncDefaultSelection,
  selectionPolicy,
  policySchema,
} from "../packages/domain/src";
const one = nodeSchema.parse({
  name: "HK A",
  id: "a",
  address: "127.0.0.1",
  port: 1080,
  protocol: "anytls",
  password: "test",
  tagId: "local",
});
const two = { ...one, name: "JP B", id: "b" };
const data = {
  nodes: [one, two, { ...one, id: "dup", preferredIPSourceId: "a" }],
  chains: [],
  tags: [],
};
function sample() {
  const p = defaultPolicy();
  p.groups[0].selected = "node:a";
  p.groups.push({
    ...p.groups[0],
    name: "Japan",
    id: "jp",
    selected: "node:b",
    filter: "jp",
  });
  p.rules.push(
    { type: "domain", id: "r1", value: "test.example.com", target: "REJECT" },
    { type: "suffix", id: "r2", value: "example.com", target: "jp" },
  );
  return p;
}
describe("policy", () => {
  it("hydrates a dynamic group and never adds preferred snapshots", () => {
    const p = sample();
    expect(policyMembers(p.groups[0], data)).toEqual(["node:a", "node:b"]);
    expect(
      policyMembers(
        { ...p.groups[1], members: ["node:a"], excluded: ["node:b"] },
        data,
      ),
    ).toEqual(["node:a"]);
  });
  it("uses first match with label boundaries and validates input", () => {
    const plan = sample();
    expect(policyMatch(plan, "Test.Example.com.")).toBe("REJECT");
    expect(policyMatch(plan, "example.com")).toBe("jp");
    expect(policyMatch(plan, "a.example.com")).toBe("jp");
    expect(policyMatch(plan, "fakeexample.com")).toBe("default");
    plan.rules[0].value = "foo,DIRECT";
    expect(policySchema.safeParse(plan).success).toBe(false);
  });
  it("does not allow a missing selection or nested loops", () => {
    const p = sample();
    p.groups[0].selected = "node:missing";
    expect(() =>
      compilePolicy(p, data, "mihomo", 1080, "https://example.com"),
    ).toThrow("选择");
    p.groups[0].members = ["group:jp"];
    p.groups[1].members = ["group:default"];
    expect(() => validatePolicy(p)).toThrow("循环");
  });
  it("routes separate domains without changing the original nodes", () => {
    const p = sample();
    const m = compilePolicy(p, data, "mihomo", 1080, "https://example.com");
    expect(m.config.rules).toEqual([
      "DOMAIN,test.example.com,REJECT",
      "DOMAIN-SUFFIX,example.com,path-1",
      "MATCH,path-0",
    ]);
    expect(m.nodes).toEqual([one, two]);
    expect(
      compilePolicy(
        { ...p, mode: "global", global: "jp" },
        data,
        "sing-box",
        1080,
        "https://example.com",
      ).nodes,
    ).toEqual([two]);
    expect(
      compilePolicy(
        { ...p, mode: "direct" },
        data,
        "mihomo",
        1080,
        "https://example.com",
      ).nodes,
    ).toEqual([]);
  });
});

it("ranks only downloads for the bound front and never falls back to the front alone", () => {
  const plan = defaultPolicy();
  plan.groups[0].gate = { frontId: "a", country: "KR", metric: "download" };
  const pool = {
    candidates: ["KR", "KR", "JP"].map((country, i) => ({
      country,
      proxy: {
        server: "127.0.0.1",
        port: i + 1000,
        name: country,
        type: "openvpn" as const,
        username: "vpn" as const,
        password: "vpn" as const,
        ca: "fixture",
        proto: "tcp" as const,
        "comp-lzo": "no" as const,
      },
    })),
    scores: [1, 2, 3].map((speedMBps, i) => ({
      address: "127.0.0.1:" + (1000 + i),
      latencyMs: 1,
      speedMBps,
    })),
  };
  const { config } = compilePolicy(
    plan,
    data,
    "mihomo",
    1080,
    "https://example.com",
    (front) => {
      expect(front.id).toBe("a");
      return pool;
    },
  );
  expect(config.dns).toMatchObject({
    nameserver: [
      "https://1.1.1.1/dns-query#path-0",
      "https://8.8.8.8/dns-query#path-0",
    ],
    "proxy-server-nameserver": ["system"],
    "direct-nameserver": ["system"],
  });
  const rulesOnly = sample();
  rulesOnly.groups[1].gate = plan.groups[0].gate;
  const compiled = () =>
    compilePolicy(
      rulesOnly,
      data,
      "mihomo",
      1080,
      "https://example.com",
      () => pool,
    ).config;
  expect(compiled().dns).toMatchObject({
    nameserver: ["system"],
    "nameserver-policy": {
      "test.example.com": ["system"],
      "+.example.com": [
        "https://1.1.1.1/dns-query#path-0",
        "https://8.8.8.8/dns-query#path-0",
      ],
    },
  });
  rulesOnly.groups[0].members = ["group:jp"];
  rulesOnly.groups[0].selected = "group:jp";
  expect(compiled().dns).toMatchObject({enable:true});
  rulesOnly.groups[1].gate.pinned = "127.0.0.1:1000";
  expect(compiled().dns).toMatchObject({
    nameserver: [
      "https://1.1.1.1/dns-query#path-0",
      "https://8.8.8.8/dns-query#path-0",
    ],
  });
  rulesOnly.mode = "direct";
  expect(compiled().dns).toBeUndefined();
  delete rulesOnly.groups[1].gate.pinned;
  expect(config.proxies).toMatchObject([
    {},
    { port: 1001, "dialer-proxy": "path-0" },
    { port: 1000, "dialer-proxy": "path-0" },
  ]);
  expect(config["proxy-groups"]).toMatchObject([
    {
      type: "fallback",
      proxies: ["policy-default-gate-0", "policy-default-gate-1"],
    },
  ]);
  expect(() =>
    compilePolicy(plan, data, "mihomo", 1080, "https://example.com", () => ({
      ...pool,
      scores: [],
    })),
  ).toThrow("测速");
  const choice = () =>
    compilePolicy(
      policySchema.parse(plan),
      data,
      "mihomo",
      1080,
      "https://example.com",
      () => ({ ...pool, latency: pool.scores }),
    ).config["proxy-groups"];
  plan.groups[0].gate.routing = "url-test";
  expect(choice()).toMatchObject([{ type: "url-test" }]);
  plan.groups[0].gate.metric = "latency";
  plan.groups[0].gate.routing = "fallback";
  expect(choice()).toMatchObject([{ type: "fallback" }]);
  plan.groups[0].gate.pinned = "127.0.0.1:1000";
  const pinned = () =>
    compilePolicy(
      policySchema.parse(plan),
      data,
      "mihomo",
      1080,
      "https://example.com",
      () => pool,
    ).config;
  expect(pinned().proxies).toMatchObject([
    {},
    { port: 1000, "dialer-proxy": "path-0" },
  ]);
  expect(pinned()["proxy-groups"]).toEqual([]);
  expect(pinned().rules).toEqual(["MATCH,policy-default-gate-0"]);
  plan.groups[0].gate.pinned = "127.0.0.1:1002";
  expect(pinned).toThrow("固定出口已移出清单");
});

it("单节点同步到默认手选组，保留其他策略和过滤条件", () => {
  const plan = sample();
  const active = { kind: "node" as const, id: "b" };
  plan.groups[0].members.push("group:jp");
  plan.groups[0].selected = "group:jp";
  const next = syncDefaultSelection(plan, active, data);
  expect(next.groups[0].selected).toBe("node:b");
  expect(next.groups[1]).toBe(plan.groups[1]);
  expect(next.rules).toBe(plan.rules);
  expect(plan.groups[0].selected).toBe("group:jp");
  expect(syncDefaultSelection(next, active, data)).toBe(next);
  plan.groups[0].excluded.push("node:b");
  expect(syncDefaultSelection(plan, active, data)).toBe(plan);
  plan.groups[0].excluded = [];
  plan.groups[0].strategy = "url-test";
  expect(syncDefaultSelection(plan, active, data)).toBe(plan);
});

it("首次选择和再次选择同一节点均启用规则，切换节点保留模式及分流规则", () => {
  const active = { kind: "node" as const, id: "b" };
  const first = selectionPolicy(defaultPolicy(), active, data)!;
  expect(first.mode).toBe("rule");
  expect(first.groups[0].selected).toBe("node:b");
  expect(selectionPolicy(first, active, data)).toBe(first);
  for (const mode of ["rule", "global", "direct"] as const) {
    const plan = { ...sample(), mode };
    const next = selectionPolicy(plan, active, data)!;
    expect(next.mode).toBe(mode);
    expect(next.rules).toBe(plan.rules);
    expect(next.groups[0].selected).toBe("node:b");
    plan.groups[0].excluded.push("node:b");
    expect(selectionPolicy(plan, active, data)).toBeUndefined();
  }
});
