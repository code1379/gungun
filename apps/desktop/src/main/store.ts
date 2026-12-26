import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  chainSchema,
  nodeSchema,
  resolveTag,
  settingsDefaults,
  settingsSchema,
  tagSchema,
  validateChain,
  validateVpsGraph,
  vpsSchema,
  type ActiveProxy,
  type Chain,
  type ProxyNode,
  type Settings,
  type Snapshot,
  type Tag,
  type Task,
  type TestResult,
  type VPS,
} from "@gungun/domain";

type Kind = "vps" | "nodes" | "tags" | "chains" | "tasks";

export class Store {
  readonly db: DatabaseSync;
  private depth = 0;
  beforeCatalogChange?: () => void;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(path), 0o700);
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS migrations(version INTEGER PRIMARY KEY); INSERT OR IGNORE INTO migrations VALUES(1);
 CREATE TABLE IF NOT EXISTS objects(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL CHECK(json_valid(data)),PRIMARY KEY(kind,id));
 CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL CHECK(json_valid(data)));
 CREATE TABLE IF NOT EXISTS results(kind TEXT NOT NULL,subject_id TEXT NOT NULL,source_id TEXT NOT NULL,data TEXT NOT NULL CHECK(json_valid(data)),PRIMARY KEY(kind,subject_id,source_id));
 CREATE TABLE IF NOT EXISTS host_keys(address TEXT PRIMARY KEY,fingerprint TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS local_state(key TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)));
 CREATE TABLE IF NOT EXISTS resource_audit(id INTEGER PRIMARY KEY,at TEXT NOT NULL,operation TEXT NOT NULL,resource TEXT NOT NULL,ok INTEGER NOT NULL,error TEXT);
 `);
    this.retirePreferredGroup();
    if (!this.local<boolean>("cloudflareAuditMigrated")) {
      const legacy = this.db.prepare("SELECT at,operation,resource,ok,error FROM resource_audit ORDER BY id").all() as {
        at: string; operation: string; resource: string; ok: number; error: string | null;
      }[];
      for (const row of legacy) {
        const at = row.at || new Date().toISOString();
        const ok = row.ok === 1;
        const task: Task = {
          id: randomUUID(), kind: "operation", type: row.operation, vpsId: null,
          state: ok ? "success" : "failed", progress: 100,
          steps: [{ name: row.resource, state: ok ? "success" : "failed", ...(row.error ? { message: row.error } : {}), at }],
          error: row.error, createdAt: at, updatedAt: at,
        };
        this.putRaw("tasks", task);
      }
      this.saveLocal("cloudflareAuditMigrated", true);
    }
    // Fold legacy per-resource VPS retirement operation records into their parent task.
    const tasks = this.all<Task>("tasks");
    const retirementParents = tasks.filter((task) => task.kind === "task" && task.type === "退役 VPS" && task.vpsId);
    const retirementChildren = tasks.filter((task) =>
      task.kind === "operation" && /^vpsRetire(?:Dns|Origin|Tunnel|TunnelRoutes)?$/.test(task.type),
    );
    for (const child of retirementChildren) {
      const resource = child.steps[0]?.name || "";
      const vpsId = resource.split("/", 1)[0];
      if (!vpsId) continue;
      const childTime = Date.parse(child.createdAt);
      const parent = retirementParents
        .filter((task) => task.vpsId === vpsId)
        .filter((task) => Math.abs(Date.parse(task.createdAt) - childTime) <= 30 * 60 * 1000)
        .sort((a, b) => Math.abs(Date.parse(a.createdAt) - childTime) - Math.abs(Date.parse(b.createdAt) - childTime))[0];
      if (!parent) continue;
      const detail = resource.slice(vpsId.length + 1) || vpsId;
      const names: Record<string, string> = {
        vpsRetireDns: `删除 DNS：${detail}`,
        vpsRetireOrigin: `删除 Origin Rule：${detail}`,
        vpsRetireTunnel: `删除 Cloudflare Tunnel：${detail}`,
        vpsRetireTunnelRoutes: `清理 Cloudflare Tunnel 路由：${detail}`,
        vpsRetire: "完成 VPS 退役",
      };
      parent.steps.push(...child.steps.map((step) => ({
        ...step,
        name: names[child.type] || step.name,
      })));
      parent.resourceName ||= "已退役 VPS";
      parent.updatedAt = child.updatedAt;
      this.putRaw("tasks", parent);
      this.db.prepare("DELETE FROM objects WHERE kind=? AND id=?").run("tasks", child.id);
    }
    for (const t of this.all<Task>("tasks"))
      if (t.state === "running" || t.state === "queued" || t.state === "cancelling")
        this.putRaw("tasks", {
          ...t,
          state: "interrupted",
          error: "应用退出，任务未完成；请检查 VPS 状态后重试",
          updatedAt: new Date().toISOString(),
        });
  }
  all<T>(kind: Kind): T[] {
    return this.db
      .prepare("SELECT data FROM objects WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((r) => JSON.parse(r.data as string) as T);
  }
  local<T>(key: string): T | undefined {
    const row = this.db.prepare("SELECT data FROM local_state WHERE key=?").get(key);
    return row ? JSON.parse(row.data as string) as T : undefined;
  }
  saveLocal(key: string, value: unknown) {
    this.db.prepare("INSERT INTO local_state VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(key, JSON.stringify(value));
  }
  recordOperation(operation: string, resource: string, ok: boolean, error?: string, durationMs = 0, vpsId: string | null = null) {
    const now = new Date().toISOString();
    const task: Task = {
      id: randomUUID(), kind: "operation", type: operation, vpsId,
      state: ok ? "success" : "failed", progress: 100,
      steps: [{ name: resource, state: ok ? "success" : "failed", ...(error ? { message: error.slice(-2000) } : {}), at: now }],
      error: error || null, durationMs, createdAt: now, updatedAt: now,
    };
    this.putRaw("tasks", task);
    this.db.prepare("INSERT INTO resource_audit(at,operation,resource,ok,error) VALUES(?,?,?,?,?)").run(now, operation, resource, Number(ok), error || null);
    return task;
  }
  audit(operation: string, resource: string, ok: boolean, error?: string) {
    this.recordOperation(operation, resource, ok, error);
  }
  audits() { return this.db.prepare("SELECT * FROM resource_audit ORDER BY id DESC LIMIT 100").all(); }
  get<T>(kind: Kind, id: string): T {
    const row = this.db
      .prepare("SELECT data FROM objects WHERE kind=? AND id=?")
      .get(kind, id);
    if (!row) throw new Error("记录不存在");
    return JSON.parse(row.data as string) as T;
  }
  putRaw<T extends { id: string }>(kind: Kind, item: T): T {
    if (kind !== "tasks") this.beforeCatalogChange?.();
    this.db
      .prepare(
        "INSERT INTO objects(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
      )
      .run(kind, item.id, JSON.stringify(item));
    return item;
  }
  transaction<T>(fn: () => T): T {
    const name = `nested_${this.depth++}`;
    const outer = this.depth === 1;
    this.db.exec(outer ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
    try {
      const r = fn();
      this.db.exec(outer ? "COMMIT" : `RELEASE SAVEPOINT ${name}`);
      return r;
    } catch (e) {
      this.db.exec(outer ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${name}`);
      if (!outer) this.db.exec(`RELEASE SAVEPOINT ${name}`);
      throw e;
    } finally {
      this.depth--;
    }
  }
  // Called inside the recovery transaction, before saveVps validates the new graph.
  rekeyVps(previous: VPS, id: string) {
    const old = previous.id;
    if (this.all<Task>("tasks").some(t => t.vpsId === old && ["queued", "running", "cancelling"].includes(t.state)))
      throw new Error("该主机还有任务在执行，请稍后再恢复");
    this.beforeCatalogChange?.();
    const from = "vps-" + old, to = "vps-" + id;
    for (const host of this.all<VPS>("vps"))
      if (host.jumpId === old) this.putRaw("vps", { ...host, jumpId: id });
    const nodes = this.all<ProxyNode>("nodes").filter(n => n.tagId === from || n.vpsId === old);
    if (nodes.length) {
      this.putRaw("tags", tagSchema.parse({ id: from, kind: "manual", name: "恢复前 · " + previous.name.slice(0, 70) }));
      for (const n of nodes) if (n.vpsId === old)
        this.putRaw("nodes", { ...n, vpsId: null, serviceId: "", source: "manual" });
    } else {
      this.db.prepare("DELETE FROM objects WHERE kind='tags' AND id=?").run(from);
    }
    for (const tag of this.all<Tag>("tags"))
      if (tag.tagIds.includes(from))
        this.putRaw("tags", { ...tag, tagIds: tag.tagIds.map(t => t === from ? to : t) });
    for (const key of ["policy", "policyDraft"]) {
      const plan = this.local<{groups: {source: string}[]}>(key);
      if (plan?.groups.some(g => g.source === from)) {
        for (const g of plan.groups) if (g.source === from) g.source = to;
        this.saveLocal(key, plan);
      }
    }
    this.db.prepare("DELETE FROM objects WHERE kind='vps' AND id=?").run(old);
  }
  saveVps(input: unknown) {
    const v = vpsSchema.parse(input);
    const hosts = this.all<VPS>("vps");
    const previous = hosts.find((x) => x.id === v.id);
    if (previous && previous.namespace !== v.namespace)
      throw new Error("VPS 独立域名标识创建后不可修改");
    if (hosts.some((x) => x.id !== v.id && x.namespace === v.namespace))
      throw new Error("独立域名标识已被其他 VPS 使用，请重新生成");
    validateVpsGraph([...hosts.filter((x) => x.id !== v.id), v]);
    return this.transaction(() => {
      this.putRaw("vps", v);
      this.putRaw(
        "tags",
        tagSchema.parse({ id: `vps-${v.id}`, name: v.name, kind: "vps" }),
      );
      return v;
    });
  }
  private retirePreferredGroup() {
    const retired = "preferred-ips";
    if (!this.all<Tag>("tags").some(t => t.id === retired)) return;
    this.transaction(() => {
      const nodes = this.all<ProxyNode>("nodes");
      const originals = new Set(nodes.filter(n => n.tagId !== retired && !n.preferredIPSourceId).map(n => n.id));
      const refs = this.db.prepare("SELECT 1 FROM local_state WHERE instr(data, ?) > 0 LIMIT 1");
      const replacement = randomUUID();
      const keepGroup = !!refs.get(retired);
      let retained = false;
      for (const n of nodes.filter(n => n.tagId === retired)) {
        if (!keepGroup && n.preferredIPSourceId && originals.has(n.preferredIPSourceId) &&
            !this.affectedChains(n.id).length && !refs.get(n.id)) {
          this.remove("nodes", n.id);
          continue;
        }
        // Keep orphaned or referenced endpoints usable without changing IDs.
        retained = true;
        this.putRaw("nodes", { ...n, preferredIPSourceId: undefined, tagId: replacement });
      }
      if (retained || keepGroup) {
        this.putRaw("tags", { id: replacement, name: "迁移的节点", kind: "manual", tagIds: [], url: "" });
        for (const key of ["policy", "policyDraft"]) {
          const plan = this.local<{groups: {source: string}[]}>(key);
          if (!plan?.groups.some(g => g.source === retired)) continue;
          for (const g of plan.groups) if (g.source === retired) g.source = replacement;
          this.saveLocal(key, plan);
        }
      }
      this.remove("tags", retired);
    });
  }
  saveNode(input: unknown) {
    const n = nodeSchema.parse(input);
    const t = this.get<Tag>("tags", n.tagId);
    if (t.kind === "aggregate") throw new Error("聚合组不能直接保存节点");
    return this.putRaw("nodes", n);
  }
  saveTag(input: unknown) {
    const t = tagSchema.parse(input);
    if (t.id === "all" || t.id === "chains") throw new Error("保留 Tag");
    if (t.id === "preferred-ips") throw new Error("旧优选分组已移除");
    if (t.kind === "aggregate" && this.all<ProxyNode>("nodes").some((node) => node.tagId === t.id))
      throw new Error("该分组仍有原始节点，请先移动节点，再改为动态聚合");
    const list = [...this.all<Tag>("tags").filter((x) => x.id !== t.id), t];
    resolveTag(t.id, [], list);
    return this.putRaw("tags", t);
  }
  saveChain(input: unknown) {
    const c = chainSchema.parse(input);
    validateChain(c, this.all("nodes"));
    return this.putRaw("chains", c);
  }
  affectedChains(nodeId: string) {
    return this.all<Chain>("chains").filter((c) => c.nodeIds.includes(nodeId));
  }
  remove(
    kind: "vps" | "nodes" | "tags" | "chains",
    id: string,
    confirmAffected = false,
  ) {
    return this.transaction(() => {
      this.beforeCatalogChange?.();
      if (kind === "nodes") {
        const chains = this.affectedChains(id);
        if (chains.length && !confirmAffected)
          throw new Error(
            `节点被链路引用：${chains.map((c) => c.name).join("、")}。确认后将同时删除这些链路`,
          );
        for (const c of chains) this.remove("chains", c.id);
        const entries=this.local<{nodeId:string}[]>("nodeEntries");
        if(entries?.some(e=>e.nodeId===id))this.saveLocal("nodeEntries",entries.filter(e=>e.nodeId!==id));
        const fronts=this.local<string[]>("gateFronts");
        if(fronts?.includes(id)){
          this.removeLocal("gatePool:"+id);
          this.saveLocal("gateFronts",fronts.filter(front=>front!==id));
        }
        this.db
          .prepare("DELETE FROM results WHERE kind=? AND subject_id=?")
          .run("node", id);
      }
      if (kind === "chains")
        this.db
          .prepare("DELETE FROM results WHERE kind=? AND subject_id=?")
          .run("chain", id);
      if (kind === "vps") {
        if (this.all<VPS>("vps").some((v) => v.jumpId === id))
          throw new Error("该 VPS 正被用作跳板机");
        this.remove("tags", `vps-${id}`, confirmAffected);
      }
      if (kind === "tags") {
        for (const n of this.all<ProxyNode>("nodes").filter(
          (n) => n.tagId === id,
        ))
          this.remove("nodes", n.id, confirmAffected);
        for (const t of this.all<Tag>("tags").filter((t) =>
          t.tagIds.includes(id),
        ))
          this.putRaw("tags", {
            ...t,
            tagIds: t.tagIds.filter((x) => x !== id),
          });
      }
      this.db
        .prepare("DELETE FROM objects WHERE kind=? AND id=?")
        .run(kind, id);
    });
  }
  settings(): Settings {
    const r = this.db.prepare("SELECT data FROM settings WHERE id=1").get();
    const parsed = settingsSchema.parse(r ? JSON.parse(r.data as string) : {});
    return {
      ...parsed,
      // Migrate the former default so the first post-upgrade comparison uses
      // the same Google 204 endpoint as v2rayN.
      latencyUrl:
        parsed.latencyUrl === "https://www.gstatic.com/generate_204"
          ? settingsDefaults.latencyUrl
          : parsed.latencyUrl,
    };
  }
  saveSettings(input: unknown) {
    const s = settingsSchema.parse(input);
    this.db
      .prepare(
        "INSERT INTO settings(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(JSON.stringify(s));
    return s;
  }
  result(r: TestResult) {
    this.db
      .prepare(
        "INSERT INTO results(kind,subject_id,source_id,data) VALUES(?,?,?,?) ON CONFLICT(kind,subject_id,source_id) DO UPDATE SET data=excluded.data",
      )
      .run(r.kind, r.subjectId, r.sourceId, JSON.stringify(r));
  }
  results(): TestResult[] {
    return this.db
      .prepare("SELECT data FROM results")
      .all()
      .map((r) => JSON.parse(r.data as string) as TestResult);
  }
  sync(vpsId: string, input: unknown) {
    const data = nodeSchema.array().parse(input);
    const tagId = `vps-${vpsId}`;
    this.get<VPS>("vps", vpsId);
    if (
      data.some(
        (n) => n.vpsId !== vpsId || n.tagId !== tagId || n.source !== "vps",
      )
    )
      throw new Error("远程导出不属于目标 VPS");
    return this.transaction(() => {
      const incoming = new Set(data.map((n) => n.id));
      for (const n of this.all<ProxyNode>("nodes").filter(
        (n) => n.vpsId === vpsId,
      ))
        if (!incoming.has(n.id)) this.remove("nodes", n.id, true);
      for (const n of data) this.saveNode(n);
      return data.length;
    });
  }
  importNodes(tagId: string, nodes: ProxyNode[], replace: boolean) {
    return this.transaction(() => {
      const old = this.all<ProxyNode>("nodes").filter((n) => n.tagId === tagId);
      const next: ProxyNode[] = [];
      for (const n of nodes) {
        const matchIndex = old.findIndex(
          (o) =>
            o.protocol === n.protocol &&
            o.address === n.address &&
            o.port === n.port &&
            o.uuid === n.uuid &&
            o.password === n.password &&
            (o.username ?? "") === (n.username ?? "") &&
            (n.protocol !== "vmess" || (
              o.vmess?.network === n.vmess?.network &&
              o.vmess?.serviceName === n.vmess?.serviceName &&
              o.path === n.path && o.host === n.host && o.sni === n.sni && o.tls === n.tls
            )),
        );
        const match = matchIndex < 0 ? undefined : old.splice(matchIndex, 1)[0];
        next.push({ ...n, id: match?.id || n.id, tagId });
      }
      if (replace) {
        const ids = new Set(next.map((n) => n.id));
        for (const n of old)
          if (!ids.has(n.id)) this.remove("nodes", n.id, true);
      }
      for (const n of next) this.saveNode(n);
      return next.length;
    });
  }
  fingerprint(address: string) {
    return this.db
      .prepare("SELECT fingerprint FROM host_keys WHERE address=?")
      .get(address)?.fingerprint as string | undefined;
  }
  trust(address: string, fp: string) {
    this.db
      .prepare(
        "INSERT INTO host_keys VALUES(?,?) ON CONFLICT(address) DO UPDATE SET fingerprint=excluded.fingerprint",
      )
      .run(address, fp);
  }
  forgetHostKey(address: string) {
    this.db.prepare("DELETE FROM host_keys WHERE address=?").run(address);
  }
  removeLocal(key: string) {
    this.db.prepare("DELETE FROM local_state WHERE key=?").run(key);
  }
  snapshot(): Snapshot {
    return {
      activeProxy: this.local<ActiveProxy>("activeProxy") || null,
      vps: this.all("vps"),
      nodes: this.all("nodes"),
      chains: this.all("chains"),
      tags: this.all("tags"),
      tasks: this.all("tasks"),
      results: this.results(),
      settings: {
        ...this.settings(),
        cloudflareKey: this.settings().cloudflareKey ? "********" : "",
      },
    };
  }
  task(type: string, vpsId: string | null, summary?: string, resourceName?: string, subscriptionId?: string): Task {
    const now = new Date().toISOString();
    return this.putRaw("tasks", {
      id: randomUUID(),
      kind: "task",
      type,
      ...(summary ? { summary } : {}),
      ...(resourceName ? { resourceName } : {}),
      ...(subscriptionId ? { subscriptionId } : {}),
      vpsId,
      state: "queued",
      progress: 0,
      steps: [],
      error: null,
      createdAt: now,
      updatedAt: now,
    });
  }
  close() {
    this.db.close();
  }
}
