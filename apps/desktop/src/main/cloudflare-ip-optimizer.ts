import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { isIP } from "node:net";
import { net } from "electron";
import type {
  CloudflareIPCandidate,
  CloudflareIPScan,
  CloudflareIPSettings,
  CloudflareIPStatus,
} from "@gungun/domain";
import type { Store } from "./store";

const execFileAsync = promisify(execFile);
const OFFICIAL_IPV4_URL = "https://www.cloudflare.com/ips-v4";
const CFST_IP_LIST_URL = "https://raw.githubusercontent.com/XIU2/CloudflareSpeedTest/master/ip.txt";
const CFST_RELEASE_API = "https://api.github.com/repos/XIU2/CloudflareSpeedTest/releases/latest";
const CFST_MAX_CANDIDATES = 30;
export const CFST_DEFAULT_DOWNLOAD_URL = "https://speed.cloudflare.com/__down?bytes=99999999";
const HISTORY_LIMIT = 10;
const RETRY_AFTER_FAILURE_MS = 6 * 60 * 60 * 1000;

type ScanProgress = {
  kind?: "cloudflare-ip-scan-progress";
  progress: number;
  stage: "sources" | "prepare" | "download" | "latency" | "report";
  message: string;
  scanned?: number;
  total?: number;
  available?: number;
  officialCIDRCount?: number;
  cfstCIDRCount?: number;
  mergedCIDRCount?: number;
  cfstVersion?: string;
  downloadCompleted?: number;
  downloadTotal?: number;
};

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

export function parseCFSTCSV(content: string): CloudflareIPCandidate[] {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return [];
  const rows: CloudflareIPCandidate[] = [];
  for (const line of lines.slice(1)) {
    const columns = line.split(",").map((value) => value.trim().replace(/^"|"$/g, ""));
    if (columns.length < 6 || isIP(columns[0]) !== 4) continue;
    const sent = parseNumber(columns[1]);
    const received = parseNumber(columns[2]);
    const lossRate = parseNumber(columns[3]);
    const latencyMs = parseNumber(columns[4]);
    const speedMBps = parseNumber(columns[5]);
    if (sent === null || received === null || lossRate === null || latencyMs === null || speedMBps === null)
      continue;
    rows.push({
      address: columns[0],
      sent,
      received,
      lossRate,
      latencyMs,
      speedMBps,
      colo: columns[6] || "",
    });
  }
  return rows.sort((a, b) =>
    b.speedMBps - a.speedMBps ||
    a.latencyMs - b.latencyMs ||
    a.lossRate - b.lossRate,
  ).slice(0, CFST_MAX_CANDIDATES);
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
  if (url.hostname === "localhost" || isIP(url.hostname)) throw new Error("测速地址必须使用公开域名");
  if (url.hash) throw new Error("测速地址不能包含 URL fragment");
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
  const maxSize = 512 * 1024 * 1024;
  if (size > maxSize)
    throw new Error("测速文件超过 512 MiB，可能无法由 Cloudflare Edge 缓存");
  const minSize = custom ? 200 * 1024 * 1024 : 90_000_000;
  if (size < minSize) {
    throw new Error(custom
      ? "自定义测速文件建议至少 200 MiB；请使用 200–512 MiB 的 Cloudflare CDN 静态文件"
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
  if (!cfRay) {
    await response.body?.cancel().catch(() => {});
    throw new Error("测速地址未返回 CF-Ray，无法确认文件由 Cloudflare CDN 提供");
  }
  const fileSizeBytes = validateCFSTContentLength(response.headers.get("content-length"), custom);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("测速地址响应没有正文");
  let downloadedBytes = 0;
  try {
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
export function parseCFSTProgress(line: string) {
  const cleaned = stripAnsiSequences(line);
  const match = cleaned.match(/(\d+)\s*\/\s*(\d+)\s*\[/);
  if (!match) return null;
  return { completed: Number(match[1]), total: Number(match[2]) };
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
  if (!response.ok) throw new Error("获取 " + url + " 失败：HTTP " + response.status);
  const text = await response.text();
  if (text.length > 512 * 1024) throw new Error("IP 网段文件超过 512 KB");
  return text;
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
  onOutput: (chunk: string) => void,
) {
  return new Promise<string>((resolve, reject) => {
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
      else resolve(output);
    };
    const collect = (chunk: Buffer) => {
      const value = chunk.toString();
      output = (output + value).slice(-24000);
      onOutput(value);
    };
    const abort = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1500);
      killTimer.unref();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => finish(error));
    child.once("close", (code, exitSignal) => {
      if (signal.aborted) finish(abortError());
      else if (code !== 0)
        finish(new Error("CloudflareSpeedTest 退出异常（" + (code ?? exitSignal ?? "unknown") + "）：" + output));
      else finish();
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

  saveSettings(settings: CloudflareIPSettings) {
    const current = this.getStatus();
    const next: CloudflareIPStatus = {
      ...current,
      settings: {
        ...current.settings,
        autoScanEnabled: settings.autoScanEnabled,
        intervalDays: settings.intervalDays,
        downloadUrl: normalizeCFSTDownloadUrl(settings.downloadUrl),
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
      nextScanAt: new Date(Date.now() + RETRY_AFTER_FAILURE_MS).toISOString(),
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
      nextScanAt: new Date(Date.parse(scan.scannedAt) + current.settings.intervalDays * 86400000).toISOString(),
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
    onProgress: (progress: ScanProgress) => void = () => {},
  ): Promise<CloudflareIPScan> {
    if (signal.aborted) throw abortError();
    const started = Date.now();
    const configuredDownloadUrl = normalizeCFSTDownloadUrl(this.getStatus().settings.downloadUrl);
    const isCustomDownloadUrl = configuredDownloadUrl.length > 0;
    const effectiveDownloadUrl = configuredDownloadUrl || CFST_DEFAULT_DOWNLOAD_URL;
    onProgress({
      kind: "cloudflare-ip-scan-progress",
      progress: 1,
      stage: "prepare",
      message: isCustomDownloadUrl ? "正在预检自定义 Cloudflare CDN 测速文件" : "正在预检 Cloudflare 官方 Speed Test 下载接口",
    });
    const downloadPreflight = await preflightCFSTDownloadUrl(effectiveDownloadUrl, signal, isCustomDownloadUrl);
    const downloadDurationSeconds = downloadPreflight.fileSizeBytes < 200 * 1024 * 1024 ? 5 : 10;
    onProgress({ kind: "cloudflare-ip-scan-progress", progress: 2, stage: "sources", message: "正在获取 Cloudflare 官方网段和 CloudflareSpeedTest 网段" });
    const [officialText, cfstText] = await Promise.all([
      fetchText(OFFICIAL_IPV4_URL, signal),
      fetchText(CFST_IP_LIST_URL, signal),
    ]);
    const officialCIDRs = parseIPv4CIDRs(officialText);
    const cfstCIDRs = parseIPv4CIDRs(cfstText);
    const mergedCIDRs = collapseIPv4CIDRs([...officialCIDRs, ...cfstCIDRs]);
    if (!mergedCIDRs.length) throw new Error("合并后的 Cloudflare IPv4 网段为空");

    onProgress({
      progress: 6,
      stage: "sources",
      message: "已合并 " + officialCIDRs.length + " 条官方网段和 " + cfstCIDRs.length + " 条 CFST 网段，共 " + mergedCIDRs.length + " 条去重 CIDR",
    });
    const binary = await ensureCFSTBinary(this.dataDir, signal);
    onProgress({ kind: "cloudflare-ip-scan-progress", progress: 10, stage: "latency", cfstVersion: binary.version, message: "CloudflareSpeedTest " + binary.version + " 已就绪，开始直接连接扫描" });

    const tempDir = await mkdtemp(join(tmpdir(), "gungun-cfst-scan-"));
    try {
      const cidrPath = join(tempDir, "cloudflare-ip-ranges.txt");
      const csvPath = join(tempDir, "result.csv");
      await writeFile(cidrPath, mergedCIDRs.join("\n") + "\n", { mode: 0o600 });
      let stage: "latency" | "download" = "latency";
      let scannedCount = 0;
      let availableCount = 0;
      let lineBuffer = "";
      const args = [
        "-n", "200",
        "-t", "4",
        "-dn", String(CFST_MAX_CANDIDATES),
        "-dt", String(downloadDurationSeconds),
        "-tp", "443",
        "-url", effectiveDownloadUrl,
        "-tlr", "0.25",
        "-p", String(CFST_MAX_CANDIDATES),
        "-f", cidrPath,
        "-o", csvPath,
      ];
      const output = await runCFST(binary.path, args, tempDir, signal, (chunk) => {
        const lines = (lineBuffer + stripAnsiSequences(chunk)).split(/[\r\n]+/);
        lineBuffer = lines.pop() || "";
        for (const line of lines) {
          if (line.includes("开始下载测速")) {
            stage = "download";
            onProgress({ progress: 82, stage, message: "延迟筛选完成，开始对低延迟候选进行下载测速" });
          }
          const available = line.match(/可用\s*[:：]\s*(\d+)/);
          if (available) availableCount = Number(available[1]);
          const progress = parseCFSTProgress(line);
          if (progress && progress.total > 0) {
            if (stage === "latency") {
              scannedCount = progress.total;
              onProgress({
                progress: 10 + Math.round((progress.completed / progress.total) * 68),
                stage,
                message: "正在扫描 Cloudflare IP：" + progress.completed + " / " + progress.total,
                scanned: progress.completed,
                total: progress.total,
                available: availableCount,
              });
            } else {
              onProgress({
                progress: 82 + Math.round((progress.completed / progress.total) * 13),
                stage,
                message: "正在下载测速：" + progress.completed + " / " + progress.total,
                scanned: scannedCount,
                total: scannedCount,
                available: availableCount,
              });
            }
          }
        }
      });
      const finalLines = (lineBuffer + "\n" + stripAnsiSequences(output)).split(/[\r\n]+/);
      for (const line of finalLines) {
        const available = line.match(/可用\s*[:：]\s*(\d+)/);
        if (available) availableCount = Number(available[1]);
        const progress = parseCFSTProgress(line);
        if (progress && progress.total > scannedCount) scannedCount = progress.total;
      }

      onProgress({ kind: "cloudflare-ip-scan-progress", progress: 96, stage: "report", scanned: scannedCount, total: scannedCount, available: availableCount, message: "扫描完成，正在生成并保存最终检测报告" });
      const csv = await readFile(csvPath, "utf8");
      const candidates = parseCFSTCSV(csv);
      if (!candidates.length) throw new Error("CloudflareSpeedTest 没有返回有效下载测速结果");
      const scan: CloudflareIPScan = {
        kind: "cloudflare-ip-scan",
        id: crypto.randomUUID(),
        scannedAt: new Date().toISOString(),
        source: "local",
        sourceLabel: "Mac 本机直接网络（CFST TCPing 不经过 Gungun 代理）",
        cfstVersion: binary.version,
        officialCIDRCount: officialCIDRs.length,
        cfstCIDRCount: cfstCIDRs.length,
        mergedCIDRCount: mergedCIDRs.length,
        scannedCount,
        availableCount,
        candidateCount: candidates.length,
        candidates,
        parameters: { latencyThreads: 200, latencyTimes: 4, downloadCandidates: CFST_MAX_CANDIDATES, downloadDurationSeconds, testPort: 443, maxLossRate: 0.25, scanAllIPs: false, downloadUrl: redactCFSTDownloadUrl(effectiveDownloadUrl), downloadSource: isCustomDownloadUrl ? "custom-cloudflare-cdn" : "cloudflare-official-speed", downloadPreflight },
        durationMs: Date.now() - started,
      };
      this.saveScan(scan);
      onProgress({ kind: "cloudflare-ip-scan-progress", progress: 100, stage: "report", scanned: scannedCount, total: scannedCount, available: availableCount, downloadCompleted: candidates.length, downloadTotal: CFST_MAX_CANDIDATES, message: "最终检测报告已保存：" + candidates.length + " 个候选 IP" });
      return scan;
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
