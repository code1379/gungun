import { it, expect } from "vitest";
import {
  SiteHosts,
  canNavigate,
  captureURL,
} from "../apps/desktop/src/main/site-capture";
import {
  defaultPolicy,
  siteBatchRule,
  policyMatch,
  validatePolicy,
  summarizeSites,
  type SiteResult,
} from "../packages/domain/src";

it("独立窗口识别不同域的接口、静态资源和分片，只保留域名与类型", () => {
  const url = captureURL("www.example.org/watch?id=secret");
  expect(url.href).toBe("https://www.example.org/watch?id=secret");
  const hosts = new SiteHosts(url.hostname);
  hosts.add(url.href, "mainFrame", "text/html", 200);
  hosts.add(
    "https://api.example.net/v?cookie=secret",
    "xhr",
    "application/json",
    200,
  );
  hosts.add("https://static.example.net/ui.css", "stylesheet", "text/css", 200);
  hosts.add("https://cdn.example.com/video", "xhr", "video/mp4", 206);
  hosts.add(
    "https://cdn.example.com/1.m4s?secret",
    "xhr",
    "application/octet-stream",
    200,
  );
  hosts.add("https://challenges.cloudflare.com/check", "script", "", 200);
  hosts.add("https://stats.example.net/log", "ping", "", 204);
  hosts.add("https://bad.example.com/", "xhr", "", 500);
  expect(hosts.size).toBe(4);
  const rows = hosts.results();
  expect(rows[1]).toMatchObject({
    host: "cdn.example.com",
    kinds: ["音视频"],
    requests: 2,
  });
  expect(rows.every((r) => r.selected)).toBe(true);
  expect(JSON.stringify(rows)).not.toContain("secret");
  expect(() => captureURL("file:///tmp/a")).toThrow();
  expect(() => captureURL("https://user:pass@example.com")).toThrow();
});

it("跨站登录、回跳和外链逐跳校验，采集结果不含票据", () => {
  const hosts = new SiteHosts("example.org");
  for (const [url, status] of [
    ["https://example.org/start", 302],
    ["https://login.example.net/check?ticket=secret", 307],
    ["https://example.org/return", 200],
    ["http://help.example.com/docs", 200],
  ] as const) {
    expect(canNavigate(url)).toBe(true);
    hosts.add(url, "mainFrame", "", status);
  }
  expect(
    hosts
      .results()
      .filter((row) => row.selected)
      .map((row) => row.host),
  ).toEqual(["example.org", "login.example.net", "help.example.com"]);
  expect(JSON.stringify(hosts.results())).not.toContain("secret");
});

it("跨站导航仍拒绝非网页、本地地址、凭据和自定义端口", () => {
  for (const url of [
    "javascript:alert(1)",
    "file:///tmp/a",
    "data:text/html,hello",
    "mailto:user@example.org",
    "example.org",
    "http://localhost/",
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://router.lan/",
    "https://user:pass@example.org/",
    "https://example.org:8443/",
  ])
    expect(canNavigate(url)).toBe(false);
});

function fixture() {
  const plan = defaultPolicy();
  plan.groups.push({
    ...plan.groups[0],
    id: "hk",
    region: "HK",
    name: "香港",
    members: [],
  });
  return plan;
}
it("一次写入勾选的精确域名，保留未选域名及其他规则", () => {
  const plan = fixture();
  const next = siteBatchRule(
    plan,
    ["www.example.org", "api.example.net", "api.example.net"],
    "hk",
    "demo",
  );
  validatePolicy(next);
  expect(next.rules).toHaveLength(1);
  expect(policyMatch(next, "api.example.net", false)).toBe("hk");
  expect(policyMatch(next, "other.example.net", false)).toBe("default");
  expect(plan.rules).toHaveLength(0);
  const more = siteBatchRule(
    next,
    ["www.example.org", "media.example.com"],
    "hk",
    "new",
  );
  expect(more.rules).toHaveLength(1);
  expect(more.rules[0].additionalDomains).toEqual([
    "api.example.net",
    "media.example.com",
  ]);
  next.rules[0].target = "DIRECT";
  expect(() =>
    siteBatchRule(
      next,
      ["api.example.net", "other.example.net"],
      "hk",
      "other",
    ),
  ).toThrow("其他自定义规则");
});
it("多域名比较要求全覆盖，避免按部分请求的低延迟推荐", () => {
  const fixture = (host: string, fast: number[]): SiteResult => ({
    host,
    currentName: "default",
    current: [990, 1000, 1100],
    candidates: [
      { group: "香港", groupId: "hk", node: "a", samples: [400, 420, 410] },
      { group: "日本", groupId: "jp", node: "b", samples: fast },
    ],
  });
  const result = summarizeSites([
    fixture("a.example.org", [80, 90, 100]),
    fixture("b.example.org", []),
  ]);
  expect(result.best?.groupId).toBe("hk");
  expect(result.best?.successes).toBe(6);
  expect(result.recommend).toBe(true);
  expect(result.rows[2].covered).toBe(1);
});

it("已知广告和统计域名不参与默认诊断，保留主站、播放器及真实分片", () => {
  const hosts = new SiteHosts("www.example.org");
  for (const host of [
    "imasdk.googleapis.com",
    "a.doubleclick.net",
    "www.google-analytics.com",
    "cdn.plyr.io",
  ])
    hosts.add("https://" + host + "/asset", "script", "", 200);
  hosts.add("https://video.example.org/1.m4s", "xhr", "", 206);
  const sites = hosts.results();
  expect(sites.filter((s) => s.filtered).every((s) => !s.selected)).toBe(true);
  expect(
    sites
      .filter((s) => s.selected)
      .map((s) => s.host)
      .sort(),
  ).toEqual(["cdn.plyr.io", "video.example.org", "www.example.org"]);
});

it("视频加权优先，快速返回 403 的线路不能胜出", () => {
  const row = (group: string, ms: number, code = 200) => ({
    groupId: group,
    group,
    node: group,
    samples: [ms, ms, ms],
    status: Array(3).fill({ tcp: true, code }),
  });
  const base = {
    currentName: "default",
    current: [1200, 1200, 1200],
    currentStatus: Array(3).fill({ tcp: true, code: 200 }),
  };
  const result = summarizeSites([
    {
      ...base,
      host: "www.example.org",
      kind: "page",
      candidates: [row("a", 700), row("b", 100), row("c", 30, 403)],
    },
    {
      ...base,
      host: "video.example.org",
      kind: "video",
      candidates: [row("a", 200), row("b", 600), row("c", 30, 403)],
    },
  ]);
  expect(result.best?.groupId).toBe("a");
  expect(result.best?.latency).toBe(300);
  expect(result.rows.find((r) => r.groupId === "c")).toMatchObject({
    restricted: 6,
    successes: 6,
    comparable: false,
  });
  expect(result.recommend).toBe(true);
});
