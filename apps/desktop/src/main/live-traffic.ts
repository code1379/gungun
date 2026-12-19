import { siteHost, type LiveRow, type Traffic } from "@gungun/domain";

export type CoreConnections = {
  connections: Array<{
    id: string;
    metadata?: { host?: string };
    chains?: string[];
    upload: number;
    download: number;
    rule?: string;
    rulePayload?: string;
    start?: string;
  }> | null;
  downloadTotal?: number;
  uploadTotal?: number;
};

export class TrafficMeter {
  private samples = new Map<
    string,
    { up: number; down: number; exit: string; ref?: string; direct: boolean }
  >();
  private last?: { time: number; down?: number; up?: number };
  read(
    payload: CoreConnections,
    labels: Record<string, string>,
    refs: Record<string, string>,
    time = Date.now(),
  ): Traffic {
    const rows = new Map<string, LiveRow>();
    const next: typeof this.samples = new Map();
    const duration = this.last ? (time - this.last.time) / 1000 : 0;
    const rate = (value: number, previous?: number) =>
      duration > 0 && duration < 12 && previous !== undefined
        ? Math.max(0, Math.round((value - previous) / duration))
        : 0;
    let count = 0,
      down = 0,
      up = 0;
    for (const c of payload.connections ?? []) {
      if (!c.id || !c.metadata?.host || !c.chains?.length) continue;
      let host: string;
      try {
        host = siteHost(c.metadata.host);
      } catch {
        continue;
      }
      const old = this.samples.get(c.id);
      const hop = c.chains.find((name) => Object.hasOwn(labels, name)) ?? "";
      const current = {
        up: c.upload || 0,
        down: c.download || 0,
        exit: old?.exit ?? labels[hop] ?? "出口未识别",
        ref: old ? old.ref : refs[hop],
        direct: old?.direct ?? hop === "DIRECT",
      };
      next.set(c.id, current);
      const key = JSON.stringify([host, current.ref, current.exit]);
      const row = rows.get(key) ?? {
        host,
        exit: current.exit,
        ref: current.ref,
        group: c.chains
          .findLast((part) => part.startsWith("policy-"))
          ?.slice(7),
        direct: current.direct,
        up: 0,
        down: 0,
        count: 0,
        rule: [c.rule, c.rulePayload].filter(Boolean).join(" · "),
      };
      const fresh = !!this.last && Date.parse(c.start ?? "") >= this.last.time;
      const rx = rate(current.down, old?.down ?? (fresh ? 0 : undefined)),
        tx = rate(current.up, old?.up ?? (fresh ? 0 : undefined));
      row.down += rx;
      row.up += tx;
      row.count++;
      count++;
      down += rx;
      up += tx;
      rows.set(key, row);
    }
    if (payload.downloadTotal !== undefined)
      down = rate(payload.downloadTotal, this.last?.down);
    if (payload.uploadTotal !== undefined)
      up = rate(payload.uploadTotal, this.last?.up);
    this.samples = next;
    this.last = { time, down: payload.downloadTotal, up: payload.uploadTotal };
    return {
      rows: [...rows.values()].sort(
        (a, b) =>
          b.down - a.down || b.up - a.up || a.host.localeCompare(b.host),
      ),
      count,
      up,
      down,
    };
  }
}
