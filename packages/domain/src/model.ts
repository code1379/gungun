import { z } from "zod";
export const protocolSchema = z.enum([
  "hysteria2",
  "tuic",
  "anytls",
  "snell",
  "vless-ws",
  "vless-reality",
]);
export type Protocol = z.infer<typeof protocolSchema>;
export const proxyProtocols = ["http", "https", "socks5"] as const;
export function isProxyProtocol(protocol: string): protocol is typeof proxyProtocols[number] {
  return proxyProtocols.some((p) => p === protocol);
}
export const nodeProtocolSchema = protocolSchema.or(z.enum(["masque", "wireguard", "vmess", "trojan", ...proxyProtocols]));
const wireGuardKey = z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "WireGuard 密钥应为 32 字节 Base64");
export const wireGuardSchema = z.object({
  privateKey: wireGuardKey,
  publicKey: wireGuardKey,
  preSharedKey: wireGuardKey.optional(),
  ipv4: z.union([z.cidrv4(), z.ipv4().transform((ip) => `${ip}/32`)]).optional(),
  ipv6: z.union([z.cidrv6(), z.ipv6().transform((ip) => `${ip}/128`)]).optional(),
  allowedIPs: z.array(z.union([z.cidrv4(), z.cidrv6()])).min(1).max(64),
  dns: z.array(z.union([z.ipv4(), z.ipv6()])).max(8).default([]),
  mtu: z.number().int().min(576).max(65535).optional(),
  keepalive: z.number().int().min(0).max(65535).optional(),
  udp: z.boolean().default(true),
}).refine((wg) => wg.ipv4 || wg.ipv6, "WireGuard 需要至少一个隧道内地址");
export const portSchema = z.number().int().min(1).max(65535);
export const hostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-zA-Z0-9.:_-]+$/, "地址只能包含主机名或 IP");
export const domainSchema = z
  .string()
  .toLowerCase()
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    "请输入有效域名",
  );
export const vpsSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(80),
  kind: z.enum(["public", "nat"]),
  address: hostSchema,
  publicAddress: hostSchema,
  sshPort: portSchema.default(22),
  username: z.string().regex(/^[a-z_][a-z0-9_-]*[$]?$/i),
  auth: z.enum(["key", "password"]),
  keyPath: z.string().default(""),
  password: z.string().default(""),
  jumpId: z.string().uuid().nullable().default(null),
  tailscale: z.boolean().default(false),
  namespace: z.string().regex(/^[a-z0-9]{5,12}$/),
  zoneUnbound: z.boolean().optional(),
  zoneId: z.string().default(""),
  zoneName: z.string().default(""),
  accountId: z.string().default(""),
  tunnelId: z.string().default(""),
});
export type VPS = z.infer<typeof vpsSchema>;
export const nodeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120),
  protocol: nodeProtocolSchema,
  address: hostSchema,
  port: portSchema,
  password: z.string().default(""),
  username: z.string().optional(),
  uuid: z.string().default(""),
  sni: z.string().default(""),
  tls: z.boolean().default(true),
  insecure: z.boolean().default(false),
  host: z.string().default(""),
  path: z.string().default("/"),
  publicKey: z.string().default(""),
  shortId: z.string().default(""),
  fingerprint: z.string().default("chrome"),
  certificatePin: z
    .string()
    .transform((s) => s.replaceAll(":", "").toLowerCase())
    .pipe(
      z
        .string()
        .regex(/^(?:[a-f0-9]{64})?$/, "证书 SHA256 指纹应为 64 位十六进制"),
    )
    .default(""),
  obfs: z.enum(["", "salamander"]).default(""),
  obfsPassword: z.string().default(""),
  upMbps: z.number().int().positive().optional(),
  downMbps: z.number().int().positive().optional(),

  alpn: z.array(z.string()).default([]),
  snellMode: z.enum(["default", "unshaped", "unsafe-raw"]).default("default"),
  vmess: z.object({
    network: z.enum(["tcp", "ws", "grpc"]),
    cipher: z.enum(["auto", "aes-128-gcm", "chacha20-poly1305", "none", "zero"]),
    alterId: z.number().int().min(0).max(65535),
    serviceName: z.string(),
  }).optional(),
  masque: z.object({ accountId:z.string().min(1), colo:z.string().regex(/^[A-Z]{3}$/).optional(), geo:z.object({provider:z.enum(["Ping0","IP.SB"]),ip:z.union([z.ipv4(),z.ipv6()]),country:z.string().regex(/^[A-Z]{2}$/)}).optional(), exit:z.string().optional(), country:z.string().optional(), protocol:z.enum(["H2","H3"]), dns:z.array(z.string()), cc:z.string() }).optional(),
  wireguard: wireGuardSchema.optional(),
  tagId: z.string().min(1),
  vpsId: z.string().nullable().default(null),
  serviceId: z.string().default(""),
  source: z.enum(["vps", "subscription", "manual"]).default("manual"),
  preferredIPSourceId: z.string().min(1).optional(),
  access: z.enum(["direct", "cdn", "argo"]).default("direct"),
}).refine((node) => !isProxyProtocol(node.protocol) || (
  (!node.password || !!node.username) && !/[\r\n\0]/.test((node.username ?? "") + node.password)
  && (node.protocol === "socks5" || !node.username?.includes(":"))
), { message: "请检查代理用户名和密码，使用密码时必须填写用户名" })
.refine(node => (node.protocol === "masque") === !!node.masque, {message:"MASQUE 需要 WARP 账户"})
.refine((node) => (node.protocol === "wireguard") === !!node.wireguard, {
  path: ["wireguard"], message: "WireGuard 节点需要完整的隧道配置",
}).refine((n) => n.protocol !== "vmess" || (n.vmess && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(n.uuid)), {
  message: "VMess 需要有效的 UUID 和传输配置",
});
export type ProxyNode = z.infer<typeof nodeSchema>;
export function preferredIPConnection(node: ProxyNode) {
  if (node.protocol !== "vless-ws" || node.access === "direct" || node.preferredIPSourceId)
    return null;
  const sni = node.sni || node.host || node.address;
  return {
    sni, host: node.host || sni, port: node.port, path: node.path || "/",
    tls: node.tls, insecure: node.insecure,
  };
}
export const chainSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(120),
    nodeIds: z.array(z.string()).min(2).max(8),
  })
  .refine(
    (c) => new Set(c.nodeIds).size === c.nodeIds.length,
    "链路不可重复引用同一节点",
  );
export type Chain = z.infer<typeof chainSchema>;
export const tagSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  kind: z.enum(["vps", "manual", "subscription", "aggregate"]),
  tagIds: z.array(z.string()).default([]),
  url: z.string().default(""),
});
export type Tag = z.infer<typeof tagSchema>;
export const serviceSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,50}$/),
    protocol: protocolSchema,
    port: z.number().int().min(0).max(65535),
    backendPort: z.number().int().min(0).max(65535).optional(),
    publicPort: z.number().int().min(0).max(65535),
    edgeScheme: z.enum(["http", "https"]).default("https"),
    edgePort: z.number().int().min(0).max(65535).default(0),
    access: z.enum(["direct", "cdn", "argo"]),
    egress: z.enum(["DIRECT", "WARP"]).default("DIRECT"),
    domain: z.union([z.literal(""), domainSchema]).default(""),
    password: z.string().default(""),
    uuid: z.string().default(""),
    path: z
      .string()
      .regex(/^\/[a-zA-Z0-9/_-]*$/)
      .default("/gungun"),
    realityServer: hostSchema.default("www.microsoft.com"),
    realityPort: portSchema.default(443),
  })
  .superRefine((s, c) => {
    if (s.access !== "direct" && s.protocol !== "vless-ws")
      c.addIssue({
        code: "custom",
        message: "仅 VLESS + WS 支持 CDN 和 Argo",
        path: ["access"],
      });
    if (s.access === "cdn") {
      if (s.edgePort === 0) s.edgePort = s.edgeScheme === "http" ? 80 : 443;
      const allowed = s.edgeScheme === "http"
        ? [80, 8080, 8880, 2052, 2082, 2086, 2095]
        : [443, 2053, 2083, 2087, 2096, 8443];
      if (!allowed.includes(s.edgePort)) c.addIssue({
        code: "custom",
        message: `不支持的 Cloudflare ${s.edgeScheme.toUpperCase()} Edge 端口`,
        path: ["edgePort"],
      });
    }
  });
export type Service = z.infer<typeof serviceSchema>;
export const websiteSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,50}$/),
  domain: domainSchema,
  target: hostSchema,
  targetPort: portSchema,
  upstreamTLS: z.boolean().default(false),
  access: z.enum(["direct", "cdn", "argo"]),
  port: portSchema.default(443),
  publicPort: portSchema.default(443),
  edgePort: portSchema.default(443),
});
export type Website = z.infer<typeof websiteSchema>;
export interface RemoteState {
  websiteBindIP?: string;
  schemaVersion: 1;
  hostId: string;
  hostName?: string;
  kind: "public" | "nat";
  publicAddress: string;
  namespace: string;
  zoneName: string;
  services: Service[];
  websites: Website[];
  camouflage?: { domain: string; port: number };
  tunnelToken?: string;
  disableTunnel?: boolean;
  realityPrivateKey?: string;
  realityPublicKey?: string;
  realityShortId?: string;
  certificate?: { notAfter: string; domain: string; domains?: string[] };
}
export interface TestResult {
  health?: {
    state: "正常" | "波动" | "部分可用" | "响应异常" | "疑似离线" | "未完成" | "检测异常" | "历史";
    attempts: string[];
    target: string;
  };
  contextId?: string;
  speedAt?: string;
  lastSuccess?: string;
  subjectId: string;
  kind: "node" | "chain";
  sourceId: string;
  latencyMs: number | null;
  speedMBps: number | null;
  error: string | null;
  testedAt: string;
  hops?: {
    nodeId: string;
    ok: boolean;
    state?: "success" | "failed" | "blocked";
    latencyMs: number | null;
    error: string | null;
  }[];
}
export interface TaskStep {
  name: string;
  state: "running" | "success" | "failed" | "cancelled" | "fallback";
  message?: string;
  transfer?: {
    transferred: number;
    total: number;
    percent: number;
  };
  at: string;
}
export interface Task {
  /** Distinguishes short synchronous operation records from queued background tasks. */
  kind?: "operation" | "task";
  durationMs?: number;
  /** Stable display name for a target that may be removed before the task finishes. */
  resourceName?: string;
  subscriptionId?: string;
  output?: unknown;
  /** Frequently updated execution telemetry, separate from the final report in output. */
  progressDetail?: unknown;
  summary?: string;
  canRetry?: boolean;
  id: string;
  type: string;
  vpsId: string | null;
  state: "queued" | "running" | "cancelling" | "cancelled" | "success" | "failed" | "interrupted";
  progress: number;
  steps: TaskStep[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
}
function defaultIfBlank<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (value) => typeof value === "string" && !value.trim() ? undefined : value,
    schema,
  );
}

export const localCoreSchema = z.enum(["sing-box", "mihomo"]);
export type LocalCore = z.infer<typeof localCoreSchema>;
const bypassEntry = z.union([
  z.string().regex(/^process:[^,()\r\n/]{1,128}$/),
  z.string().regex(/^(?:tcp|udp):[1-9][0-9]{0,4}$/).refine(v => Number(v.split(":")[1]) <= 65535),z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6(),
  z.string().max(253).regex(/^(?:\*\.)?(?![0-9.]+$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i),
]);
const requestRoute = z.enum(["auto","direct","proxy"]);
const legacyPalettes: Record<string, string> = {
  terracotta: "graphite",
  forest: "emerald",
  ocean: "blue",
  iris: "indigo",
};
const paletteSchema = z.preprocess(
  (value) => (typeof value === "string" && value in legacyPalettes ? legacyPalettes[value] : value),
  z.enum(["graphite", "blue", "indigo", "emerald", "amber"]).default("graphite"),
);
export const settingsSchema = z.object({
  requestRoutes: z.object({
    subscription: requestRoute, cloudflare: requestRoute, github: requestRoute, gate: requestRoute,
  }).default({subscription:"auto",cloudflare:"auto",github:"auto",gate:"auto"}),
  bypass: z.array(bypassEntry).max(500).default([]),
  localCore: localCoreSchema.default("sing-box"),
  localProxyPort: defaultIfBlank(z.number().int().min(1024).max(65535).default(16666)),
  networkServiceId: z.string().default(""),
  palette: defaultIfBlank(paletteSchema),
  theme: defaultIfBlank(z.enum(["system", "light", "dark"]).default("system")),
  concurrency: defaultIfBlank(z.number().int().min(1).max(50).default(10)),
  latencyUrl: defaultIfBlank(z.url().default("https://www.google.com/generate_204")),
  downloadUrl: defaultIfBlank(z.url().default("https://speed.cloudflare.com/__down?bytes=10000000")),
  downloadBytes: defaultIfBlank(z.number().int().min(100000).max(100000000).default(10000000)),
  timeoutMs: defaultIfBlank(z.number().int().min(3000).max(120000).default(20000)),
  cloudflareEmail: z.string().default(""),
  cloudflareKey: z.string().default(""),
  sshKeyPath: defaultIfBlank(z.string().default("~/.ssh/id_ed25519_gungun")),
  acmeEmail: z.string().default(""),
  fqDownloadMode: defaultIfBlank(z.enum(["auto", "release", "sftp"]).default("auto")),
  fqDownloadMinSpeedKBps: defaultIfBlank(z.number().int().min(16).max(10240).default(128)),
  fqDownloadSlowSeconds: defaultIfBlank(z.number().int().min(5).max(60).default(15)),
});
export type Settings = z.infer<typeof settingsSchema>;
export const settingsDefaults = settingsSchema.parse({});
export interface NodeTestProgress {
  taskId: string;
  kind: TestResult["kind"];
  speed: boolean;
  items: {
    subjectId: string;
    sourceId: string;
    state: "queued" | "running" | "completed";
  }[];
}
export type ActiveProxy = { kind: "node" | "chain" | "vpnGate" | "policy"; id: string };
export interface Snapshot {
  geoFiles?: import("./china").GeoFilesStatus;
  activeProxy?: ActiveProxy | null;
  policy?: import("./policy").Policy;
  policyDraft?: import("./policy").Policy;
  entries?: import("./policy").Entry[];
  gatePools?: import("./policy").GateSummary[];
  vps: VPS[];
  nodes: ProxyNode[];
  chains: Chain[];
  tags: Tag[];
  tasks: Task[];
  nodeTests?: NodeTestProgress[];
  results: TestResult[];
  settings: Settings;
}
export function resolveTag(
  tagId: string,
  nodes: ProxyNode[],
  tags: Tag[],
): ProxyNode[] {
  if (tagId === "all") return nodes;
  const selected = new Set<string>();
  function walk(id: string, stack: Set<string>) {
    if (stack.has(id)) throw new Error("聚合组循环引用");
    const tag = tags.find((t) => t.id === id);
    if (!tag) throw new Error("Tag 不存在");
    if (tag.kind === "aggregate") {
      for (const child of tag.tagIds) walk(child, new Set([...stack, id]));
    } else selected.add(id);
  }
  walk(tagId, new Set());
  return nodes.filter((n) => selected.has(n.tagId));
}
export function validateVpsGraph(items: VPS[]) {
  for (const v of items) {
    const seen = new Set([v.id]);
    let parent = v.jumpId;
    while (parent) {
      if (seen.has(parent)) throw new Error("跳板机形成循环");
      seen.add(parent);
      const jump = items.find((x) => x.id === parent);
      if (!jump) throw new Error("跳板机不存在");
      parent = jump.jumpId;
    }
  }
}
export function matchesDNSName(pattern: string, hostname: string) {
  const p = pattern.toLowerCase().replace(/\.$/, "");
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (p === h) return true;
  if (!p.startsWith("*.")) return false;
  const suffix = p.slice(1);
  if (!h.endsWith(suffix)) return false;
  const prefix = h.slice(0, -suffix.length);
  return prefix.length > 0 && !prefix.includes(".");
}


export interface CloudflareIPCandidate {
  address: string;
  sent: number;
  received: number;
  lossRate: number;
  latencyMs: number;
  speedMBps: number;
  colo: string;
  /** Current node IDs with a matching scan result, populated for the renderer. */
  verifiedNodeIds?: string[];
}
export interface PreferredIPPoolEntry extends CloudflareIPCandidate {
  verifiedProfiles: Record<string, string>;
}
export interface SubscriptionExportOptions {
  source: "preferred" | "pool-only" | "original";
  entriesPerNode: number;
}
export interface SubscriptionExportPreview {
  revision: string;
  entries: { name: string; address: string; port: number; speedMBps?: number }[];
  chainNames: string[];
}
export interface CloudflareIPScanParameters {
  latencyThreads: number;
  latencyTimes: number;
  downloadCandidates: number;
  downloadDurationSeconds: number;
  coarseDownload?: {
    candidates: number;
    measured: number;
    secondsPerIP: number;
    durationMs: number;
  };
  testPort: number;
  maxLossRate: number;
  scanAllIPs: boolean;
  downloadUrl: string;
  downloadSource: "custom-https" | "custom-cloudflare-cdn" | "cloudflare-official-speed" | "cfst-default-public-redirect";
  downloadPreflight: CloudflareIPDownloadPreflight | null;
  addressFamily?: CloudflareIPSettings["addressFamily"];
  customSource?: boolean;
  retainCount?: number | null;
}
export interface CloudflareIPScanProgress {
  kind: "cloudflare-ip-scan-progress";
  stage: "sources" | "prepare" | "latency" | "probe" | "coarse" | "download" | "report";
  progress: number;
  message: string;
  officialCIDRCount?: number;
  cfstCIDRCount?: number;
  mergedCIDRCount?: number;
  cfstVersion?: string;
  scanned?: number;
  total?: number;
  available?: number;
  probeCompleted?: number;
  probeTotal?: number;
  probePassedIPs?: number;
  probeProfiles?: number;
  downloadPhase?: "recheck" | "transfer";
  downloadDurationSeconds?: number;
  downloadCompleted?: number;
  downloadTotal?: number;
}
export interface CloudflareIPScan {
  kind: "cloudflare-ip-scan";
  id: string;
  scannedAt: string;
  source: "local";
  sourceLabel: string;
  cfstVersion: string;
  officialCIDRCount: number;
  cfstCIDRCount: number;
  mergedCIDRCount: number;
  scannedCount: number;
  availableCount: number;
  candidateCount: number;
  passedDownloadCount?: number;
  candidates: CloudflareIPCandidate[];
  nodeVerification?: {
    checkedIPs: number;
    eligibleIPs: number;
    /** Connection fingerprints at scan time, keyed by node ID. */
    profiles: Record<string, string>;
    passedByIP: Record<string, string[]>;
  };
  parameters: CloudflareIPScanParameters;
  durationMs: number;
}
export interface CloudflareIPDownloadPreflight {
  httpStatus: number;
  fileSizeBytes: number;
  downloadedBytes: number;
  durationMs: number;
  cfRay: string;
}
export interface CloudflareIPSettings {
  autoScanEnabled: boolean;
  intervalDays: number;
  /** Empty uses Cloudflare official Speed Test endpoint directly. */
  downloadUrl: string;
  addressFamily: "ipv4" | "ipv6" | "both";
  customIPList: string;
  customIPUrl: string;
  retainCount: number | null;
  downloadDurationSeconds: number | null;
}
export const cloudflareIPDefaultDownloadUrl = "https://speed.cloudflare.com/__down?bytes=99999999";
export interface CloudflareIPStatus { settings: CloudflareIPSettings; latest: CloudflareIPScan | null; history: CloudflareIPScan[]; nextScanAt: string | null; lastAttemptAt: string | null; lastError: string | null; supportsLiveScanStages?: boolean; pool?: CloudflareIPCandidate[]; }
