import { expect, it, vi } from "vitest";
import {
  defaultPolicy,
  nodeSchema,
  policyMatch,
  recommendSite,
  siteCandidates,
  siteCurrentName,
  existingSiteRule,
  rankSites,
  siteHost,
  siteRule,
  siteStats,
  validatePolicy,
  withRegions,
  type SiteResult,
} from "../packages/domain/src";
import {
  diagnoseSite,
  sampleSite,
} from "../apps/desktop/src/main/site-diagnosis";

const { runCurl } = vi.hoisted(() => ({ runCurl: vi.fn() }));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: Object.assign(vi.fn(), {
      [Symbol.for("nodejs.util.promisify.custom")]: runCurl,
    }),
  };
});

function fixture() {
  const nodes = ["hk01-anytls", "hk02-hy2", "us02-direct", "jp01-direct"].map(
    (name, i) =>
      nodeSchema.parse({
        name,
        id: String(i),
        tagId: "t",
        source: i === 3 ? "subscription" : "vps",
        protocol: i === 1 ? "hysteria2" : "anytls",
        address: "example.org",
        port: 443,
      }),
  );
  const data = { nodes, tags: [], chains: [] };
  const plan = withRegions(defaultPolicy(), data);
  plan.groups[0].selected = "node:2";
  const hk = plan.groups.find((g) => g.region === "HK")!;
  return { plan, data, hk };
}

it("网址只保留域名，禁止本地地址、凭据和自定义端口", () => {
  expect(siteHost("HTTPS://WWW.Example.org/watch?v=123#private")).toBe(
    "www.example.org",
  );
  for (const value of [
    "localhost",
    "host.local",
    "127.0.0.1",
    "[::1]",
    "user:pw@example.org",
    "https://example.org:8010",
    "file:///tmp/foo",
  ])
    expect(() => siteHost(value)).toThrow();
});

it("默认仅选自建节点，遵守地区组已固定的出口并保留当前地区", () => {
  const { plan, data, hk } = fixture();
  const ids = () => siteCandidates(plan, data, "default").map((c) => c.node.id);
  expect(ids()).toEqual(["1", "2"]);
  hk.strategy = "select";
  hk.selected = "node:0";
  expect(ids()).toEqual(["0", "2"]);
  expect(
    siteCandidates(plan, data, hk.id).some((c) => c.group.id === hk.id),
  ).toBe(true);
});

it("样本不足、失败或不稳定时不推荐", () => {
  expect(siteStats([550, 150, 320])).toEqual({ median: 320, spread: 400 });
  const result: SiteResult = {
    host: "example.org",
    currentName: "default",
    current: [500, 490, 600],
    candidates: [
      { groupId: "hk", group: "香港", node: "hk", samples: [250, 260, 370] },
    ],
  };
  expect(recommendSite(result)).toBe("hk");
  for (const samples of [
    [200, 240],
    [120, 150, 600],
    [400, 410, 415],
  ]) {
    result.candidates[0].samples = samples;
    expect(recommendSite(result)).toBeUndefined();
  }
  result.current = [1000];
  result.candidates[0].samples = [100, 120, 110];
  expect(recommendSite(result)).toBeUndefined();
});

it("精确规则不改变默认出口、不覆盖已有规则", () => {
  const { plan, hk } = fixture();
  const next = siteRule(plan, "www.example.org", hk.id, "diagnosis");
  validatePolicy(next);
  expect(plan.rules).toHaveLength(0);
  expect(policyMatch(next, "www.example.org", false)).toBe(hk.id);
  expect(policyMatch(next, "cdn.example.org", false)).toBe("default");
  expect(() => siteRule(next, "www.example.org", hk.id, "other")).toThrow(
    "已有",
  );
  next.rules[0].type = "suffix";
  expect(() => siteRule(next, "cdn.www.example.org", hk.id, "other")).toThrow(
    "已有",
  );
});

it("通过不同端口测试同一 HTTPS 首页，不携带路径或跟随跳转", async () => {
  runCurl.mockReset().mockImplementation((_bin: string, args: string[]) =>
    Promise.resolve({
      stdout: args.includes("socks5h://127.0.0.1:1234")
        ? "200 1.020"
        : "200 0.220",
    }),
  );
  const { plan, data, hk } = fixture();
  const result = await diagnoseSite(
    "example.org",
    "default",
    { port: 1234, valid: () => true },
    siteCandidates(plan, data, "default"),
    (_, probe) => probe(5678),
  );
  expect(runCurl).toHaveBeenCalledTimes(6);
  expect(result.recommended).toBe(hk.id);
  expect(result.current).toEqual([1020, 1020, 1020]);
  for (const [, args] of runCurl.mock.calls) {
    expect(args.at(-1)).toBe("https://example.org/");
    expect(args).not.toContain("--location");
  }
  runCurl
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce({ stdout: "403 0.010" });
  expect(
    await sampleSite(1234, "example.org/private?token=secret", () => true),
  ).toEqual([10, 1020]);
  expect(JSON.stringify(runCurl.mock.calls)).not.toContain("secret");
});

it("切换线路后丢弃过期结果", async () => {
  await expect(
    diagnoseSite(
      "example.org",
      "default",
      { port: 1234, valid: () => false },
      [],
      async () => {},
    ),
  ).rejects.toThrow("变化");
});

it("默认代理经香港时复用香港采样，最佳地区可单独添加且不建议切换", async () => {
  const { plan, data, hk } = fixture();
  const root = plan.groups[0];
  hk.strategy = "select";
  hk.selected = "node:1";
  root.selected = "group:" + hk.id;
  if (!root.members.includes(root.selected)) root.members.push(root.selected);
  expect(siteCurrentName(plan, data, "default")).toBe(root.name + " · 香港");
  const candidates = siteCandidates(plan, data, "default");
  expect(candidates.find((c) => c.group === hk)?.sameRoute).toBe(true);
  runCurl.mockReset().mockImplementation((_bin: string, args: string[]) =>
    Promise.resolve({
      stdout: args.includes("socks5h://127.0.0.1:1234")
        ? "200 0.886"
        : "200 1.001",
    }),
  );
  const result = await diagnoseSite(
    "www.olevod.com",
    root.name,
    { port: 1234, valid: () => true },
    candidates,
    (_, probe) => probe(5678),
  );
  expect(runCurl).toHaveBeenCalledTimes(6);
  expect(result.candidates[0].samples).toEqual(result.current);
  expect(result.best).toBe(hk.id);
  expect(result.recommended).toBeUndefined();
  const changed = siteRule(plan, result.host, hk.id, "new");
  expect(existingSiteRule(changed, result.host)?.target).toBe(hk.id);
  expect(changed.groups[0].selected).toBe(root.selected);
  root.selected = "node:0";
  expect(
    siteCandidates(plan, data, "default").find((c) => c.group === hk)
      ?.sameRoute,
  ).toBe(false);
});

it("按成功次数、最慢耗时和中位数排列地区", () => {
  const rows = [
    [80],
    [500, 600, 700],
    [110, 120, 800],
    [200, 230, 700],
    [],
  ].map((samples, i) => ({ samples, groupId: String(i), group: "", node: "" }));
  expect(rankSites(rows).map((r) => r.groupId)).toEqual([
    "3",
    "1",
    "2",
    "0",
    "4",
  ]);
});

it("按需加入订阅节点，地区超过四个时不截断，最多三个并发候选", async () => {
  const { plan, data } = fixture();
  expect(
    siteCandidates(plan, data, "default", true).some(
      (c) => c.node.source === "subscription",
    ),
  ).toBe(true);
  for (const [id, name] of ["sg01", "kr01", "tw01", "it01"].entries())
    data.nodes.push({ ...data.nodes[0], name, id: "extra" + id });
  const rows = siteCandidates(withRegions(plan, data), data, "default");
  expect(rows.length).toBeGreaterThan(4);
  let active = 0,
    peak = 0;
  runCurl.mockReset().mockResolvedValue({ stdout: "200 0.120" });
  const result = await diagnoseSite(
    "example.org",
    "default",
    { port: 1234, valid: () => true },
    rows,
    async (_, probe) => {
      active++;
      peak = Math.max(active, peak);
      await probe(5678);
      active--;
    },
  );
  expect(peak).toBe(3);
  expect(result.candidates).toHaveLength(rows.length);
});

it("403、404、405 保留响应计时，独立报告本机连接、TLS 与状态", async () => {
  runCurl.mockReset();
  for (const code of [403, 404, 405])
    runCurl.mockResolvedValueOnce({ stdout: code + " 0.430 0.001 0.240" });
  const status: import("../packages/domain/src").ProbeStatus[] = [];
  expect(await sampleSite(1234, "api.example.org", () => true, status)).toEqual(
    [430, 430, 430],
  );
  expect(status.map((s) => s.code)).toEqual([403, 404, 405]);
  expect(status[0]).toMatchObject({ tcp: true, tlsMs: 240 });
});

it("TLS 超时不算收到响应，已建立本机 TCP 的状态仍保留", async () => {
  runCurl.mockReset().mockRejectedValue({ code: 28, stdout: "000 0 0.001 0" });
  const status: import("../packages/domain/src").ProbeStatus[] = [];
  expect(await sampleSite(1234, "api.example.org", () => true, status)).toEqual(
    [],
  );
  expect(status).toHaveLength(3);
  expect(status[0]).toMatchObject({ tcp: true, error: "超时" });
});
