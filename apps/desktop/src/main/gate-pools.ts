import { createHash } from "node:crypto";
import {
  canonicalNode,
  classifyGate,
  acceptsGate,
  gateRankKey,
  type GateFilter,
  type PolicyGroup,
  gateSampleBytes,
  gateGroupLimit,
  gateDownloadTimeout,
  vpnGateHealthCheck,
  isProbeTimeout,
  type GateProbe,
  gateAddress,
  mihomoConfig,
  type Candidate,
  type ProxyNode,
  type GateScore,
  type GateSummary,
} from "@gungun/domain";
import { ConcurrencyGate, pooled } from "./tasks";
import type { Store } from "./store";
import type { Benchmark } from "./benchmark";
import { loadGateCatalog } from "./vpn-gate-generator";

type Catalog = { source?: string; updatedAt: string; candidates: Candidate[] };
type Pool = {
  source?: string;
  frontId: string;
  updatedAt: string;
  candidates: Candidate[];
  results: GateSummary["results"];
  revision: string;
};
const revision = (front: ProxyNode) =>
  createHash("sha256").update(canonicalNode(front)).digest("hex");
export function gateTestConfig(
  front: ProxyNode,
  candidate: Candidate,
  port: number,
) {
  const base = mihomoConfig([front], undefined, port);
  return {
    ...base,
    proxies: [
      ...base.proxies,
      {
        ...candidate.proxy,
        name: "gate-exit",
        udp: false,
        "dialer-proxy": base.proxies[0].name,
      },
    ],
    rules: ["MATCH,gate-exit"],
  };
}
export function publicPool(pool: Pool): GateSummary {
  const countries: Record<string, string[]> = {};
  for (const item of pool.candidates)
    (countries[item.country] ??= []).push(gateAddress(item));
  return {
    frontId: pool.frontId,
    updatedAt: pool.updatedAt,
    countries,
    names: Object.fromEntries(
      pool.candidates.map((c) => [
        gateAddress(c),
        c.proxy.name || gateAddress(c),
      ]),
    ),
    source: pool.source,
    classes: Object.fromEntries(
      pool.candidates.map((c) => [gateAddress(c), classifyGate(c)]),
    ),
    results: pool.results,
  };
}
export class GatePools {
  private probes = new Map<
    string,
    { revision: string; updatedAt: string; results: Record<string, GateProbe> }
  >();
  private messages = new Map<string, Record<string, string>>();
  private message(id: string, key: string, text: string) {
    this.messages.set(id, { ...this.messages.get(id), [key]: text });
  }
  private active = new Map<string, AbortController>();
  private downloads = new ConcurrencyGate(() => 1);
  cancel(id: string) {
    this.active.get(id)?.abort();
  }
  private work?: Promise<void>;
  constructor(
    private store: Store,
    private front: (id: string) => ProxyNode,
    private core: () => Promise<string>,
    private helpers: string,
    private benchmark: Benchmark,
    private notify: () => void,
    private validateActive: () => void,
    private tunActive: () => boolean = () => false,
  ) {
    // Older versions saved the public server list once per front. Adopt the
    // newest one, retaining only measurements for unchanged server configs.
    if (!store.local("gateCatalog")) {
      const legacy = this.frontIds()
        .map((id) => store.local<Pool>("gatePool:" + id))
        .filter((p): p is Pool => !!p?.candidates?.length);
      const newest = legacy.sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      )[0];
      if (newest)
        this.replaceCatalog(
          { updatedAt: newest.updatedAt, candidates: newest.candidates },
          false,
        );
    }
  }
  private frontIds() {
    return this.store.local<string[]>("gateFronts") ?? [];
  }
  private catalog() {
    return this.store.local<Catalog>("gateCatalog");
  }
  get(front: ProxyNode, catalog = this.catalog()): Pool | undefined {
    if (!catalog) return;
    const saved = this.store.local<Pick<Pool, "results" | "revision">>(
      "gatePool:" + front.id,
    );
    const fingerprint = revision(front);
    return {
      ...catalog,
      frontId: front.id,
      revision: fingerprint,
      results: saved?.revision === fingerprint ? saved.results : {},
    };
  }
  summaries(nodes: ProxyNode[]) {
    const catalog = this.catalog();
    if (!catalog) return [];
    const ids = new Set([
      ...this.frontIds(),
      ...this.probes.keys(),
      ...this.messages.keys(),
    ]);
    const shared = publicPool({
      ...catalog,
      frontId: "",
      revision: "",
      results: {},
    });
    const summaries = nodes
      .filter((n) => ids.has(n.id))
      .map((n) => {
        const pool = this.get(n, catalog)!;
        const status = this.probes.get(n.id);
        const probes =
          status?.revision === pool.revision &&
          status.updatedAt === pool.updatedAt
            ? status.results
            : undefined;
        return {
          ...shared,
          frontId: n.id,
          results: pool.results,
          probes,
          probeMessages: this.messages.get(n.id),
        };
      });
    return [...summaries, shared];
  }
  private save(front: ProxyNode, pool: Pool) {
    if (revision(this.front(front.id)) !== revision(front))
      throw new Error("实际前置已变化，请重新测试");
    this.store.transaction(() => {
      this.store.saveLocal("gatePool:" + front.id, {
        revision: pool.revision,
        results: pool.results,
      });
      this.validateActive();
      this.store.saveLocal("gateFronts", [
        ...new Set([...this.frontIds(), front.id]),
      ]);
    });
    this.notify();
  }
  private retained(old: Pool, previous: Catalog | undefined, next: Catalog) {
    const results: Pool["results"] = {};
    for (const [key, result] of Object.entries(old.results)) {
      const scores = result.scores.filter((score) => {
        const matches = (item: Candidate) =>
          item.country === key.split(":")[0] &&
          gateAddress(item) === score.address;
        const before = (previous?.candidates ?? old.candidates)?.find(matches);
        const after = next.candidates.find(matches);
        return (
          before &&
          after &&
          (key.split(":").length === 1 ||
            key.split(":")[1] === "download" ||
            classifyGate(before) === classifyGate(after)) &&
          JSON.stringify({ ...before.proxy, name: "" }) ===
            JSON.stringify({ ...after.proxy, name: "" })
        );
      });
      if (scores.length) results[key] = { ...result, scores };
    }
    return results;
  }
  private replaceCatalog(
    next: Catalog,
    validate = true,
    staged = new Map<string, Pool>(),
  ) {
    const previous = this.catalog();
    this.store.transaction(() => {
      const ids = new Set([...this.frontIds(), ...staged.keys()]);
      for (const id of ids) {
        const pool = staged.get(id);
        if (pool && revision(this.front(id)) !== pool.revision)
          throw new Error("实际前置已变化，请重新测试");
        const old = pool ?? this.store.local<Pool>("gatePool:" + id);
        if (!old) continue;
        this.store.saveLocal("gatePool:" + id, {
          revision: old.revision,
          results: pool?.results ?? this.retained(old, previous, next),
        });
      }
      if (staged.size) this.store.saveLocal("gateFronts", [...ids]);
      this.store.saveLocal("gateCatalog", next);
      if (validate) this.validateActive();
    });
    this.probes.clear();
    this.messages.clear();
  }
  refresh(id?: string, groups: PolicyGroup[] = []) {
    if (this.active.size) throw new Error("正在测速，请完成或停止后再刷新");
    if (this.work) return this.work;
    const pending = groups.flatMap(({ gate }) =>
      gate && !gate.pinned
        ? [
            {
              id: gate.frontId,
              key: gateRankKey(
                gate.country,
                gate.filter,
                gate.metric === "download",
              ),
            },
          ]
        : [],
    );
    for (const group of pending)
      this.message(group.id, group.key, "正在自动刷新出口清单…");
    if (pending.length) this.notify();
    this.work = loadGateCatalog(
      id ? this.front(id) : undefined,
      this.core,
      this.helpers,
      undefined,
      this.tunActive(),
    )
      .then(async ({ candidates, source }) => {
        if (!candidates.length) throw new Error("清单为空，已保留原清单");
        const next = {
          candidates,
          source,
          updatedAt: new Date().toISOString(),
        };
        const previous = this.catalog();
        const staged = new Map<string, Pool>();
        const seen = new Set<string>();
        // A shared catalog and all affected rankings must become visible together.
        for (const { gate } of groups) {
          if (!gate || gate.pinned) continue;
          const { frontId, country, filter, metric } = gate;
          const speed = metric === "download";
          const key = JSON.stringify([
            frontId,
            gateRankKey(country, filter, speed),
          ]);
          if (seen.has(key)) continue;
          seen.add(key);
          let pool = staged.get(frontId);
          if (!pool) {
            pool = this.get(this.front(frontId), next)!;
            pool.results = this.retained(pool, previous, next);
            staged.set(frontId, pool);
          }
          await this.measure(frontId, country, speed, undefined, filter, pool);
        }
        this.replaceCatalog(next, true, staged);
        for (const group of pending) {
          const count =
            staged.get(group.id)?.results[group.key]?.scores.length ?? 0;
          this.message(
            group.id,
            group.key,
            count >= gateGroupLimit
              ? `自动刷新完成 · 已选满 ${gateGroupLimit} 个出口`
              : `自动刷新完成 · 入选 ${count} 个，未达到 ${gateGroupLimit} 个`,
          );
        }
        this.notify();
      })
      .catch((error) => {
        for (const group of pending)
          this.message(
            group.id,
            group.key,
            "自动刷新未完成，已保留原列表 · 详见任务历史",
          );
        if (pending.length) this.notify();
        throw error;
      })
      .finally(() => {
        this.work = undefined;
      });
    return this.work;
  }
  // Card probes measure only the displayed route, never update the live ranking.
  async probeExit(
    id: string,
    country: string,
    address: string,
    filter?: GateFilter,
  ) {
    const front = this.front(id);
    const pool = this.get(front);
    const candidate = pool?.candidates.find(
      (c) =>
        c.country === country &&
        gateAddress(c) === address &&
        acceptsGate(filter, classifyGate(c)),
    );
    if (!candidate) throw new Error("出口已失效");
    const settings = this.store.settings();
    if (settings.localCore !== "mihomo")
      throw new Error("请先在设置中选择 Mihomo");
    if (this.active.has(id) || this.work)
      throw new Error("当前前置正在测速或刷新");
    const controller = new AbortController();
    this.active.set(id, controller);
    try {
      const result = await this.benchmark.measure(
        [front],
        undefined,
        null,
        {
          ...settings,
          latencyUrl: vpnGateHealthCheck.url,
          timeoutMs: Math.min(settings.timeoutMs, vpnGateHealthCheck.timeout),
        },
        false,
        (port) => gateTestConfig(front, candidate, port),
        {
          signal: controller.signal,
          proxyName: "gate-exit",
          downloadTimeoutMs: gateDownloadTimeout,
          download: (_, run) => run(),
        },
      );
      if (result.error) throw new Error(result.error);
      return result.latencyMs;
    } finally {
      this.active.delete(id);
    }
  }
  async measure(
    id: string,
    country: string,
    speed: boolean,
    address?: string,
    filter: GateFilter = "all",
    staged?: Pool,
  ) {
    const front = this.front(id);
    const pool = staged ?? this.get(front);
    if (staged && revision(front) !== staged.revision)
      throw new Error("实际前置已变化，请重新测试");
    const settings = this.store.settings();
    if (settings.localCore !== "mihomo")
      throw new Error("请先在设置中选择 Mihomo");
    if (!pool) throw new Error("请先刷新国家清单");
    const latencyKey = gateRankKey(country, filter);
    const key = gateRankKey(country, filter, speed);
    const scores = staged ? [...(pool.results[key]?.scores ?? [])] : [];
    const retained = new Set(scores.map((s) => s.address));
    if (scores.length >= gateGroupLimit) return;
    const candidates = pool.candidates.filter(
      (c) =>
        c.country === country &&
        acceptsGate(filter, classifyGate(c)) &&
        !retained.has(gateAddress(c)) &&
        (!address || gateAddress(c) === address),
    );
    if (!candidates.length && scores.length) return;
    if (!candidates.length) throw new Error("出口已失效，请刷新清单");
    if (this.active.has(id) || (this.work && !staged))
      throw new Error("当前前置正在测速或刷新");
    const controller = new AbortController();
    const { signal } = controller;
    this.active.set(id, controller);
    const previous = this.probes.get(id);
    const results =
      !staged &&
      previous?.revision === pool.revision &&
      previous.updatedAt === pool.updatedAt
        ? previous.results
        : {};
    const progress: GateProbe = {
      running: true,
      items: address ? { ...results[key]?.items } : {},
    };
    results[key] = progress;
    if (!staged)
      this.probes.set(id, {
        revision: pool.revision,
        updatedAt: pool.updatedAt,
        results,
      });
    const last = pool.results[key]?.scores ?? [];
    const priority = new Map(last.map((s, i) => [s.address, i]));
    candidates.sort(
      (a, b) =>
        (priority.get(gateAddress(a)) ?? Infinity) -
        (priority.get(gateAddress(b)) ?? Infinity),
    );
    const latency: GateScore[] = [];
    const limits = {
      ...settings,
      latencyUrl: vpnGateHealthCheck.url,
      timeoutMs: Math.min(settings.timeoutMs, vpnGateHealthCheck.timeout),
      downloadBytes: Math.min(settings.downloadBytes, gateSampleBytes),
    };
    const report = () => {
      if (staged || !address) {
        const tested = Object.values(progress.items).filter(
          (item) => item.state === "done" || item.state === "failed",
        ).length;
        this.message(
          id,
          key,
          `${staged ? "自动补测中" : "测速中"} · 已测 ${tested} 个 · ${staged ? "可用" : "通过"} ${scores.length}/${gateGroupLimit} · 完成后更新列表`,
        );
      } else {
        this.message(id, key, "正在复测单个出口…");
      }
      this.notify();
    };
    let completed = false;
    let saveError: unknown;
    try {
      // Top up only the missing slots. A large country list must not start
      // hundreds of downloads when its first few candidates already work.
      let cursor = 0;
      while (
        cursor < candidates.length &&
        scores.length < gateGroupLimit &&
        !signal.aborted
      ) {
        const batch = candidates.slice(
          cursor,
          cursor + gateGroupLimit - scores.length,
        );
        cursor += batch.length;
        for (const c of batch)
          progress.items[gateAddress(c)] = { state: "queued" };
        await pooled(batch, Math.min(3, settings.concurrency), async (c) => {
          const target = gateAddress(c);
          const item = progress.items[target];
          if (signal.aborted) {
            item.state = "cancelled";
            return;
          }
          item.state = "running";
          report();
          try {
            const sample = await this.benchmark.measure(
              [front],
              undefined,
              null,
              limits,
              speed,
              (port) => gateTestConfig(front, c, port),
              {
                signal,
                proxyName: "gate-exit",
                downloadTimeoutMs: Math.min(
                  settings.timeoutMs,
                  gateDownloadTimeout,
                ),
                download: async (latencyMs, run) => {
                  item.score = { address: target, latencyMs, speedMBps: null };
                  item.state = "waiting";
                  if (!staged) this.notify();
                  return this.downloads.run(async () => {
                    signal.throwIfAborted();
                    item.state = "downloading";
                    if (!staged) this.notify();
                    return run();
                  });
                },
              },
            );
            signal.throwIfAborted();
            const score = {
              address: target,
              latencyMs: sample.latencyMs,
              speedMBps: sample.speedMBps,
            };
            latency.push({ ...score, speedMBps: null });
            item.score = score;
            if (sample.error || (speed && !sample.speedMBps))
              throw new Error(sample.error || "下载失败");
            scores.push(score);
            item.state = "done";
          } catch (error) {
            item.state = signal.aborted ? "cancelled" : "failed";
            if (!signal.aborted) {
              const detail = String(error);
              const phase = item.score ? "下载" : "连接";
              item.error = isProbeTimeout(detail)
                ? phase + "超时"
                : /certificate|tls handshake/i.test(detail)
                  ? "TLS 失败"
                  : /refused/i.test(detail)
                    ? "连接被拒"
                    : phase + "失败";
            }
          }
          if (
            item.state === "done" &&
            !staged &&
            !last.length &&
            !address &&
            scores.length === 1
          ) {
            // Publish the first usable exit without replacing an existing ranking.
            const testedAt = new Date().toISOString();
            pool.results[key] = { testedAt, scores: [scores[0]] };
            if (speed && !pool.results[latencyKey])
              pool.results[latencyKey] = {
                testedAt,
                scores: [{ ...scores[0], speedMBps: null }],
              };
            try {
              this.save(front, pool);
            } catch (error) {
              saveError = error;
              controller.abort();
            }
          }
          report();
        });
      }
      if (saveError) throw saveError;
      if (staged) signal.throwIfAborted();
      const current = staged ?? this.get(front);
      if (!current || current.updatedAt !== pool.updatedAt)
        throw new Error("测试期间清单已更新，请重试");
      const merge = (name: string, rows: GateScore[]) => {
        if (!rows.length) return;
        if (staged && name !== key) {
          const fresh = new Set(rows.map((row) => row.address));
          rows.push(
            ...(current.results[name]?.scores ?? []).filter(
              (row) => !fresh.has(row.address),
            ),
          );
        }
        if (address)
          rows.push(
            ...(current.results[name]?.scores ?? []).filter(
              (s) => s.address !== address,
            ),
          );
        rows.sort((a, b) =>
          name === latencyKey
            ? a.latencyMs - b.latencyMs
            : (b.speedMBps ?? 0) - (a.speedMBps ?? 0),
        );
        current.results[name] = {
          testedAt: new Date().toISOString(),
          scores: rows,
        };
      };
      if (signal.aborted) return;
      if (speed && latency.length) {
        merge(latencyKey, latency);
        delete results[latencyKey];
      }
      if (scores.length > retained.size) merge(key, scores);
      if (latency.length && !staged) this.save(front, current);
      if (!scores.length) {
        const errors = candidates.map(
          (c) => progress.items[gateAddress(c)].error,
        );
        const summary = [...new Set(errors)]
          .map(
            (reason) =>
              reason + " " + errors.filter((x) => x === reason).length + " 个",
          )
          .join("，");
        const advice = latency.length
          ? "已保留连通结果，可改用延迟优先。"
          : "请检查前置连接或刷新国家清单。";
        throw new Error(
          summary +
            "。" +
            advice +
            (pool.results[key] ? "上次排名已保留。" : ""),
        );
      }
      completed = true;
    } finally {
      progress.running = false;
      if (staged) {
        this.message(id, key, `已验证 ${scores.length} 个出口，等待其他组完成`);
      } else {
        const result = saveError
          ? "测速结果保存失败"
          : signal.aborted
            ? "已停止测速"
            : !completed
              ? "测速未通过，出口列表未更新"
              : address
                ? "单个出口复测完成"
                : scores.length >= gateGroupLimit
                  ? `测速完成 · 已选满 ${gateGroupLimit} 个出口`
                  : `测速完成 · 入选 ${scores.length} 个，未达到 ${gateGroupLimit} 个`;
        this.message(id, key, result);
      }
      this.active.delete(id);
      if (!staged) this.notify();
    }
  }
}
