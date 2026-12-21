import type { TestResult } from "@gungun/domain";

export type NodeSort = "name" | "latency" | "latency-desc" | "speed" | "speed-asc";

export function nodeComparator(sort: NodeSort, results: Map<string, TestResult>) {
  const key = sort.startsWith("latency") ? "latencyMs" : "speedMBps";
  const direction = sort === "latency-desc" || sort === "speed" ? -1 : 1;
  function metric(id: string) {
    const r = results.get(id);
    return r?.health?.state === "历史" || (r?.error && !r.health) ? null : r?.[key];
  }
  return (a: { id: string; name: string }, b: { id: string; name: string }) => {
    if (sort !== "name") {
      const x = metric(a.id);
      const y = metric(b.id);
      if (x == null && y != null) return 1;
      if (x != null && y == null) return -1;
      if (x != null && y != null && x !== y) return direction * (x - y);
    }
    return a.name.localeCompare(b.name);
  };
}
