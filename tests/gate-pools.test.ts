import * as generator from "../apps/desktop/src/main/vpn-gate-generator";
import { expect, it, vi, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalNode,
  nodeSchema,
  policyGroupSchema,
} from "../packages/domain/src";
import { GatePools } from "../apps/desktop/src/main/gate-pools";
import { Store } from "../apps/desktop/src/main/store";
import { Benchmark } from "../apps/desktop/src/main/benchmark";
import type { SSH } from "../apps/desktop/src/main/ssh";

const front = nodeSchema.parse({
  name: "HK",
  id: "a",
  address: "127.0.0.1",
  port: 8080,
  protocol: "anytls",
  password: "test",
  tagId: "local",
});
const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  cleanup.splice(0).forEach((fn) => fn());
});
function fixture(count = 8) {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));
  const store = new Store(join(dir, "db"));
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.saveSettings({ ...store.settings(), localCore: "mihomo" });
  store.saveLocal("gateFronts", ["a"]);
  store.saveLocal("gatePool:a", {
    revision: createHash("sha256").update(canonicalNode(front)).digest("hex"),
    frontId: "a",
    updatedAt: "now",
    results: {},
    candidates: Array.from({ length: count }, (_, i) => ({
      country: "JP",
      proxy: { server: "127.0.0.1", port: 1000 + i },
    })),
  });
  const benchmark = new Benchmark("unused", {} as SSH);
  const measure = vi.spyOn(benchmark, "measure");
  const gates = new GatePools(
    store,
    (id) => (id === front.id ? front : { ...front, id, address: "127.0.0.2" }),
    async () => "",
    "",
    benchmark,
    () => {},
    () => {},
  );
  return { store, gates, measure, status: () => gates.summaries([front])[0] };
}
it("三个并发探测，超时逐项显示，支持停止且不继续排队", async () => {
  const { gates, measure, status } = fixture();
  measure.mockImplementation(async (...args) => {
    await new Promise((resolve) =>
      args[6]?.signal.addEventListener("abort", resolve),
    );
    throw new Error("cancelled");
  });
  const job = gates.measure("a", "JP", false);
  expect(status().probeMessages?.JP).toContain("完成后更新列表");
  expect(measure).toHaveBeenCalledTimes(3);
  expect(measure.mock.calls[0][3]).toMatchObject({
    timeoutMs: 10000,
    downloadBytes: 1000000,
  });
  expect(
    Object.values(status().probes!.JP.items).filter(
      (i) => i.state === "queued",
    ),
  ).toHaveLength(5);
  gates.cancel("a");
  await job;
  expect(status().probeMessages?.JP).toBe("已停止测速");
  expect(measure).toHaveBeenCalledTimes(3);
  expect(status().probes!.JP.running).toBe(false);
  measure.mockRejectedValue(new Error("curl: (28) Operation timed out"));
  await expect(gates.measure("a", "JP", false)).rejects.toThrow(
    "连接超时 8 个",
  );
  expect(status().probes!.JP.items["127.0.0.1:1000"].error).toBe("连接超时");
});
it("下载串行且失败后保留可用延迟及上一次下载排名", async () => {
  const { gates, measure, status } = fixture();
  let active = 0,
    peak = 0;
  measure.mockImplementation(async (...args) => {
    const speedMBps = await args[6]!.download(70, async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return 1;
    });
    return { latencyMs: 70, speedMBps, error: null };
  });
  await gates.measure("a", "JP", true);
  expect(peak).toBe(1);
  const previous = status().results["JP:download"];
  measure.mockResolvedValue({
    latencyMs: 55,
    speedMBps: null,
    error: "curl: (28)",
  });
  await expect(
    gates.measure("a", "JP", true, "127.0.0.1:1000"),
  ).rejects.toThrow("下载超时");
  expect(status().results["JP:download"]).toEqual(previous);
  expect(status().results.JP.scores).toHaveLength(8);
  expect(status().results.JP.scores[0].latencyMs).toBe(55);
});

it("从旧版清单迁移，新前置共用候选且排名隔离", async () => {
  const { store, gates, measure } = fixture();
  measure.mockResolvedValue({ latencyMs: 4900, speedMBps: null, error: null });
  await gates.measure("a", "JP", false, "127.0.0.1:1000");
  const other = { ...front, id: "b", address: "127.0.0.2" };
  expect(gates.get(other)?.candidates).toHaveLength(8);
  expect(gates.get(other)?.results).toEqual({});
  expect(gates.get(front)?.results.JP.scores[0].latencyMs).toBe(4900);
  expect(gates.get({ ...front, address: "127.0.0.3" })?.results).toEqual({});
  expect(store.local("gatePool:a")).not.toHaveProperty("candidates");
  expect(gates.summaries([other])[0].countries.JP).toHaveLength(8);
  expect(measure.mock.calls[0][6]?.proxyName).toBe("gate-exit");
});

it("从清单继续补测，收满八个可用出口后停止", async () => {
  const { measure, gates, status } = fixture(25);
  measure
    .mockRejectedValueOnce(new Error("timeout"))
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValue({ latencyMs: 550, speedMBps: null, error: null });
  await gates.measure("a", "JP", false);
  expect(measure).toHaveBeenCalledTimes(10);
  expect(status().probeMessages?.JP).toContain("已选满 8 个出口");
  expect(status().countries.JP).toHaveLength(25);
  expect(status().results.JP.scores).toHaveLength(8);
});

it("首次测速先发布可用出口，剩余结果按延迟补齐", async () => {
  const { gates, measure, status } = fixture(2);
  let release!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  measure
    .mockResolvedValueOnce({ latencyMs: 500, speedMBps: null, error: null })
    .mockImplementation(async () => {
      await wait;
      return { latencyMs: 150, speedMBps: null, error: null };
    });
  const job = gates.measure("a", "JP", false);
  try {
    await vi.waitFor(() => expect(status().results.JP?.scores).toHaveLength(1));
    expect(status().probes!.JP.running).toBe(true);
  } finally {
    release();
    await job;
  }
  expect(status().probeMessages?.JP).toContain("入选 2 个");
  expect(status().results.JP.scores.map((s) => s.latencyMs)).toEqual([
    150, 500,
  ]);
});

it("按主机名筛选，未知节点只在排除机房或全部中参与，排名独立保存", async () => {
  const { store, gates, measure, status } = fixture(3);
  const candidates = gates.get(front)!.candidates.map((c, i) => ({
    ...c,
    stats: { host: ["vpn12345", "public-vpn-4", "unknown"][i] },
  }));
  store.saveLocal("gateCatalog", { updatedAt: "new", candidates });
  measure.mockResolvedValue({ latencyMs: 500, speedMBps: null, error: null });
  await gates.measure("a", "JP", false, undefined, "residential");
  await gates.measure("a", "JP", false, undefined, "exclude-public");
  await gates.measure("a", "JP", false);
  expect(measure).toHaveBeenCalledTimes(6);
  expect(status().results["JP:residential"].scores).toHaveLength(1);
  expect(status().results["JP:exclude-public"].scores).toHaveLength(2);
  expect(status().results.JP.scores).toHaveLength(3);
  await expect(
    gates.measure("a", "JP", false, "127.0.0.1:1001", "residential"),
  ).rejects.toThrow("出口已失效");
});

it("经前置获取失败、直连清单为空时使用 HTTPS 镜像", async () => {
  const { loadGateCatalog } =
    await import("../apps/desktop/src/main/vpn-gate-generator");
  const candidates = fixture(1).gates.get(front)!.candidates;
  const load = vi
    .fn<
      typeof import("../apps/desktop/src/main/vpn-gate-generator").generateVpnGate
    >()
    .mockRejectedValueOnce(Error("timeout"))
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce(candidates);
  const catalog = await loadGateCatalog(front, async () => "", "", load);
  expect(load.mock.calls.map((args) => args[0])).toEqual([
    front,
    undefined,
    undefined,
  ]);
  expect(load.mock.calls[2][3]).toMatch(/^https:\/\/fastly\.jsdelivr\.net/);
  expect(catalog).toEqual({ source: "fastly.jsdelivr.net", candidates });
});

it("策略卡只测当前指定的整链延迟，不写入原排名", async () => {
  const { gates, measure, status } = fixture(2);
  measure.mockResolvedValue({ latencyMs: 184, speedMBps: null, error: null });
  await gates.measure("a", "JP", false);
  const before = status().results;
  measure.mockResolvedValue({ latencyMs: 250, speedMBps: null, error: null });
  expect(await gates.probeExit("a", "JP", "127.0.0.1:1001")).toBe(250);
  expect(measure.mock.calls.at(-1)?.[5]?.(1080).proxies).toMatchObject([
    {},
    { port: 1001, "dialer-proxy": expect.any(String) },
  ]);
  expect(status().results).toEqual(before);
});

const jpGroup = policyGroupSchema.parse({
  id: "jp",
  name: "JP",
  strategy: "fallback",
  source: "",
  filter: "",
  members: [],
  selected: "",
  gate: { frontId: "a", country: "JP", metric: "latency" },
});

it("刷新保留一个未变的出口，只补七个，重复组和已满组不重复测速", async () => {
  const { gates, status, measure } = fixture(26);
  measure.mockResolvedValue({ latencyMs: 90, speedMBps: null, error: null });
  await gates.measure("a", "JP", false, "127.0.0.1:1000");
  measure.mockClear();
  const candidates = gates.get(front)!.candidates;
  vi.spyOn(generator, "loadGateCatalog").mockResolvedValue({
    candidates,
    source: "test",
  });
  measure.mockImplementation(async () => {
    expect(status().results.JP.scores).toHaveLength(1);
    return { latencyMs: 50, speedMBps: null, error: null };
  });
  await gates.refresh("a", [jpGroup, jpGroup]);
  expect(measure).toHaveBeenCalledTimes(7);
  expect(status().results.JP.scores).toHaveLength(8);
  expect(status().results.JP.scores.at(-1)?.latencyMs).toBe(90);
  await gates.refresh("a", [jpGroup]);
  expect(measure).toHaveBeenCalledTimes(7);
});

it("旧出口全失效时，补测失败不改清单及排名，成功后才发布新下载排名", async () => {
  const { gates, status, measure } = fixture(10);
  const download = {
    ...jpGroup,
    gate: { ...jpGroup.gate!, metric: "download" as const },
  };
  measure.mockResolvedValue({ latencyMs: 90, speedMBps: 2, error: null });
  await gates.measure("a", "JP", true);
  const old = status();
  const candidates = gates.get(front)!.candidates.map((c) => ({
    ...c,
    proxy: { ...c.proxy, port: c.proxy.port + 100 },
  }));
  vi.spyOn(generator, "loadGateCatalog").mockResolvedValue({
    candidates,
    source: "test",
  });
  measure.mockRejectedValue(new Error("timeout"));
  await expect(gates.refresh("a", [download])).rejects.toThrow("连接超时");
  expect(status().probeMessages?.["JP:download"]).toContain("保留原列表");
  expect(status().results).toEqual(old.results);
  expect(status().countries).toEqual(old.countries);
  measure.mockResolvedValue({ latencyMs: 60, speedMBps: 3, error: null });
  await gates.refresh("a", [download]);
  expect(status().results["JP:download"].scores).toHaveLength(8);
  expect(status().results["JP:download"].scores[0].speedMBps).toBe(3);
  expect(status().probeMessages?.["JP:download"]).toContain("自动刷新完成");
  expect(status().countries.JP[0]).toBe("127.0.0.1:1100");
});

it("自动补测跳过固定出口，遵循住宅筛选", async () => {
  const { gates, status, measure } = fixture(10);
  const candidates = gates.get(front)!.candidates.map((c, i) => ({
    ...c,
    proxy: { ...c.proxy, name: i === 1 ? "vpn12345" : "public-vpn-4" },
  }));
  vi.spyOn(generator, "loadGateCatalog").mockResolvedValue({
    candidates,
    source: "test",
  });
  measure.mockResolvedValue({ latencyMs: 70, speedMBps: null, error: null });
  await gates.refresh("a", [
    { ...jpGroup, gate: { ...jpGroup.gate!, pinned: "127.0.0.1:1000" } },
    { ...jpGroup, gate: { ...jpGroup.gate!, filter: "residential" } },
  ]);
  expect(measure).toHaveBeenCalledTimes(1);
  expect(status().results["JP:residential"].scores[0].address).toBe(
    "127.0.0.1:1001",
  );
});

it("两个前置共用一次清单刷新，分别按自己的整链结果排名", async () => {
  const { gates, measure, status } = fixture(10);
  const load = vi.spyOn(generator, "loadGateCatalog").mockResolvedValue({
    candidates: gates.get(front)!.candidates,
    source: "test",
  });
  measure.mockImplementation(async ([node]) => ({
    latencyMs: node.id === "a" ? 80 : 180,
    speedMBps: null,
    error: null,
  }));
  await gates.refresh("a", [
    jpGroup,
    { ...jpGroup, gate: { ...jpGroup.gate!, frontId: "b" } },
  ]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(measure).toHaveBeenCalledTimes(16);
  expect(status().results.JP.scores[0].latencyMs).toBe(80);
  expect(
    gates.get({ ...front, id: "b", address: "127.0.0.2" })!.results.JP.scores[0]
      .latencyMs,
  ).toBe(180);
});
