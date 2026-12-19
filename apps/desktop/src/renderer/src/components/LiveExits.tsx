import { useEffect, useState } from "react";
import { Activity, ChevronDown, ChevronRight } from "lucide-react";
import {
  gateRouting,
  existingSiteRule,
  routeAvailable,
  type ServiceConnections,
  type Policy,
  type Traffic,
  type LiveRoute,
  type LiveRow,
  type PolicyGroup,
} from "@gungun/domain";
import { useApp } from "../api";
import { Button, Field, Input, Select, Modal } from "./ui";

type Snapshot = ServiceConnections & Traffic & { overrides: LiveRoute[] };
function rowKey(row: LiveRow) {
  return JSON.stringify([row.host, row.ref, row.exit]);
}

// The core returns the fastest rows first. Keep each surviving row in place
// between samples, even when its speed drops to zero.
function updateRows(previous: Snapshot | undefined, next: Snapshot) {
  if (previous?.state !== "running" || next.state !== "running") return next;
  const pending = new Map(next.rows.map((row) => [rowKey(row), row]));
  const rows: LiveRow[] = [];
  for (const row of previous.rows) {
    const key = rowKey(row);
    const current = pending.get(key);
    if (current) {
      rows.push(current);
      pending.delete(key);
    }
  }
  return { ...next, rows: rows.concat([...pending.values()]) };
}

function speed(n: number) {
  if (n >= 1048576) return (n / 1048576).toFixed(2) + " MB/s";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KB/s";
  return n + " B/s";
}

export function LiveExits({
  visible,
  plan,
  busy,
  delay,
  strategies,
  diagnose,
}: {
  visible: boolean;
  plan: Policy;
  busy: boolean;
  delay: (id: string) => number;
  strategies: Record<PolicyGroup["strategy"], string>;
  diagnose: (host: string) => void;
}) {
  const { call, refresh, data } = useApp();
  const [live, setLive] = useState<Snapshot>();
  const [expanded, expand] = useState(false);
  const [paused, pause] = useState(false);
  const [query, search] = useState("");
  const [filter, setFilter] = useState("all");
  const [limit, setLimit] = useState(50);
  const [pick, setPick] = useState<{
    host: string;
    ruleId?: string;
    exit: string;
  }>();
  const [target, choose] = useState("");
  const [nodeSearch, findNode] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, report] = useState("");

  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!visible || pick || paused) return;
    let disposed = false,
      pending = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      clearTimeout(timer);
      if (disposed || document.hidden || pending) return;
      pending = true;
      try {
        const result = await call<Snapshot>("liveTraffic", { expanded });
        if (!disposed) {
          setLive((previous) =>
            expanded ? updateRows(previous, result) : result,
          );
          setFailed(false);
        }
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        pending = false;
        if (!disposed && !document.hidden)
          timer = setTimeout(poll, expanded ? 3000 : 5000);
      }
    }
    document.addEventListener("visibilitychange", poll);
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [visible, expanded, call, pick, paused]);
  if (!data) return null;
  const ready = !failed && live?.state === "running";
  const status = failed
    ? "暂时无法读取连接"
    : !live
      ? "正在读取连接…"
      : live.state === "stopped"
        ? "本机代理未运行"
        : live.state === "unsupported"
          ? "实时出口需使用 Mihomo 代理组模式"
          : "暂时无法读取连接";
  const rows = ready ? live.rows : [];
  const overrides = live?.overrides ?? [];
  const filtered = expanded
    ? rows.filter(
        (r) =>
          r.host.includes(query.trim().toLowerCase()) &&
          (filter === "all" || r.direct === (filter === "direct")),
      )
    : [];
  const rule = pick && existingSiteRule(plan, pick.host);
  const temporary = overrides.find((o) =>
    o.ruleId ? o.ruleId === pick?.ruleId : o.host === pick?.host,
  );
  function edit(row: Pick<LiveRow, "host" | "exit">, current?: LiveRoute) {
    setPick({ ...row, ruleId: existingSiteRule(plan, row.host)?.id });
    choose(current?.target ?? "");
    findNode("");
    report("");
  }
  async function apply(action: "save" | "restore" | "temporary") {
    if (!pick || saving) return;
    setSaving(true);
    report("");
    try {
      const result = await call<{ failed: number }>("switchSite", {
        host: pick.host,
        ruleId: pick.ruleId,
        target,
        action,
      });
      setPick(undefined);
      pause(false);

      report(
        result.failed
          ? "出口已更新，部分旧连接仍需刷新网页。"
          : action === "restore"
            ? "已恢复原分流规则"
            : action === "save"
              ? "已保存分流规则"
              : "已临时切换，退出应用后恢复",
      );
      await refresh();
    } catch (e) {
      report(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }
  const groupOptions = pick
    ? plan.groups.filter((g) => routeAvailable(plan, data, g.id))
    : [];
  const nodeOptions = pick
    ? data.nodes.filter(
        (n) =>
          !n.preferredIPSourceId &&
          n.name.toLowerCase().includes(nodeSearch.trim().toLowerCase()),
      )
    : [];
  const nodeMode = target.startsWith("node:");
  const label = (id: string) =>
    id.startsWith("node:")
      ? data.nodes.find((n) => "node:" + n.id === id)?.name
      : plan.groups.find((g) => g.id === id)?.name;
  const locked = busy || saving || plan.mode !== "rule";
  const Icon = expanded ? ChevronDown : ChevronRight;
  return (
    <div className="mt-3 rounded-lg border bg-card text-xs">
      <button
        type="button"
        aria-expanded={expanded}
        className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 text-left hover:bg-muted/40"
        onClick={() => {
          setLimit(50);
          pause(false);
          expand(!expanded);
        }}
      >
        <span className="inline-flex items-center gap-1 font-medium">
          <Icon size={14} />
          <Activity size={14} />
          实时出口
        </span>
        {ready ? (
          <>
            <span className="tabular-nums text-primary">
              ↓ {speed(live.down)} &nbsp;↑ {speed(live.up)}
            </span>
            <span>{live.count} 条域名连接</span>
            {rows[0] && (
              <span className="max-w-64 truncate" title={rows[0].exit}>
                {rows[0].host} · {rows[0].exit}
              </span>
            )}
            {(
              [
                ["video", "YouTube 视频"],
                ["youtube", "YouTube 网页"],
                ["ai", "国外 AI"],
              ] as const
            ).map(
              ([key, name]) =>
                live[key].length > 0 && (
                  <span
                    key={key}
                    className="max-w-64 truncate text-muted-foreground"
                    title={live[key].join("、")}
                  >
                    {name} · {live[key].join("、")}
                  </span>
                ),
            )}
          </>
        ) : (
          <span>{status}</span>
        )}
        {!!overrides.length && (
          <span className="text-primary">临时切换 {overrides.length}</span>
        )}
      </button>
      {expanded && (
        <div className="space-y-2 border-t p-3">
          {overrides.map((o) => (
            <div key={o.host} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">
                临时 · {o.host} → {label(o.target) ?? "出口不可用"}
              </span>
              <Button
                disabled={locked || !ready}
                onClick={() =>
                  edit({ host: o.host, exit: label(o.target) ?? "" }, o)
                }
              >
                管理
              </Button>
            </div>
          ))}
          {message && !pick && <p role="status">{message}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-56">
              <Input
                placeholder="搜索连接域名"
                value={query}
                onChange={(e) => {
                  search(e.target.value);
                  setLimit(50);
                }}
              />
            </div>
            <div className="w-28">
              <Select value={filter} onValueChange={setFilter}>
                <option value="all">全部出口</option>
                <option value="proxy">仅代理</option>
                <option value="direct">仅直连</option>
              </Select>
            </div>
            <span className="text-muted-foreground">
              {paused ? "已暂停" : "每 3 秒更新"} · 延迟取自最近一次节点测试
              {plan.mode !== "rule" ? " · 规则模式下可切换" : ""}
            </span>
            <div className="ml-auto flex shrink-0 gap-2">
              <Button
                disabled={!ready}
                title="按当前下载速度从高到低排列一次"
                onClick={() =>
                  setLive((current) =>
                    current?.state === "running"
                      ? {
                          ...current,
                          rows: [...current.rows].sort(
                            (a, b) => b.down - a.down || b.up - a.up,
                          ),
                        }
                      : current,
                  )
                }
              >
                按下载速度排序
              </Button>
              <Button
                disabled={!paused && !ready}
                onClick={() => pause(!paused)}
              >
                {paused ? "继续刷新" : "暂停刷新"}
              </Button>
            </div>
          </div>
          <div className="max-h-72 overflow-auto">
            <table className="w-full table-fixed text-left tabular-nums">
              <thead className="sticky top-0 bg-card text-muted-foreground">
                <tr>
                  <th>域名</th>
                  <th>实际出口 / 规则</th>
                  <th className="w-20">节点延迟</th>
                  <th className="w-24">下载</th>
                  <th className="w-24">上传</th>
                  <th className="w-32 text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {filtered.slice(0, limit).map((r) => {
                  const ms = r.ref ? delay(r.ref) : Infinity;
                  const customRule = existingSiteRule(plan, r.host);
                  const matched =
                    customRule?.enabled === false ? undefined : customRule;
                  const active = overrides.find((o) =>
                    o.ruleId ? matched?.id === o.ruleId : o.host === r.host,
                  );
                  const route = active?.target ?? matched?.target ?? r.group;
                  const ruleText = [
                    active ? "临时" : "",
                    route ? label(route) : "",
                    matched?.name || r.rule,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <tr key={rowKey(r)} className="border-t">
                      <td className="truncate pr-2" title={r.host}>
                        {r.host}{" "}
                        <span className="text-muted-foreground">
                          ×{r.count}
                        </span>
                      </td>
                      <td className="py-1 pr-2">
                        <div className="truncate" title={r.exit}>
                          {r.exit}
                        </div>
                        <div
                          className="truncate text-[11px] text-muted-foreground"
                          title={ruleText}
                        >
                          {ruleText}
                        </div>
                      </td>
                      <td>
                        {Number.isFinite(ms) ? Math.round(ms) + " ms" : "—"}
                      </td>
                      <td>{speed(r.down)}</td>
                      <td>{speed(r.up)}</td>
                      <td className="text-right">
                        <Button
                          variant="ghost"
                          disabled={busy || saving}
                          onClick={() => {
                            pause(false);
                            expand(false);
                            diagnose(r.host);
                          }}
                        >
                          诊断
                        </Button>
                        <Button
                          disabled={locked || customRule?.enabled === false}
                          title={
                            customRule?.enabled === false
                              ? "请先启用该网站的自定义规则"
                              : undefined
                          }
                          onClick={() => edit(r, active)}
                        >
                          切换
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!filtered.length && (
              <div className="p-3 text-center text-muted-foreground">
                {ready ? "暂无匹配的域名连接" : status}
              </div>
            )}
            {filtered.length > limit && (
              <Button onClick={() => setLimit(limit + 50)}>再显示 50 项</Button>
            )}
          </div>
        </div>
      )}
      {pick && (
        <Modal
          open
          title="切换网站出口"
          onClose={() => {
            if (!saving) {
              setPick(undefined);
              report("");
            }
          }}
          footer={
            <>
              {temporary && (
                <Button disabled={locked} onClick={() => apply("restore")}>
                  恢复原规则
                </Button>
              )}
              <Button
                disabled={
                  locked || !target || target === "node:" || !!data.policyDraft
                }
                onClick={() => apply("save")}
              >
                保存为规则
              </Button>
              <Button
                variant="default"
                loading={saving}
                disabled={locked || !target || target === "node:"}
                onClick={() => apply("temporary")}
              >
                临时切换
              </Button>
            </>
          }
        >
          <div className="space-y-3 text-xs">
            <p className="break-all">
              {pick.host} · {pick.exit}
            </p>
            <p>
              {rule
                ? "将影响整条" +
                  (rule.type === "suffix" ? "后缀" : "域名") +
                  "规则，含 " +
                  [rule.value, ...(rule.additionalDomains ?? [])].join("、")
                : "只匹配当前域名，不更改其他网站的出口。"}
            </p>
            <Field label="出口方式">
              <Select
                value={nodeMode ? "node" : "group"}
                onValueChange={(v) => choose(v === "node" ? "node:" : "")}
              >
                <option value="group">跟随代理组调度</option>
                <option value="node">固定单个节点</option>
              </Select>
            </Field>
            {nodeMode ? (
              <>
                <Input
                  value={nodeSearch}
                  placeholder="搜索节点"
                  onChange={(e) => {
                    findNode(e.target.value);
                    choose("node:");
                  }}
                />
                <Select value={target} onValueChange={choose}>
                  <option value="node:">请选择节点</option>
                  {nodeOptions.map((n) => (
                    <option key={n.id} value={"node:" + n.id}>
                      {n.name}
                    </option>
                  ))}
                </Select>
              </>
            ) : (
              <Select value={target} onValueChange={choose}>
                <option value="">请选择代理组</option>
                {groupOptions.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name} ·{" "}
                    {strategies[g.gate ? gateRouting(g.gate) : g.strategy]}
                  </option>
                ))}
              </Select>
            )}
            <p className="text-muted-foreground">
              切换会断开匹配的旧连接，播放可能短暂停顿。临时切换在退出应用后失效。
            </p>
            {data.policyDraft && <p>请先处理分流草稿再保存规则。</p>}
            {message && (
              <p role="alert" className="error-text">
                {message}
              </p>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
