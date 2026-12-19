import { TrafficMeter, type CoreConnections } from "./live-traffic";
import { get, request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  siteHost,
  services,
  type Policy,
  type ServiceConnections,
  type GateSelections,
} from "@gungun/domain";

// Resolve internal hop names against this particular running configuration.
// Rankings can change before a replacement core has passed verification.
export async function gateController(
  config: Record<string, unknown>,
  baseRuleCount?: number,
) {
  const gateMap = (config: Record<string, unknown>) => {
    const proxies = Array.isArray(config.proxies) ? config.proxies : [];
    const groups = Array.isArray(config["proxy-groups"])
      ? config["proxy-groups"]
      : [];
    const addresses = new Map<string, string>();
    for (const p of proxies)
      if (p.type === "openvpn" && p["dialer-proxy"])
        addresses.set(p.name, p.server + ":" + p.port);
    const gates = groups.filter(
      (g) =>
        g.name.startsWith("policy-") &&
        (g.type === "url-test" || g.type === "fallback") &&
        g.proxies.some((n: string) => addresses.has(n)),
    );

    return { gates, addresses };
  };
  let { gates, addresses } = gateMap(config);
  const meter = new TrafficMeter();
  // Short, private directory to fit macOS Unix socket path limits.
  const dir = await mkdtemp("/tmp/gungun-policy-");
  const socketPath = join(dir, "core.sock");
  config["external-controller-unix"] = socketPath;
  // Only retain the readiness listener and its private rules across hot reloads.
  const listeners = config.listeners;
  const rules = Array.isArray(config.rules) ? config.rules : [];
  const readiness = rules.slice(
    0,
    rules.length - (baseRuleCount ?? rules.length),
  );
  const snapshot = async () =>
    (await readJson(
      socketPath,
      "/connections",
      8 * 1024 * 1024,
    )) as CoreConnections;
  const update = (path: string, body?: string) =>
    new Promise<void>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path,
          method: body ? "PUT" : "DELETE",
          headers: body ? { "Content-Type": "application/json" } : {},
          signal: AbortSignal.timeout(15000),
        },
        (res) => {
          res.resume();
          if (
            res.statusCode === 204 ||
            res.statusCode === 200 ||
            (!body && res.statusCode === 404)
          )
            resolve();
          else reject(new Error("内核未接受线路变更"));
        },
      );
      req.on("error", () => reject(new Error("无法更新本机内核线路")));
      req.end(body);
    });
  return {
    async reload(next: Record<string, unknown>) {
      const payload = {
        ...next,
        "external-controller-unix": socketPath,
        listeners,
        rules: [...readiness, ...(next.rules as string[])],
      };
      await update(
        "/configs?force=false",
        JSON.stringify({ payload: JSON.stringify(payload) }),
      );
      ({ gates, addresses } = gateMap(next));
    },
    async matchingIds(
      matches: (host: string) => boolean,
      labels: Record<string, string>,
      refs: Record<string, string>,
    ) {
      const state = await snapshot();
      meter.read(state, labels, refs);
      return (state.connections ?? []).flatMap((c) => {
        const host = c.metadata?.host?.toLowerCase().replace(/\.$/, "");
        return c.id && host && matches(host) ? [c.id] : [];
      });
    },
    async disconnect(ids: string[]) {
      let failed = 0;
      for (let i = 0; i < ids.length; i += 8) {
        const done = await Promise.allSettled(
          ids
            .slice(i, i + 8)
            .map((id) => update("/connections/" + encodeURIComponent(id))),
        );
        failed += done.filter((x) => x.status === "rejected").length;
      }
      return failed;
    },
    async traffic(
      labels: Record<string, string>,
      refs: Record<string, string>,
      presets?: Policy["presets"],
    ) {
      const state = await snapshot();
      return {
        ...summarizeConnections(state, labels, presets),
        ...meter.read(state, labels, refs),
      };
    },
    close: () => rm(dir, { recursive: true, force: true }),
    async activeSites() {
      const payload = (await readJson(
        socketPath,
        "/connections",
        8 * 1024 * 1024,
      )) as {
        connections?: {
          metadata?: { host?: string; destinationPort?: string };
          chains?: string[];
        }[];
      };
      const active = new Set<string>();
      for (const row of payload.connections ?? []) {
        const host = row.metadata?.host?.toLowerCase().replace(/\.$/, "");
        if (
          host &&
          String(row.metadata?.destinationPort) === "443" &&
          row.chains?.length &&
          !row.chains.some((c) => c === "DIRECT" || c === "REJECT")
        ) {
          try {
            active.add(siteHost(host));
          } catch {
            /* Skip IPs and local names. */
          }
        }
      }
      return [...active].sort();
    },
    async connections(
      labels: Record<string, string>,
      presets?: Policy["presets"],
    ) {
      const response = await readJson(
        socketPath,
        "/connections",
        8 * 1024 * 1024,
      );
      return summarizeConnections(response, labels, presets);
    },
    async read() {
      const selections: GateSelections = {};
      await Promise.all(
        gates.map(async (group) => {
          const current = await readCurrent(socketPath, group.name).catch(
            () => undefined,
          );
          if (!current || !group.proxies.includes(current)) return;
          const address = addresses.get(current);
          if (address)
            selections[group.name.slice("policy-".length)] = {
              address,
              routing: group.type,
            };
        }),
      );
      return selections;
    },
  };
}

// Only return deduplicated node labels. Hostnames, URLs and process data stay in the main process.
export function summarizeConnections(
  payload: unknown,
  labels: Record<string, string>,
  presets?: Pick<NonNullable<Policy["presets"]>, "youtube" | "ai">,
): ServiceConnections {
  const rows = (payload as { connections?: unknown })?.connections;
  if (rows !== null && !Array.isArray(rows)) throw new Error("连接状态不可用");
  const sets = {
    video: new Set<string>(),
    youtube: new Set<string>(),
    ai: new Set<string>(),
  };
  for (const row of rows ?? []) {
    const host = row?.metadata?.host;
    if (typeof host !== "string" || !Array.isArray(row.chains)) continue;
    const name = host.toLowerCase().replace(/\.$/, "");
    const matches = (domain: string) =>
      name === domain || name.endsWith("." + domain);
    const key = (presets?.youtube.domains ?? services.youtube.domains).some(
      matches,
    )
      ? matches("googlevideo.com")
        ? "video"
        : "youtube"
      : (presets?.ai.domains ?? services.ai.domains).some(matches)
        ? "ai"
        : null;
    if (!key) continue;
    const hop = row.chains.find(
      (part: unknown) =>
        typeof part === "string" && Object.hasOwn(labels, part),
    );
    sets[key].add(hop ? labels[hop] : "出口未识别");
  }
  return {
    state: "running",
    video: [...sets.video],
    youtube: [...sets.youtube],
    ai: [...sets.ai],
  };
}

async function readCurrent(socketPath: string, name: string) {
  const response = await readJson(
    socketPath,
    "/proxies/" + encodeURIComponent(name),
    65536,
  );
  const now = (response as { now?: unknown })?.now;
  return typeof now === "string" ? now : undefined;
}

function readJson(socketPath: string, path: string, limit: number) {
  return new Promise<unknown>((resolve, reject) => {
    const req = get(
      {
        socketPath,
        path,
        signal: AbortSignal.timeout(1200),
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > limit) res.destroy(new Error("响应过长"));
        });
        res.on("error", reject);
        res.on("end", () => {
          try {
            if (res.statusCode !== 200) throw new Error("暂无出口");
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
  });
}
