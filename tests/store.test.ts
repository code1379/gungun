import { afterEach, describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {withPreferredAddress} from "../apps/desktop/src/main/preferred-ip-probe";
import { Store } from "../apps/desktop/src/main/store";
import { nodeSchema, vpsSchema, type Task } from "../packages/domain/src/index";
const stores: Store[] = [];
const paths: string[] = [];
function store() {
  const path = mkdtempSync(join(tmpdir(), "gungun-test-"));
  paths.push(path);
  const s = new Store(join(path, "db.sqlite"));
  stores.push(s);
  return s;
}
function vps() {
  return vpsSchema.parse({
    id: randomUUID(),
    name: "HK",
    kind: "public",
    address: "localhost",
    publicAddress: "127.0.0.1",
    username: "root",
    auth: "password",
    namespace: "a7k2p",
  });
}
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const path of paths.splice(0))
    rmSync(path, { recursive: true, force: true });
});
describe("SQLite 数据一致性", () => {
  it("主题默认跟随系统，三种偏好可以保存并在重启后恢复", () => {
    const s = store();
    expect(s.settings().palette).toBe("terracotta");
    expect(s.settings().theme).toBe("system");
    for (const theme of ["dark", "light", "system"] as const) {
      s.saveSettings({ ...s.settings(), theme });
      expect(s.snapshot().settings.theme).toBe(theme);
    }
    s.saveSettings({ ...s.settings(), theme: "light", palette: "forest" });
    s.close();
    stores.pop();
    const reopened = new Store(join(paths[0], "db.sqlite"));
    stores.push(reopened);
    expect(reopened.settings().palette).toBe("forest");
    expect(reopened.settings().theme).toBe("light");
  });
  it("已有原始节点的分组不能直接转换为动态聚合", () => {
    const s = store();
    s.saveTag({ id: "manual", name: "manual", kind: "manual" });
    s.saveNode({
      id: "n",
      name: "n",
      protocol: "snell",
      address: "localhost",
      port: 12345,
      tagId: "manual",
    });
    expect(() =>
      s.saveTag({
        id: "manual",
        name: "aggregate",
        kind: "aggregate",
        tagIds: [],
      }),
    ).toThrow("原始节点");
    expect(s.get<{ kind: string }>("tags", "manual").kind).toBe("manual");
    expect(s.all("nodes")).toHaveLength(1);
  });
  it("持久化 VPS 与独立 Tag，并限制文件权限", () => {
    const s = store();
    const v = vps();
    s.saveVps(v);
    expect(s.all("tags")).toHaveLength(1);
    expect(s.snapshot().vps[0]).toEqual(v);
    expect(statSync(join(paths[0], "db.sqlite")).mode & 0o777).toBe(0o600);
    s.saveSettings({ ...s.settings(), cloudflareKey: "private-key" });
    expect(s.snapshot().settings.cloudflareKey).toBe("********");
    expect(s.settings().cloudflareKey).toBe("private-key");
  });
  it("同步原子替换和链路引用更新，删除原节点须确认影响", () => {
    const s = store();
    const v = vps();
    s.saveVps(v);
    const make = (suffix: string) =>
      nodeSchema.parse({
        id: v.id + suffix,
        name: suffix,
        protocol: "snell",
        address: "localhost",
        port: 12345,
        password: "a-long-secret",
        vpsId: v.id,
        tagId: `vps-${v.id}`,
        source: "vps",
      });
    const a = make("a"),
      b = make("b");
    s.sync(v.id, [a, b]);
    const c = { id: randomUUID(), name: "chain", nodeIds: [a.id, b.id] };
    s.saveChain(c);
    expect(() => s.remove("nodes", a.id)).toThrow("引用");
    expect(s.all("nodes")).toHaveLength(2);
    s.sync(v.id, [{ ...a, port: 23456 }, b]);
    expect(s.get("chains", c.id)).toEqual(c);
    expect(s.get<typeof a>("nodes", a.id).port).toBe(23456);
    s.sync(v.id, [a]);
    expect(s.all("chains")).toHaveLength(0);
    expect(s.all("nodes")).toHaveLength(1);
  });
  it("导出数据不属于此 VPS 时拒绝，原数据不丢失", () => {
    const s = store();
    const v = vps();
    s.saveVps(v);
    const n = nodeSchema.parse({
      id: "n",
      name: "n",
      protocol: "snell",
      address: "localhost",
      port: 12345,
      tagId: `vps-${v.id}`,
      vpsId: v.id,
      source: "vps",
    });
    s.sync(v.id, [n]);
    expect(() => s.sync(v.id, [{ ...n, vpsId: "other" }])).toThrow("不属于");
    expect(s.all("nodes")).toHaveLength(1);
  });
  it("只保留每个主体、类型与测试来源的最新结果", () => {
    const s = store();
    const r = {
      subjectId: "a",
      kind: "node" as const,
      sourceId: "local",
      latencyMs: 1,
      speedMBps: null,
      error: null,
      testedAt: "now",
    };
    s.result(r);
    s.result({ ...r, latencyMs: 2 });
    s.result({ ...r, kind: "chain" });
    s.result({ ...r, sourceId: "vps" });
    expect(s.results()).toHaveLength(3);
    expect(
      s.results().find((r) => r.kind === "node" && r.sourceId === "local")
        ?.latencyMs,
    ).toBe(2);
  });
  it("重启时未完成任务标为中断", () => {
    const s = store();
    const task = s.task("deploy", "vps");
    s.putRaw("tasks", { ...task, state: "running" });
    s.close();
    stores.pop();
    const reopened = new Store(join(paths[0], "db.sqlite"));
    stores.push(reopened);
    expect(reopened.get<Task>("tasks", task.id).state).toBe("interrupted");
  });
  it("订阅更新保留已有 ID，已删除节点移除受影响链路", () => {
    const s = store();
    s.saveTag({
      id: "sub",
      name: "sub",
      kind: "subscription",
      tagIds: [],
      url: "https://example.com",
    });
    const a = nodeSchema.parse({
        id: "a",
        name: "A",
        protocol: "anytls",
        address: "localhost",
        port: 12345,
        tagId: "sub",
        source: "subscription",
      }),
      b = { ...a, id: "b", port: 12346 };
    s.importNodes("sub", [a, b], true);
    s.saveChain({ id: randomUUID(), name: "chain", nodeIds: ["a", "b"] });
    s.importNodes("sub", [{ ...a, id: "incoming", name: "Updated" }], true);
    expect(s.all<typeof a>("nodes")[0].id).toBe("a");
    expect(s.all<typeof a>("nodes")[0].name).toBe("Updated");
    expect(s.all("chains")).toHaveLength(0);
  });
  it("嵌套事务失败时整体回滚", () => {
    const s = store();
    expect(() =>
      s.transaction(() => {
        s.saveTag({ id: "m", name: "m", kind: "manual" });
        s.transaction(() => {
          throw new Error("failure");
        });
      }),
    ).toThrow("failure");
    expect(s.all("tags")).toEqual([]);
  });
  it("单独应用 IPv6 保留原节点的连接参数", () => {
    const s = store();
    s.saveTag({ id: "manual", name: "手动", kind: "manual" });
    s.saveNode({
      id: "edge", name: "Edge", tagId: "manual", address: "edge.example.com",
      protocol: "vless-ws", access: "cdn", port: 443, path: "/ws", uuid: "uuid",
    });
    expect(withPreferredAddress(s.get("nodes","edge"), "2606:4700::1")).toMatchObject({
      address: "2606:4700::1", sni: "edge.example.com", host: "edge.example.com", path: "/ws", uuid: "uuid",
    });
  });
  it("删除节点清理独立入口，保留同服务器的其他节点偏好",()=>{
    const s=store();
    s.saveLocal("nodeEntries",[{nodeId:"edge"},{nodeId:"other"}]);
    s.remove("nodes","edge",true);
    expect(s.local("nodeEntries")).toEqual([{nodeId:"other"}]);
  });
  it("短操作统一写入任务中心并保存结果、耗时和目标 VPS", () => {
    const s = store();
    const v = vps();
    s.saveVps(v);
    const item = s.recordOperation("saveVps", v.name, true, undefined, 42, v.id);
    const saved = s.get<Task>("tasks", item.id);
    expect(saved.kind).toBe("operation");
    expect(saved.state).toBe("success");
    expect(saved.durationMs).toBe(42);
    expect(saved.vpsId).toBe(v.id);
    expect(s.snapshot().tasks.some((task) => task.id === item.id)).toBe(true);
  });
  it("把旧 Cloudflare 审计记录一次性迁移到任务中心", () => {
    const path = mkdtempSync(join(tmpdir(), "gungun-audit-migration-"));
    const first = new Store(join(path, "db.sqlite"));
    first.removeLocal("cloudflareAuditMigrated");
    first.db.prepare("INSERT INTO resource_audit(at,operation,resource,ok,error) VALUES(?,?,?,?,?)")
      .run("2026-11-29T10:00:00.000Z", "dnsDelete", "zone/record-1", 0, "failed");
    first.close();
    const reopened = new Store(join(path, "db.sqlite"));
    try {
      const migrated = reopened.all<Task>("tasks").filter((task) => task.kind === "operation");
      expect(migrated).toHaveLength(1);
      expect(migrated[0].type).toBe("dnsDelete");
      expect(migrated[0].state).toBe("failed");
      expect(migrated[0].steps[0].name).toBe("zone/record-1");
    } finally {
      reopened.close();
      rmSync(path, { recursive: true, force: true });
    }
  });

  it("将旧版 VPS 退役子操作记录合并到父任务并移除重复记录", () => {
    const s = store();
    const v = vps();
    s.saveVps(v);
    const parent = s.task("退役 VPS", v.id, undefined, v.name);
    s.putRaw("tasks", { ...parent, state: "success", progress: 100 });
    s.recordOperation("vpsRetireDns", `${v.id}/cdn.a7k2p.example.com`, true);
    s.recordOperation("vpsRetireTunnel", `${v.id}/tunnel-123`, true);
    s.remove("vps", v.id, true);
    const path = paths[paths.length - 1];
    s.close();
    stores.pop();
    const reopened = new Store(join(path, "db.sqlite"));
    stores.push(reopened);
    const all = reopened.all<Task>("tasks");
    const grouped = all.find((task) => task.id === parent.id);
    expect(grouped?.resourceName).toBe(v.name);
    expect(grouped?.steps.map((step) => step.name)).toContain("删除 DNS：cdn.a7k2p.example.com");
    expect(grouped?.steps.map((step) => step.name)).toContain("删除 Cloudflare Tunnel：tunnel-123");
    expect(all.filter((task) => task.kind === "operation" && task.type.startsWith("vpsRetire"))).toHaveLength(0);
    expect(all.filter((task) => task.type === "退役 VPS")).toHaveLength(1);
  });

});

it("同地址与 UUID 的 VMess 路径重排后各自保留 ID", () => {
  const s = store();
  s.saveTag({ id: "sub", name: "sub", kind: "subscription", url: "https://example.com" });
  const a = nodeSchema.parse({
    id: "a", name: "A", protocol: "vmess", address: "localhost", port: 443,
    uuid: randomUUID(), tagId: "sub", path: "/a",
    vmess: { network: "ws", cipher: "auto", alterId: 0, serviceName: "" },
  });
  const b = { ...a, id: "b", path: "/b" };
  s.importNodes("sub", [a, b], true);
  s.importNodes("sub", [b, a].map(n => ({ ...n, id: randomUUID() })), true);
  expect(s.get<typeof a>("nodes", "a").path).toBe("/a");
  expect(s.get<typeof a>("nodes", "b").path).toBe("/b");
});

it("升级时删除旧优选分组和重复副本，保留原节点、优选池及链路引用", () => {
  const s = store();
  s.saveTag({ id: "m", name: "manual", kind: "manual" });
  s.putRaw("tags", { id: "preferred-ips", name: "优选 IP", kind: "preferred-ip", tagIds: [] });
  const n = nodeSchema.parse({ id: "original", name: "edge", protocol: "vless-ws", access: "cdn",
    tagId: "m", address: "example.com", port: 443 });
  s.saveNode(n);
  for (const id of ["duplicate", "in-use"])
    s.putRaw("nodes", { ...n, id, preferredIPSourceId: n.id, address: "192.0.2.1", tagId: "preferred-ips" });
  s.putRaw("chains", { id: "chain", name: "test", nodeIds: ["original", "in-use"] });
  s.saveLocal("preferredIPPool", [{ address: "192.0.2.1" }]);
  s.close();
  stores.pop();
  const next = new Store(join(paths.at(-1)!, "db.sqlite"));
  stores.push(next);
  expect(next.snapshot().tags.map(t => t.id)).not.toContain("preferred-ips");
  expect(next.snapshot().nodes.map(n => n.id).sort()).toEqual(["in-use", "original"]);
  expect(next.snapshot().chains).toHaveLength(1);
  expect(next.local("preferredIPPool")).toEqual([{address: "192.0.2.1"}]);
  expect(next.get("nodes", "original")).toEqual(n);
});
