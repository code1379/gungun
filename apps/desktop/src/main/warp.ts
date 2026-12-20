import { cityNames } from "./preferred-ip-name";
import { dialog, shell } from "electron";
import { writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync, existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { z } from "zod";
import { bindMasque, type ProxyNode, type TestResult } from "@gungun/domain";
import type { Store } from "./store";
import { availablePort } from "./local-runtime";
import {
  parseAccount,
  register,
  enroll,
  candidates,
  fingerprint,
  type Account,
  type Pending,
  type Endpoint,
} from "./warp-account";
import {
  buildWarpYaml,
  generateNodes,
  exportSchema,
  type Generated,
} from "./warp-export";
import { pooled } from "./tasks";
import type { WarpProbe } from "./warp-probe";
import {
  ccOptions,
  exportDefaults,
  type ExportSettings,
} from "../warp-sources";
import {
  defaultWarpOptions,
  warpSources,
  warpPorts,
  type WarpOptions,
} from "../warp-sources";
import { getList, official } from "./warp-sources";
import { Tunnel, type Result } from "./warp-tunnel";

const request = z.object({
  action: z.enum([
    "list",
    "register",
    "login",
    "import",
    "retry",
    "export",
    "scan",
    "generate",
    "saveYaml",
    "connectGenerated",
    "endpoints",
    "sourceList",
    "sourceLink",
    "connect",
    "stop",
    "delete",
    "publish",
    "diagnose",
    "cancel",
  ]),
  id: z.string().default(""),
  name: z.string().trim().max(80).default(""),
  kind: z.enum(["WARP", "Zero Trust"]).optional(),
  input: z.string().trim().max(65536).default(""),
  consent: z.boolean().default(false),
  mode: z.enum(["H3", "H2"]).default("H3"),
  custom: z.string().max(2048).default(""),
  settings: exportSchema.default(exportDefaults),
  options: z
    .object({
      ipv6: z.boolean(),
      third4: z.boolean(),
      third6: z.boolean(),
      ports: z
        .array(
          z
            .number()
            .int()
            .refine((p) => warpPorts.includes(p)),
        )
        .min(1)
        .max(warpPorts.length),
    })
    .default(defaultWarpOptions),
  family: z.union([z.literal(4), z.literal(6)]).default(4),
  refresh: z.boolean().default(false),
  front: z.literal("").optional(),
  tag: z.string().default(""),
  download: z.boolean().default(false),
  index: z.number().int().nonnegative().optional(),
});
type Row = {
  id: string;
  name: string;
  kind: Pending["type"];
  sealed: string;
  hash: string;
  pending: boolean;
  password: string;
  port: number;
  results: Result[];
  front?: string; // Legacy rows only. A new direct scan is required.
  fixed?: number;
  mode: Endpoint["protocol"];
  custom: string;
  options?: WarpOptions;
  settings?: ExportSettings;
  generated?: Generated[];
  catalog?: Record<string, string>;
};
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function signature(n: ProxyNode) {
  return digest([n.address, n.port, n.sni, n.masque]);
}
const cityCountries: Record<string, string> = {
  AKL: "NZ",
  AMS: "NL",
  ARN: "SE",
  ATL: "US",
  BKK: "TH",
  BOM: "IN",
  BOS: "US",
  CDG: "FR",
  DFW: "US",
  DUB: "IE",
  DXB: "AE",
  EWR: "US",
  FRA: "DE",
  GRU: "BR",
  HKG: "HK",
  HNL: "US",
  IAD: "US",
  ICN: "KR",
  IST: "TR",
  JNB: "ZA",
  KIX: "JP",
  KUL: "MY",
  LAX: "US",
  LHR: "GB",
  MAD: "ES",
  MEL: "AU",
  MIA: "US",
  MRS: "FR",
  MXP: "IT",
  NRT: "JP",
  ORD: "US",
  SEA: "US",
  SFO: "US",
  SIN: "SG",
  SJC: "US",
  SYD: "AU",
  TPE: "TW",
  VIE: "AT",
  WAW: "PL",
  YYZ: "CA",
  ZRH: "CH",
};
function responseSite(r: Result) {
  if (!r.colo)
    return r.exit || r.geo
      ? "机房未知"
      : r.ms != null
        ? "地区未核实"
        : "出口检测失败";
  const code = cityCountries[r.colo];
  const flag = code
    ? String.fromCodePoint(...Array.from(code, (c) => 127397 + c.charCodeAt(0)))
    : "";
  return [flag, cityNames[r.colo], r.colo].filter(Boolean).join(" ");
}
function routeName(row: Row, e: Generated, r: Result, index: number) {
  const account = row.name
    .replace(/^Zero Trust (\d+)$/, "ZT$1")
    .replace(/^WARP (\d+)$/, "WARP$1")
    .slice(0, 28);
  return [
    account,
    e.protocol,
    responseSite(r),
    e.port + " #" + (index + 1),
  ].join(" · ");
}
export class Warp {
  private probing?: AbortController;
  private live = new Map<string, { tunnel: Tunnel; result: Result }>();
  private jobs = new Set<Tunnel>();
  private busy = false;
  private cancelled = false;
  private quitting = false;
  private timer?: ReturnType<typeof setInterval>;
  private status = "";
  private errors = new Map<string, string>();
  constructor(
    private store: Store,
    private resources: string,
    private notify: () => void,
    private dataDir: string,
    private probe?: WarpProbe,
  ) {
    for (const row of this.rows()) {
      if (
        row.catalog ||
        row.pending ||
        !row.generated?.length ||
        !row.sealed.startsWith("v1.")
      )
        continue;
      try {
        this.sync(row);
      } catch {
        this.errors.set(row.id, "旧节点同步失败，请检查 WARP 标签后重新生成");
      }
    }
  }
  bindLocal(nodes: ProxyNode[]) {
    if (!nodes.some((n) => n.masque)) return nodes;
    const rows = new Map(this.rows().map((r) => [r.id, r]));
    const cache = new Map<string, Account>();
    for (const n of nodes) {
      if (!n.masque) continue;
      const row = rows.get(n.masque.accountId);
      if (!row || row.catalog?.[n.id] !== signature(n)) continue;
      if (!ccOptions.some((cc) => cc === n.masque?.cc))
        n.masque.cc = exportDefaults.cc;
      bindMasque(n, () => {
        const account = cache.get(row.id) ?? this.read(row);
        cache.set(row.id, account);
        return account;
      });
    }
    return nodes;
  }
  recordRetest(
    subject: ProxyNode,
    test: TestResult,
    info: Pick<Result, "exit" | "country" | "geo" | "colo">,
  ) {
    const row = this.rows().find((r) => r.id === subject.masque?.accountId);
    if (
      !row ||
      !subject.masque ||
      row.catalog?.[subject.id] !== signature(subject)
    )
      return false;
    const current = this.store
      .all<ProxyNode>("nodes")
      .find((n) => n.id === subject.id);
    if (!current?.masque || signature(current) !== signature(subject))
      return false;
    const matches = (e: Endpoint) =>
      e.ip === subject.address &&
      e.port === subject.port &&
      e.protocol === subject.masque?.protocol;
    const e = row.generated?.find(matches);
    if (!e || e.sni !== subject.sni) return false;
    const r: Result = {
      ...e,
      colo: info.colo,
      geo: info.geo,
      exit: info.exit,
      country: info.country,
      ms: test.latencyMs ?? undefined,
      speed:
        test.speedMBps == null
          ? undefined
          : Math.round((test.speedMBps * 1000000) / 1024),
      error: test.latencyMs == null ? "连接失败" : undefined,
    };
    e.name = routeName(row, e, r, row.generated!.indexOf(e));
    const index = row.results.findIndex(matches);
    if (index >= 0) row.results[index] = r;
    else row.results.push(r);
    this.store.transaction(() => {
      const saved = this.store.saveNode({
        ...current,
        name: e.name,
        masque: {
          ...current.masque,
          colo: r.colo,
          geo: r.geo,
          exit: r.exit,
          country: r.country,
        },
      });
      row.catalog![subject.id] = signature(saved);
      this.store.result(test);
      this.save(row);
    });
    return true;
  }
  private sync(row: Row, measured?: Map<Generated, Result>) {
    this.store.transaction(() => {
      const tag = this.store
        .all<{ id: string; kind: string; name: string }>("tags")
        .find((t) => t.id === "warp");
      if (tag && tag.kind !== "manual")
        throw new Error("WARP 标签已被其他来源占用");
      if (tag?.name !== "WARP")
        this.store.saveTag({ id: "warp", name: "WARP", kind: "manual" });
      const old = this.store
        .all<ProxyNode>("nodes")
        .filter((n) => n.masque?.accountId === row.id);
      const next: Record<string, string> = {};
      for (const e of row.generated ?? []) {
        const id = "warp-" + digest([row.id, e.protocol, e.ip, e.port]);
        const result = measured?.get(e);
        const node = this.store.saveNode({
          id,
          tagId: "warp",
          name: result
            ? e.name
            : (row.name.slice(0, 28) + " · " + e.name).slice(0, 120),
          protocol: "masque",
          address: e.ip,
          port: e.port,
          sni: e.sni,
          masque: {
            accountId: row.id,
            colo: result?.colo,
            geo: result?.geo,
            exit: result?.exit,
            country: result?.country,
            protocol: e.protocol,
            dns: e.dns,
            cc: row.settings?.cc ?? exportDefaults.cc,
          },
        });
        if (result)
          this.store.result({
            kind: "node",
            sourceId: "local",
            subjectId: id,
            latencyMs: result.ms ?? null,
            speedMBps:
              result.speed === undefined
                ? null
                : (result.speed * 1024) / 1000000,
            error: result.error ?? null,
            testedAt: new Date().toISOString(),
          });
        next[id] = signature(node);
      }
      const active = this.store.local<{ id: string }>("activeProxy");
      const policy = JSON.stringify(this.store.local("policy") ?? {});
      for (const n of old) {
        if (next[n.id]) continue;
        if (
          active?.id === n.id ||
          policy.includes(n.id) ||
          this.store.affectedChains(n.id).length
        )
          throw new Error(
            "旧节点仍被引用，请先调整代理、分流或链路：" + n.name,
          );
        this.store.remove("nodes", n.id);
      }
      row.catalog = next;
      this.save(row);
      this.errors.delete(row.id);
    });
  }
  private key(create = false) {
    const path = join(this.dataDir, "warp.key");
    if (create && !existsSync(path)) {
      if (this.rows().some((r) => r.sealed.startsWith("v1.")))
        throw new Error("原有 WARP 密钥文件缺失，请先恢复 warp.key");
      writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });
    }
    const info = lstatSync(path);
    if (!info.isFile() || info.size !== 32 || info.mode & 0o077)
      throw new Error("WARP 本地密钥文件格式或权限异常");
    return readFileSync(path);
  }
  private seal(value: Pending) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(true), iv);
    const data = Buffer.concat([
      cipher.update(JSON.stringify(value), "utf8"),
      cipher.final(),
    ]);
    return (
      "v1." + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64")
    );
  }
  private read(row: Row): Account {
    if (!row.sealed.startsWith("v1."))
      throw new Error(
        "旧版账户需从原始 JSON 重新导入，当前版本不读取系统钥匙串",
      );
    try {
      const buf = Buffer.from(row.sealed.slice(3), "base64");
      const cipher = createDecipheriv(
        "aes-256-gcm",
        this.key(),
        buf.subarray(0, 12),
      );
      cipher.setAuthTag(buf.subarray(12, 28));
      return JSON.parse(
        Buffer.concat([
          cipher.update(buf.subarray(28)),
          cipher.final(),
        ]).toString("utf8"),
      );
    } catch {
      throw new Error("无法解密 WARP 账户，请检查本地 warp.key 文件");
    }
  }
  private rows() {
    const rows = this.store.local<Row[]>("warpAccounts") ?? [];
    // Legacy Auto scans could mix H3 and H2. Keep a pinned choice or
    // the best verified protocol, and never fail over across protocols.
    for (const row of rows) {
      if (row.settings && !ccOptions.includes(row.settings.cc))
        row.settings.cc = "bbr";
      if (row.front) {
        row.results = [];
        row.fixed = undefined;
      }
      if (row.mode === "H3" || row.mode === "H2") continue;
      const pinned =
        row.fixed === undefined ? undefined : row.results[row.fixed];
      row.mode = row.front
        ? "H2"
        : (pinned?.protocol ??
          row.results.find((r) => r.exit)?.protocol ??
          "H3");
      row.results = row.results.filter((r) => r.protocol === row.mode);
      row.fixed = pinned ? row.results.indexOf(pinned) : undefined;
    }
    return rows;
  }
  private save(row: Row) {
    if (this.quitting) throw new Error("正在退出");
    const rows = this.rows();
    const i = rows.findIndex((r) => r.id === row.id);
    if (i < 0) rows.push(row);
    else rows[i] = row;
    this.store.saveLocal("warpAccounts", rows);
  }
  list() {
    return {
      busy: this.busy,
      status: this.status,
      rows: this.rows().map(
        ({ sealed: _sealed, password: _password, hash: _hash, ...r }) => {
          const live = this.live.get(r.id);
          return {
            ...r,
            active: live && !live.tunnel.stopped ? live.result : undefined,
            error: this.errors.get(r.id),
          };
        },
      ),
    };
  }
  private stop(id: string) {
    this.live.get(id)?.tunnel.close();
    this.live.delete(id);
  }
  shutdown() {
    this.quitting = this.cancelled = true;
    this.probing?.abort();
    clearInterval(this.timer);
    for (const job of this.jobs) job.close();
    for (const id of this.live.keys()) this.stop(id);
  }
  private async launch(row: Row, e: Endpoint, port: number) {
    if (this.cancelled) throw new Error("已取消");
    const tunnel = new Tunnel(this.resources, port, row.password);
    this.jobs.add(tunnel);
    try {
      const result = { ...e, ...(await tunnel.open(this.read(row), e)) };
      if (this.cancelled) throw new Error("已取消");
      return { tunnel, result };
    } catch (err) {
      tunnel.close();
      throw err;
    } finally {
      this.jobs.delete(tunnel);
    }
  }
  private async connect(row: Row) {
    const pool =
      row.fixed === undefined
        ? row.results.filter((r) => r.exit)
        : [row.results[row.fixed]];
    if (!pool[0]) throw new Error("请先测试端点");
    if (this.live.has(row.id)) {
      this.stop(row.id);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    for (const e of pool) {
      if (this.cancelled) break;
      this.status = "连接 " + e.protocol + " · " + e.ip;
      try {
        const live = await this.launch(row, e, row.port);
        const published = this.store
          .all<ProxyNode>("nodes")
          .find((n) => n.id === row.id);
        if (published) {
          try {
            // canonicalNode includes serviceId. Invalidate VPN Gate scores after a path change.
            this.store.saveNode({ ...published, serviceId: randomUUID() });
          } catch (err) {
            live.tunnel.close();
            throw err;
          }
        }
        this.live.set(row.id, live);
        this.errors.delete(row.id);
        if (!this.timer) {
          this.timer = setInterval(() => void this.health(), 90000);
          this.timer.unref();
        }
        return;
      } catch (err) {
        this.errors.set(row.id, String(err));
      }
    }
    throw new Error(
      this.cancelled ? "已取消" : (this.errors.get(row.id) ?? "没有可用端点"),
    );
  }
  private async health() {
    if (this.busy || this.quitting || !this.live.size) return;
    this.busy = true;
    this.cancelled = false;
    try {
      for (const [id, live] of [...this.live]) {
        if (this.quitting || this.cancelled) break;
        try {
          Object.assign(live.result, await live.tunnel.verify());
        } catch {
          if (this.quitting || this.cancelled) break;
          const row = this.rows().find((r) => r.id === id);
          if (row)
            await this.connect(row).catch(() =>
              this.errors.set(id, "复测失败，线路已暂停"),
            );
        }
      }
    } finally {
      this.status = "";
      this.busy = false;
    }
  }
  private async prepare(row: Row) {
    const options = row.options ?? defaultWarpOptions;
    const third4 = options.third4
      ? await getList(this.store, row.kind, 4, false)
      : undefined;
    const third6 = options.third6
      ? await getList(this.store, row.kind, 6, false)
      : undefined;
    const pool = candidates(
      this.read(row),
      row.mode,
      row.custom,
      options,
      third4?.items,
      third6?.items,
    );
    if (this.cancelled) throw new Error("已取消");
    return generateNodes(pool, row.kind, row.settings ?? exportDefaults);
  }
  private async generate(row: Row, download: boolean) {
    this.status = "正在准备端点…";
    const pool = await this.prepare(row);
    const account = this.read(row);
    const measured = new Map<Generated, Result>();
    const controller = (this.probing = new AbortController());
    const progress = () => {
      this.status = "正在检测 WARP 出口 " + measured.size + " / " + pool.length;
    };
    progress();
    try {
      await pooled(
        pool,
        Math.min(4, this.store.settings().concurrency),
        async (e) => {
          if (controller.signal.aborted) return;
          let r: Result;
          try {
            if (!this.probe) throw new Error("未配置测速");
            r = await this.probe(
              account,
              e,
              row.settings?.cc ?? "bbr",
              download,
              controller.signal,
            );
          } catch {
            r = { ...e, error: "出口检测失败，请检查 Mihomo 和网络后重试" };
          }
          measured.set(e, r);
          progress();
        },
      );
      if (this.cancelled || controller.signal.aborted)
        throw new Error("已取消");
      pool.forEach((e, i) => {
        e.name = routeName(row, e, measured.get(e)!, i);
      });
      row.generated = pool;
      row.results = pool
        .map((e) => measured.get(e)!)
        .sort(
          (a, b) =>
            (b.speed ?? 0) - (a.speed ?? 0) ||
            (a.ms ?? Infinity) - (b.ms ?? Infinity),
        );
      row.fixed = undefined;
      this.sync(row, measured);
      return String(pool.length);
    } finally {
      this.probing = undefined;
    }
  }
  private async scan(row: Row, download: boolean) {
    const pool = await this.prepare(row);
    row.catalog ??= {};
    row.generated = pool;
    const results: Result[] = [];
    for (const e of pool) {
      if (this.cancelled) throw new Error("已取消");
      this.status =
        "正在验证 " +
        (results.length + 1) +
        " / " +
        pool.length +
        " · " +
        e.protocol +
        " " +
        e.ip;
      try {
        const { tunnel, result } = await this.launch(
          row,
          e,
          await availablePort(),
        );
        this.jobs.add(tunnel);
        try {
          results.push({
            ...result,
            speed: download
              ? await tunnel.download().catch(() => undefined)
              : undefined,
          });
        } finally {
          this.jobs.delete(tunnel);
          tunnel.close();
        }
      } catch (error) {
        results.push({
          ...e,
          error: error instanceof Error ? error.message : "测试失败",
        });
      }
    }
    if (this.cancelled) throw new Error("已取消");
    row.results = results.sort(
      (a, b) =>
        (b.speed ?? 0) - (a.speed ?? 0) ||
        (a.ms ?? Infinity) - (b.ms ?? Infinity),
    );
    row.fixed = undefined;
    this.save(row);
  }
  async invoke(input: unknown) {
    const q = request.parse(input);
    if (q.action === "login") {
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(q.input))
        throw new Error("请填写组织名称，不含域名后缀");
      return shell.openExternal(
        "https://" + q.input + ".cloudflareaccess.com/warp",
      );
    }
    if (q.action === "list") return this.list();
    if (q.action === "sourceLink") {
      if (!Object.hasOwn(warpSources, q.input))
        throw new Error("无效的端点来源");
      return shell.openExternal(
        warpSources[q.input as keyof typeof warpSources],
      );
    }
    if (q.action === "endpoints" || q.action === "sourceList") {
      const row = this.rows().find((r) => r.id === q.id);
      if (!row || row.pending) throw new Error("请选择已绑定的账户");
      if (q.action === "sourceList")
        return getList(this.store, row.kind, q.family, q.refresh);
      return official(row.kind, q.mode);
    }
    if (q.action === "cancel") {
      this.cancelled = true;
      this.probing?.abort();
      for (const t of this.jobs) t.close();
      return;
    }
    if (this.busy || this.quitting) throw new Error("请等待当前 WARP 操作完成");
    this.busy = true;
    this.cancelled = false;
    try {
      if (q.action === "register" || q.action === "import") {
        const registering = q.action === "register";
        if (
          registering &&
          (!q.consent || (q.kind === "Zero Trust" && !q.input))
        )
          throw new Error("请确认条款并完成所需授权");
        if (registering) this.key(true);
        const port = await availablePort();
        const a = registering
          ? await register(q.kind === "Zero Trust" ? q.input : "")
          : parseAccount(q.input, q.kind);
        const hash = fingerprint(a);
        if (this.rows().some((r) => r.hash === hash))
          throw new Error("该设备密钥已导入");
        const row: Row = {
          id: "warp-" + randomUUID(),
          name: q.name || a.type + " " + (this.rows().length + 1),
          kind: a.type,
          hash,
          sealed: this.seal(a),
          pending: registering,
          port,
          password: randomBytes(18).toString("hex"),
          results: [],
          mode: "H3",
          custom: "",
        };
        this.save(row);
        if (registering) {
          try {
            row.sealed = this.seal(await enroll(a));
          } catch (e) {
            throw new Error(
              "设备已注册，请关闭弹窗并在账户列表重试绑定。" +
                (e instanceof Error ? e.message : ""),
            );
          }
          row.pending = false;
          this.save(row);
        }
        return row.id;
      }
      const row = this.rows().find((r) => r.id === q.id);
      if (!row) throw new Error("请选择账户");
      if (q.action === "delete") {
        if (
          this.store
            .all<ProxyNode>("nodes")
            .some((n) => n.id === q.id || n.masque?.accountId === q.id)
        )
          throw new Error("请先在节点管理中移除该线路");
        this.stop(q.id);
        this.store.saveLocal(
          "warpAccounts",
          this.rows().filter((r) => r.id !== q.id),
        );
        return;
      }
      if (row.pending) {
        if (q.action !== "retry") throw new Error("请先完成设备绑定");
        row.sealed = this.seal(await enroll(this.read(row)));
        row.pending = false;
        this.save(row);

        return;
      }
      if (q.action === "export") {
        const file = await dialog.showSaveDialog({
          title: "导出含私钥的账户，请妥善保管",
          defaultPath: "warp.json",
        });
        if (!file.canceled && file.filePath)
          await writeFile(
            file.filePath,
            JSON.stringify(
              { ...this.read(row), type: row.kind === "WARP" ? "warp" : "zt" },
              null,
              2,
            ),
            {
              mode: 0o600,
              flag: "wx",
            },
          );
      }
      if (q.action === "saveYaml") {
        const text = buildWarpYaml(
          this.read(row),
          row.generated ?? [],
          row.settings ?? exportDefaults,
        );
        const file = await dialog.showSaveDialog({
          title: "保存含私钥的 Mihomo 配置",
          defaultPath: "WARP-" + row.mode + ".yaml",
          filters: [{ name: "YAML", extensions: ["yaml", "yml"] }],
        });
        if (file.canceled || !file.filePath) return "";
        await writeFile(file.filePath, text, { mode: 0o600, flag: "wx" });
        return file.filePath;
      }
      if (q.action === "connectGenerated") {
        const e = row.generated?.[q.index ?? -1];
        if (!e || row.front || e.protocol !== row.mode || this.live.has(row.id))
          throw new Error("请先生成节点配置并停止现有线路");
        const prior = row.results;
        row.results = [e];
        row.fixed = 0;
        await this.connect(row);
        const active = this.live.get(row.id)!.result;
        row.results = [
          active,
          ...prior.filter((t) => t.ip !== e.ip || t.port !== e.port),
        ];
        this.save(row);
        return;
      }
      if (q.action === "scan" || q.action === "generate") {
        if (this.live.get(row.id)?.tunnel.stopped) this.stop(row.id);
        if (this.live.has(row.id))
          throw new Error("请先停止当前线路再更换候选");
        delete row.front;
        row.mode = q.mode;
        row.custom = q.custom;
        row.options = q.options;
        row.settings = q.settings;
        if (q.action === "generate") {
          return await this.generate(row, q.download);
        }
        await this.scan(row, q.download);
      }
      if (q.action === "connect") {
        if (row.front) throw new Error("旧版链路已停用，请重新测试直连端点");
        if (row.results.some((e) => e.protocol !== row.mode))
          throw new Error("协议已变化，请重新测试");
        if (q.index !== undefined && !row.results[q.index]?.exit)
          throw new Error("请选择已验证的端点");
        row.fixed = q.index;
        this.save(row);
        await this.connect(row);
      }
      if (q.action === "stop") this.stop(row.id);
      if (q.action === "publish" || q.action === "diagnose") {
        const live = this.live.get(row.id);
        if (!live || live.tunnel.stopped) throw new Error("请先连接");
        if (q.action === "diagnose") return live.tunnel.diagnose(q.input);
        if (
          !q.tag &&
          !this.store.all<{ id: string }>("tags").some((t) => t.id === "warp")
        )
          this.store.saveTag({ id: "warp", name: "WARP", kind: "manual" });
        this.store.saveNode({
          id: row.id,
          name: row.name,
          tagId: q.tag || "warp",
          address: "127.0.0.1",
          port: row.port,
          protocol: "socks5",
          serviceId: randomUUID(),
          username: "gungun",
          password: row.password,
          tls: false,
        });
      }
    } finally {
      this.busy = false;
      this.status = "";
      if (!this.quitting) this.notify();
    }
  }
}
