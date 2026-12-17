import { get } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  services,
  type Policy,
  type ServiceConnections,
  type GateSelections,
} from "@gungun/domain";

// Resolve internal hop names against this particular running configuration.
// Rankings can change before a replacement core has passed verification.
export async function gateController(config: Record<string, unknown>) {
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

  // Short, private directory to fit macOS Unix socket path limits.
  const dir = await mkdtemp("/tmp/gungun-policy-");
  const socketPath = join(dir, "core.sock");
  config["external-controller-unix"] = socketPath;
  return {
    close: () => rm(dir, { recursive: true, force: true }),
    async connections(labels: Record<string, string>, presets?: Policy["presets"]) {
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
    const key = (presets?.youtube.domains ?? services.youtube.domains).some(matches)
      ? matches("googlevideo.com") ? "video" : "youtube"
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
