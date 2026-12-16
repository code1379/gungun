import { expect, it } from "vitest";
import {
  compilePolicy,
  defaultPolicy,
  nodeSchema,
  policyMatch,
  policyMembers,
  policySchema,
  tagSchema,
  withRegions,
  type Catalog,
} from "../packages/domain/src";

function fixture() {
  const nodes = [
    "hk01-ws",
    "🇭🇰 住宅",
    "us02-tuic",
    "ico-jp",
    "美国 剩余流量",
    "unknown",
  ].map((name, i) =>
    nodeSchema.parse({
      name,
      id: String(i),
      tagId: i === 0 ? "v" : "s",
      protocol: "anytls",
      address: "127.0.0.1",
      port: 9000 + i,
      password: "test",
    }),
  );
  const data: Catalog = {
    nodes,
    chains: [],
    tags: [
      tagSchema.parse({ kind: "vps", name: "hk", id: "v" }),
      tagSchema.parse({ kind: "subscription", name: "US", id: "s" }),
    ],
  };
  const plan = withRegions(defaultPolicy(), data);
  plan.groups[0].selected = "node:3";
  const hk = plan.groups.find((g) => g.region === "HK")!;
  const build = () =>
    compilePolicy(
      withRegions(plan, data),
      data,
      "mihomo",
      7890,
      "https://example.com",
    ).config;
  return { data, plan, hk, build };
}
it("动态地区按出口识别，订阅增删保留筛选、排除和排序", () => {
  const { data, hk, plan } = fixture();
  expect(policyMembers(hk, data)).toEqual(["node:0", "node:1"]);
  data.chains.push({ id: "combo", name: "JP → HK", nodeIds: ["3", "1"] });
  hk.priority = ["chain:combo"];
  expect(policyMembers(hk, data)).toEqual(["chain:combo", "node:0", "node:1"]);
  hk.origin = "subscription";
  hk.excluded = ["node:1"];
  expect(policyMembers(hk, data)).toEqual(["chain:combo"]);
  data.nodes = data.nodes.filter((n) => n.id !== "1");
  expect(policyMembers(hk, data)).toEqual([]);
  data.nodes.push({
    ...data.nodes[0],
    id: "new",
    tagId: "s",
    name: "[香港] 2",
  });
  expect(policyMembers(hk, data)).toEqual(["node:new"]);
  expect(
    policyMembers(
      plan.groups.find((g) => g.region === "US")!,
      data,
    ),
  ).toEqual(["node:2"]);
  expect(policySchema.parse(withRegions(plan, data))).toEqual(plan);
});
it("内置分流可禁用、改出口、被自定义规则覆盖，并按域名边界匹配", () => {
  const { plan, build } = fixture();
  expect(policyMatch(plan, "r1.googlevideo.com")).toBe("region-HK");
  expect(policyMatch(plan, "api.openai.com")).toBe("region-US");
  expect(policyMatch(plan, "notyoutube.com")).toBe("default");
  expect(build().rules).toContain("DOMAIN-SUFFIX,claude.ai,policy-region-US");
  plan.rules.push({
    type: "domain",
    id: "a",
    value: "chatgpt.com",
    target: "DIRECT",
  });
  plan.presets!.youtube.enabled = false;
  plan.presets!.ai.target = "region-JP";
  expect(policyMatch(plan, "chatgpt.com")).toBe("DIRECT");
  expect(policyMatch(plan, "youtube.com")).toBe("default");
  expect(policyMatch(plan, "claude.ai")).toBe("region-JP");
  expect((build().rules as string[])[0]).toBe("DOMAIN,chatgpt.com,DIRECT");
  plan.mode = "global";
  expect(build().rules).toEqual(["MATCH,path-0"]);
});
it("手动节点移除临时自动优选，地区清空时回退默认，之后自动恢复", () => {
  const { plan, hk, data, build } = fixture();
  hk.strategy = "select";
  hk.selected = "node:0";
  expect(build().rules).toContain("DOMAIN-SUFFIX,youtube.com,path-1");
  const original = data.nodes.shift()!;
  expect(build().rules).toContain("DOMAIN-SUFFIX,youtube.com,policy-region-HK");
  data.nodes.shift();
  expect(build().rules).toContain("DOMAIN-SUFFIX,youtube.com,path-0");
  data.nodes.push(original);
  expect(build().rules).toContain("DOMAIN-SUFFIX,youtube.com,path-1");
  expect(plan.presets!.youtube.target).toBe(hk.id);
});
it("多出口组支持跨地区故障转移与负载均衡", () => {
  const { plan, build } = fixture();
  const group = {
    ...plan.groups[0],
    source: "",
    id: "multi",
    name: "多出口",
    members: ["group:region-US", "group:region-HK"],
  };
  plan.groups.push(group);
  plan.presets!.youtube.target = group.id;
  for (const strategy of ["fallback", "load-balance"] as const) {
    group.strategy = strategy;
    expect(build()["proxy-groups"]).toContainEqual(
      expect.objectContaining({
        name: "policy-multi",
        type: strategy,
        proxies: ["policy-region-US", "policy-region-HK"],
      }),
    );
  }
});

it("多出口自动跳过已清空的地区，恢复后重新入组", () => {
  const { plan, build, data } = fixture();
  plan.groups.push({
    ...plan.groups[0],
    source: "",
    strategy: "fallback",
    id: "multi",
    name: "多出口",
    members: ["group:region-US", "group:region-HK"],
  });
  plan.presets!.youtube.target = "multi";
  const original = data.nodes.splice(2, 1)[0];
  expect(build()["proxy-groups"]).toContainEqual(
    expect.objectContaining({
      name: "policy-multi",
      proxies: ["policy-region-HK"],
    }),
  );
  data.nodes.push(original);
  expect(build()["proxy-groups"]).toContainEqual(
    expect.objectContaining({
      name: "policy-multi",
      proxies: ["policy-region-US", "policy-region-HK"],
    }),
  );
});
