import { safeStorage, dialog, shell } from "electron";
import { writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { ProxyNode } from "@gungun/domain";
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
  mode: z.enum(["H3", "H2", "自动"]).default("自动"),
  custom: z.string().max(2048).default(""),
  front: z.string().default(""),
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
  front: string;
  fixed?: number;
  mode: "H3" | "H2" | "自动";
  custom: string;
};
function seal(value: Pending) {
  if (!safeStorage.isEncryptionAvailable())
    throw new Error("macOS 钥匙串不可用");
  return safeStorage.encryptString(JSON.stringify(value)).toString("base64");
}
function read(row: Row): Account {
  try {
    return JSON.parse(
      safeStorage.decryptString(Buffer.from(row.sealed, "base64")),
    );
  } catch {
    throw new Error("无法解密账户，请检查本机钥匙串");
  }
}
export class Warp {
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
  ) {}
  private rows() {
    return this.store.local<Row[]>("warpAccounts") ?? [];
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
    clearInterval(this.timer);
    for (const job of this.jobs) job.close();
    for (const id of this.live.keys()) this.stop(id);
  }
  private async launch(row: Row, e: Endpoint, port: number) {
    if (this.cancelled) throw new Error("已取消");
    const tunnel = new Tunnel(this.resources, port, row.password);
    this.jobs.add(tunnel);
    try {
      const front = row.front
        ? this.store.get<ProxyNode>("nodes", row.front)
        : undefined;
      const result = { ...e, ...(await tunnel.open(read(row), e, front)) };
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
  private async scan(row: Row, download: boolean) {
    const pool = candidates(read(row), row.mode, row.custom);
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
    if (q.action === "cancel") {
      this.cancelled = true;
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
        if (!safeStorage.isEncryptionAvailable())
          throw new Error("请先解锁 macOS 钥匙串");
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
          sealed: seal(a),
          pending: registering,
          port,
          password: randomBytes(18).toString("hex"),
          results: [],
          front: "",
          mode: "自动",
          custom: "",
        };
        this.save(row);
        if (registering) {
          try {
            row.sealed = seal(await enroll(a));
          } catch (e) {
            throw new Error(
              "设备已注册，请关闭弹窗并在账户列表重试绑定。" +
                (e instanceof Error ? e.message : ""),
            );
          }
          row.pending = false;
          this.save(row);
          await this.scan(row, false);
        }
        return row.id;
      }
      const row = this.rows().find((r) => r.id === q.id);
      if (!row) throw new Error("请选择账户");
      if (q.action === "delete") {
        if (this.store.all<ProxyNode>("nodes").some((n) => n.id === q.id))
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
        row.sealed = seal(await enroll(read(row)));
        row.pending = false;
        this.save(row);
        await this.scan(row, false);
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
              { ...read(row), type: row.kind === "WARP" ? "warp" : "zt" },
              null,
              2,
            ),
            {
              mode: 0o600,
              flag: "wx",
            },
          );
      }
      if (q.action === "scan") {
        if (this.live.get(row.id)?.tunnel.stopped) this.stop(row.id);
        if (this.live.has(row.id))
          throw new Error("请先停止当前线路再更换候选");
        if (q.front && q.mode !== "H2") throw new Error("指定前置仅支持 H2");
        row.front = q.front;
        row.mode = q.mode;
        row.custom = q.custom;
        await this.scan(row, q.download);
      }
      if (q.action === "connect") {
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
