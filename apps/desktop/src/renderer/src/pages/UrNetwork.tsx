import { useState, useEffect } from "react";
import { Check, Plus, RefreshCw, KeyRound, Gauge, House } from "lucide-react";
import type {
  UrRemote,
  UrQuota,
  UrFilter,
  UrPool,
  UrKey,
  UrProgress,
} from "../../../ur-types";
import { useApp } from "../api";
import {
  Badge,
  Button,
  Checkbox,
  Field,
  Input,
  Modal,
  PageHeader,
  Select,
} from "../components/ui";
import { isTaskActive, taskLabels } from "../components/PageTasks";

function formatBytes(bytes: number) {
  if (bytes === 0) return "0 MiB";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KiB";
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(2) + " MiB";
  return (bytes / 1024 ** 3).toFixed(2) + " GiB";
}

function Quota({
  id,
  revision,
  visible,
  active,
}: {
  id: string;
  revision: number;
  visible: boolean;
  active: boolean;
}) {
  const { call } = useApp();
  const [quota, setQuota] = useState<UrQuota>();
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    const update = async () => {
      try {
        const response = await call<UrQuota>("urQuota", id);
        if (!stopped) {
          setQuota(response);
          setError(false);
        }
      } catch {
        if (!stopped) setError(true);
      }
    };
    void update();
    const timer = setInterval(() => void update(), 60000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [call, id, revision, visible, active]);
  if (!quota)
    return (
      <p className="mt-2 text-xs text-muted-foreground">
        {error ? "额度查询失败，请刷新重试" : "正在查询今日额度…"}
      </p>
    );
  const { total, remaining, used, pending } = quota;
  const width = (n: number) =>
    total > 0 ? Math.min(100, (n / total) * 100) + "%" : "0%";
  return (
    <div className="mt-3 text-xs tabular-nums text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span>今日额度 {formatBytes(total)}</span>
        <span>已用约 {formatBytes(used)}</span>
        {pending > 0 && <span>待结算 {formatBytes(pending)}</span>}
        <strong
          className={
            "ml-auto " +
            (remaining <= total * 0.1 ? "text-destructive" : "text-foreground")
          }
        >
          剩余 {formatBytes(remaining)}
        </strong>
      </div>
      <div
        className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-muted"
        role="meter"
        aria-label="今日已用及待结算流量"
        aria-valuemin={0}
        aria-valuemax={total || 1}
        aria-valuenow={Math.min(total, used + pending)}
        aria-valuetext={
          "已用约 " + formatBytes(used) + "，待结算 " + formatBytes(pending)
        }
      >
        <div className="bg-primary" style={{ width: width(used) }} />
        <div className="bg-primary/45" style={{ width: width(pending) }} />
      </div>
      {error && (
        <p className="mt-1 text-destructive">刷新失败，显示上次查询结果</p>
      )}
    </div>
  );
}

function Elapsed({ start }: { start: string }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - Date.parse(start)) / 1000));
  return (
    <span>
      用时 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

function Health({ id, visible }: { id: string; visible: boolean }) {
  const { call } = useApp();
  const [error, setError] = useState<string | null>();
  const [pending, setPending] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    const check = async () => {
      setPending(true);
      const result = await call<string | null>("urHealth", id).catch(
        () => "无法检测该节点",
      );
      if (!stopped) {
        setError(result);
        setPending(false);
      }
    };
    void check();
    const timer = setInterval(() => void check(), 60000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [id, call, visible, revision]);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {error ? (
        <span className="error-text">{error}</span>
      ) : error === null ? (
        <Badge tone="good">连通正常</Badge>
      ) : null}
      <Button size="sm" loading={pending} onClick={() => refresh(revision + 1)}>
        检测
      </Button>
    </div>
  );
}

export default function UrNetwork({ visible }: { visible: boolean }) {
  const { data, call, run } = useApp();
  const [pools, setPools] = useState<UrPool[]>([]);
  const [revision, refresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [poolError, setPoolError] = useState("");
  const [selected, select] = useState("");
  const [filters, edit] = useState<Record<string, UrFilter>>({});
  const [raw, setRaw] = useState("");
  const [dialog, show] = useState<
    "add" | "remove" | "release" | "replace" | null
  >(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    setLoading(true);
    setPoolError("");
    void call<UrPool[]>("urPools")
      .then((rows) => {
        if (!stopped) setPools(rows);
      })
      .catch((e) => {
        if (!stopped) setPoolError(String(e.message));
      })
      .finally(() => {
        if (!stopped) setLoading(false);
      });
    return () => {
      stopped = true;
    };
  }, [visible, revision, call]);
  const keys = data?.urKeys ?? [];
  const [remote, setRemote] = useState<
    Record<string, UrRemote | { error: string }>
  >({});
  // Recheck when an attempt ends or a Key is added, independent of unrelated snapshot updates.
  const targets = JSON.stringify(
    keys
      .filter((k) => !k.needsInput && !data?.nodes.some((n) => n.id === k.id))
      .flatMap((k) => {
        const t = data?.tasks.find((t) => t.id === k.taskId);
        return t && isTaskActive(t) ? [] : [{ id: k.id, task: k.taskId }];
      }),
  );
  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    setRemote({});
    for (const { id } of JSON.parse(targets) as { id: string }[]) {
      void call<UrRemote>("urDiscover", id)
        .catch((e) => ({ error: e.message as string }))
        .then((result) => {
          if (!stopped) setRemote((prev) => ({ ...prev, [id]: result }));
        });
    }
    return () => {
      stopped = true;
    };
  }, [visible, targets, revision, call]);
  if (!data) return null;
  const current = keys.find((k) => k.id === selected) ?? keys[0];
  const task = (k: UrKey) => data.tasks.find((t) => t.id === k.taskId);
  const node = (k: UrKey) => data.nodes.find((n) => n.id === k.id);
  const active = (k: UrKey) => {
    const t = task(k);
    return !!t && isTaskActive(t);
  };
  const draft = (k: UrKey) => filters[k.id] ?? k.filter;
  const filter = current ? draft(current) : null;
  const pool = pools.find((p) => p.code === filter?.country);
  const check = current ? remote[current.id] : undefined;
  const needsCheck =
    current && !node(current) && !active(current) && !current.needsInput;
  const locked =
    (needsCheck && (!check || "error" in check || check.count > 0)) ||
    !current ||
    current.needsInput ||
    active(current) ||
    pending;
  const patch = (values: Partial<UrFilter>) => {
    if (current)
      edit({ ...filters, [current.id]: { ...draft(current), ...values } });
  };
  const close = () => {
    show(null);
    setRaw("");
  };
  const perform = (operation: string, input: unknown) => {
    if (pending) return;
    setPending(true);
    void run(async () => {
      const result = await call<string>(operation, input);
      if (operation === "urAdd") select(result);
      close();
    }).finally(() => setPending(false));
  };
  const start = () =>
    perform("urStart", { id: current.id, filter, replace: current.occupied });
  const action =
    dialog === "release"
      ? "释放节点"
      : dialog === "replace"
        ? "重新筛选"
        : dialog === "remove"
          ? "删除 Key"
          : "添加 Key";
  const saved = keys.filter((k) => node(k));
  return (
    <>
      <PageHeader
        title="ur.io 筛选"
        description="每个 Key 独立筛选，找到合格节点后自动停止。免费版每个 Key 保留 1 个节点。"
        actions={
          <Button variant="default" onClick={() => show("add")}>
            <Plus />
            添加 Key
          </Button>
        }
      />
      <section className="rounded-xl border border-border bg-card p-5">
        <div className="flex items-center justify-between">
          <h2>我的 Key</h2>
          {keys.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              disabled={loading || pending}
              onClick={() => refresh(revision + 1)}
            >
              <RefreshCw />
              刷新节点与额度
            </Button>
          )}
        </div>
        {!keys.length && (
          <p className="muted mt-2">
            添加 ur.io API Key 后，选择国家和筛选方式。
          </p>
        )}
        <div className="mt-3 grid gap-2">
          {keys.map((k, i) => {
            const t = task(k),
              p = t?.progressDetail as UrProgress | undefined;
            const info = remote[k.id];
            const remoteOnly = !active(k) && !node(k) && !k.needsInput;
            const found =
              remoteOnly && info && "count" in info && info.count > 0
                ? info
                : null;
            const f = active(k) || node(k) ? k.filter : draft(k);
            return (
              <div
                key={k.id}
                className={
                  "rounded-lg border p-3 " +
                  (k === current
                    ? "border-primary bg-primary/5"
                    : "border-border")
                }
              >
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    className="flex flex-1 flex-wrap items-center gap-3 text-left"
                    aria-pressed={k === current}
                    onClick={() => select(k.id)}
                  >
                    {k === current ? (
                      <Check size={16} className="text-primary" />
                    ) : (
                      <KeyRound size={16} />
                    )}
                    <strong>Key {i + 1}</strong>
                    <span className="font-mono text-xs text-muted-foreground">
                      urn_••••{k.suffix}
                    </span>
                    <span>
                      {pools.find((r) => r.code === f.country)?.name ??
                        f.country}{" "}
                      · {f.mode === "home" ? "家宽优先" : "速度优先"}
                      {f.minimum > 0 ? " · ≥ " + f.minimum + " Mbps" : ""}
                    </span>
                    <span className="ml-auto">
                      <Badge
                        tone={
                          active(k)
                            ? "blue"
                            : node(k)
                              ? "good"
                              : found
                                ? "blue"
                                : k.occupied
                                  ? "bad"
                                  : "neutral"
                        }
                      >
                        {active(k) && t
                          ? taskLabels[t.state]
                          : node(k)
                            ? "已保留 1/1"
                            : found
                              ? "远端已占用"
                              : k.needsInput
                                ? "待输入"
                                : remoteOnly && !info
                                  ? "查询中…"
                                  : remoteOnly && info && "error" in info
                                    ? "状态未知"
                                    : k.occupied
                                      ? "待释放"
                                      : "空闲 0/1"}
                      </Badge>
                    </span>
                  </button>
                  {active(k) ? (
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={pending || t?.state === "cancelling"}
                      onClick={() => perform("cancelTask", { id: k.taskId })}
                    >
                      停止筛选
                    </Button>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending || (k.needsInput && k.occupied)}
                      onClick={() => {
                        select(k.id);
                        show(k.occupied ? "release" : "remove");
                      }}
                    >
                      {k.occupied ? "释放" : "删除 Key"}
                    </Button>
                  )}
                </div>
                {!k.needsInput && (
                  <Quota
                    id={k.id}
                    visible={visible}
                    revision={revision}
                    active={active(k)}
                  />
                )}
                {found && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-sm">
                    {found.fingerprint ? (
                      <>
                        <span>
                          发现已有 {found.protocol} 节点
                          {found.country ? " · " + found.country : ""}
                          ，可直接导入 ur.io 标签。
                        </span>
                        <Button
                          size="sm"
                          variant="default"
                          disabled={pending}
                          onClick={() => {
                            select(k.id);
                            perform("urImport", {
                              id: k.id,
                              fingerprint: found.fingerprint,
                            });
                          }}
                        >
                          导入已有节点
                        </Button>
                      </>
                    ) : (
                      <span>
                        平台有 {found.count} 个代理，无法确定对应节点，请在
                        ur.io 核对。
                      </span>
                    )}
                  </div>
                )}
                {remoteOnly && info && "error" in info && (
                  <p className="error-text mt-2">远端查询失败 · {info.error}</p>
                )}
                {k.needsInput && (
                  <p className="mt-2 text-sm text-destructive">
                    旧版 Key 需要重新输入。点击「添加 Key」输入原 Key
                    即可保留已有节点和设置。
                  </p>
                )}
                {!found && t?.error && (
                  <p className="error-text mt-2">{t.error}</p>
                )}
                {active(k) && p && (
                  <p className="muted mt-2 tabular-nums" aria-live="polite">
                    {p.status} · {t && <Elapsed start={t.createdAt} />} · 已尝试{" "}
                    {p.attempts} · 条件不符 {p.rejected} · 速度不足 {p.slow} ·
                    连接失败 {p.failed}
                  </p>
                )}
                {(t?.state === "cancelled" || t?.state === "interrupted") && (
                  <p className="muted mt-2">
                    {t.state === "interrupted"
                      ? "应用退出，筛选已中断"
                      : "已停止筛选"}
                    {k.occupied && !node(k) ? "，客户端仍占用，请手动释放" : ""}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </section>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-border bg-card p-5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2>国家 / 地区 · {pools.length}</h2>
            <Button
              size="sm"
              loading={loading}
              onClick={() => refresh(revision + 1)}
            >
              <RefreshCw />
              刷新节点数
            </Button>
          </div>
          {poolError && <p className="error-text">{poolError}</p>}
          <div className="my-3 grid grid-cols-2 gap-2">
            {pools.slice(0, 8).map((p) => (
              <Button
                key={p.code}
                disabled={locked}
                variant={p === pool ? "default" : "ghost"}
                aria-pressed={p === pool}
                className="min-w-0 justify-between"
                onClick={() => patch({ country: p.code })}
              >
                <span className="truncate">{p.name}</span>
                <span className="tabular-nums">{p.count.toLocaleString()}</span>
              </Button>
            ))}
          </div>
          <Select
            aria-label="所有在线国家和地区"
            placeholder="选择在线国家和地区"
            disabled={locked}
            value={filter?.country ?? ""}
            onValueChange={(country) => patch({ country })}
          >
            {pools.map((p) => (
              <option key={p.code} value={p.code}>
                {p.name +
                  " · " +
                  p.code +
                  " · " +
                  p.count.toLocaleString() +
                  " 个在线节点"}
              </option>
            ))}
          </Select>
        </section>
        <section className="rounded-xl border border-border bg-card p-5 min-w-0">
          <div className="flex items-center justify-between">
            <h2>筛选方式</h2>
            {current && (
              <Badge tone="blue">
                Key {keys.indexOf(current) + 1} ·{" "}
                {pool?.name ?? filter?.country}
              </Badge>
            )}
          </div>
          <div className="my-3 grid grid-cols-2 gap-2">
            {(["home", "speed"] as const).map((mode) => (
              <Button
                key={mode}
                disabled={locked}
                variant={filter?.mode === mode ? "default" : "secondary"}
                aria-pressed={filter?.mode === mode}
                onClick={() =>
                  patch({ mode, minimum: mode === "speed" ? 10 : 0 })
                }
              >
                {mode === "home" ? (
                  <>
                    <House />
                    家宽优先
                  </>
                ) : (
                  <>
                    <Gauge />
                    速度优先
                  </>
                )}
              </Button>
            ))}
          </div>
          <p className="muted text-sm">
            {filter?.mode === "speed"
              ? "按预估带宽排序，实测下载达标即保留，允许机房出口。"
              : "排除代理和机房，复查出口 IP，测试 Google、X 和下载速度。"}
          </p>
          {filter?.mode === "home" && filter.country === "US" && (
            <label className="mt-2 flex items-center gap-2 text-sm">
              <Checkbox
                disabled={locked}
                checked={filter.strict}
                onCheckedChange={(strict) => patch({ strict })}
              />
              仅限美国住宅运营商白名单
            </label>
          )}
          <div className="my-3 flex items-center justify-between gap-3 text-sm">
            最低下载速度
            <Select
              className="w-32"
              aria-label="最低下载速度"
              disabled={locked}
              value={filter?.minimum ?? 0}
              onValueChange={(v) => patch({ minimum: Number(v) })}
            >
              {[0, 5, 10, 20, 50, 100].map((v) => (
                <option key={v} value={v}>
                  {v ? v + " Mbps" : "不限"}
                </option>
              ))}
            </Select>
          </div>
          <Button
            className="w-full"
            variant="default"
            disabled={locked || !pool}
            onClick={() => (current.occupied ? show("replace") : start())}
          >
            {needsCheck && locked
              ? check && "count" in check && check.count
                ? "平台已有代理"
                : "等待远端确认"
              : current && active(current)
                ? "持续筛选中"
                : current?.occupied
                  ? "重新筛选"
                  : "开始筛选"}
            {pool && !(needsCheck && locked) ? " · " + pool.name : ""}
          </Button>
          <p className="muted mt-2">
            不限次数，可随时停止。离线只报错，不自动更换。
          </p>
        </section>
      </div>
      <section className="rounded-xl border border-border bg-card p-5 mt-4">
        <div className="flex items-center justify-between">
          <h2>已保留节点</h2>
          <Badge>节点与订阅 / ur.io</Badge>
        </div>
        {!saved.length && (
          <p className="muted mt-2">通过筛选的节点会自动保存在这里。</p>
        )}
        {saved.map((k) => {
          const n = node(k)!;
          const t = task(k);
          return (
            <div
              key={k.id}
              className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3"
            >
              <div>
                <strong>{n.name}</strong>
                <p className="muted">
                  Key {keys.indexOf(k) + 1} · {n.protocol.toUpperCase()} ·{" "}
                  {t?.state === "success"
                    ? (t.progressDetail as UrProgress)?.status
                    : "已保留"}
                </p>
              </div>
              {!active(k) && <Health id={k.id} visible={visible} />}
            </div>
          );
        })}
      </section>
      <Modal
        compact
        open={!!dialog}
        title={action}
        onClose={() => {
          if (!pending) close();
        }}
        footer={
          <>
            <Button disabled={pending} onClick={close}>
              取消
            </Button>
            <Button
              loading={pending}
              variant={dialog === "add" ? "default" : "danger"}
              disabled={dialog === "add" && !raw.trim()}
              onClick={() =>
                dialog === "add"
                  ? perform("urAdd", raw)
                  : dialog === "replace"
                    ? start()
                    : perform(
                        dialog === "release" ? "urRelease" : "urRemove",
                        current.id,
                      )
              }
            >
              {action}
            </Button>
          </>
        }
      >
        {dialog === "add" ? (
          <Field
            label="ur.io API Key"
            hint="Key 以明文保存在本机数据库，列表仅显示末四位。"
          >
            <Input
              type="password"
              autoComplete="off"
              placeholder="urn_…"
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
            />
          </Field>
        ) : (
          <p>
            Key ••••{current?.suffix} ·
            {dialog === "replace"
              ? "找到候选后将释放原节点。即使停止或筛选失败，原节点也无法恢复。"
              : dialog === "release"
                ? "将释放远端客户端并移除对应本地节点。"
                : "将从本机删除此 Key。"}
          </p>
        )}
      </Modal>
    </>
  );
}
