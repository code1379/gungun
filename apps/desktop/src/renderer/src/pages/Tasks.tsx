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
