import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { isIP } from "node:net";
import { net } from "electron";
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
import { pooled } from "./tasks";
import { preferredIPProbeProfile, probePreferredIP } from "./preferred-ip-probe";

const execFileAsync = promisify(execFile);
const OFFICIAL_IPV4_URL = "https://www.cloudflare.com/ips-v4";
const OFFICIAL_IPV6_URL = "https://www.cloudflare.com/ips-v6";
const CFST_IP_LIST_URL = "https://raw.githubusercontent.com/XIU2/CloudflareSpeedTest/master/ip.txt";
const CFST_IPV6_LIST_URL = "https://raw.githubusercontent.com/XIU2/CloudflareSpeedTest/master/ipv6.txt";
const CFST_RELEASE_API = "https://api.github.com/repos/XIU2/CloudflareSpeedTest/releases/latest";
const CFST_MAX_CANDIDATES = 30;
const NODE_PROBE_CANDIDATES = 120;
const MAX_CUSTOM_RANGES = 8192;
export const MAX_IP_SOURCE_BYTES = 512 * 1024;
const HISTORY_LIMIT = 10;
const RETRY_AFTER_FAILURE_MS = 6 * 60 * 60 * 1000;

type ReleaseAsset = {
  name?: string;
  browser_download_url?: string;
  digest?: string | null;
  size?: number;
};

type ReleaseInfo = {
  tag_name?: string;
  assets?: ReleaseAsset[];
};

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
  signal: AbortSignal,
  custom: boolean,
): Promise<{
  httpStatus: number;
  fileSizeBytes: number;
  downloadedBytes: number;
  durationMs: number;
  cfRay: string;
}> {
  const started = Date.now();
  const timeout = AbortSignal.timeout(15000);
  const requestSignal = AbortSignal.any([signal, timeout]);
  const response = await fetchRemote(url, {
    method: "GET",
    redirect: "manual",
    signal: requestSignal,
    headers: {
      "user-agent": "Gungun Cloudflare IP optimizer",
      "accept-encoding": "identity",
      "cache-control": "no-cache",
    },
  });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if ([301, 302, 303, 307, 308].includes(response.status))
      throw new Error("测速地址发生 HTTP 重定向；请填写最终可直接下载的 URL");
    if (response.status === 429)
      throw new Error("测速源返回 HTTP 429（请求过多），本轮扫描已在开始前停止");
    throw new Error("测速地址预检需要 HTTP 200，实际返回 HTTP " + response.status);
  }
  const cfRay = response.headers.get("cf-ray") || "";
  const reader = response.body?.getReader();
  if (!reader) throw new Error("测速地址响应没有正文");
  let downloadedBytes = 0;
  let fileSizeBytes: number;
  try {
    fileSizeBytes = validateCFSTContentLength(response.headers.get("content-length"), custom);
    while (downloadedBytes < 64 * 1024) {
      const item = await reader.read();
      if (item.done) break;
      downloadedBytes += item.value.byteLength;
      if (downloadedBytes > 64 * 1024) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (downloadedBytes < 16 * 1024)
    throw new Error("测速文件预检下载量不足（至少需要 16 KB）");
  return {
    httpStatus: response.status,
    fileSizeBytes,
    downloadedBytes,
    durationMs: Date.now() - started,
    cfRay,
  };
}

function stripAnsiSequences(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 27) {
      result += value[index];
      continue;
    }
    if (value.charCodeAt(index + 1) !== 91) {
      if (index + 1 < value.length) index += 1;
      continue;
    }
    index += 2;
    while (index < value.length) {
      const code = value.charCodeAt(index);
      if (code >= 0x40 && code <= 0x7e) break;
      index += 1;
    }
  }
  return result;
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

function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause instanceof Error && cause.message !== error.message)
    return error.message + " (" + describeNetworkError(cause) + ")";
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  return code ? error.message + " [" + code + "]" : error.message;
}

async function fetchRemote(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    // Electron net.fetch uses Chromium networking and the macOS system proxy.
    return await net.fetch(url, init);
  } catch (systemError) {
    if (init.signal?.aborted) throw abortError();
    try {
      // Keep a direct Node fetch fallback for networks where Electron proxy settings are unavailable.
      return await fetch(url, init);
    } catch (directError) {
      const hostname = new URL(url).hostname;
      throw new Error(
        "连接 " + hostname + " 失败。系统网络：" + describeNetworkError(systemError) +
        "；直连：" + describeNetworkError(directError),
        { cause: directError },
      );
    }
  }
}
async function fetchText(url: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30000);
  const response = await fetchRemote(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { "user-agent": "Gungun Cloudflare IP optimizer" },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error("获取候选 IP 清单失败：HTTP " + response.status);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("候选 IP 清单没有正文");
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_IP_SOURCE_BYTES) throw new Error("IP 清单超过 512 KiB");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function loadCandidateSource(settings: CloudflareIPSettings, signal: AbortSignal) {
  const useIPv4 = settings.addressFamily !== "ipv6";
  const useIPv6 = settings.addressFamily !== "ipv4";
  const customSource = Boolean(settings.customIPList || settings.customIPUrl);
  const official: string[] = [];
  const cfst: string[] = [];
  let custom: string[] = [];
  if (customSource) {
    const remote = settings.customIPUrl ? await fetchText(settings.customIPUrl, signal) : "";
    custom = parseCandidateSource(settings.customIPList + "\n" + remote);
  } else {
    const [ipv4, ipv6, cfst4, cfst6] = await Promise.all([
      useIPv4 ? fetchText(OFFICIAL_IPV4_URL, signal) : "",
      useIPv6 ? fetchText(OFFICIAL_IPV6_URL, signal) : "",
      useIPv4 ? fetchText(CFST_IP_LIST_URL, signal) : "",
      useIPv6 ? fetchText(CFST_IPV6_LIST_URL, signal) : "",
    ]);
    if (useIPv4) {
      official.push(...parseIPv4CIDRs(ipv4));
      cfst.push(...parseIPv4CIDRs(cfst4));
    }
    if (useIPv6) {
      official.push(...parseCandidateSource(ipv6));
      cfst.push(...parseCandidateSource(cfst6));
    }
  }
  const ranges = [...new Set([...official, ...cfst, ...custom])];
  const v4 = ranges.filter((item) => isIP(item.split("/", 1)[0]) === 4);
  const lines = [
    ...(useIPv4 ? (customSource ? sampleCandidateRanges(v4, 4) : collapseIPv4CIDRs(v4)) : []),
    ...(useIPv6 ? sampleCandidateRanges(ranges, 6) : []),
  ];
  if (!lines.length) throw new Error("当前候选源没有所选地址族的 IP");
  return { lines, officialCIDRCount: official.length, cfstCIDRCount: cfst.length, customSource };
}

async function ensureCFSTBinary(dataDir: string, signal?: AbortSignal) {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("CloudflareSpeedTest 当前仅提供 Gungun macOS Apple Silicon（arm64）运行包");

  const timeout = AbortSignal.timeout(30000);
  const releaseResponse = await fetchRemote(CFST_RELEASE_API, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { accept: "application/vnd.github+json", "user-agent": "Gungun" },
  });
  if (!releaseResponse.ok)
    throw new Error("读取 CloudflareSpeedTest 最新版本失败：HTTP " + releaseResponse.status);
  const release = await releaseResponse.json() as ReleaseInfo;
  const version = release.tag_name || "";
  const asset = release.assets?.find((item) => item.name === "cfst_darwin_arm64.zip");
  if (!version || !asset?.browser_download_url || !asset.digest || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest))
    throw new Error("CloudflareSpeedTest 最新 Release 缺少 macOS arm64 安装包或 SHA256 摘要");
  const downloadURL = new URL(asset.browser_download_url);
  if (downloadURL.hostname !== "github.com" || !downloadURL.pathname.startsWith("/XIU2/CloudflareSpeedTest/releases/download/"))
    throw new Error("CloudflareSpeedTest 下载地址不可信");
  if (asset.size && asset.size > 20 * 1024 * 1024)
    throw new Error("CloudflareSpeedTest 安装包超过 20 MB");

  const versionDir = join(dataDir, "tools", "cloudflare-speedtest", version);
  const binaryPath = join(versionDir, "cfst");
  const manifestPath = join(versionDir, "manifest.json");
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version?: string; digest?: string };
    await access(binaryPath, constants.X_OK);
    if (manifest.version === version && manifest.digest === asset.digest)
      return { path: binaryPath, version };
  } catch {
    // Download or repair the cached binary below.
  }

  await mkdir(versionDir, { recursive: true, mode: 0o700 });
  const tempDir = await mkdtemp(join(tmpdir(), "gungun-cfst-download-"));
  try {
    const archivePath = join(tempDir, "cfst.zip");
    const downloadTimeout = AbortSignal.timeout(120000);
    const download = await fetchRemote(downloadURL.toString(), {
      signal: signal ? AbortSignal.any([signal, downloadTimeout]) : downloadTimeout,
      headers: { "user-agent": "Gungun" },
    });
    if (!download.ok) throw new Error("下载 CloudflareSpeedTest 失败：HTTP " + download.status);
    const archive = Buffer.from(await download.arrayBuffer());
    if (archive.length > 20 * 1024 * 1024) throw new Error("CloudflareSpeedTest 安装包超过 20 MB");
    const expected = asset.digest.slice("sha256:".length).toLowerCase();
    const actual = createHash("sha256").update(archive).digest("hex");
    if (actual !== expected) throw new Error("CloudflareSpeedTest 安装包 SHA256 校验失败");
    await writeFile(archivePath, archive, { mode: 0o600 });

    const listing = await execFileAsync("/usr/bin/unzip", ["-Z1", archivePath], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    });
    const entries = String(listing.stdout).split(/\r?\n/).filter(Boolean);
    const binaryEntry = entries.find((entry) => entry === "cfst" || entry.endsWith("/cfst"));
    if (!binaryEntry) throw new Error("CloudflareSpeedTest 安装包中没有 cfst 可执行文件");
    const extracted = await execFileAsync("/usr/bin/unzip", ["-p", archivePath, binaryEntry], {
      encoding: "buffer",
      maxBuffer: 32 * 1024 * 1024,
    });
    const binary = Buffer.isBuffer(extracted.stdout) ? extracted.stdout : Buffer.from(extracted.stdout);
    if (binary.length < 1024 * 1024) throw new Error("CloudflareSpeedTest 可执行文件大小异常");
    await writeFile(binaryPath, binary, { mode: 0o700 });
    await chmod(binaryPath, 0o700);
    await writeFile(manifestPath, JSON.stringify({
      version,
      digest: asset.digest,
      downloadedAt: new Date().toISOString(),
    }, null, 2), { mode: 0o600 });
    return { path: binaryPath, version };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function runCFST(
  binaryPath: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  onProgress: (frame: CFSTProgressFrame) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        HTTP_PROXY: "",
        HTTPS_PROXY: "",
        ALL_PROXY: "",
        http_proxy: "",
        https_proxy: "",
        all_proxy: "",
        NO_PROXY: "*",
        no_proxy: "*",
      },
    });
    let output = "";
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      if (killTimer) clearTimeout(killTimer);
      if (error) reject(error);
      else resolve();
    };
    const readers: ReturnType<typeof createCFSTProgressReader>[] = [];
    const collect = (stream: NodeJS.ReadableStream) => {
      const readProgress = createCFSTProgressReader();
      readers.push(readProgress);
      stream.setEncoding("utf8");
      stream.on("data", (value: string) => {
        output = (output + value).slice(-24000);
        for (const frame of readProgress(value)) onProgress(frame);
      });
    };
    const abort = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
      killTimer.unref();
    };
    collect(child.stdout);
    collect(child.stderr);
    child.once("error", (error) => finish(error));
    child.once("close", (code, exitSignal) => {
      if (signal.aborted) finish(abortError());
      else if (code !== 0)
        finish(new Error("CloudflareSpeedTest 退出异常（" + (code ?? exitSignal ?? "unknown") + "）：" + stripAnsiSequences(output)));
      else {
        for (const readProgress of readers) for (const frame of readProgress("\n")) onProgress(frame);
        finish();
      }
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export class CloudflareIPOptimizer {
  private timer?: NodeJS.Timeout;
  private autoScan?: () => void;

  constructor(private dataDir: string, private store: Store) {}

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
  ): Promise<CloudflareIPScan> {
    if (signal.aborted) throw abortError();
    const started = Date.now();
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
    const downloadPreflight = await preflightCFSTDownloadUrl(effectiveDownloadUrl, signal, isCustomDownloadUrl);
    const downloadDurationSeconds = settings.downloadDurationSeconds ??
      (downloadPreflight.fileSizeBytes < 200 * 1024 * 1024 ? 5 : 10);
    onProgress({ kind: "cloudflare-ip-scan-progress", progress: 2, stage: "sources", message: "正在准备候选 IP 源" });
    const { lines, officialCIDRCount, cfstCIDRCount, customSource } = await loadCandidateSource(settings, signal);

    onProgress({
      kind: "cloudflare-ip-scan-progress",
      progress: 6,
      stage: "sources",
      message: "已准备 " + lines.length + " 条地址或网段",
      officialCIDRCount, cfstCIDRCount, mergedCIDRCount: lines.length,
    });
    const binary = await ensureCFSTBinary(this.dataDir, signal);
    onProgress({ kind: "cloudflare-ip-scan-progress", progress: 10, stage: "latency", cfstVersion: binary.version, message: "CloudflareSpeedTest " + binary.version + " 已就绪，开始直接连接扫描" });

    const tempDir = await mkdtemp(join(tmpdir(), "gungun-cfst-scan-"));
    try {
      const cidrPath = join(tempDir, "cloudflare-ip-ranges.txt");
      const latencyPath = join(tempDir, "latency.csv");
      const sharedArgs = ["-n", "200", "-t", "4", "-tp", "443", "-tlr", "0.25", "-p", "0"];
      const noResults = "没有候选 IP 通过扫描。请检查所选地址族的网络连通性和测速地址";
      const readResults = (path: string) => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      let scannedCount = 0;
      let availableCount = 0;
      let latencyCompleted = -1;

      await writeFile(cidrPath, lines.join("\n") + "\n", { mode: 0o600 });
      await runCFST(binary.path, [...sharedArgs, "-dd", "-f", cidrPath, "-o", latencyPath], tempDir, signal, (progress) => {
        if (!progress.total || progress.completed <= latencyCompleted) return;
        latencyCompleted = progress.completed;
        scannedCount = Math.max(scannedCount, progress.total);
        availableCount = Math.max(availableCount, progress.available ?? 0);
        onProgress({
          kind: "cloudflare-ip-scan-progress", stage: "latency",
          progress: 10 + Math.round((progress.completed / progress.total) * 32),
          message: "正在扫描 Cloudflare IP：" + progress.completed + " / " + progress.total,
          scanned: progress.completed, total: progress.total, available: availableCount,
        });
      });
      const eligible = parseCFSTCSV(await readResults(latencyPath), Infinity);
      if (!eligible.length) throw new Error(noResults);
      scannedCount = Math.max(scannedCount, eligible.length);
      availableCount = eligible.length;
      const probePool = selectCFSTDownloadCandidates(eligible, NODE_PROBE_CANDIDATES);
      const passedByIP: Record<string, string[]> = {};
      const connections = [...profiles];
      const probeJobs = probePool.flatMap(({ address }) =>
        connections.map(([key, connection]) => ({ address, key, connection })),
      );
      let probeCompleted = 0;
      let probeReportedAt = 0;
      const reportProbe = () => onProgress({
        kind: "cloudflare-ip-scan-progress", stage: "probe",
        progress: 42 + Math.round((probeCompleted / probeJobs.length) * 28),
        message: "正在验证 " + profiles.size + " 套节点配置的 WS 入口 · " + probeCompleted + " / " + probeJobs.length,
        scanned: scannedCount, total: scannedCount, available: availableCount,
        probeCompleted, probeTotal: probeJobs.length, probePassedIPs: Object.keys(passedByIP).length,
        probeProfiles: profiles.size,
      });
      if (probeJobs.length) {
        reportProbe();
        await pooled(probeJobs, 24, async ({ address, key, connection }) => {
          if (signal.aborted) return;
          if (await probePreferredIP(address, connection, signal)) (passedByIP[address] ??= []).push(key);
          probeCompleted++;
          if (Date.now() - probeReportedAt >= 200 || probeCompleted === probeJobs.length) {
            probeReportedAt = Date.now();
            reportProbe();
          }
        });
      }
      if (signal.aborted) throw abortError();
      const downloadPool = profiles.size ? probePool.filter(({ address }) => passedByIP[address]) : probePool;
      const finalists = selectVerifiedDownloadCandidates(downloadPool, passedByIP);
      const measurements: CloudflareIPCandidate[] = [];
      let downloadCompleted = 0;
      let downloadTotal = 0;
      if (finalists.length) {
        const input = join(tempDir, "download.txt");
        const output = join(tempDir, "download.csv");
        const reportDownload = (phase: "recheck" | "transfer", completed: number, total: number) => onProgress({
          kind: "cloudflare-ip-scan-progress", stage: "download",
          progress: phase === "recheck" ? 71 : 72 + Math.round((completed / total) * 23),
          message: phase === "recheck" ? "正在复查待测速 IP 的连通性" : "正在直连候选 IP 下载测速",
          scanned: scannedCount, total: scannedCount, available: availableCount,
          probeTotal: probeJobs.length,
          downloadPhase: phase, downloadCompleted: completed, downloadTotal: total, downloadDurationSeconds,
        });
        reportDownload("recheck", 0, finalists.length);
        await writeFile(input, finalists.map(({ address }) => address).join("\n") + "\n", { mode: 0o600 });
        if (signal.aborted) throw abortError();
        let rechecked = 0;
        await runCFST(binary.path, [
          ...sharedArgs, "-dn", String(finalists.length), "-dt", String(downloadDurationSeconds),
          "-url", effectiveDownloadUrl, "-f", input, "-o", output,
        ], tempDir, signal, (frame) => {
          if (!frame.total || frame.total > finalists.length) return;
          if (frame.available !== undefined) {
            if (!downloadTotal && frame.completed > rechecked) {
              rechecked = frame.completed;
              reportDownload("recheck", rechecked, frame.total);
            }
          } else if (!downloadTotal || frame.completed > downloadCompleted) {
            downloadTotal = frame.total;
            downloadCompleted = Math.min(frame.completed, downloadTotal);
            reportDownload("transfer", downloadCompleted, downloadTotal);
          }
        });
        measurements.push(...parseCFSTCSV(await readResults(output), finalists.length));
        downloadTotal ||= measurements.length;
        downloadCompleted = Math.max(downloadCompleted, measurements.length);
      }
      if (signal.aborted) throw abortError();
      onProgress({ kind: "cloudflare-ip-scan-progress", progress: 96, stage: "report", scanned: scannedCount, total: scannedCount, available: availableCount, probeTotal: probeJobs.length, message: "正在保存扫描与节点验证结果" });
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
        sourceLabel: "Mac 本机直连候选 IP",
        cfstVersion: binary.version,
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
      onProgress({ kind: "cloudflare-ip-scan-progress", progress: 100, stage: "report", scanned: scannedCount, total: scannedCount, available: availableCount, downloadCompleted, downloadTotal, message: "最终检测报告已保存：" + candidates.length + " 个候选 IP" });
      return scan;
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
