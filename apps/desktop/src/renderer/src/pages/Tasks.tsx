import { useState } from "react";
import { ChevronDown, RefreshCw, XCircle, Search, Filter } from "lucide-react";
import { useApp } from "../api";
import { Badge, Button, Empty, ErrorView, PageHeader, Progress } from "../components/ui";

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB"];
  let size = value / 1024, index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index++;
  }
  return `${size.toFixed(size >= 10 ? 1 : 2)} ${units[index]}`;
}

const labels = {
  queued: "排队中",
  running: "执行中",
  cancelling: "正在中断",
  cancelled: "已取消",
  success: "成功",
  failed: "失败",
  interrupted: "应用退出时中断",
};

export default function Tasks() {
  const { data, call, run } = useApp();
  const [expandedTasks, setExpandedTasks] = useState<Record<string, boolean>>({});
  const [retryingTaskId, setRetryingTaskId] = useState<string | null>(null);
  const [cancellingTaskId, setCancellingTaskId] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "running" | "success" | "failed" | "cancelled">("all");
  const [query, setQuery] = useState("");
  if (!data) return null;

  return (
    <>
      <PageHeader
        title="任务中心"
        description="所有重要操作的统一记录中心。短操作记录结果，长任务保留进度、步骤和重试能力。"
      />
      <div className="toolbar wrap">
        <div className="search"><Search size={15}/><input aria-label="搜索操作记录" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索操作、VPS 或结果"/></div>
        <Filter size={15}/>
        {([["all","全部"],["running","执行中"],["success","成功"],["failed","失败"],["cancelled","已取消"]] as const).map(([value,label]) => <Button key={value} size="sm" variant={filter === value ? "default" : "ghost"} onClick={() => setFilter(value)}>{label}</Button>)}
      </div>
      {data.tasks.length ? (
        <div className="tasks-list">
          {[...data.tasks].reverse().filter((task) => {
            const matchesFilter = filter === "all" || (filter === "running" ? ["queued","running","cancelling"].includes(task.state) : filter === "cancelled" ? ["cancelled","interrupted"].includes(task.state) : task.state === filter);
            const vpsName = data.vps.find((vps) => vps.id === task.vpsId)?.name || "本机";
            const matchesQuery = !query || [task.type, vpsName, task.summary, task.error, ...task.steps.map((step) => step.name)].some((value) => String(value || "").toLowerCase().includes(query.toLowerCase()));
            return matchesFilter && matchesQuery;
          }).map((task) => {
            const cancellable = ["queued", "running", "cancelling"].includes(task.state);
            const expanded = expandedTasks[task.id] ?? false;
            return (
              <section className="task-card" key={task.id}>
                <div className="task-card-layout">
                  <div className={`task-card-disclosure${expanded ? " expanded" : ""}`}>
                    <div className="task-card-summary">
                      <div className="task-summary-main">
                        <button
                          type="button"
                          className="task-summary-title-toggle"
                          aria-expanded={expanded}
                          onClick={() =>
                            setExpandedTasks((current) => ({
                              ...current,
                              [task.id]: !expanded,
                            }))
                          }
                        >
                          <div className="task-summary-title">
                            <h2>{task.type}</h2>
                            {task.kind === "operation" && <Badge>操作记录</Badge>}
                            <p>
                              {task.resourceName || data.vps.find((vps) => vps.id === task.vpsId)?.name || "本机任务"}
                              {" · "}
                              {new Date(task.createdAt).toLocaleString()}
                              {task.durationMs !== undefined ? ` · ${task.durationMs} ms` : ""}
                            </p>
                            {task.summary && (
                              <p className="task-summary-description">{task.summary}</p>
                            )}
                          </div>
                        </button>
                        <div className="task-summary-meta">
                          <Badge
                            tone={
                              task.state === "success"
                                ? "good"
                                : ["failed", "interrupted"].includes(task.state)
                                  ? "bad"
                                  : "blue"
                            }
                          >
                            {labels[task.state]}
                          </Badge>
                          {task.state === "failed" && task.canRetry && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="task-retry-button"
                              loading={retryingTaskId === task.id}
                              disabled={retryingTaskId !== null}
                              onClick={() => {
                                void run(async () => {
                                  setRetryingTaskId(task.id);
                                  try {
                                    const retryId = await call<string>("retryTask", { id: task.id });
                                    setExpandedTasks((current) => ({ ...current, [retryId]: true }));
                                  } finally {
                                    setRetryingTaskId(null);
                                  }
                                }, "已重新提交任务，原失败记录已保留");
                              }}
                            >
                              <RefreshCw size={14} />
                              重新执行
                            </Button>
                          )}
                          {cancellable && (
                            <div className="task-card-actions">
                              <Button
                                size="sm"
                                variant="ghost"
                                className="task-cancel-button"
                                loading={task.state === "cancelling" || cancellingTaskId === task.id}
                                disabled={task.state === "cancelling" || cancellingTaskId !== null}
                                onClick={() => {
                                  if (cancellingTaskId) return;
                                  void run(async () => {
                                    setCancellingTaskId(task.id);
                                    try { await call("cancelTask", { id: task.id }); }
                                    finally { setCancellingTaskId(null); }
                                  }, task.state === "queued" ? "任务已取消" : "已发送中断请求");
                                }}
                              >
                                <XCircle size={14} />
                                {task.state === "queued"
                                  ? "取消任务"
                                  : task.state === "cancelling"
                                    ? "正在中断…"
                                    : "中断任务"}
                              </Button>
                            </div>
                          )}
                          <button
                            type="button"
                            className="task-expand-label"
                            aria-expanded={expanded}
                            onClick={() =>
                              setExpandedTasks((current) => ({
                                ...current,
                                [task.id]: !expanded,
                              }))
                            }
                          >
                            执行详情
                            <ChevronDown size={15} />
                          </button>
                        </div>
                      </div>
                      {task.kind !== "operation" && !expanded && ["queued", "running", "cancelling"].includes(task.state) && (
                        <Progress
                          value={task.progress}
                          max={100}
                          aria-label="任务进度"
                        />
                      )}
                    </div>
                    {expanded && (
                      <div className="task-card-details">
                        {task.kind !== "operation" && (
                          <>
                            <div className="task-progress-meta"><span>执行进度</span><strong>{task.progress}%</strong></div>
                            <Progress value={task.progress} max={100} aria-label="任务进度" />
                          </>
                        )}
                        <div className="task-steps">
                          {task.steps.map((step, index) => (
                            <div key={index} className={`task-step step-${step.state}`}>
                              <span className="step-dot" />
                              <div>
                                <span>{step.name}</span>
                                {step.transfer && (
                                  <div className="task-transfer">
                                    <div className="task-transfer-meta">
                                      <span>
                                        {formatBytes(step.transfer.transferred)} /{" "}
                                        {formatBytes(step.transfer.total)}
                                      </span>
                                      <strong>{step.transfer.percent}%</strong>
                                    </div>
                                    <Progress
                                      value={step.transfer.percent}
                                      max={100}
                                      aria-label="文件传输进度"
                                    />
                                  </div>
                                )}
                                {step.message && (
                                  <p className={step.state === "fallback" ? "task-step-fallback-message" : "error-text"}>
                                    {step.message}
                                  </p>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                        {Boolean(task.progressDetail) && (() => {
                          const detail = task.progressDetail as { kind?: string; stage?: string; message?: string; scanned?: number; total?: number; available?: number; downloadCompleted?: number; downloadTotal?: number; officialCIDRCount?: number; cfstCIDRCount?: number; mergedCIDRCount?: number; cfstVersion?: string };
                          if (!detail.stage) return null;
                          const stages = [{ id: "sources", label: "获取 Cloudflare 网段" }, { id: "prepare", label: "准备 CloudflareSpeedTest" }, { id: "latency", label: "批量延迟扫描" }, { id: "download", label: "下载速度筛选" }, { id: "report", label: "生成最终报告" }];
                          return <div className="mt-4 grid gap-3 rounded-lg border p-3">
                            <div className="flex items-center justify-between"><strong>实时执行详情</strong><Badge tone="blue">{detail.message || "正在执行"}</Badge></div>
                            <div className="grid grid-cols-3 gap-2">
                              <div className="rounded-md bg-muted/50 p-2"><strong className="text-lg tabular-nums">{detail.scanned ?? 0}{detail.total ? " / " + detail.total : ""}</strong><p className="text-xs text-muted-foreground">延迟扫描</p></div>
                              <div className="rounded-md bg-muted/50 p-2"><strong className="text-lg tabular-nums">{detail.available ?? 0}</strong><p className="text-xs text-muted-foreground">可用 IP</p></div>
                              <div className="rounded-md bg-muted/50 p-2"><strong className="text-lg tabular-nums">{detail.downloadCompleted ?? 0}{detail.downloadTotal ? " / " + detail.downloadTotal : ""}</strong><p className="text-xs text-muted-foreground">下载测速</p></div>
                            </div>
                            <div className="grid gap-2">{stages.map((stage) => <div key={stage.id} className="flex items-center justify-between text-sm"><span>{stage.label}</span><Badge tone={detail.stage === stage.id ? "blue" : stages.findIndex((item) => item.id === detail.stage) > stages.findIndex((item) => item.id === stage.id) ? "good" : "neutral"}>{detail.stage === stage.id ? "当前阶段" : stages.findIndex((item) => item.id === detail.stage) > stages.findIndex((item) => item.id === stage.id) ? "已完成" : "等待中"}</Badge></div>)}</div>
                            <p className="text-xs text-muted-foreground">官方网段 {detail.officialCIDRCount ?? "—"} 条 · CFST 网段 {detail.cfstCIDRCount ?? "—"} 条 · 合并后 {detail.mergedCIDRCount ?? "—"} 条 · CFST {detail.cfstVersion || "准备中"}</p>
                          </div>;
                        })()}
                        {Boolean(task.progressDetail) && (() => {
                          const detail = task.progressDetail as {
                            kind?: string;
                            testMode?: string;
                            targetHost?: string;
                            completed?: number;
                            total?: number;
                            succeeded?: number;
                            partial?: number;
                            failed?: number;
                            results?: { address: string; latencyMs: number | null; tcpMs?: number | null; tlsMs?: number | null; httpStatus?: number | null; speedMBps?: number | null; error: string | null; status?: string }[];
                          };
                          if (detail.kind !== "proxy-ip-optimization-progress") return null;
                          return <div className="mt-4 grid gap-3 rounded-lg border p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2"><strong>实时 Edge 探测</strong><Badge tone="blue">{detail.completed || 0} / {detail.total || 0}</Badge></div>
                            <p className="text-xs text-muted-foreground">{detail.targetHost || "Cloudflare 节点"} · 直接 HTTP 探测，不经过 VLESS / WARP</p>
                            <div className="grid grid-cols-3 gap-2">
                              <div className="rounded-md bg-muted/50 p-2"><strong className="text-lg tabular-nums">{detail.succeeded || 0}</strong><p className="text-xs text-muted-foreground">HTTP 200</p></div>
                              <div className="rounded-md bg-muted/50 p-2"><strong className="text-lg tabular-nums">{detail.partial || 0}</strong><p className="text-xs text-muted-foreground">部分可达</p></div>
                              <div className="rounded-md bg-muted/50 p-2"><strong className="text-lg tabular-nums">{detail.failed || 0}</strong><p className="text-xs text-muted-foreground">连接失败</p></div>
                            </div>
                            <div className="max-h-56 overflow-y-auto rounded-md border">
                              {(detail.results || []).map((item) => <div key={item.address} className="grid grid-cols-[minmax(110px,1fr)_65px_65px_55px] gap-2 border-b px-3 py-2 text-xs last:border-0">
                                <div className="min-w-0"><div className="truncate font-mono">{item.address}</div>{item.error && <div className="truncate text-destructive" title={item.error}>{item.error}</div>}</div>
                                <span className="text-right tabular-nums">{item.tcpMs == null ? "—" : item.tcpMs.toFixed(0) + " ms"}</span>
                                <span className="text-right tabular-nums">{item.latencyMs == null ? "—" : item.latencyMs.toFixed(0) + " ms"}</span>
                                <span className="text-right tabular-nums">{item.httpStatus ?? "—"}</span>
                              </div>)}
                            </div>
                          </div>;
                        })()}
                        {Boolean(task.output) && (() => {
                          const report = task.output as {
                            kind?: string;
                            testMode?: string;
                            nodeName?: string;
                            targetHost?: string;
                            sourceName?: string;
                            resultStatus?: string;
                            succeeded?: number;
                            partial?: number;
                            failed?: number;
                            results?: { address: string; latencyMs: number | null; tcpMs?: number | null; tlsMs?: number | null; httpStatus?: number | null; speedMBps?: number | null; cfstLatencyMs?: number | null; cfstLossRate?: number | null; error: string | null; status?: string }[];
                          };
                          if (report.kind !== "proxy-ip-optimization") return null;
                          return <div className="mt-4 grid gap-3 rounded-lg border p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2"><strong>{report.testMode === "cloudflare-edge-http" ? "最终 Cloudflare Edge 报告" : "历史代理测速报告"} · {report.nodeName}</strong><Badge tone={report.resultStatus === "success" ? "good" : "blue"}>{report.resultStatus === "success" ? "全部可达" : "部分可达"}</Badge></div>
                            <p className="text-xs text-muted-foreground">目标：{report.targetHost || "—"} · 测试来源：{report.sourceName} · 成功：{report.succeeded} · 部分：{report.partial} · 失败：{report.failed}</p>
                            <div className="overflow-hidden rounded-md border">
                              <div className="grid grid-cols-[minmax(105px,1fr)_58px_58px_65px_50px] gap-2 bg-muted/50 px-3 py-2 text-xs text-muted-foreground"><span>IP / CFST</span><span className="text-right">TCP</span><span className="text-right">TLS</span><span className="text-right">响应</span><span className="text-right">HTTP</span></div>
                              {(report.results || []).map((item) => <div key={item.address} className="grid grid-cols-[minmax(105px,1fr)_58px_58px_65px_50px] gap-2 border-t px-3 py-2 text-xs">
                                <div className="min-w-0"><div className="truncate font-mono">{item.address}</div><div className="truncate text-[10px] text-muted-foreground">{item.speedMBps == null ? "CFST —" : "CFST " + item.speedMBps.toFixed(2) + " MB/s"}</div>{item.error && <div className="truncate text-destructive" title={item.error}>{item.error}</div>}</div>
                                <span className="text-right tabular-nums">{item.tcpMs == null ? "—" : item.tcpMs.toFixed(0) + " ms"}</span>
                                <span className="text-right tabular-nums">{item.tlsMs == null ? "—" : item.tlsMs.toFixed(0) + " ms"}</span>
                                <span className="text-right tabular-nums">{item.latencyMs == null ? "—" : item.latencyMs.toFixed(0) + " ms"}</span>
                                <span className="text-right tabular-nums">{item.httpStatus ?? "—"}</span>
                              </div>)}
                            </div>
                            <p className="text-xs text-muted-foreground">响应时间为 HTTP 首字节时间（TTFB）；下载速度来自第一阶段 CFST 扫描。</p>
                          </div>;
                        })()}
                        {Boolean(task.output) && (() => {
                          const report = task.output as { kind?: string; candidates?: { address: string; latencyMs: number; lossRate: number; speedMBps: number; colo: string }[]; scannedCount?: number; availableCount?: number; candidateCount?: number; durationMs?: number; cfstVersion?: string; parameters?: { downloadSource?: string; downloadUrl?: string; downloadPreflight?: { httpStatus: number; fileSizeBytes: number; downloadedBytes: number; durationMs: number; cfRay: string } | null } };
                          if (report.kind !== "cloudflare-ip-scan") return null;
                          return <div className="mt-4 grid gap-3 rounded-lg border p-3">
                            <div className="flex items-center justify-between"><strong>最终检测报告</strong><Badge tone="good">已保存</Badge></div>
                            <div className="grid grid-cols-3 gap-2"><div className="rounded-md bg-muted/50 p-2"><strong className="text-lg">{report.scannedCount}</strong><p className="text-xs text-muted-foreground">扫描 IP</p></div><div className="rounded-md bg-muted/50 p-2"><strong className="text-lg">{report.availableCount}</strong><p className="text-xs text-muted-foreground">可用 IP</p></div><div className="rounded-md bg-muted/50 p-2"><strong className="text-lg">{report.candidateCount}</strong><p className="text-xs text-muted-foreground">候选 IP</p></div></div>
                            <div className="overflow-hidden rounded-md border"><div className="grid grid-cols-[minmax(120px,1fr)_70px_70px_90px] gap-2 bg-muted/50 px-3 py-2 text-xs text-muted-foreground"><span>IP</span><span className="text-right">延迟</span><span className="text-right">丢包</span><span className="text-right">下载</span></div>{(report.candidates || []).map((item) => <div key={item.address} className="grid grid-cols-[minmax(120px,1fr)_70px_70px_90px] gap-2 border-t px-3 py-2 text-xs"><span className="truncate font-mono">{item.address}</span><span className="text-right">{item.latencyMs} ms</span><span className="text-right">{(item.lossRate * 100).toFixed(1)}%</span><span className="text-right">{item.speedMBps.toFixed(2)} MB/s</span></div>)}</div>
                            <p className="text-xs text-muted-foreground">CFST {report.cfstVersion} · 扫描耗时 {Math.round((report.durationMs || 0) / 1000)} 秒</p><p className="text-xs text-muted-foreground break-all">测速源：{report.parameters?.downloadSource === "custom-cloudflare-cdn" ? "自定义 Cloudflare CDN 静态文件" : report.parameters?.downloadSource === "cloudflare-official-speed" ? "Cloudflare 官方 Speed Test 直连接口" : "旧版 CFST 公共重定向"} · {report.parameters?.downloadUrl || "—"}{report.parameters?.downloadPreflight ? " · 文件 " + (report.parameters.downloadPreflight.fileSizeBytes / (1024 * 1024)).toFixed(1) + " MiB · 预检 " + Math.round(report.parameters.downloadPreflight.downloadedBytes / 1024) + " KB · " + report.parameters.downloadPreflight.durationMs + " ms · CF-Ray " + report.parameters.downloadPreflight.cfRay : ""}</p>
                          </div>;
                        })()}
                        {task.error && <ErrorView error={task.error} />}
                      </div>
                    )}
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <Empty title="所有任务，都在这里">
          部署、同步、测速和证书续期会记录执行步骤。应用退出导致的未完成任务会标记为已中断。
        </Empty>
      )}
    </>
  );
}
