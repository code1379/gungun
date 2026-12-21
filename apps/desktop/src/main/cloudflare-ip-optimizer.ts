import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { directScanner, type DirectScanner } from "./ip-direct";
import { cloudflareIPDefaultDownloadUrl } from "@gungun/domain";
import type {
  CloudflareIPCandidate,
  CloudflareIPScan,
  CloudflareIPScanProgress,
  CloudflareIPSettings,
  CloudflareIPStatus,
  PreferredIPPoolEntry,
  ProxyNode,
} from "@gungun/domain";
import type { Store } from "./store";
import { preferredIPProbeProfile } from "./preferred-ip-probe";

const OFFICIAL_IPV4_URL = "https://www.cloudflare.com/ips-v4";
const OFFICIAL_IPV6_URL = "https://www.cloudflare.com/ips-v6";
const CFST_IP_LIST_URL = "https://raw.githubusercontent.com/XIU2/CloudflareSpeedTest/master/ip.txt";
const CFST_IPV6_LIST_URL = "https://raw.githubusercontent.com/XIU2/CloudflareSpeedTest/master/ipv6.txt";
const CFST_MAX_CANDIDATES = 30;
const NODE_PROBE_CANDIDATES = 120;
const MAX_CUSTOM_RANGES = 8192;
export const MAX_IP_SOURCE_BYTES = 512 * 1024;
const HISTORY_LIMIT = 10;
const RETRY_AFTER_FAILURE_MS = 6 * 60 * 60 * 1000;

type CidrRange = { start: number; end: number };

const defaultSettings: CloudflareIPSettings = {
  autoScanEnabled: true,
  intervalDays: 3,
  downloadUrl: "",
  addressFamily: "ipv4",
  customIPList: "",
  customIPUrl: "",
  retainCount: null,
  downloadDurationSeconds: null,
};

function defaultStatus(): CloudflareIPStatus {
  return {
    settings: { ...defaultSettings },
    latest: null,
    history: [],
    nextScanAt: null,
    lastAttemptAt: null,
    lastError: null,
  };
}

export function parseIPv4CIDRs(content: string): string[] {
  const result = new Set<string>();
  for (const raw of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.split("#", 1)[0].trim();
    if (!line) continue;
    const match = line.match(/^([0-9.]+)(?:\/(\d{1,2}))?$/);
    if (!match || isIP(match[1]) !== 4) throw new Error("无效 IPv4 CIDR：" + line);
    const prefix = match[2] === undefined ? 32 : Number(match[2]);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32)
      throw new Error("无效 IPv4 前缀长度：" + line);
    result.add(match[1] + "/" + prefix);
  }
  if (!result.size) throw new Error("IPv4 CIDR 列表为空");
  return [...result];
}

export function canonicalCandidateIP(address: string): string {
  const family = isIP(address);
  if (family === 4) return address;
  if (family === 6 && !address.includes("%"))
    return new URL("http://[" + address + "]").hostname.slice(1, -1);
  throw new Error("无效的 IPv4 或 IPv6 地址：" + address);
}

export function parseCandidateSource(content: string): string[] {
  const entries = new Set<string>();
  for (const raw of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    for (const entry of raw.split("#", 1)[0].trim().split(/[\s,]+/).filter(Boolean)) {
      const [host, prefix, extra] = entry.split("/");
      const address = canonicalCandidateIP(host);
      if (address.startsWith("::ffff:")) throw new Error("IPv4 映射地址请使用 IPv4 格式：" + entry);
      const bits = isIP(address) === 4 ? 32 : 128;
      if (extra !== undefined || (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) > bits)))
        throw new Error("无效的 IP 网段：" + entry);
      entries.add(address + "/" + (prefix === undefined ? bits : Number(prefix)));
      if (entries.size > MAX_CUSTOM_RANGES)
        throw new Error("候选源最多包含 " + MAX_CUSTOM_RANGES + " 个地址或网段");
    }
  }
  if (!entries.size) throw new Error("候选 IP 源为空");
  return [...entries];
}

function addressBytes(address: string): number[] {
  if (isIP(address) === 4) return address.split(".").map(Number);
  const [head, tail] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const words = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return words.flatMap((word) => {
    const n = Number.parseInt(word, 16);
    return [n >> 8, n & 255];
  });
}

export function sampleCandidateRanges(ranges: string[], family: 4 | 6): string[] {
  const matching = ranges.filter((range) => isIP(range.split("/", 1)[0]) === family);
  if (!matching.length) return [];
  const perRange = Math.max(1, Math.floor(MAX_CUSTOM_RANGES / matching.length));
  const addresses = new Set<string>();
  for (const range of matching) {
    const [address, prefix] = range.split("/");
    const bytes = addressBytes(address);
    const hostBits = bytes.length * 8 - Number(prefix);
    const count = Math.min(perRange, 64, 2 ** hostBits);
    for (let i = 0; i < count; i++) {
      const random = randomBytes(bytes.length);
      const trial = bytes.map((value, index) => {
        const host = Math.max(0, Math.min(8, index * 8 + 8 - Number(prefix)));
        const mask = (1 << host) - 1;
        const suffix = hostBits <= 6 ? i : random[index];
        return (value & ~mask) | (suffix & mask);
      });
      const literal = family === 4 ? trial.join(".") : Array.from(
        { length: 8 }, (_, index) => ((trial[index * 2] << 8) | trial[index * 2 + 1]).toString(16),
      ).join(":");
      addresses.add(canonicalCandidateIP(literal));
    }
  }
  return [...addresses];
}

function ipv4ToNumber(address: string) {
  return address.split(".").map(Number).reduce((value, octet) => value * 256 + octet, 0);
}

function numberToIPv4(value: number) {
  return [
    Math.floor(value / 16777216) % 256,
    Math.floor(value / 65536) % 256,
    Math.floor(value / 256) % 256,
    value % 256,
  ].join(".");
}

function cidrToRange(cidr: string): CidrRange {
  const parts = cidr.split("/");
  const address = parts[0];
  const prefix = Number(parts[1]);
  const size = Math.pow(2, 32 - prefix);
  const value = ipv4ToNumber(address);
  const start = Math.floor(value / size) * size;
  return { start, end: start + size - 1 };
}

// The default IPv4 lists used to go to CFST as CIDRs, with one sample
// per /24. Custom ranges and IPv6 are already sampled before this stage.
export function defaultScanAddresses(lines: string[]): string[] {
  const addresses: string[] = [];
  for (const line of lines) {
    if (!line.includes("/")) {
      addresses.push(line);
      continue;
    }
    const { start, end } = cidrToRange(line);
    const count = Math.ceil((end - start + 1) / 256);
    if (addresses.length + count > 65536) throw new Error("默认网段清单异常，请检查来源");
    const offsets = randomBytes(count);
    for (let i = 0; i < count; i++) {
      const base = start + i * 256;
      const span = Math.min(256, end - base + 1);
      addresses.push(numberToIPv4(base + offsets[i] % span));
    }
  }
  return addresses;
}

export function collapseIPv4CIDRs(cidrs: string[]): string[] {
  const ranges = cidrs.map(cidrToRange).sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: CidrRange[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end + 1) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }

  const output: string[] = [];
  for (const range of merged) {
    let current = range.start;
    while (current <= range.end) {
      let blockSize = Math.pow(2, 32);
      if (current !== 0) {
        blockSize = 1;
        while (blockSize * 2 <= Math.pow(2, 32) && current % (blockSize * 2) === 0)
          blockSize *= 2;
      }
      const remaining = range.end - current + 1;
      while (blockSize > remaining) blockSize /= 2;
      const prefix = 32 - Math.round(Math.log2(blockSize));
      output.push(numberToIPv4(current) + "/" + prefix);
      current += blockSize;
    }
  }
  return output;
}

function parseNumber(value: string | undefined) {
  if (!value) return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseCFSTCSV(content: string, limit = CFST_MAX_CANDIDATES): CloudflareIPCandidate[] {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return [];
  const rows: CloudflareIPCandidate[] = [];
  for (const line of lines.slice(1)) {
    const columns = line.split(",").map((value) => value.trim().replace(/^"|"$/g, ""));
    if (columns.length < 6 || !isIP(columns[0]) || columns[0].includes("%")) continue;
    const address = canonicalCandidateIP(columns[0]);
    if (address.startsWith("::ffff:")) continue;
    const sent = parseNumber(columns[1]);
    const received = parseNumber(columns[2]);
    const lossRate = parseNumber(columns[3]);
    const latencyMs = parseNumber(columns[4]);
    const speedMBps = parseNumber(columns[5]);
    if (sent === null || received === null || lossRate === null || latencyMs === null || speedMBps === null)
      continue;
    rows.push({
      address,
      sent,
      received,
      lossRate,
      latencyMs,
      speedMBps,
      colo: columns[6] || "",
    });
  }
  rows.sort((a, b) =>
    b.speedMBps - a.speedMBps ||
    a.latencyMs - b.latencyMs ||
    a.lossRate - b.lossRate,
  );
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.address)) return false;
    seen.add(row.address);
    return true;
  }).slice(0, limit);
}

export function selectCFSTDownloadCandidates(
  candidates: CloudflareIPCandidate[],
  limit = CFST_MAX_CANDIDATES,
  coarseSpeeds: ReadonlyMap<string, number> = new Map(),
): CloudflareIPCandidate[] {
  const buckets = { ipv4: new Map<string, CloudflareIPCandidate[]>(), ipv6: new Map<string, CloudflareIPCandidate[]>() };
  const ordered = [...candidates].sort((a, b) =>
    (coarseSpeeds.get(b.address) ?? 0) - (coarseSpeeds.get(a.address) ?? 0) ||
    a.latencyMs - b.latencyMs || a.lossRate - b.lossRate,
  );
  for (const candidate of ordered) {
    const ipv4 = isIP(candidate.address) === 4;
    const family = ipv4 ? buckets.ipv4 : buckets.ipv6;
    const subnet = addressBytes(candidate.address).slice(0, ipv4 ? 2 : 6).join(".");
    const entries = family.get(subnet);
    if (entries) entries.push(candidate);
    else family.set(subnet, [candidate]);
  }

  function roundRobin(family: Map<string, CloudflareIPCandidate[]>) {
    const picked: CloudflareIPCandidate[] = [];
    let depth = 0;
    let remaining = [...family.values()];
    while (remaining.length && picked.length < limit) {
      for (const entries of remaining) {
        picked.push(entries[depth]);
        if (picked.length === limit) return picked;
      }
      depth++;
      remaining = remaining.filter((entries) => entries.length > depth);
    }
    return picked;
  }

  const ipv4 = roundRobin(buckets.ipv4);
  const ipv6 = roundRobin(buckets.ipv6);
  const selected: CloudflareIPCandidate[] = [];
  for (let i = 0; i < Math.max(ipv4.length, ipv6.length) && selected.length < limit; i++) {
    if (ipv4[i]) selected.push(ipv4[i]);
    if (ipv6[i] && selected.length < limit) selected.push(ipv6[i]);
  }
  return selected;
}

function matchingProfile(scan: Pick<CloudflareIPScan, "nodeVerification">, node: ProxyNode) {
  const profile = preferredIPProbeProfile(node);
  return profile && scan.nodeVerification?.profiles[node.id] === profile.key ? profile.key : undefined;
}

export function verifiedCandidatesForNode(
  scan: Pick<CloudflareIPScan, "nodeVerification">, candidates: CloudflareIPCandidate[], node: ProxyNode,
) {
  const key = matchingProfile(scan, node);
  return key ? candidates.filter((item) => scan.nodeVerification?.passedByIP[item.address]?.includes(key)) : [];
}

export function comparePreferredIPs(a: CloudflareIPCandidate, b: CloudflareIPCandidate) {
  return b.speedMBps - a.speedMBps || a.latencyMs - b.latencyMs ||
    a.lossRate - b.lossRate || a.address.localeCompare(b.address);
}

export function selectVerifiedDownloadCandidates(
  candidates: CloudflareIPCandidate[], passedByIP: Record<string, string[]>,
  limit = CFST_MAX_CANDIDATES,
) {
  const ranked = selectCFSTDownloadCandidates(candidates, candidates.length);
  const uncovered = new Set(Object.values(passedByIP).flat());
  const selected = new Set<CloudflareIPCandidate>();
  while (uncovered.size && selected.size < limit) {
    let best: CloudflareIPCandidate | undefined;
    let bestCoverage = 0;
    for (const candidate of ranked) {
      const coverage = (passedByIP[candidate.address] || []).filter((key) => uncovered.has(key)).length;
      if (coverage > bestCoverage) {
        best = candidate;
        bestCoverage = coverage;
      }
    }
    if (!best) break;
    selected.add(best);
    for (const key of passedByIP[best.address]) uncovered.delete(key);
  }
  for (const candidate of ranked) {
    if (selected.size >= limit) break;
    selected.add(candidate);
  }
  return [...selected];
}

export function normalizeCFSTDownloadUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("自定义测速地址不是有效 URL");
  }
  if (url.protocol !== "https:") throw new Error("自定义测速地址必须使用 HTTPS");
  if (url.username || url.password) throw new Error("测速地址不能包含用户名或密码");
  if (url.hostname === "localhost" || isIP(url.hostname.replace(/^\[|\]$/g, ""))) throw new Error("测速地址必须使用公开域名");
  if (url.hash) throw new Error("测速地址不能包含 URL fragment");
  return url.toString();
}

function normalizeIPSourceUrl(value: string): string {
  if (!value.trim()) return "";
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("候选源链接不是有效 URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error("候选源链接须使用 HTTPS，且不能包含登录凭据或片段");
  return url.toString();
}

function redactCFSTDownloadUrl(value: string): string {
  try {
    const url = new URL(value);
    for (const key of [...url.searchParams.keys()]) {
      if (/(token|key|secret|auth|signature|sig|credential|password)/i.test(key)) url.searchParams.set(key, "[redacted]");
    }
    return url.toString();
  } catch {
    return "[invalid URL]";
  }
}

export function validateCFSTContentLength(value: string | null, custom: boolean): number {
  const size = value === null ? NaN : Number(value);
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new Error("测速文件没有提供有效 Content-Length；请使用可直接下载的固定大小文件");
  const minSize = custom ? 1024 * 1024 : 90_000_000;
  if (size < minSize) {
    throw new Error(custom
      ? "自定义测速文件须至少 1 MiB；建议使用足够大的静态文件"
      : "Cloudflare 官方测速接口返回的文件小于预期（至少 90 MB）");
  }
  return size;
}

async function preflightCFSTDownloadUrl(
  url: string,
  scanner: DirectScanner,
  custom: boolean,
): Promise<{
  httpStatus: number;
  fileSizeBytes: number;
  downloadedBytes: number;
  durationMs: number;
  cfRay: string;
}> {
  const started = Date.now();
  const [response] = await scanner.run({ mode: "preflight", url });
  if (!response.Status) throw new Error("测速源直连失败，请检查物理网卡、DNS 和测速地址");
  if (response.Status !== 200) {
    if ([301, 302, 303, 307, 308].includes(response.Status))
      throw new Error("测速地址发生 HTTP 重定向；请填写最终可直接下载的 URL");
    if (response.Status === 429)
      throw new Error("测速源返回 HTTP 429（请求过多），本轮扫描已在开始前停止");
    throw new Error("测速地址预检需要 HTTP 200，实际返回 HTTP " + response.Status);
  }
  const cfRay = response.Colo;
  const downloadedBytes = response.Received;
  const fileSizeBytes = validateCFSTContentLength(String(response.Size), custom);
  if (downloadedBytes < 16 * 1024)
    throw new Error("测速文件预检下载量不足（至少需要 16 KB）");
  return {
    httpStatus: response.Status,
    fileSizeBytes,
    downloadedBytes,
    durationMs: Date.now() - started,
    cfRay,
  };
}

interface CFSTProgressFrame {
  completed: number;
  total: number;
  available?: number;
}

export function createCFSTProgressReader() {
  let pending = "";
  return (chunk: string) => {
    // CFST writes each progress redraw directly to stderr without a line break.
    // The latency footer has a count, while the download footer is padded with spaces.
    const pattern = /(\d+)[ \t]*\/[ \t]*(\d+)[ \t]*\[[^\]\r\n]*\](?:[ \t]*可用[ \t]*[:：][ \t]*(\d+)(?=\s)|[ \t]{5,}|[ \t]*(?=[\r\n]))|开始下载测速[^\r\n]*?数量[ \t]*[:：][ \t]*(\d+)(?=[,，)）])/g;
    pending += chunk;
    let consumed = 0;
    const frames = Array.from(pending.matchAll(pattern), (match): CFSTProgressFrame => {
      consumed = match.index + match[0].length;
      if (match[4]) return { completed: 0, total: Number(match[4]) };
      return {
        completed: Number(match[1]), total: Number(match[2]),
        available: match[3] === undefined ? undefined : Number(match[3]),
      };
    });
    pending = pending.slice(consumed).slice(-4096);
    return frames;
  };
}

function abortError() {
  return Object.assign(new Error("Cloudflare IP 扫描已取消"), { name: "AbortError" });
}

async function fetchText(url: string, scanner: DirectScanner) {
  const [result] = await scanner.run({ mode: "source", url });
  if (result.Status !== 200)
    throw new Error("本机直连获取候选 IP 清单失败 " + new URL(url).hostname +
      (result.Status ? " HTTP " + result.Status : "，请检查物理网卡和 DNS"));
  return result.Body;
}

// Only these two public, fixed lists may use the running local proxy. Never
// forward redirects, custom URLs or individual candidate probes to it.
async function fetchCFSTList(family: 4 | 6, scanner: DirectScanner, signal: AbortSignal, port?: number) {
  const url = family === 4 ? CFST_IP_LIST_URL : CFST_IPV6_LIST_URL;
  if (!port) return fetchText(url, scanner);
  const { stdout } = await promisify(execFile)("/usr/bin/curl", [
    "-q", "--silent", "--show-error", "--fail", "--proto", "=https",
    "--proxy", "socks5h://127.0.0.1:" + port, "--noproxy", "",
    "--connect-timeout", "4", "--max-time", "8", "--max-filesize", String(MAX_IP_SOURCE_BYTES),
    "--write-out", "\n%{http_code}", "--", url,
  ], { signal, timeout: 9000, maxBuffer: MAX_IP_SOURCE_BYTES + 4, env: {} });
  if (!stdout.endsWith("\n200")) throw new Error("GitHub 清单未返回 HTTP 200");
  return stdout.slice(0, -4);
}

export async function loadCandidateSource(
  settings: Pick<CloudflareIPSettings, "addressFamily" | "customIPList" | "customIPUrl">,
  scanner: DirectScanner, signal: AbortSignal, proxyPort?: number,
) {
  signal.throwIfAborted();
  const skipped: string[] = [];
  const useIPv4 = settings.addressFamily !== "ipv6";
  const useIPv6 = settings.addressFamily !== "ipv4";
  const customSource = Boolean(settings.customIPList || settings.customIPUrl);
  const official: string[] = [];
  const cfst: string[] = [];
  let custom: string[] = [];
  if (customSource) {
    const remote = settings.customIPUrl ? await fetchText(settings.customIPUrl, scanner) : "";
    custom = parseCandidateSource(settings.customIPList + "\n" + remote);
  } else {
    const sources = [
      { family: 4, label: "Cloudflare IPv4", target: official, read: () => fetchText(OFFICIAL_IPV4_URL, scanner) },
      { family: 6, label: "Cloudflare IPv6", target: official, read: () => fetchText(OFFICIAL_IPV6_URL, scanner) },
      { family: 4, label: "GitHub IPv4", target: cfst, read: () => fetchCFSTList(4, scanner, signal, proxyPort) },
      { family: 6, label: "GitHub IPv6", target: cfst, read: () => fetchCFSTList(6, scanner, signal, proxyPort) },
    ].filter(({ family }) => family === 4 ? useIPv4 : useIPv6);
    const results = await Promise.allSettled(sources.map(async ({ family, read }) => {
      const text = await read();
      if (family === 4) return parseIPv4CIDRs(text);
      const ranges = parseCandidateSource(text);
      if (ranges.some(range => !range.includes(":"))) throw new Error("清单包含非 IPv6 地址");
      return ranges;
    }));
    signal.throwIfAborted();
    results.forEach((result, i) => {
      if (result.status === "fulfilled") sources[i].target.push(...result.value);
      else if (result.reason?.name === "AbortError") throw result.reason;
      else skipped.push(sources[i].label);
    });
    if (!official.length && !cfst.length)
      throw new Error("所有候选 IP 清单均不可用（" + skipped.join("、") + "），请检查网络或设置自定义清单");
  }
  const ranges = [...new Set([...official, ...cfst, ...custom])];
  const v4 = ranges.filter((item) => isIP(item.split("/", 1)[0]) === 4);
  const lines = [
    ...(useIPv4 ? (customSource ? sampleCandidateRanges(v4, 4) : collapseIPv4CIDRs(v4)) : []),
    ...(useIPv6 ? sampleCandidateRanges(ranges, 6) : []),
  ];
  if (!lines.length) throw new Error("当前候选源没有所选地址族的 IP");
  return { lines, skipped, officialCIDRCount: official.length, cfstCIDRCount: cfst.length, customSource };
}

export class CloudflareIPOptimizer {
  private timer?: NodeJS.Timeout;
  private autoScan?: () => void;

  constructor(
    private directBinary: string,
    private store: Store,
    private listProxyPort: () => number | undefined = () => undefined,
  ) {}

  async officialIPv4(signal: AbortSignal) {
    return fetchText(OFFICIAL_IPV4_URL, await directScanner(this.directBinary, signal));
  }

  getStatus(): CloudflareIPStatus {
    const saved = this.store.local<CloudflareIPStatus>("cloudflareIPStatus");
    if (!saved) return defaultStatus();
    return {
      ...defaultStatus(),
      ...saved,
      settings: { ...defaultSettings, ...saved.settings },
      history: saved.history || [],
    };
  }

  getStatusForUI(status = this.getStatus()): CloudflareIPStatus {
    const nodes = this.store.all<ProxyNode>("nodes");
    const forUI = (scan: CloudflareIPScan) => {
      const nodeProfiles = nodes.map((node) => ({ id: node.id, key: matchingProfile(scan, node) }));
      return {
        ...scan,
        candidates: scan.candidates.map((candidate) => {
          const passed = scan.nodeVerification?.passedByIP[candidate.address] || [];
          return {
            ...candidate,
            verifiedNodeIds: nodeProfiles.filter(({ key }) => key && passed.includes(key)).map(({ id }) => id),
          };
        }),
      };
    };
    const currentProfiles = nodes.map((node) => ({ id: node.id, key: preferredIPProbeProfile(node)?.key }));
    const pool = this.getPool().map(({ verifiedProfiles, ...candidate }) => ({
      ...candidate,
      verifiedNodeIds: currentProfiles.filter(({ id, key }) => key && verifiedProfiles[id] === key).map(({ id }) => id),
    }));
    return { ...status, pool, supportsLiveScanStages: true, latest: status.latest && forUI(status.latest), history: status.history.map(forUI) };
  }

  getPool(): PreferredIPPoolEntry[] {
    return this.store.local<PreferredIPPoolEntry[]>("preferredIPPool") ?? [];
  }

  backfillPool(scanId: string, addresses: string[], mode: "append" | "replace"): CloudflareIPStatus {
    const { scan, candidates } = this.candidatesFor(scanId, addresses);
    const verification = scan.nodeVerification;
    if (!verification) throw new Error("这份报告没有节点入口验证记录，请重新扫描");
    this.store.transaction(() => {
      const previous = this.getPool();
      const next = new Map((mode === "append" ? previous : []).map((entry) => [entry.address, entry]));
      const profiles = Object.entries(verification.profiles);
      for (const candidate of candidates) {
        const passed = new Set(verification.passedByIP[candidate.address] ?? []);
        // Keep earlier evidence for nodes that were outside this scan.
        const verifiedProfiles = Object.fromEntries([
          ...Object.entries(next.get(candidate.address)?.verifiedProfiles ?? {})
            .filter(([nodeId]) => !Object.hasOwn(verification.profiles, nodeId)),
          ...profiles.filter(([, key]) => passed.has(key)),
        ]);
        next.set(candidate.address, { ...candidate, verifiedProfiles });
      }
      this.store.saveLocal("preferredIPPool", [...next.values()].sort(comparePreferredIPs));
    });
    return this.getStatusForUI();
  }

  saveSettings(settings: CloudflareIPSettings) {
    const current = this.getStatus();
    const customIPList = settings.customIPList.trim();
    if (customIPList) parseCandidateSource(customIPList);
    const next: CloudflareIPStatus = {
      ...current,
      settings: {
        ...current.settings,
        autoScanEnabled: settings.autoScanEnabled,
        intervalDays: settings.intervalDays,
        downloadUrl: normalizeCFSTDownloadUrl(settings.downloadUrl),
        addressFamily: settings.addressFamily,
        customIPList,
        customIPUrl: normalizeIPSourceUrl(settings.customIPUrl),
        retainCount: settings.retainCount,
        downloadDurationSeconds: settings.downloadDurationSeconds,
      },
    };
    if (!settings.autoScanEnabled) {
      next.nextScanAt = null;
    } else {
      const latestAt = current.latest ? Date.parse(current.latest.scannedAt) : Date.now();
      next.nextScanAt = new Date(Math.max(Date.now() + 10000, latestAt + settings.intervalDays * 86400000)).toISOString();
    }
    this.store.saveLocal("cloudflareIPStatus", next);
    this.reschedule();
    return next;
  }

  candidatesFor(scanId: string, addresses: string[]) {
    const { latest, history } = this.getStatus();
    const scan = [latest, ...history].find((item) => item?.id === scanId);
    if (!scan) throw new Error("找不到此扫描报告，请刷新选择");
    const candidates = new Map(scan.candidates.map((item) => [canonicalCandidateIP(item.address), item]));
    const selected = [...new Set(addresses.map(canonicalCandidateIP))].map((address) => {
      const match = candidates.get(address);
      if (!match || match.speedMBps <= 0) throw new Error("候选 IP 没有通过本次下载测速：" + address);
      return { ...match, address };
    });
    return { scan, candidates: selected };
  }

  markAttempt() {
    const current = this.getStatus();
    this.store.saveLocal("cloudflareIPStatus", {
      ...current,
      lastAttemptAt: new Date().toISOString(),
      lastError: null,
    } satisfies CloudflareIPStatus);
  }

  markFailure(error: string) {
    const current = this.getStatus();
    this.store.saveLocal("cloudflareIPStatus", {
      ...current,
      lastError: error.slice(-2000),
      nextScanAt: current.settings.autoScanEnabled ? new Date(Date.now() + RETRY_AFTER_FAILURE_MS).toISOString() : null,
    } satisfies CloudflareIPStatus);
    this.reschedule();
  }

  markCancelled() {
    const current = this.getStatus();
    if (!current.settings.autoScanEnabled) return;
    if (current.nextScanAt && Date.parse(current.nextScanAt) > Date.now()) return;
    this.store.saveLocal("cloudflareIPStatus", {
      ...current,
      nextScanAt: new Date(Date.now() + current.settings.intervalDays * 86400000).toISOString(),
    } satisfies CloudflareIPStatus);
    this.reschedule();
  }

  private saveScan(scan: CloudflareIPScan) {
    const current = this.getStatus();
    const history = [
      ...(current.latest ? [current.latest] : []),
      ...current.history.filter((item) => item.id !== scan.id),
    ].slice(0, HISTORY_LIMIT);
    const next: CloudflareIPStatus = {
      ...current,
      latest: scan,
      history,
      lastError: null,
      nextScanAt: current.settings.autoScanEnabled
        ? new Date(Date.parse(scan.scannedAt) + current.settings.intervalDays * 86400000).toISOString()
        : null,
    };
    this.store.saveLocal("cloudflareIPStatus", next);
    this.reschedule();
  }

  startScheduler(runAutoScan: () => void) {
    this.autoScan = runAutoScan;
    this.reschedule();
  }

  stopScheduler() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.autoScan = undefined;
  }

  reschedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const status = this.getStatus();
    if (!status.settings.autoScanEnabled || !this.autoScan) return;

    let dueAt = status.nextScanAt ? Date.parse(status.nextScanAt) : NaN;
    if (!Number.isFinite(dueAt)) {
      dueAt = status.latest
        ? Date.parse(status.latest.scannedAt) + status.settings.intervalDays * 86400000
        : Date.now() + 15000;
      this.store.saveLocal("cloudflareIPStatus", {
        ...status,
        nextScanAt: new Date(dueAt).toISOString(),
      } satisfies CloudflareIPStatus);
    }
    const delay = Math.max(1000, Math.min(dueAt - Date.now(), 2147000000));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.autoScan?.();
    }, delay);
    this.timer.unref();
  }

  async scan(
    signal: AbortSignal,
    onProgress: (progress: CloudflareIPScanProgress) => void = () => {},
    onDevice?: (name: string) => void,
  ): Promise<CloudflareIPScan> {
    if (signal.aborted) throw abortError();
    const started = Date.now();
    const scanner = await directScanner(this.directBinary, signal);
    onDevice?.(scanner.device);
    const profiles = new Map<string, NonNullable<ReturnType<typeof preferredIPProbeProfile>>["connection"]>();
    const nodeProfiles: [string, string][] = [];
    for (const node of this.store.all<ProxyNode>("nodes")) {
      const profile = preferredIPProbeProfile(node);
      if (!profile) continue;
      profiles.set(profile.key, profile.connection);
      nodeProfiles.push([node.id, profile.key]);
    }

    const settings = this.getStatus().settings;
    const configuredDownloadUrl = normalizeCFSTDownloadUrl(settings.downloadUrl);
    const isCustomDownloadUrl = configuredDownloadUrl.length > 0;
    const effectiveDownloadUrl = configuredDownloadUrl || cloudflareIPDefaultDownloadUrl;
    onProgress({
      kind: "cloudflare-ip-scan-progress",
      progress: 1,
      stage: "prepare",
      message: isCustomDownloadUrl ? "正在预检自定义 HTTPS 测速文件" : "正在预检 Cloudflare 官方 Speed Test 下载接口",
    });
    const downloadPreflight = await preflightCFSTDownloadUrl(effectiveDownloadUrl, scanner, isCustomDownloadUrl);
    const downloadDurationSeconds = settings.downloadDurationSeconds ??
      (downloadPreflight.fileSizeBytes < 200 * 1024 * 1024 ? 5 : 10);
    onProgress({ kind: "cloudflare-ip-scan-progress", progress: 2, stage: "sources", message: "正在准备候选 IP 源" });
    const { lines, skipped, officialCIDRCount, cfstCIDRCount, customSource } =
      await loadCandidateSource(settings, scanner, signal, this.listProxyPort());
    const sourceNote = skipped.length ? "（已跳过不可用清单 " + skipped.join("、") + "）" : "";

    onProgress({
      kind: "cloudflare-ip-scan-progress",
      progress: 6,
      stage: "sources",
      message: "已准备 " + lines.length + " 条地址或网段" + sourceNote,
      officialCIDRCount, cfstCIDRCount, mergedCIDRCount: lines.length,
    });
    const version = "Gungun Direct 1";
    const addresses = customSource ? lines : defaultScanAddresses(lines);
    const scannedCount = addresses.length;
    let availableCount = 0;
    const reportLatency = (completed: number) => onProgress({
      kind: "cloudflare-ip-scan-progress", stage: "latency", cfstVersion: version,
      progress: 10 + Math.round(completed / scannedCount * 32),
      message: scanner.device + " 直连扫描 " + completed + " / " + scannedCount,
      scanned: completed, total: scannedCount, available: availableCount,
    });
    reportLatency(0);
    let lastLatencyReport = Date.now();
    const samples = await scanner.run({mode: "latency", addresses}, (row, completed) => {
      if (row.Received >= 3) availableCount++;
      if (Date.now() - lastLatencyReport >= 200 || completed === scannedCount) {
        lastLatencyReport = Date.now();
        reportLatency(completed);
      }
    });
    const eligible = samples.filter(row => row.Received >= 3).map(row => ({
      address: addresses[row.Index], sent: 4, received: row.Received, lossRate: 1 - row.Received / 4,
      latencyMs: row.Latency, speedMBps: 0, colo: "",
    })).sort((a,b) => a.latencyMs - b.latencyMs || a.lossRate - b.lossRate);
    const noResults = "没有候选 IP 通过直连扫描，请检查本机网络和测速地址";
    if (!eligible.length) throw new Error(noResults);
    const probePool = selectCFSTDownloadCandidates(eligible, NODE_PROBE_CANDIDATES);
    const passedByIP: Record<string, string[]> = {};
    const connections = [...profiles];
    const probeTotal = probePool.length * profiles.size;
    let probeCompleted = 0;
    let probeReportedAt = 0;
    const reportProbe = () => onProgress({
      kind: "cloudflare-ip-scan-progress", stage: "probe",
      progress: 42 + Math.round((probeCompleted / probeTotal) * 28),
      message: "正在验证 " + profiles.size + " 套节点配置的 WS 入口 · " + probeCompleted + " / " + probeTotal,
      scanned: scannedCount, total: scannedCount, available: availableCount,
      probeCompleted, probeTotal, probePassedIPs: Object.keys(passedByIP).length,
      probeProfiles: profiles.size,
    });
    if (probeTotal) {
      reportProbe();
      await scanner.run({ mode: "ws", addresses: probePool.map(c => c.address),
        profiles: connections.map(([, connection]) => connection) }, (row, completed) => {
        const { address } = probePool[Math.floor(row.Index / connections.length)];
        const [key] = connections[row.Index % connections.length];
        if (row.Received) (passedByIP[address] ??= []).push(key);
        probeCompleted = completed;
        if (Date.now() - probeReportedAt >= 200 || probeCompleted === probeTotal) {
          probeReportedAt = Date.now();
          reportProbe();
        }
      });
    }
    if (signal.aborted) throw abortError();
    if (profiles.size && !Object.keys(passedByIP).length)
      throw new Error("没有候选 IP 通过直连 WS 验证，已保留上次扫描结果");
    const downloadPool = profiles.size ? probePool.filter(({ address }) => passedByIP[address]) : probePool;
    const finalists = selectVerifiedDownloadCandidates(downloadPool, passedByIP);
    const measurements: CloudflareIPCandidate[] = [];
    let downloadCompleted = 0;
    let downloadTotal = 0;
    if (finalists.length) {
      const reportDownload = (phase: "recheck" | "transfer", completed: number, total: number) => onProgress({
        kind: "cloudflare-ip-scan-progress", stage: "download",
        progress: phase === "recheck" ? 71 : 72 + Math.round((completed / total) * 23),
        message: phase === "recheck" ? "正在复查待测速 IP 的连通性" : "正在直连候选 IP 下载测速",
        scanned: scannedCount, total: scannedCount, available: availableCount,
        probeTotal,
        downloadPhase: phase, downloadCompleted: completed, downloadTotal: total, downloadDurationSeconds,
      });
      reportDownload("recheck", 0, finalists.length);
      const recheck = await scanner.run({mode: "latency", addresses: finalists.map(c => c.address)},
        (_, completed) => reportDownload("recheck", completed, finalists.length));
      const selected = recheck.filter(r => r.Received >= 3).map(r => finalists[r.Index]);
      downloadTotal = selected.length;
      if (downloadTotal) {
        const results = await scanner.run({mode: "download", addresses: selected.map(c => c.address),
          url: effectiveDownloadUrl, seconds: downloadDurationSeconds}, (_, completed) => {
            downloadCompleted = completed;
            reportDownload("transfer", completed, downloadTotal);
          });
        for (const row of results)
          measurements.push({...selected[row.Index], speedMBps: row.Speed, colo: row.Colo});
      }
    }
    if (signal.aborted) throw abortError();
    onProgress({ kind: "cloudflare-ip-scan-progress", progress: 96, stage: "report", scanned: scannedCount, total: scannedCount, available: availableCount, probeTotal, message: "正在保存扫描与节点验证结果" });
    const initialByAddress = new Map(finalists.map((item) => [item.address, item]));
    const passedDownloads = measurements.flatMap((measurement) => {
      const initial = initialByAddress.get(measurement.address);
      return initial && measurement.speedMBps > 0
        ? [{ ...initial, speedMBps: measurement.speedMBps, colo: measurement.colo }]
        : [];
    });
    if (finalists.length && !passedDownloads.length) throw new Error(noResults);
    const candidates = passedDownloads.sort(comparePreferredIPs).slice(0, settings.retainCount ?? undefined);
    const scan: CloudflareIPScan = {
      kind: "cloudflare-ip-scan",
      id: crypto.randomUUID(),
      scannedAt: new Date().toISOString(),
      source: "local",
      sourceLabel: "Mac 本机直连 · " + scanner.device + sourceNote,
      cfstVersion: version,
      officialCIDRCount,
      cfstCIDRCount,
      mergedCIDRCount: lines.length,
      scannedCount,
      availableCount,
      candidateCount: candidates.length,
      passedDownloadCount: passedDownloads.length,
      candidates,
      nodeVerification: {
        checkedIPs: profiles.size ? probePool.length : 0,
        eligibleIPs: Object.keys(passedByIP).length,
        profiles: Object.fromEntries(nodeProfiles),
        passedByIP: Object.fromEntries(candidates.map(({ address }) => [address, passedByIP[address] || []])),
      },
      parameters: {
        latencyThreads: 200, latencyTimes: 4, downloadCandidates: finalists.length,
        downloadDurationSeconds, testPort: 443, maxLossRate: 0.25, scanAllIPs: false,
        downloadUrl: redactCFSTDownloadUrl(effectiveDownloadUrl),
        downloadSource: isCustomDownloadUrl ? "custom-https" : "cloudflare-official-speed",
        downloadPreflight, addressFamily: settings.addressFamily, customSource, retainCount: settings.retainCount,
      },
      durationMs: Date.now() - started,
    };
    this.saveScan(scan);
    onProgress({ kind: "cloudflare-ip-scan-progress", progress: 100, stage: "report", scanned: scannedCount, total: scannedCount, available: availableCount, downloadCompleted, downloadTotal, message: "最终检测报告已保存：" + candidates.length + " 个候选 IP" + sourceNote });
    return scan;
  }
}
