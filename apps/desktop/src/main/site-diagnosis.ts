import { pooled } from "./tasks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  rankSites,
  siteHost,
  siteStats,
  summarizeSites,
  type SiteResult,
  type MediaMeasurement,
  type ProbeStatus,
  type siteCandidates,
} from "@gungun/domain";

const exec = promisify(execFile);

// Fresh connections, no cookies, redirects, paths, or curl config. Only request headers.
export async function sampleSite(
  port: number,
  input: string,
  valid: () => boolean,
  statuses: ProbeStatus[] = [],
) {
  const host = siteHost(input);
  const samples: number[] = [];
  for (let i = 0; i < 3 && valid(); i++) {
    let stdout = "";
    let failure = "";
    try {
      ({ stdout } = await exec(
        "/usr/bin/curl",
        [
          "-q",
          "--silent",
          "--head",
          "--proxy",
          "socks5h://127.0.0.1:" + port,
          "--noproxy",
          "",
          "--max-time",
          "5",
          "--output",
          "/dev/null",
          "--write-out",
          "%{http_code} %{time_starttransfer} %{time_connect} %{time_appconnect}",
          "--",
          "https://" + host + "/",
        ],
        { timeout: 6000 },
      ));
    } catch (e) {
      const err = e as { stdout?: string; code?: number };
      stdout = err.stdout ?? "";
      failure =
        err.code === 28
          ? "超时"
          : err.code === 60
            ? "证书验证失败"
            : err.code === 35
              ? "TLS 失败"
              : "连接失败";
    }
    const [code, seconds, tcp, tls] = stdout.trim().split(/\s+/).map(Number);
    // time_connect ends at the local SOCKS listener. time_appconnect includes the
    // proxy tunnel and remote TLS handshake; it is not bare server TCP latency.
    const status: ProbeStatus = {
      tcp: tcp > 0,
      tlsMs: tls > 0 ? Math.round(tls * 1000) : undefined,
    };
    if (code >= 200 && code < 600 && seconds > 0 && Number.isFinite(seconds)) {
      samples.push(Math.round(seconds * 1000));
      status.code = code;
    } else status.error = failure || "未收到 HTTP 响应";
    statuses.push(status);
  }
  return samples;
}

export async function diagnoseSite(
  host: string,
  currentName: string,
  session: { port: number; valid: () => boolean },
  candidates: ReturnType<typeof siteCandidates>,
  measure: (
    candidate: ReturnType<typeof siteCandidates>[number],
    probe: (port: number) => Promise<number>,
  ) => Promise<unknown>,
  download?: (port: number) => Promise<MediaMeasurement>,
) {
  const probe = async (port: number) => {
    const status: ProbeStatus[] = [];
    const samples = await sampleSite(port, host, session.valid, status);
    const media =
      download && session.valid() ? await download(port) : undefined;
    return { samples, status, media };
  };
  const baseline = probe(session.port);
  if (download) await baseline; // Keep throughput samples from competing for bandwidth.
  const samplesByRoute = new Map<string, Awaited<ReturnType<typeof probe>>>();
  const key = (c: (typeof candidates)[number]) =>
    c.chain ? "chain:" + c.chain.id : "node:" + c.node.id;
  const unique = new Map(
    candidates.filter((c) => !c.sameRoute).map((c) => [key(c), c]),
  );
  await pooled([...unique.values()], download ? 1 : 3, async (candidate) => {
    if (!session.valid()) return;
    try {
      await measure(candidate, async (port) => {
        const samples = await probe(port);
        samplesByRoute.set(key(candidate), samples);
        return siteStats(samples.samples)?.median ?? 0;
      });
    } catch {
      /* Other routes may still work. */
    }
  });
  const {
    samples: current,
    status: currentStatus,
    media: currentMedia,
  } = await baseline;
  const rows = rankSites(
    candidates.map((c) => ({
      groupId: c.group.id,
      group: c.group.name,
      node: c.chain?.name ?? c.node.name,
      sameRoute: c.sameRoute,
      media: c.sameRoute ? currentMedia : samplesByRoute.get(key(c))?.media,
      status: c.sameRoute
        ? currentStatus
        : (samplesByRoute.get(key(c))?.status ?? []),
      samples: c.sameRoute
        ? current
        : (samplesByRoute.get(key(c))?.samples ?? []),
    })),
  );
  if (!session.valid()) throw new Error("代理线路已变化，请重新诊断");
  const result: SiteResult = {
    host,
    currentName,
    current,
    currentStatus,
    currentMedia,
    candidates: rows,
  };
  const summary = summarizeSites([result]);
  result.best = summary.best?.groupId;
  if (summary.recommend) result.recommended = result.best;
  return result;
}
