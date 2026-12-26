import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudflareIPScanProgress, Task } from "@gungun/domain";
import { Popover } from "@base-ui/react/popover";
import { Activity, Check, ChevronDown, X } from "lucide-react";
import { useApp } from "../api";
import { Badge, Button, ErrorView, Progress } from "./ui";

export const taskLabels: Record<Task["state"], string> = {
  queued: "排队中", running: "执行中", cancelling: "正在中断",
  cancelled: "已取消", success: "已完成", failed: "失败", interrupted: "已中断",
};

export function isTaskActive(task: Task) {
  return task.state === "queued" || task.state === "running" || task.state === "cancelling";
}

export function usePageTasks(onRetry?: (task: Task, id: string) => void) {
  const { call, data, retryHandlers } = useApp();
  const [ids, setIds] = useState<string[]>([]);
  const submit = useCallback(async (operation: string, input?: unknown) => {
    const id = await call<string>(operation, input);
    setIds((current) => current.includes(id) ? current : [...current, id]);
    return id;
  }, [call]);
  useEffect(() => {
    const failed = data?.tasks.filter((task) => task.canRetry && ids.includes(task.id)) ?? [];
    for (const task of failed) {
      retryHandlers.set(task.id, async () => {
        const id = await submit("retryTask", { id: task.id });
        onRetry?.(task, id);
        return id;
      });
    }
    return () => { for (const task of failed) retryHandlers.delete(task.id); };
  }, [data, ids, onRetry, retryHandlers, submit]);
  return {
    submit,
    tasks: data?.tasks.filter((task) => ids.includes(task.id)) ?? [],
  };
}

function formatBytes(bytes: number) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MiB";
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KiB";
  return bytes + " B";
}

export function TaskSteps({ steps, error }: Pick<Task, "steps"> & { error?: Task["error"] }) {
  if (!steps.length) return null;
  return (
    <div className="task-steps">
      {steps.map((step, index) => (
        <div key={index} className={`task-step step-${step.state}`}>
          <span className="step-dot" />
          <div className="min-w-0">
            <span>{step.name}</span>
            {step.transfer && (
              <div className="task-transfer">
                <div className="task-transfer-meta">
                  <span>{formatBytes(step.transfer.transferred)} / {formatBytes(step.transfer.total)}</span>
                  <strong>{step.transfer.percent}%</strong>
                </div>
                <Progress value={step.transfer.percent} max={100} aria-label="文件传输进度" />
              </div>
            )}
            {step.message && step.message !== error && (
              <p className={step.state === "fallback" ? "task-step-fallback-message" : "error-text"}>{step.message}</p>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

export function taskResult(task: Task) {
  if (task.state !== "success" || !task.output || typeof task.output !== "object") return "";
  const result = task.output as Record<string, unknown>;
  if (task.type === "一键自动优选")
    return `已应用 ${result.applied} 个节点 · ${result.failed} 个未通过 · ${result.skipped} 个跳过`;
  if (typeof result.tested === "number")
    return `${result.tested} 项已测试 · ${result.passed} 通过 · ${result.failed} 失败`;
  if (typeof result.deployed === "number")
    return `已部署 ${result.deployed} 项服务`;
  if (task.type === "更新外部订阅" && typeof result.imported === "number")
    return `已同步 ${result.imported} 个节点` + (result.skipped ? `，已跳过 ${result.skipped}` : "");
  if (typeof result.count === "number")
    return `已同步 ${result.count} 个节点`;
  if (result.kind === "cloudflare-ip-scan" && typeof result.candidateCount === "number")
    return `${result.candidateCount} 个候选 IP 已通过下载测速`;
  return "";
}

function ScanStages({ task, scan }: { task: Task; scan?: CloudflareIPScanProgress }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const stages = [
    { id: "prepare", label: "准备" },
    { id: "latency", label: "延迟初筛" },
    { id: "probe", label: "节点入口验证" },
    { id: "download", label: "下载测速" },
    { id: "report", label: "保存结果" },
  ];
  const stage = scan?.stage === "sources" ? "prepare" : scan?.stage === "coarse" ? "download" : scan?.stage ?? "prepare";
  const current = task.state === "queued" ? -1 : stages.findIndex((item) => item.id === stage);
  const elapsedSeconds = Math.max(0, Math.floor((now - Date.parse(task.createdAt)) / 1000));
  const elapsed = `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, "0")}`;
  const counts = stage === "latency" && scan?.total ? {
    completed: scan.scanned ?? 0, total: scan.total, unit: "已扫描 IP", detail: `${scan.available ?? 0} 个 IP 可连接`,
  } : stage === "probe" && scan?.probeTotal ? {
    completed: scan.probeCompleted ?? 0, total: scan.probeTotal, unit: "已验证组合",
    detail: `${scan.probeProfiles ?? 0} 套配置 · ${scan.probePassedIPs ?? 0} 个 IP 已通过`,
  } : stage === "download" && scan?.downloadTotal ? {
    completed: scan.downloadCompleted ?? 0, total: scan.downloadTotal,
    unit: scan.downloadPhase === "recheck" ? "已复查 IP" : "已测速 IP",
    detail: scan.downloadPhase === "transfer" && scan.downloadDurationSeconds
      ? `单个 IP 最长 ${scan.downloadDurationSeconds} 秒` : "",
  } : null;
  return (
    <div className="grid gap-3">
      <ol aria-label="扫描阶段" className="flex flex-wrap gap-1.5">
        {stages.map(({ id, label }, index) => {
          const selected = index === current;
          const skipped = id === "probe" && scan?.probeTotal === 0;
          const complete = index < current && !skipped;
          return (
            <li key={id} aria-current={selected ? "step" : undefined}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs ${selected ? "bg-primary text-primary-foreground font-semibold" : complete ? "bg-muted text-foreground" : "text-muted-foreground"}`}>
              {complete && <Check size={13} aria-hidden="true" />}
              {label}{skipped && "（跳过）"}
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span role="status" className="font-medium">
          {task.state === "queued" ? "等待执行" : task.state === "cancelling" ? "正在中断扫描" : stage === "latency" && counts
            ? "正在检查候选 IP 的延迟和连通性"
            : stage === "probe" && counts ? "正在验证候选 IP 与节点配置的组合" : scan?.message || "正在准备扫描"}
        </span>
        <span className="tabular-nums text-muted-foreground">已用时 {elapsed}</span>
      </div>
      {counts && (
        <div className="grid gap-1.5">
          <Progress value={counts.completed} max={counts.total} aria-label={counts.unit} />
          <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
            <span className="tabular-nums">{counts.unit} <strong className="font-medium text-foreground">{counts.completed} / {counts.total}</strong></span>
            {counts.detail && <span>{counts.detail}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

export function TaskMenu({ history }: { history: () => void }) {
  const { call, run, data, taskPanel, setTaskPanel, retryHandlers } = useApp();
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const tasks = (data?.tasks ?? []).filter((task) => task.kind !== "operation").reverse();
  const active = tasks.filter(isTaskActive);
  const recent = tasks.filter((task) => !isTaskActive(task)).slice(0, 5);
  const selected = tasks.find((task) => task.id === taskPanel);
  const visible = [...new Set([...(selected ? [selected] : []), ...active, ...recent])];
  const failed = recent[0]?.state === "failed";
  const retry = async (task: Task) => {
    const handler = retryHandlers.get(task.id);
    const next = handler ? await handler() : task.subscriptionId
      ? await call<string>("updateSubscription", task.subscriptionId)
      : await call<string>("retryTask", { id: task.id });
    setTaskPanel(next);
  };
  const act = (task: Task, action: () => Promise<unknown>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(task.id);
    void run(async () => {
      try { await action(); }
      finally {
        pendingRef.current = false;
        setPending(null);
      }
    });
  };
  return (
    <Popover.Root open={taskPanel !== null} onOpenChange={(open) => setTaskPanel(open ? "" : null)}>
      <Popover.Trigger render={<Button size="sm" variant="ghost" className="topbar-status" />} aria-label="任务记录">
        <Activity size={16} />
        <span aria-live="polite" className={!active.length && failed ? "error-text" : undefined}>
          {active.length ? `${active.length} 个任务进行中` : failed ? "最近任务失败" : "任务记录"}
        </span>
        <ChevronDown size={14} />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner align="end" sideOffset={8} className="z-40">
          <Popover.Popup className="flex w-[min(440px,90vw)] max-h-[min(560px,75vh)] flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-md">
            <div className="flex items-center gap-2 border-b px-4 py-2">
              <Popover.Title className="grow text-sm font-semibold">最近任务</Popover.Title>
              <Button size="sm" variant="ghost" onClick={() => { setTaskPanel(null); history(); }}>全部历史</Button>
              <Popover.Close render={<Button size="icon-sm" variant="ghost" />} aria-label="关闭任务记录"><X size={16} /></Popover.Close>
            </div>
            <section aria-label="最近任务" className="divide-y overflow-y-auto">
              {!visible.length && <p className="p-4 text-center text-muted-foreground">暂无任务</p>}
              {visible.map((task) => {
                const active = isTaskActive(task);
                const canRetry = task.subscriptionId
                  ? data?.tags.some(t => t.id === task.subscriptionId && t.kind === "subscription") &&
                    tasks.find(t => t.subscriptionId === task.subscriptionId)?.id === task.id
                  : task.canRetry;
                const details = task.progressDetail as CloudflareIPScanProgress | undefined;
                const scan = details?.kind === "cloudflare-ip-scan-progress" ? details : undefined;
                const scanning = active && (scan || task.type.includes("扫描 Cloudflare IP"));
                const currentStep = task.steps.at(-1);
                const message = active ? scan?.message || currentStep?.name : taskResult(task);
                const host = task.resourceName || data?.vps.find((vps) => vps.id === task.vpsId)?.name;
                return (
                  <article key={task.id} className="grid min-w-0 gap-2 px-4 py-3 [overflow-wrap:anywhere]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="text-sm">{task.type}</strong>
                        {host && <span className="text-xs text-muted-foreground">{host}</span>}
                        <Badge tone={task.state === "success" ? "good" : task.error ? "bad" : active ? "blue" : "neutral"}>{taskLabels[task.state]}</Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {active ? (
                          <Button size="sm" variant="ghost" disabled={!!pending || task.state === "cancelling"} loading={pending === task.id} onClick={() => act(task, () => call("cancelTask", { id: task.id }))}>
                            {task.state === "queued" ? "取消任务" : "中断任务"}
                          </Button>
                        ) : (
                          <>
                            {task.state === "failed" && canRetry && (
                              <Button size="sm" variant="ghost" disabled={!!pending} loading={pending === task.id} onClick={() => act(task, () => retry(task))}>
                                重新执行
                              </Button>
                            )}
                            <time className="text-xs tabular-nums text-muted-foreground" title={new Date(task.updatedAt).toLocaleString()}>
                              {new Date(task.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                            </time>
                          </>
                        )}
                      </div>
                    </div>
                    {scanning && <ScanStages task={task} scan={scan} />}
                    {active && !scanning && <Progress value={task.progress} max={100} aria-label={task.type + "进度"} />}
                    {!scanning && (active || message) && (
                      <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground" aria-live="polite">
                        <span>{message || (task.state === "queued" ? "等待执行" : "准备执行")}</span>
                        {active && <span className="tabular-nums">{task.progress}%</span>}
                      </div>
                    )}
                    {task.error && <ErrorView error={task.error} />}
                    {task.steps.length > 0 && (
                      <details open={currentStep?.transfer && active ? true : undefined}>
                        <summary className="cursor-pointer text-xs text-muted-foreground">执行步骤（{task.steps.length}）</summary>
                        <TaskSteps steps={task.steps} error={task.error} />
                      </details>
                    )}
                  </article>
                );
              })}
            </section>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
