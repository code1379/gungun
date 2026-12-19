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
  expect(policyMatch(plan, "muse.ai")).toBe("region-US");
  expect(policyMatch(plan, "amuse.ai")).toBe("default");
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
  expect(policyMatch(plan, "www.muse.ai")).toBe("region-JP");
  expect(build().rules).toContain("DOMAIN-SUFFIX,muse.ai,policy-region-JP");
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

it("内置规则可替换域名并恢复默认，旧配置继续生效", () => {
  const { plan, build } = fixture();
  plan.presets!.ai.domains = ["custom.example"];
  expect(policyMatch(policySchema.parse(plan), "api.custom.example")).toBe("region-US");
  expect(policyMatch(plan, "muse.ai")).toBe("default");
  expect(build().rules).toContain("DOMAIN-SUFFIX,custom.example,policy-region-US");
  plan.presets!.ai.domains = ["https://example.com"];
  expect(policySchema.safeParse(plan).success).toBe(false);
  delete plan.presets!.ai.domains;
  expect(policyMatch(plan, "muse.ai")).toBe("region-US");
});

it("自建规则可修改名称、域名列表、匹配方式和出口，并优先于预设", () => {
  const { plan, build } = fixture();
  plan.rules.push({
    id: "mine", name: "工作", type: "suffix", value: "work.example",
    additionalDomains: ["muse.ai"], target: "DIRECT",
  });
  const saved = policySchema.parse(JSON.parse(JSON.stringify(plan)));
  expect(saved.rules[0].name).toBe("工作");
  expect(policyMatch(saved, "www.muse.ai")).toBe("DIRECT");
  expect(build().rules).toContain("DOMAIN-SUFFIX,muse.ai,DIRECT");
  expect(build().rules).not.toContain("DOMAIN-SUFFIX,muse.ai,policy-region-US");
  plan.rules[0] = { ...plan.rules[0], type: "domain", additionalDomains: ["new.example"], target: "REJECT" };
  expect(policyMatch(plan, "new.example")).toBe("REJECT");
  expect(policyMatch(plan, "www.new.example")).toBe("default");
  expect(policyMatch(plan, "muse.ai")).toBe("region-US");
  plan.rules[0].additionalDomains = ["work.example"];
  expect(build).toThrow("重复规则");
});

it("中国大陆默认直连，支持域名、双栈 IP、自定义覆盖和切换出口", () => {
  const { plan, build } = fixture();
  const legacy = JSON.parse(JSON.stringify(plan));
  delete legacy.presets.cn;
  expect(policySchema.parse(legacy).presets?.cn).toEqual({ enabled: true, target: "DIRECT" });
  for (const host of ["www.baidu.com", "example.cn", "223.5.5.5", "2400:3200::1"])
    expect(policyMatch(plan, host)).toBe("DIRECT");
  for (const host of ["baidu.com.example.org", "8.8.8.8", "2001:db8::1"])
    expect(policyMatch(plan, host)).toBe("default");
  plan.rules.push({ type: "domain", id: "override", value: "www.baidu.com", target: "REJECT" });
  expect(policyMatch(plan, "www.baidu.com")).toBe("REJECT");
  expect((build().rules as string[]).slice(-3)).toEqual([
    "RULE-SET,cn-domain,DIRECT", "RULE-SET,cn-ip,DIRECT,no-resolve", expect.stringMatching(/^MATCH,/),
  ]);
  plan.presets!.cn.target = "region-JP";
  expect(policyMatch(plan, "qq.com")).toBe("region-JP");
  expect(build().rules).toContain("RULE-SET,cn-domain,policy-region-JP");
  plan.presets!.cn.enabled = false;
  expect(build()).not.toHaveProperty("rule-providers");
  expect(policyMatch(plan, "qq.com")).toBe("default");
  plan.presets!.cn.enabled = true;
  plan.mode = "global";
  expect(build()).not.toHaveProperty("rule-providers");
});

it("订阅移除后清理自动地区与默认组引用，恢复订阅时重新生成", () => {
  const { plan, data } = fixture();
  const nodes = data.nodes.filter(n => n.tagId !== "s");
  const next = withRegions(plan, { ...data, nodes });
  expect(next.groups.map(g => g.id)).toEqual(["default", "region-HK", "region-US"]);
  expect(next.groups[0].members).toEqual(["group:region-HK"]);
  expect(withRegions(next, { ...data, nodes })).toEqual(next);
  expect(withRegions(next, data).groups.some(g => g.region === "JP")).toBe(true);
});

it("空地区仍有自定义设置、规则、全局出口或其他组引用时保留", () => {
  const { plan, data } = fixture();
  const jp = plan.groups.find(g => g.region === "JP")!;
  data.nodes = data.nodes.filter(n => n.id !== "3");
  const kept = () => withRegions(plan, data).groups.includes(jp);
  expect(kept()).toBe(false);
  jp.favorite = true;
  expect(kept()).toBe(true);
  jp.favorite = false;
  plan.global = jp.id;
  expect(kept()).toBe(true);
  plan.global = "default";
  plan.rules.push({ id: "r", type: "domain", value: "example.com", target: jp.id });
  expect(kept()).toBe(true);
  plan.rules = [];
  plan.groups.push({ ...plan.groups[0], id: "custom", name: "自建", members: ["group:" + jp.id] });
  expect(kept()).toBe(true);
});
