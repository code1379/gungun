import { directScanner } from "./ip-direct";
import type { RecordEgress } from "./egress";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  parseProxyURL,
  proxyURL,
  type Tag,
  type ProxyNode,
  type Task,
} from "@gungun/domain";
import type { Benchmark } from "./benchmark";
import type { Store } from "./store";
import { TaskCenter } from "./tasks";
import type {
  UrRemote,
  UrQuota,
  UrFilter,
  UrKey,
  UrProgress,
  UrPool,
} from "../ur-types";

const filterSchema = z.object({
  country: z.string().regex(/^[A-Z]{2}$/),
  mode: z.enum(["home", "speed"]),
  minimum: z.number().finite().min(0).max(100000),
  strict: z.boolean(),
});
const taskName = "ur.io 节点筛选";
const hosting = [
  "hosting",
  "datacenter",
  "data center",
  "cloud",
  "vps",
  "server",
  "amazon",
  "aws",
  "google cloud",
  "microsoft azure",
  "azure",
  "digitalocean",
  "linode",
  "vultr",
  "ovh",
  "hetzner",
  "oracle cloud",
  "alibaba",
  "tencent cloud",
  "contabo",
  "leaseweb",
  "m247",
  "datacamp",
];
const brands = [
  "comcast",
  "xfinity",
  "verizon",
  "at&t",
  "spectrum",
  "charter",
  "cox communications",
  "google fiber",
  "frontier",
  "centurylink",
  "lumen",
  "optimum",
  "altice",
  "mediacom",
  "wow!",
  "rcn",
  "astound",
  "brightspeed",
  "windstream",
  "tds telecom",
  "cincinnati bell",
  "altafiber",
  "burlington telecom",
  "sonic.net",
  "metronet",
  "allo",
  "ziply",
  "consolidated communications",
];

const exitSchema = z.object({
  status: z.literal("success"),
  countryCode: z.string(),
  city: z.string().trim().min(1),
  query: z.string().refine((ip) => !!isIP(ip)),
  isp: z.string().trim().min(1),
  org: z.string().default(""),
  as: z.string().default(""),
  proxy: z.literal(false),
  hosting: z.literal(false),
});
export function residentialExit(
  raw: unknown,
  country: string,
  strict: boolean,
) {
  const result = exitSchema.safeParse(raw);
  if (!result.success || result.data.countryCode !== country)
    throw new Error("地区不符、代理、机房或出口资料不完整");
  const info = result.data;
  const blob = [info.isp, info.org, info.as].join(" ").toLowerCase();
  if (hosting.some((word) => blob.includes(word)))
    throw new Error("疑似机房运营商");
  if (strict && country === "US") {
    const brand = brands.find((word) => blob.includes(word));
    if (!brand || !info.org.toLowerCase().includes(brand.split(" ")[0]))
      throw new Error("未通过美国住宅运营商白名单");
  }
  return info;
}

class RateLimit extends Error {
  constructor(readonly seconds: number) {
    super("平台限流，请稍后重试");
  }
}
const operations: Record<string, string> = {
  "subscription/balance": "额度查询", proxies: "远端查询", "provider-locations": "地区查询",
  "find-providers2": "获取候选", "auth-client": "申请节点", "remove-client": "释放节点",
};

export function createUrApi(binary: string, record: RecordEgress) {
  return async (key: string, method: string, body: unknown, signal?: AbortSignal) => {
    const started = Date.now();
    const timeout = AbortSignal.timeout(30000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let route = "物理直连 · 未确认";
    let result = "连接失败";
    try {
      const scanner = await directScanner(binary, combined);
      const [row] = await scanner.run({ mode: "ur", operation: method, key, payload: body });
      route = "物理直连 · " + scanner.device;
      result = "失败 · HTTP " + row.Status;
      const data = await parseUrResponse(method, new Response(row.Body || null, {
        status: row.Status, headers: { "retry-after": row.RetryAfter ?? "" },
      }));
      result = "成功 · HTTP " + row.Status;
      return data;
    } catch (error) {
      if (combined.aborted) {
        result = signal?.aborted ? "已取消" : "超时";
        throw combined.reason;
      }
      if (result === "连接失败") throw new Error("ur.io 物理直连失败，请检查默认网卡、DHCP DNS 和直连工具");
      throw error;
    } finally {
      record("ur.io · " + operations[method], route, started, result);
    }
  };
}

export async function parseUrResponse(method: string, response: Response) {
  const raw: unknown = await response.json().catch(() => null);
  const data = z.record(z.string(), z.unknown()).safeParse(raw);
  const error = data.success ? data.data.error : null;
  const fields = z.record(z.string(), z.unknown()).safeParse(error).data;
  const message = typeof error === "string" ? error : String(fields?.message ?? "");
  // Hosted proxy creation rate and active proxy cap share both limit flags.
  const createRate = method === "auth-client" &&
    /new prox(?:y|ies) (?:a|per) minute|try again in a minute/i.test(message);
  if (createRate || response.status === 429 || fields?.rate_limit_exceeded === true ||
      /rate.?limit|too many requests/i.test(message + " " + (fields?.code ?? ""))) {
    const retry = Number(response.headers.get("retry-after")) || 60;
    throw new RateLimit(Math.min(3600, Math.max(createRate ? 60 : 5, retry)));
  }
  if (/active prox(?:y|ies)/i.test(message))
    throw new Error("当前套餐的代理名额已满，请核对 ur.io 账号下的已有代理");
  if (fields?.client_limit_exceeded === true || fields?.code === "client_limit" ||
      /client limit exceeded/i.test(message))
    throw new Error("ur.io 返回客户端限制，请核对套餐和客户端状态");
  if (response.status === 402 || fields?.upgrade_required === true)
    throw new Error("ur.io 当前套餐不支持此请求，请核对套餐权限");
  if (!response.ok || !data.success || data.data.error)
    throw new Error(
      "ur.io 请求失败（HTTP " +
        response.status +
        "），请检查 API Key 和服务状态",
    );
  return data.data;
}

export function onlinePools(raw: unknown): UrPool[] {
  if (!Array.isArray(raw)) throw new Error("国家列表格式异常");
  const names = new Intl.DisplayNames("zh-CN", { type: "region" });
  const pools = new Map<string, UrPool>();
  for (const row of raw) {
    if (
      row?.location_type !== "country" ||
      typeof row.country_code !== "string" ||
      !/^[a-z]{2}$/i.test(row.country_code) ||
      !Number.isInteger(row.provider_count) ||
      row.provider_count <= 0 ||
      typeof row.location_id !== "string" ||
      !row.location_id
    )
      continue;
    const code = row.country_code.toUpperCase();
    pools.set(code, {
      code,
      name: names.of(code) || code,
      count: row.provider_count,
      locationId: row.location_id,
    });
  }
  return [...pools.values()].sort((a, b) => b.count - a.count);
}

// Keep issued credentials out of process arguments and ignore inherited NO_PROXY.
function probe(proxy: string, url: string, signal: AbortSignal, json = false) {
  return new Promise<string>((resolve, reject) => {
    const args = [
      "-q",
      "--config",
      "-",
      "--noproxy",
      "",
      "-fsS",
      "--max-time",
      json ? "30" : "60",
      "--max-filesize",
      json ? "32768" : "8388608",
      ...(json
        ? []
        : [
            "-L",
            "--proto-redir",
            "=https",
            "-o",
            "/dev/null",
            "-w",
            "%{http_code} %{size_download} %{speed_download}",
          ]),
      url,
    ];
    const child = execFile(
      "/usr/bin/curl",
      args,
      { signal, maxBuffer: 65536 },
      (error, stdout) => {
        if (error) reject(new Error("代理连接或下载失败"));
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => {}).end('proxy = "' + proxy + '"\n');
  });
}

class Rejected extends Error {}
class Slow extends Error {}
class ProbeUnavailable extends Error {}

export function createUrProbe(benchmark: Pick<Benchmark, "withDirectNode">, tunActive: () => boolean) {
  return async (node: ProxyNode, filter: UrFilter, signal: AbortSignal) => {
    if (!tunActive()) return verify(node, filter, signal, undefined, tunActive);
    let started = false;
    try {
      return await benchmark.withDirectNode(node, signal, (port) => {
        started = true;
        return verify(node, filter, signal, port);
      });
    } catch (error) {
      signal.throwIfAborted();
      if (started) throw error;
      throw new ProbeUnavailable("无法启动直连检测，请检查默认出口网卡和 Mihomo 核心");
    }
  };
}

export async function verify(
  node: ProxyNode,
  { country, strict, mode, minimum }: UrFilter,
  signal: AbortSignal,
  localPort?: number,
  tunActivated?: () => boolean,
) {
  const proxy = localPort ? "socks5h://127.0.0.1:" + localPort : proxyURL(node)
    .split("#")[0]
    .replace(/^socks5:/, "socks5h:");
  const request = (url: string, json = false) => {
    // A TUN enabled mid-test must not change the path of subsequent samples.
    if (tunActivated?.()) throw new Error("TUN 状态变化，跳过本次检测");
    return probe(proxy, url, signal, json);
  };
  const check = async () => {
    await delay(3000, undefined, { signal });
    const text = await request(
      "http://ip-api.com/json/?fields=status,countryCode,city,isp,org,as,proxy,hosting,query",
      true,
    );
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("出口查询失败");
    }
    if (mode === "speed") {
      const result = exitSchema
        .pick({ status: true, query: true, countryCode: true })
        .safeParse(raw);
      if (!result.success || result.data.countryCode !== country)
        throw new Rejected("出口国家不符或查询失败");
      return { ...result.data, city: "", isp: "" };
    }
    try {
      return residentialExit(raw, country, strict);
    } catch {
      throw new Rejected("家宽检查未通过");
    }
  };
  const first = await check();
  if (mode === "home" && (await check()).query !== first.query)
    throw new Error("复查时出口 IP 发生变化");
  for (const [name, url, status] of [
    ["Google", "https://www.google.com/generate_204", "204"],
    ["X", "https://x.com/", "200"],
    ["Cloudflare", "https://speed.cloudflare.com/__down?bytes=1048576", "200"],
  ]) {
    if (mode === "speed" && name !== "Cloudflare") continue;
    const [code, size, speed] = (
      await request(url).catch(() => {
        throw new Error(name + " 连接失败");
      })
    ).split(" ");
    if (code !== status) throw new Error(name + " 状态异常");
    if (name === "Cloudflare") {
      const mbps = (Number(speed) * 8) / 1e6;
      if (Number(size) !== 1048576 || !Number.isFinite(mbps) || mbps <= 0)
        throw new Error("下载测速失败");
      if (mbps < minimum)
        throw new Slow("实测 " + mbps.toFixed(2) + " Mbps，低于设定值");
      return { ...first, mbps: mbps.toFixed(2) };
    }
  }
  throw new Error("未完成测速");
}

export function issuedNode(raw: unknown, id: string) {
  const result = z
    .object({
      socks_proxy_url: z.string().nullish(),
      https_proxy_url: z.string().nullish(),
      auth_token: z.string().nullish(),
      proxy_host: z.string().nullish(),
    })
    .safeParse(raw);
  if (!result.success) throw new Error("未签发代理");
  const socks = result.data.socks_proxy_url?.trim();
  const url = socks
    ? socks.replace(/^(tcp|socks(5h)?):\/\//i, "socks5://")
    : result.data.https_proxy_url?.trim();
  if (!url || !(socks ? /^socks5:\/\//i : /^https:\/\//i).test(url))
    throw new Error("没有可用的已签发代理");
  const node = parseProxyURL(url.split("#")[0], "ur.io", id);
  node.name = "ur.io";
  if (
    (socks || node.address === result.data.proxy_host) &&
    !node.username &&
    result.data.auth_token
  )
    node.username = result.data.auth_token;
  return node;
}

function manualTag(store: Store) {
  const tag = store.all<Tag>("tags").find((t) => t.name === "ur.io");
  if (tag && tag.kind !== "manual")
    throw new Error("请先重命名同名的非手动分组 ur.io");
  return tag;
}

function remoteClients(result: Record<string, unknown>) {
  const list = z
    .array(
      z.object({
        client_id: z.string().min(1),
        proxy_client: z.unknown(),
        exit: z.object({ country_code: z.string().optional() }).nullish(),
      }),
    )
    .safeParse(result.clients === null ? [] : result.clients);
  if (!list.success) throw new Error("无法识别 ur.io 代理列表，请稍后刷新");
  return list.data;
}

// Legacy records are recognized by their fingerprint without reading the keychain.
type Secret = { id: string; suffix: string } & (
  { key: string } | { cipher: string }
);
const defaultFilter: UrFilter = {
  country: "US",
  mode: "home",
  minimum: 0,
  strict: false,
};

// Allow one extra second for differences in request arrival times.
const creationWindowMs = 61_000;
type CreationPlan = { account: string; limit: number };
type Creation = { id: string; account: string; at: number };

export class UrNetwork {
  readonly tasks: TaskCenter;
  private releasing = new Set<string>();
  private stopping = false;
  constructor(
    private store: Store,
    private notify: () => void,
    private guard: (id: string) => void,
    private request: ReturnType<typeof createUrApi>,
    private test = verify,
  ) {
    // A long-running search must not occupy the general task queue.
    this.tasks = new TaskCenter(store, notify, 8);
  }
  async shutdown() {
    this.stopping = true;
    const active = () =>
      this.store
        .all<Task>("tasks")
        .filter(
          (t) =>
            t.type === taskName &&
            ["running", "queued", "cancelling"].includes(t.state),
        );
    for (const t of active()) this.tasks.cancel(t.id);
    while (active().length || this.releasing.size) await delay(100);
  }
  healthNode(id: string) {
    this.busy(id);
    const node = this.node(id);
    if (!node || !this.client(id)) throw new Error("客户端不存在");
    return node;
  }
  private keys() {
    return this.store.local<Secret[]>("urKeys") ?? [];
  }
  private secret(id: string) {
    const entry = this.keys().find((k) => k.id === id);
    if (!entry) throw new Error("Key 不存在");
    if (!("key" in entry)) throw new Error("请点击「添加 Key」重新输入原 Key");
    return entry.key;
  }
  private client(id: string) {
    return this.store.local<string>("urClient:" + id);
  }
  private node(id: string) {
    return this.store.all<ProxyNode>("nodes").find((n) => n.id === id);
  }
  private busy(id: string) {
    if (this.stopping) throw new Error("应用正在退出");
    const taskId = this.store.local<string>("urTask:" + id);
    if (
      this.releasing.has(id) ||
      (taskId &&
        this.store
          .all<Task>("tasks")
          .some(
            (t) =>
              t.id === taskId &&
              ["running", "queued", "cancelling"].includes(t.state),
          ))
    )
      throw new Error("此 Key 正在执行任务");
  }
  list(): UrKey[] {
    return this.keys().map((entry) => {
      const { id, suffix } = entry;
      return {
        id,
        suffix,
        needsInput: !("key" in entry),
        filter: this.store.local<UrFilter>("urFilter:" + id) ?? defaultFilter,
        occupied: !!this.client(id),
        taskId: this.store.local<string>("urTask:" + id),
      };
    });
  }
  add(input: unknown) {
    if (typeof input !== "string" || !/^urn_[\w.-]{5,2044}$/.test(input.trim()))
      throw new Error("请输入 urn_ 开头的有效 API Key");
    const key = input.trim(),
      id = "ur-" + createHash("sha256").update(key).digest("hex");
    const keys = this.keys();
    const index = keys.findIndex((k) => k.id === id);
    const record = { id, suffix: key.slice(-4), key };
    if (index < 0) keys.push(record);
    else {
      if ("key" in keys[index]) throw new Error("此 Key 已添加");
      keys[index] = record;
    }
    this.store.saveLocal("urKeys", keys);
    return id;
  }
  remove(id: string) {
    this.busy(id);
    if (this.client(id) || this.node(id))
      throw new Error("请先释放该 Key 的节点");
    this.store.saveLocal(
      "urKeys",
      this.keys().filter((k) => k.id !== id),
    );
    this.store.removeLocal("urFilter:" + id);
    this.store.removeLocal("urTask:" + id);
  }
  private saveProxy(node: ProxyNode) {
    const tag =
      manualTag(this.store) ??
      this.store.saveTag({ id: randomUUID(), name: "ur.io", kind: "manual" });
    this.store.saveNode({ ...node, tagId: tag.id });
  }

  // The API returns all cloud proxies on the network, not just this application's.
  // Only allow importing an unambiguous proxy, and never expose its credentials in a preview.
  async discover(id: string, expected?: string): Promise<UrRemote> {
    this.busy(id);
    const key = this.secret(id);
    const clients = remoteClients(
      await this.request(key, "proxies", undefined),
    );
    this.busy(id);
    const local = this.client(id);
    if (this.node(id) || this.secret(id) !== key)
      throw new Error("本地状态已变化，请刷新");
    const matches = local
      ? clients.filter((c) => c.client_id === local)
      : clients;
    if (matches.length !== 1) {
      if (expected || local) throw new Error("远端节点已变化，请刷新后核对");
      return { count: clients.length };
    }
    const client = matches[0];
    const fingerprint = createHash("sha256")
      .update(client.client_id)
      .digest("hex");
    if (expected && expected !== fingerprint)
      throw new Error("远端节点已变化，请刷新后核对");
    if (
      this.keys().some(
        (k) => k.id !== id && this.client(k.id) === client.client_id,
      )
    )
      throw new Error("该远端节点已关联其他 Key，请勿重复导入");
    const node = issuedNode(client.proxy_client, id);
    const code = client.exit?.country_code?.toUpperCase();
    const country = code && /^[A-Z]{2}$/.test(code) ? code : undefined;
    if (expected) {
      node.name = [
        "ur.io",
        country,
        "已导入",
        node.protocol.toUpperCase(),
        id.slice(-6),
      ]
        .filter(Boolean)
        .join(" · ");
      this.store.transaction(() => {
        this.saveProxy(node);
        this.store.saveLocal("urClient:" + id, client.client_id);
        this.store.removeLocal("urTask:" + id);
      });
    }
    return {
      count: 1,
      fingerprint,
      protocol: node.protocol.toUpperCase(),
      country,
    };
  }
  // Synchronous read + reservation keeps parallel Keys on the same account in sync.
  private creationWait(id: string, reserve: boolean) {
    const now = Date.now();
    const { account, limit } = this.store.local<CreationPlan>("urPlan:" + id)
      ?? { account: id, limit: 5 };
    const recent = (this.store.local<Creation[]>("urCreations") ?? [])
      .filter(entry => entry.at > now - creationWindowMs && entry.at <= now);
    const shared = recent.filter(entry => entry.id === id || entry.account === account);
    if (shared.length >= limit) return shared[shared.length - limit].at + creationWindowMs - now;
    if (reserve) this.store.saveLocal("urCreations", [...recent, { id, account, at: now }]);
    return 0;
  }
  async quota(id: string): Promise<UrQuota> {
    const bytes = z.number().int().nonnegative();
    const result = z
      .object({
        plan_label: z.string().optional().catch(undefined),
        active_transfer_balances: z.array(z.object({ network_id: z.string().nullish() })).optional().catch(undefined),
        start_balance_byte_count: bytes,
        balance_byte_count: bytes,
        open_transfer_byte_count: bytes,
      })
      .safeParse(
        await this.request(this.secret(id), "subscription/balance", undefined),
      );
    if (!result.success) throw new Error("平台未返回有效的流量额度");
    const network = result.data.active_transfer_balances?.find(b => b.network_id)?.network_id;
    const previous = this.store.local<CreationPlan>("urPlan:" + id);
    const account = network ? createHash("sha256").update(network).digest("hex") : previous?.account ?? id;
    const limit = result.data.plan_label?.startsWith("Pro") ? 20 : 5;
    if (previous?.account !== account || previous.limit !== limit) {
      this.store.saveLocal("urPlan:" + id, { account, limit });
      // A first balance response may arrive after screening has started.
      const history = this.store.local<Creation[]>("urCreations");
      if (history?.some(entry => entry.id === id && entry.account !== account))
        this.store.saveLocal("urCreations", history.map(entry => entry.id === id ? { ...entry, account } : entry));
    }
    const {
      start_balance_byte_count: total,
      balance_byte_count: remaining,
      open_transfer_byte_count: pending,
    } = result.data;
    return {
      total,
      remaining,
      pending,
      used: Math.max(0, total - remaining - pending),
    };
  }
  async pools() {
    return onlinePools(
      (await this.request("", "provider-locations", undefined)).locations,
    );
  }
  private async releaseClient(key: string, id: string) {
    const client_id = this.client(id);
    if (!client_id)
      throw new Error("缺少客户端记录，无法安全释放，请检查 ur.io");
    try {
      await this.request(key, "remove-client", { client_id });
    } catch {
      throw new Error("释放失败，已保留客户端记录。请稍后手动释放或检查 ur.io");
    }
    this.store.removeLocal("urClient:" + id);
  }
  private async drop(id: string, key: string) {
    this.guard(id);
    if (this.store.affectedChains(id).length)
      throw new Error("节点被链路引用，请先解除引用");
    await this.releaseClient(key, id);
    if (this.node(id)) this.store.remove("nodes", id);
    this.notify();
  }
  async release(id: string) {
    this.busy(id);
    this.releasing.add(id);
    try {
      await this.drop(id, this.secret(id));
    } finally {
      this.releasing.delete(id);
    }
  }
  start(input: unknown) {
    const { id, filter, replace } = z
      .object({
        id: z.string().regex(/^ur-[a-f0-9]{64}$/),
        filter: filterSchema,
        replace: z.boolean(),
      })
      .parse(input);
    this.busy(id);
    const key = this.secret(id);
    const occupied = !!this.client(id);
    if (!occupied && this.node(id))
      throw new Error("缺少该节点的远端记录，请先核对 ur.io 和本地节点");
    if (occupied !== replace)
      throw new Error("Key 占用状态已变化，请刷新后重试");
    manualTag(this.store);
    const taskId = this.tasks.submit(
      taskName,
      null,
      async (_step, signal) => {
        const progress: UrProgress = {
          attempts: 0,
          rejected: 0,
          slow: 0,
          failed: 0,
          status: "正在查询节点池",
        };
        const report = (status: string) => {
          progress.status = status;
          this.tasks.report(taskId, 0, 1, progress);
        };
        const waitForSlot = async (ms: number) => {
          report("等待代理申请间隔，" + Math.ceil(ms / 1000) + " 秒后继续");
          await delay(ms, undefined, { signal });
        };
        const call = async (method: string, body: unknown) => {
          for (;;) {
            signal.throwIfAborted();
            if (method === "auth-client") {
              const ms = this.creationWait(id, true);
              if (ms > 0) {
                await waitForSlot(ms);
                continue;
              }
              progress.attempts++;
              report("正在申请第 " + progress.attempts + " 个出口");
            }
            try {
              return await this.request(
                key,
                method,
                body,
                method === "auth-client" ? undefined : signal,
              );
            } catch (e) {
              if (!(e instanceof RateLimit)) throw e;
              report((method === "auth-client" ? "代理申请过于频繁，" : "平台限流，") + e.seconds + " 秒后继续");
              await delay(e.seconds * 1000, undefined, { signal });
            }
          }
        };
        if (!occupied) {
          report("正在检查远端已有代理");
          if (remoteClients(await call("proxies", undefined)).length)
            throw new Error("平台已有代理，请先导入已有节点");
        }
        let pool: UrPool | undefined;
        while (!pool) {
          pool = onlinePools(
            (await call("provider-locations", undefined)).locations,
          ).find((p) => p.code === filter.country);
          if (!pool) {
            report("该地区暂时没有在线节点，30 秒后继续查询");
            await delay(30000, undefined, { signal });
          }
        }
        const tried = new Set<string>();
        for (;;) {
          report("正在获取候选节点");
          const response = await call("find-providers2", {
            specs: [{ location_id: pool.locationId }],
            count: 100,
            strict: true,
            rank_mode: filter.mode === "speed" ? "speed" : "quality",
            exclude_client_ids: [...tried],
          });
          const list = z
            .array(
              z.object({
                client_id: z.string().min(1),
                estimated_bytes_per_second: z.number().nullish(),
              }),
            )
            .safeParse(response.providers ?? []);
          if (!list.success) throw new Error("候选节点格式异常");
          const providers = list.data
            .filter((p) => !tried.has(p.client_id))
            .sort(
              (a, b) =>
                (b.estimated_bytes_per_second ?? 0) -
                (a.estimated_bytes_per_second ?? 0),
            );
          if (!providers.length) {
            report("暂无新节点，30 秒后继续查询");
            await delay(30000, undefined, { signal });
            continue;
          }
          signal.throwIfAborted();
          if (this.client(id)) {
            let ms;
            while ((ms = this.creationWait(id, false)) > 0) await waitForSlot(ms);
            signal.throwIfAborted();
            report("正在释放上一个客户端");
            await this.drop(id, key);
          }
          for (const { client_id } of providers) {
            signal.throwIfAborted();
            if (tried.has(client_id)) continue;
            tried.add(client_id);
            // Do not abort issuance in flight: its response identifies the client to release.
            const created = await call("auth-client", {
              proxy_config: {
                initial_device_state: {
                  location: { connect_location_id: { client_id } },
                },
              },
            });
            if (typeof created.client_id !== "string" || !created.client_id)
              throw new Error("未返回客户端 ID，请检查 ur.io 额度");
            let keep = false;
            try {
              this.store.saveLocal("urClient:" + id, created.client_id);
              signal.throwIfAborted();
              const node = issuedNode(created.proxy_config_result, id);
              report(
                filter.mode === "home"
                  ? "正在检查家宽、出口稳定性和速度"
                  : "正在检查出口地区和下载速度",
              );
              let info;
              try {
                info = await this.test(node, filter, signal);
              } catch (e) {
                signal.throwIfAborted();
                if (e instanceof ProbeUnavailable) throw e;
                if (e instanceof Rejected) progress.rejected++;
                else if (e instanceof Slow) progress.slow++;
                else progress.failed++;
                report(e instanceof Error ? e.message : "连接失败");
                continue;
              }
              signal.throwIfAborted();
              node.name = [
                "ur.io",
                filter.country,
                info.city,
                info.isp,
                info.query,
              ]
                .filter(Boolean)
                .join(" · ")
                .slice(0, 120);
              this.store.transaction(() => this.saveProxy(node));
              keep = true;
              report("已保存 · " + info.query + " · " + info.mbps + " Mbps");
              return { count: 1, mbps: info.mbps, ip: info.query };
            } finally {
              if (!keep) await this.releaseClient(key, id);
            }
          }
        }
      },
      filter.country +
        " · " +
        (filter.mode === "speed" ? "速度优先" : "家宽优先"),
      undefined,
      "ur.io · " + key.slice(-4),
    );
    this.store.saveLocal("urFilter:" + id, filter);
    this.store.saveLocal("urTask:" + id, taskId);
    return taskId;
  }
}
