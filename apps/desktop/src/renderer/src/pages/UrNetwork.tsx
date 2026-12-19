import { useState, useEffect } from "react";
import { Check, Plus, RefreshCw, KeyRound, Gauge, House } from "lucide-react";
import type { UrFilter, UrPool, UrKey, UrProgress } from "../../../ur-types";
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
  if (!data) return null;
  const keys = data.urKeys ?? [];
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
  const locked = !current || active(current) || pending;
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
        <h2>我的 Key</h2>
        {!keys.length && (
          <p className="muted mt-2">
            添加 ur.io API Key 后，选择国家和筛选方式。
          </p>
        )}
        <div className="mt-3 grid gap-2">
          {keys.map((k, i) => {
            const t = task(k),
              p = t?.progressDetail as UrProgress | undefined;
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
                              : k.occupied
                                ? "bad"
                                : "neutral"
                        }
                      >
                        {active(k) && t
                          ? taskLabels[t.state]
                          : node(k)
                            ? "已保留 1/1"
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
                      disabled={pending}
                      onClick={() => {
                        select(k.id);
                        show(k.occupied ? "release" : "remove");
                      }}
                    >
                      {k.occupied ? "释放" : "删除 Key"}
                    </Button>
                  )}
                </div>
                {t?.error && <p className="error-text mt-2">{t.error}</p>}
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
            {current && active(current)
              ? "持续筛选中"
              : current?.occupied
                ? "重新筛选"
                : "开始筛选"}
            {pool ? " · " + pool.name : ""}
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
            hint="使用系统钥匙串加密后保存在本机，列表仅显示末四位。"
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
