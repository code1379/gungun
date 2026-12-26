import { LiveExits } from "../components/LiveExits";
import { SiteDiagnosis } from "../components/SiteDiagnosis";
import { useState, useEffect, useEffectEvent } from "react";
import {
  Activity,
  Zap,
  ArrowDownUp,
  Layers,
  LoaderCircle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Pencil,
  Plus,
  Search,
  Star,
  Trash2,
} from "lucide-react";
import {
  defaultPolicy, services, serviceKeys,
  syncDefaultSelection,
  gateRankKey,
  gateRouting,
  acceptsGate,
  type GateFilter,
  type GateSummary,
  type GateSelections,
  gateSampleBytes,
  gateGroupLimit,
  gateDownloadTimeout,
  vpnGateHealthCheck,
  isProbeTimeout,
  type GateProbe,
  policyMembers,
  policyMatch,
  policySchema,
  validatePolicy,
  type Member,
  type Policy,
  type PolicyGroup,
  type PolicyRule,
  type Snapshot,
} from "@gungun/domain";
import { useApp } from "../api";
import {
  Badge,
  Button,
  Checkbox,
  Empty,
  Field,
  Input,
  Textarea,
  Modal,
  Select,
  protocolLabels,
} from "../components/ui";
import { randomUUID } from "../utils";

const regions = new Intl.DisplayNames(["zh-CN"], { type: "region" });
const countryName = (code: string) =>
  code ? (regions.of(code) ?? code) + " · " + code : "请选择国家";

const strategies = {
  select: "手动选择",
  "url-test": "自动优选",
  fallback: "故障转移",
  "load-balance": "负载均衡",
};
const gateChoices = [
  { routing: "url-test", label: "自动选择", Icon: Zap },
  { routing: "fallback", label: "故障转移", Icon: ArrowDownUp },
] as const;
const modes = { rule: "规则", global: "全局", direct: "直连" };
function catalog(data: Snapshot, plan: Policy) {
  const entries = new Set(data.entries?.map((e) => e.nodeId));
  const names = new Map(data.nodes.map((n) => [n.id, n.name]));
  const items: Member[] = [
    ...data.nodes
      .filter((n) => !n.preferredIPSourceId)
      .map((n) => ({
        id: "node:" + n.id,
        name: n.name,
        detail:
          (protocolLabels[n.protocol] || n.protocol) +
          (entries.has(n.id) ? " · 优选入口" : ""),
      })),
    ...data.chains.map((c) => ({
      id: "chain:" + c.id,
      name: c.name,
      detail: c.nodeIds.map((id) => names.get(id) || "已移除").join(" → "),
    })),
    ...plan.groups.map((g) => ({
      id: "group:" + g.id,
      name: g.name,
      detail: g.gate?.pinned
        ? "固定 · " + g.gate.pinned
        : strategies[g.strategy],
    })),
    { id: "DIRECT", name: "直连", detail: "不经过代理" },
  ];
  return new Map(items.map((item) => [item.id, item]));
}
function members(g: PolicyGroup, data: Snapshot) {
  try {
    return policyMembers(g, data);
  } catch {
    return [];
  }
}
function move<T>(items: T[], index: number, delta: number) {
  const next = items.slice();
  next.splice(index + delta, 0, ...next.splice(index, 1));
  return next;
}
function gateLabel(pool: GateSummary | undefined, address: string) {
  const name = pool?.names?.[address] || address;
  const match = /^([A-Z]{2})-(\d+)-/.exec(name);
  return match ? "VPN Gate " + match[1] + " " + match[2] : name;
}

function GateDelay({
  groupId,
  address,
  label,
  blocked,
  latencyMs,
  failed,
}: {
  groupId: string;
  address: string;
  label: string;
  blocked: boolean;
  latencyMs?: number;
  failed?: string;
}) {
  const { call } = useApp();
  const [sample, setSample] = useState<{
    latencyMs?: number;
    failed?: string;
  }>();
  const [loading, setLoading] = useState(false);
  const delay = sample ? sample.latencyMs : latencyMs;
  return (
    <ProbeButton
      name={label}
      loading={loading}
      blocked={blocked}
      value={delay != null ? Math.round(delay) + " ms" : undefined}
      failed={sample ? sample.failed : failed}
      onClick={async () => {
        setLoading(true);
        try {
          const latencyMs = await call<number>("probeGateExit", {
            groupId,
            address,
          });
          setSample({ latencyMs });
        } catch (error) {
          setSample({
            failed: isProbeTimeout(String(error)) ? "超时" : "失败",
          });
        } finally {
          setLoading(false);
        }
      }}
    />
  );
}
function ProbeProgress({
  probe,
  total,
  stop,
}: {
  probe: GateProbe;
  total: number;
  stop: () => void;
}) {
  const items = Object.values(probe.items);
  const passed = items.filter((i) => i.state === "done").length;
  const failed = items.filter((i) => i.state === "failed").length;
  const cancelled = items.some((i) => i.state === "cancelled");
  return (
    <span role="status" className="inline-flex items-center gap-2 text-xs">
      {cancelled ? "已停止 · " : ""}
      已测 {passed + failed}/{total} · 成功 {passed} · 失败 {failed}
      {probe.running && (
        <Button size="sm" variant="ghost" onClick={stop}>
          停止测速
        </Button>
      )}
    </span>
  );
}
function latencyTone(value?: string, failed?: string): "low" | "medium" | "high" | "failed" | undefined {
  if (failed) return "failed";
  if (!value) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*ms$/i.exec(value.trim());
  if (!match) return undefined;
  const ms = Number(match[1]);
  return ms < 250 ? "low" : ms < 800 ? "medium" : "high";
}

function ProbeButton({
  name,
  loading,
  onClick,
  value,
  failed,
  waiting,
  blocked,
  download = false,
}: {
  name: string;
  loading: boolean;
  onClick: () => void;
  value?: string;
  failed?: string;
  waiting?: string;
  blocked?: boolean;
  download?: boolean;
}) {
  const action = download ? "测试整链下载速度" : "测试延迟";
  const tone = !loading && !waiting ? latencyTone(value, failed) : undefined;
  return (
    <button
      type="button"
      className="policy-probe"
      data-tone={tone}
      aria-label={action + " · " + name}
      title={loading ? "测速中" : action + " · " + name}
      disabled={loading || !!waiting || blocked}
      aria-busy={loading || !!waiting}
      onClick={onClick}
    >
      {waiting ? (
        <span className="text-muted-foreground">{waiting}</span>
      ) : loading ? (
        <LoaderCircle className="animate-spin" size={14} aria-hidden="true" />
      ) : (
        <span
          className={
            tone === "failed" || tone === "high"
              ? "latency-high"
              : tone === "medium"
                ? "latency-medium"
                : tone === "low" || value
                  ? "latency-low"
                  : "text-muted-foreground"
          }
        >
          {failed ?? value ?? "测速"}
        </span>
      )}
    </button>
  );
}

export default function Proxies({
  navigate,
  visible = true,
  activeTab,
  onTabChange,
}: {
  visible?: boolean;
  navigate: (page: string) => void;
  activeTab?: "groups" | "rules";
  onTabChange?: (tab: "groups" | "rules") => void;
}) {
  const { data, run, call, refresh } = useApp();
  const draft = data?.policyDraft;
  const [diagnosis,setDiagnosis]=useState<{host:string}>();
  const [localTab, setLocalTab] = useState<"groups" | "rules">("groups");
  const tab = activeTab ?? localTab;
  const setTab = (next: "groups" | "rules") => {
    if (onTabChange) onTabChange(next);
    else setLocalTab(next);
  };
  const [open, setOpen] = useState<string[]>(["default"]);
  const [live, setLive] = useState<GateSelections>({});
  const watch =
    visible && tab === "groups" &&
    data?.activeProxy?.kind === "policy" &&
    data.policy?.groups.some((g) => g.gate);
  useEffect(() => {
    if (!watch) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const result = await call<GateSelections>("gateSelections").catch(
        () => ({}),
      );
      if (stopped) return;
      setLive((previous) =>
        JSON.stringify(previous) === JSON.stringify(result) ? previous : result,
      );
      timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [watch, call]);
  const [showCandidates, setShowCandidates] = useState<string[]>([]);
  const [availability, setAvailability] = useState("all");
  const [byLatency, setByLatency] = useState(false);
  const [bySource, setBySource] = useState(false);
  const [favorite, setFavorite] = useState(false);
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<PolicyGroup>();
  const [newOutlet, setNewOutlet] = useState<(typeof serviceKeys)[number]>();
  const [dirty, setDirty] = useState(false);
  const [closing, setClosing] = useState(false);
  const existing =
    !!editing &&
    !!(data?.policy ?? defaultPolicy()).groups.some((g) => g.id === editing.id);
  const edit = (value?: PolicyGroup) => {
    setEditing(value);
    setDirty(!!value && existing);
    setError("");
  };
  const [filter, setFilter] = useState("");
  const [rule, setRule] = useState<PolicyRule & { preset?: (typeof serviceKeys)[number] }>();
  const [host, setHost] = useState("");
  const [geoPreview, setGeoPreview] = useState<{ key: string; match?: boolean }>();
  const previewHost = host.trim().toLowerCase().replace(/\.$/, "");
  const previewKey = data?.geoFiles?.updatedAt && previewHost
    ? data.geoFiles.digest + ":" + previewHost : "";
  useEffect(() => {
    if (!previewKey) return;
    let current = true;
    void call<boolean>("matchGeoFiles", previewHost).then(match => {
      if (current) setGeoPreview({ key: previewKey, match });
    }).catch(() => {
      if (current) setGeoPreview({ key: previewKey });
    });
    return () => { current = false; };
  }, [call, previewKey, previewHost]);
  const [pending, setPending] = useState<string[]>([]);
  const [gateAction, setGateAction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const flushEditor = useEffectEvent(async () => {
    if (!editing || !existing || busy) return;
    if (!dirty) {
      if (closing) edit(undefined);
      setClosing(false);
      return;
    }
    setDirty(false);
    if (!(await commitEditor())) {
      setClosing(false);
    }
  });
  useEffect(() => {
    if (!existing || busy || gateAction || (!dirty && !closing)) return;
    const timer = setTimeout(() => void flushEditor(), closing ? 0 : 450);
    return () => clearTimeout(timer);
  }, [editing, existing, dirty, closing, busy, gateAction]);
  if (!data) return null;
  // Also reflect selections saved by versions that only updated activeProxy.
  const plan = syncDefaultSelection(data.policy ?? defaultPolicy(), data.activeProxy, data);
  const presets = plan.presets;
  const enabledCount = presets ? serviceKeys.filter(key => presets[key].enabled).length : 0;
  const single = data.activeProxy?.kind === "node" || data.activeProxy?.kind === "chain"
    ? data.activeProxy.kind + ":" + data.activeProxy.id : "";
  const active = data.activeProxy?.kind === "policy";
  const items = catalog(data, plan);
  const label = (id: string) =>
    items.get(id)?.name ?? (id ? "成员失效" : "尚未选择");
  const targetName = (id: string) =>
    id === "REJECT" ? "拒绝" : id === "DIRECT" ? "直连" : label(id.startsWith("node:") ? id : "group:" + id);
  const matched = policyMatch(plan, host, previewKey ? geoPreview?.match : undefined);
  const matchedGroup = plan.groups.find(g => g.id === matched);
  const matchedEmpty = matchedGroup?.region && !members(matchedGroup, data).length;
  const results = new Map(
    data.results
      .filter((r) => r.sourceId === "local")
      .map((r) => [r.kind + ":" + r.subjectId, r]),
  );
  const testing = new Set(pending);
  for (const task of data.nodeTests ?? []) {
    for (const item of task.items) {
      if (item.sourceId === "local" && item.state !== "completed")
        testing.add(task.kind + ":" + item.subjectId);
    }
  }
  const submit = (keys: string[], fn: () => Promise<unknown>) => {
    if (!keys.length || keys.some((k) => testing.has(k))) return;
    setPending((previous) => [...previous, ...keys]);
    void run(fn).finally(() =>
      setPending((previous) => previous.filter((key) => !keys.includes(key))),
    );
  };
  const query = search.trim().toLowerCase();
  const sources = new Map(data.nodes.map(n => ["node:" + n.id, n.tagId]));
  const sourceNames = new Map(data.tags.map(t => [t.id, t.name]));
  const delay = (id: string) => {
    const r = results.get(id);
    return r && r.health?.state !== "历史" && (!r.error || r.health) && r.latencyMs != null ? r.latencyMs : Infinity;
  };
  const groups = plan.groups
    .filter((g) => !favorite || g.favorite)
    .map((g) => {
      const ids = members(g, data);
      const matches = !query || g.name.toLowerCase().includes(query);
      const shown = ids.filter(id => {
        if (!matches && !label(id).toLowerCase().includes(query)) return false;
        if (availability === "passed") return Number.isFinite(delay(id));
        if (availability === "failed") {
          const r = results.get(id);
          return r?.health ? r.health.state !== "历史" && r.latencyMs == null : !!r?.error;
        }
        return true;
      });
      if (byLatency) shown.sort((a, b) => delay(a) - delay(b));
      const sections = new Map<string, string[]>();
      for (const id of shown) {
        const key = bySource ? sources.get(id) ?? "" : "";
        if (!sections.has(key)) sections.set(key, []);
        sections.get(key)!.push(id);
      }
      return { g, ids, shown, matches, sections };
    })
    .filter((x) => x.matches || x.shown.length);
  const patch = (g: PolicyGroup) => ({
    ...plan,
    groups: plan.groups.map((old) => (old.id === g.id ? g : old)),
  });
  const save = async (value: Policy, activate = false) => {
    if (busy) return false;
    const parsed = policySchema.safeParse(value);
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return false;
    }
    try {
      validatePolicy(parsed.data);
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
    setBusy(true);
    setError("");
    try {
      await call(activate ? "applyPolicy" : "savePolicy", parsed.data);
      await refresh();
      return true;
    } catch (e) {
      setError((e as Error).message);
      await refresh().catch(() => {});
      return false;
    } finally {
      setBusy(false);
    }
  };
  const rootGroup = plan.groups.find((g) => g.id === "default");
  const selectExit = (group: PolicyGroup) => {
    const next = patch(group);
    if (group.region) return save(next, true);
    if (plan.mode === "global")
      return save({ ...next, global: group.id }, true);
    if (group.gate) {
      if (!rootGroup || rootGroup.strategy !== "select") {
        setError(
          "默认代理正在自动调度，请先改为手动选择，或在全局模式选择此组。",
        );
        return;
      }
      const ref = "group:" + group.id;
      next.groups = next.groups.map((g) =>
        g.id !== rootGroup.id
          ? g
          : {
              ...g,
              selected: ref,
              members: [...new Set([...g.members, ref])],
              excluded: g.excluded.filter((x) => x !== ref),
            },
      );
    }
    return save({ ...next, mode: "rule" }, true);
  };
  const gate = editing?.gate;
  const poolFor = (id?: string) =>
    data.gatePools?.find((p) => p.frontId === id) ??
    data.gatePools?.find((p) => !p.frontId);
  const pool = poolFor(gate?.frontId);
  const probeKey = (g: NonNullable<PolicyGroup["gate"]>) =>
    gateRankKey(g.country, g.filter, g.metric === "download");
  const eligible = (
    catalog: GateSummary | undefined,
    country: string,
    filter?: GateFilter,
  ) =>
    (catalog?.countries[country] ?? []).filter((a) =>
      acceptsGate(filter, catalog?.classes?.[a]),
    );
  const editorAddresses = gate ? eligible(pool, gate.country, gate.filter) : [];
  const gateScores = gate ? pool?.results[probeKey(gate)] : undefined;
  const editorProbe = gate ? pool?.probes?.[probeKey(gate)] : undefined;
  const stopProbe = (frontId: string) =>
    void run(() => call("cancelGateProbe", frontId));
  const timeout = Math.min(data.settings.timeoutMs, vpnGateHealthCheck.timeout);
  const requestGate = async (action: "refresh" | "measure") => {
    if (!gate || gateAction) return;
    setGateAction(action);
    setError("");
    try {
      if (action === "refresh")
        await call("refreshGatePool", gate.frontId || undefined);
      else
        await call("measureGatePool", {
          frontId: gate.frontId,
          country: gate.country,
          speed: gate.metric === "download",
          filter: gate.filter,
        });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setGateAction("");
    }
  };
  const openEditor = (g: PolicyGroup, outlet?: (typeof serviceKeys)[number]) => {
    setNewOutlet(outlet);
    setFilter("");
    setError("");
    setClosing(false);
    setDirty(false);
    setEditing(g);
  };
  const editorItems = editing ? members(editing, data) : [];
  async function commitEditor() {
    if (!editing || !data) return false;
    if (
      !editing.name.trim() ||
      (gate && (!gate.frontId || !editorAddresses.length))
    ) {
      setError(
        !editing.name.trim()
          ? "请填写代理组名称"
          : "请选择前置节点和有候选的出口国家",
      );
      return false;
    }
    if (newOutlet && !editorItems.length) {
      setError("请至少添加一个出口");
      return false;
    }
    const next = {
      ...editing,
      name: editing.name.trim(),
      selected: editorItems.includes(editing.selected)
        ? editing.selected
        : (editorItems[0] ?? ""),
    };
    const route = existing
      ? patch(next)
      : {
          ...plan,
          groups: [
            ...plan.groups.map((g) =>
              gate && g.id === "default" && g.strategy === "select"
                ? { ...g, members: [...g.members, "group:" + next.id] }
                : g,
            ),
            next,
          ],
        };
    if (newOutlet && presets && !existing) {
      route.presets = { ...presets, [newOutlet]: { ...presets[newOutlet], target: next.id } };
    }
    const needsProbe =
      gate &&
      !gate.pinned &&
      !gateScores?.scores.length &&
      !editorProbe?.running &&
      data.settings.localCore === "mihomo";
    if (!(await save(route))) return false;
    if (!existing) {
      setOpen((previous) => [...previous, next.id]);
      edit(undefined);
    }
    if (needsProbe)
      void run(() =>
        call("measureGatePool", {
          frontId: gate.frontId,
          country: gate.country,
          speed: gate.metric === "download",
          filter: gate.filter,
        }),
      );
    return true;
  }
  const sourceIds = editing
    ? new Set(members({ ...editing, members: [], excluded: [] }, data))
    : new Set<string>();
  const targets = plan.groups.map((g) => (
    <option key={g.id} value={g.id}>
      {g.name}
    </option>
  ));
  const test = (ids: string[]) =>
    submit(ids, async () => {
      for (const kind of ["node", "chain"]) {
        const subjectIds = ids
          .filter((id) => id.startsWith(kind + ":"))
          .map((id) => id.slice(kind.length + 1));
        if (subjectIds.length)
          await call("test", {
            tagId: kind === "node" ? "all" : "chains",
            subjectIds,
            sourceIds: ["local"],
            speed: false,
          });
      }
    });
  return (
    <div className="policy-page">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <h1 className="text-xl font-semibold leading-7 tracking-tight text-foreground">
            {tab === "rules" ? "分流规则" : "代理组"}
          </h1>
          <Badge tone={active ? "good" : "blue"}>
            {busy ? "保存中…" : active ? "已选用" : single ? "单独选用" : "未启用"}
          </Badge>
          {plan.mode === "global" && tab === "groups" ? (
            <Select
              aria-label="全局出口"
              disabled={busy}
              value={plan.global}
              onValueChange={(global) => save({ ...plan, global }, true)}
            >
              {targets}
            </Select>
          ) : null}
          <span className="text-xs text-muted-foreground">
            {single
              ? `当前单独选用「${label(single)}」，点击成员或模式可启用代理组分流。`
              : plan.mode === "direct"
                ? "直连模式跳过所有网站规则。点击节点返回规则模式。"
                : !active
                  ? "点击节点或模式即可切换到代理组。"
                  : "修改自动保存并生效。点击手选组成员即可切换。"}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-muted p-0.5">
            {(["rule", "global", "direct"] as const).map((mode) => (
              <Button
                size="sm"
                key={mode}
                disabled={busy}
                aria-pressed={active && plan.mode === mode}
                variant={active && mode === plan.mode ? "default" : "ghost"}
                onClick={() => save({ ...plan, mode }, true)}
              >
                {modes[mode]}
              </Button>
            ))}
          </div>
          {draft && (
            <Button
              disabled={busy}
              variant="outline"
              size="sm"
              onClick={() => save(draft, true)}
            >
              恢复旧版草稿
            </Button>
          )}
        </div>
      </div>
      {active && <LiveExits visible={visible} plan={plan} busy={busy} delay={delay} strategies={strategies} diagnose={host=>{setDiagnosis({host});setTab("rules");}} />}
      <div className="my-3 flex flex-wrap items-center gap-2">
        {!onTabChange && (
          <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-muted p-0.5">
            <Button
              size="sm"
              variant={tab === "groups" ? "secondary" : "ghost"}
              aria-pressed={tab === "groups"}
              onClick={() => setTab("groups")}
            >
              代理选择
            </Button>
            <Button
              size="sm"
              variant={tab === "rules" ? "secondary" : "ghost"}
              aria-pressed={tab === "rules"}
              onClick={() => setTab("rules")}
            >
              分流规则 · {plan.rules.filter(r => r.enabled !== false).length + enabledCount}
            </Button>
          </div>
        )}
        {tab === "groups" && (
          <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-muted p-0.5">
            {Object.entries({ all: "全部", passed: "可用", failed: "失败" }).map(([key, text]) => (
              <Button
                key={key}
                size="sm"
                aria-pressed={availability === key}
                variant={availability === key ? "secondary" : "ghost"}
                className={availability === key ? "bg-card text-foreground shadow-xs" : ""}
                onClick={() => setAvailability(key)}
              >
                {text}
              </Button>
            ))}
          </div>
        )}
        <span className="grow" />
        {tab === "groups" ? (
          <>
            <div className="search">
              <Search size={14} />
              <Input
                aria-label="搜索代理组或成员"
                placeholder="搜索组或节点"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Button size="sm" aria-pressed={byLatency} variant={byLatency ? "secondary" : "outline"}
              onClick={() => setByLatency(!byLatency)}>
              <ArrowDownUp size={14} />
              延迟排序
            </Button>
            <Button size="sm" aria-pressed={bySource} variant={bySource ? "secondary" : "outline"}
              onClick={() => setBySource(!bySource)}>
              <Layers size={14} />
              按来源分组
            </Button>
            <Button
              size="icon-sm"
              title="只看收藏"
              aria-label="只看收藏"
              aria-pressed={favorite}
              variant={favorite ? "default" : "outline"}
              onClick={() => setFavorite(!favorite)}
            >
              <Star size={14} />
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                openEditor({
                  ...defaultPolicy().groups[0],
                  source: "",
                  strategy: "url-test",
                  id: randomUUID(),
                  name: "VPN Gate",
                  favorite: false,
                  gate: { frontId: "", country: "", metric: "latency" },
                })
              }
            >
              VPN Gate 链式组
            </Button>
            <Button
              variant="default"
              disabled={busy}
              onClick={() =>
                openEditor({
                  ...defaultPolicy().groups[0],
                  id: randomUUID(),
                  name: "",
                  favorite: false,
                })
              }
            >
              <Plus size={14} />
              新建代理组
            </Button>
          </>
        ) : (
          <Button
            variant="default"
            disabled={busy}
            onClick={() => {
              setError("");
              setRule({
                id: randomUUID(),
                type: "suffix",
                value: "",
                target: "default",
              });
            }}
          >
            <Plus size={14} />
            添加规则
          </Button>
        )}
      </div>
      {error && !editing && !rule && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {tab === "groups" ? (
        <div className="grid gap-3">
          {!groups.length && (
            <Empty title="没有匹配的代理组">清除搜索或取消收藏筛选。</Empty>
          )}
          {groups.map(({ g, ids, shown, sections }) => {
            const expanded = open.includes(g.id) || !!query;
            const gp = poolFor(g.gate?.frontId);
            const candidates = g.gate
              ? eligible(gp, g.gate.country, g.gate.filter)
              : [];
            const gate = g.gate;
            const allVisible = showCandidates.includes(g.id);
            const ranked = gate
              ? (gp?.results[probeKey(gate)]?.scores ?? [])
                  .map((s) => s.address)
                  .filter((a) => candidates.includes(a))
                  .slice(0, gateGroupLimit)
              : [];
            if (
              gate?.pinned &&
              candidates.includes(gate.pinned) &&
              !ranked.includes(gate.pinned)
            )
              ranked.unshift(gate.pinned);
            const addresses = allVisible ? candidates : ranked;
            const isDefault =
              plan.mode === "global"
                ? plan.global === g.id
                : plan.mode === "rule" &&
                  rootGroup?.strategy === "select" &&
                  rootGroup.selected === "group:" + g.id;
            const probe = gate ? gp?.probes?.[probeKey(gate)] : undefined;
            const probeMessage = gate ? gp?.probeMessages?.[probeKey(gate)] : undefined;
            const frontBusy = Object.values(gp?.probes ?? {}).some(
              (p) => p.running,
            );
            const gateKey = (address: string) =>
              JSON.stringify([
                gate?.frontId,
                gate?.country,
                gate?.metric,
                gate?.filter,
                address,
              ]);
            const testGate = (address?: string) => {
              if (!gate) return;
              submit((address ? [address] : candidates).map(gateKey), () =>
                call("measureGatePool", {
                  frontId: gate.frontId,
                  country: gate.country,
                  speed: gate.metric === "download",
                  filter: gate.filter,
                  address,
                }),
              );
            };
            const probeIds = gate
              ? candidates.map(gateKey)
              : ids.filter((id) => /^(node|chain):/.test(id) && items.has(id));
            const probing =
              !!probe?.running || probeIds.some((id) => testing.has(id));
            const chosen = g.strategy === "select";
            const selected = ids.includes(g.selected) ? g.selected : "";
            return (
              <section className="policy-group" key={g.id} aria-label={g.name}>
                <div className="flex items-center gap-2 px-4 py-3">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-md py-1 text-left"
                    aria-expanded={expanded}
                    onClick={() =>
                      setOpen(
                        expanded
                          ? open.filter((id) => id !== g.id)
                          : [...open, g.id],
                      )
                    }
                  >
                    {expanded ? (
                      <ChevronDown size={16} />
                    ) : (
                      <ChevronRight size={16} />
                    )}
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <strong className="truncate text-sm">{g.name}</strong>
                        {gate && !gate.pinned && (
                          <span role="status" className={probeMessage ? "text-xs text-primary" : "text-xs text-muted-foreground"}>
                            {probeMessage ?? (ranked.length >= gateGroupLimit
                              ? `已选满 ${gateGroupLimit} 个出口`
                              : `最多选入 ${gateGroupLimit} 个出口，点击右侧测速可更新`)}
                          </span>
                        )}
                      </span>
                      <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                        {g.region ? <Badge tone="neutral">地区 · {g.region === "OTHER" ? "其他" : g.region}</Badge> : <Badge tone="neutral">
                          {g.gate
                            ? g.gate.pinned
                              ? "手动固定"
                              : gateRouting(g.gate) === "url-test"
                                ? "自动选择"
                                : "故障转移"
                            : strategies[g.strategy]}
                        </Badge>}
                        <span className="truncate">
                          {g.gate
                            ? label("node:" + g.gate.frontId) +
                              " → " +
                              countryName(g.gate.country) +
                              (g.gate.pinned ? " → " + g.gate.pinned : "")
                            : g.region && !ids.length ? "暂无成员 · 规则暂用默认代理"
                            : g.region && chosen && !selected ? "未选中有效节点 · 暂时自动优选"
                            : chosen
                              ? g.selected && !selected
                                ? "选择已失效"
                                : label(selected)
                              : "内核自动调度"}
                        </span>
                      </span>
                    </span>
                  </button>
                  {g.region && (
                    <Select aria-label={g.name + "策略"} className="w-28" disabled={busy} value={g.strategy}
                      onValueChange={value => save(patch({ ...g, strategy: value as PolicyGroup["strategy"],
                        selected: value === "select" ? selected || ids[0] || "" : g.selected }))}>
                      {Object.entries(strategies).map(([v, name]) => (
                        <option key={v} value={v} disabled={data.settings.localCore !== "mihomo" && ["fallback", "load-balance"].includes(v)}>{name}</option>
                      ))}
                    </Select>
                  )}
                  <small className="mr-2 text-muted-foreground">
                    {g.gate
                      ? ranked.length + " / " + candidates.length + " 个出口"
                      : ids.length + " 项"}
                  </small>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={
                      (gate?.metric === "download"
                        ? "测试整链下载速度 · "
                        : "测试延迟 · ") + g.name
                    }
                    title={
                      gate?.metric === "download"
                        ? "通过前置逐个下载测速"
                        : gate ? "通过前置测试整链延迟" : "Mac 本机测延迟"
                    }
                    disabled={
                      !probeIds.length ||
                      (!!gate && (!!gateAction || frontBusy))
                    }
                    loading={probing}
                    onClick={() => (gate ? testGate() : test(probeIds))}
                  >
                    {!probing && <Activity />}
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={"收藏 · " + g.name}
                    aria-pressed={g.favorite}
                    onClick={() => save(patch({ ...g, favorite: !g.favorite }))}
                  >
                    <Star fill={g.favorite ? "currentColor" : "none"} />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={"编辑 · " + g.name}
                    onClick={() => openEditor(g)}
                  >
                    <Pencil />
                  </Button>
                </div>
                {expanded && (
                  <div className="policy-grid">
                    {g.gate && (
                      <div className="col-span-full flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {gp
                          ? "清单更新于 " +
                            new Date(gp.updatedAt).toLocaleString() +
                            " · 连接超时 " +
                            timeout +
                            " ms · "
                          : "请编辑并刷新国家清单"}
                        {probe && gate && (
                          <ProbeProgress
                            probe={probe}
                            total={candidates.length}
                            stop={() => stopProbe(gate.frontId)}
                          />
                        )}
                        <span className="grow" />
                        {candidates.length > 0 && (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-pressed={allVisible}
                            onClick={() =>
                              setShowCandidates(
                                allVisible
                                  ? showCandidates.filter((id) => id !== g.id)
                                  : [...showCandidates, g.id],
                              )
                            }
                          >
                            {allVisible
                              ? "只看入选出口"
                              : "全部候选 · " + candidates.length}
                          </Button>
                        )}
                        {g.gate.pinned &&
                          !addresses.includes(g.gate.pinned) && (
                            <span className="error-text">固定出口已失效</span>
                          )}
                      </div>
                    )}
                    {gate &&
                      gateChoices.map(({ routing, label, Icon }) => {
                        const current =
                          active &&
                          isDefault &&
                          !gate.pinned &&
                          gateRouting(gate) === routing;
                        const rank = gp?.results[probeKey(gate)];
                        const ready = !!rank?.scores.length;
                        const actual =
                          watch &&
                          !gate.pinned &&
                          gateRouting(gate) === routing &&
                          live[g.id]?.routing === routing
                            ? live[g.id].address
                            : undefined;
                        const viable = (rank?.scores ?? [])
                          .filter(
                            (s) =>
                              candidates.includes(s.address) &&
                              probe?.items[s.address]?.state !== "failed",
                          )
                          .slice(0, gateGroupLimit);
                        const candidate =
                          routing === "url-test"
                            ? [...viable].sort(
                                (a, b) => a.latencyMs - b.latencyMs,
                              )[0]
                            : viable[0];
                        const address = actual ?? candidate?.address;
                        const nodeName = address
                          ? gateLabel(gp, address)
                          : "暂无可用出口";
                        const item = address
                          ? probe?.items[address]
                          : undefined;
                        const score =
                          item?.score ??
                          rank?.scores.find((s) => s.address === address);
                        const detail =
                          routing === "url-test"
                            ? "动态选择低延迟出口"
                            : gate.metric === "download"
                              ? "按下载速度顺序切换"
                              : "按延迟排名依次切换";
                        return (
                          <div
                            key={routing}
                            className="policy-card"
                            data-selected={current}
                          >
                            <button
                              type="button"
                              className="policy-member"
                              aria-label={label}
                              aria-pressed={current}
                              disabled={
                                busy ||
                                (!ready && (frontBusy || !candidates.length))
                              }
                              title={
                                address
                                  ? detail +
                                    " · " +
                                    (actual ? "内核已选" : "候选") +
                                    " · " +
                                    nodeName +
                                    " · " +
                                    address
                                  : "先测通出口，再启用" + label
                              }
                              onClick={async () => {
                                if (!ready) {
                                  setBusy(true);
                                  setError("");
                                  try {
                                    await call("measureGatePool", {
                                      frontId: gate.frontId,
                                      country: gate.country,
                                      speed: gate.metric === "download",
                                      filter: gate.filter,
                                    });
                                  } catch (e) {
                                    setError((e as Error).message);
                                    return;
                                  } finally {
                                    setBusy(false);
                                  }
                                }
                                await selectExit({
                                  ...g,
                                  gate: { ...gate, pinned: undefined, routing },
                                });
                              }}
                            >
                              <Icon size={15} className="shrink-0" />
                              <span className="min-w-0">
                                <strong className="block truncate">
                                  {label}
                                </strong>
                                <small className="block truncate text-muted-foreground">
                                  {address && !actual ? "候选 · " : ""}
                                  {nodeName}
                                </small>
                              </span>
                              {current && (
                                <Check size={15} className="shrink-0" />
                              )}
                            </button>
                            {address && (
                              <GateDelay
                                key={JSON.stringify([
                                  gate.frontId,
                                  probeKey(gate),
                                  address,
                                  rank?.testedAt,
                                  gp?.updatedAt,
                                  item?.state,
                                ])}
                                groupId={g.id}
                                label={g.name + " · " + label}
                                address={address}
                                blocked={frontBusy || busy}
                                latencyMs={score?.latencyMs}
                                failed={
                                  item?.state === "failed"
                                    ? item.error
                                    : undefined
                                }
                              />
                            )}
                          </div>
                        );
                      })}
                    {gate && !allVisible && !ranked.length && (
                      <small className="col-span-full text-muted-foreground">
                        {probing
                          ? "正在通过前置筛选出口…"
                          : "暂无入选出口。点击组右侧测速，或展开全部候选手动选择。"}
                      </small>
                    )}
                    {g.gate &&
                      addresses.map((a) => {
                        const current =
                          active && isDefault && gate?.pinned === a;
                        const item = probe?.items[a];
                        const score =
                          item?.score ??
                          gp?.results[probeKey(g.gate!)]?.scores.find(
                            (r) => r.address === a,
                          );
                        return (
                          <div
                            key={a}
                            className="policy-card"
                            data-selected={current}
                          >
                            <button
                              type="button"
                              className="policy-member"
                              disabled={busy}
                              aria-pressed={current}
                              aria-label={a}
                              title={
                                "使用此链路 · " + gateLabel(gp, a) + " · " + a
                              }
                              onClick={() =>
                                selectExit({
                                  ...g,
                                  gate: { ...g.gate!, pinned: a },
                                })
                              }
                            >
                              <span className="min-w-0">
                                <strong className="block truncate">
                                  {gateLabel(gp, a)}
                                </strong>
                                {gateLabel(gp, a) !== a && (
                                  <small className="block truncate text-muted-foreground">
                                    {a}
                                  </small>
                                )}
                              </span>
                              {current && (
                                <Check size={15} className="shrink-0" />
                              )}
                            </button>
                            <ProbeButton
                              name={a}
                              download={gate?.metric === "download"}
                              loading={
                                item
                                  ? item.state === "running" ||
                                    item.state === "downloading"
                                  : testing.has(gateKey(a))
                              }
                              waiting={
                                item?.state === "queued"
                                  ? "排队中"
                                  : item?.state === "waiting"
                                    ? "等待下载"
                                    : undefined
                              }
                              failed={
                                item?.state === "failed"
                                  ? item.error
                                  : item?.state === "cancelled"
                                    ? "已停止"
                                    : undefined
                              }
                              blocked={frontBusy}
                              onClick={() => testGate(a)}
                              value={
                                score
                                  ? score.speedMBps != null
                                    ? score.speedMBps.toFixed(2) + " MB/s"
                                    : score.latencyMs.toFixed(0) + " ms"
                                  : undefined
                              }
                            />
                          </div>
                        );
                      })}
                    {!g.gate && !ids.length && (
                      <div className="col-span-full flex items-center gap-3 text-xs text-muted-foreground">
                        暂无成员，请检查来源或添加节点。
                        <Button size="sm" onClick={() => navigate("nodes")}>
                          管理节点
                        </Button>
                      </div>
                    )}
                    {!gate && !!ids.length && !shown.length && <p className="col-span-full text-xs text-muted-foreground">没有符合筛选条件的成员</p>}
                    {[...sections].map(([source, section]) => {
                      const cards = section.map((id) => {
                      const r = results.get(id);
                      const current = chosen && selected === id && (!single || g.id !== "default" || single === id);
                      return (
                        <div
                          key={id}
                          className="policy-card policy-node"
                          data-selected={current}
                        >
                          <button
                            type="button"
                            className="policy-member" title={label(id)}
                            aria-pressed={current}
                            disabled={!chosen || busy || !items.has(id)}
                            onClick={() => {
                              void selectExit({ ...g, selected: id });
                            }}
                          >
                            <span className="min-w-0">
                              <strong className="block truncate">
                                {label(id)}
                              </strong>
                              <small className="mt-1 block truncate text-muted-foreground">
                                {items.get(id)?.detail || "请修复成员"}
                              </small>
                            </span>
                            {current && <Check size={15} />}
                          </button>
                          {/^(node|chain):/.test(id) && items.has(id) && (
                            <ProbeButton
                              name={label(id)}
                              loading={testing.has(id)}
                              onClick={() => test([id])}
                              failed={
                                r?.health ? undefined : r?.error
                                  ? isProbeTimeout(r.error)
                                    ? "超时"
                                    : "失败"
                                  : undefined
                              }
                              value={
                                r?.health && r.health.state !== "正常" ? r.health.state : r?.latencyMs != null
                                  ? Math.round(r.latencyMs) + " ms"
                                  : undefined
                              }
                            />
                          )}
                        </div>
                      );
                      });
                      return bySource ? (
                        <details key={source} open className="col-span-full">
                          <summary className="mb-2 cursor-pointer text-xs text-muted-foreground">
                            {source ? sourceNames.get(source) ?? "未分组" : "代理组与链路"} · {section.length}
                          </summary>
                          <div className="policy-grid">{cards}</div>
                        </details>
                      ) : cards;
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <>
          <div className="mb-4 flex items-center gap-3">
            <Input
              className="max-w-72"
              maxLength={255}
              placeholder="输入域名或 IP 模拟匹配"
              aria-label="模拟域名"
              value={host}
              onChange={(e) => setHost(e.target.value)}
            />
            <span className="text-sm">
              {previewKey && geoPreview?.key !== previewKey ? "正在匹配…" : previewKey && geoPreview?.match === undefined ? "规则预览失败" : host
                ? "命中 · " + targetName(matched) + (matchedEmpty ? " · 暂用默认代理" : "")
                : plan.mode === "rule"
                  ? "从上到下首次匹配，未匹配时使用默认代理"
                  : "当前模式跳过网站规则"}
            </span>
          </div>
          <SiteDiagnosis key={diagnosis?.host} initial={diagnosis?.host} plan={plan} busy={busy} draft={!!draft} save={save} />
          {presets && (
            <section className="mb-6 rounded-lg border bg-card px-4" aria-label="内置分流">
              {serviceKeys.map(key => {
                const service = services[key];
                const preset = presets[key];
                const domains = ("domains" in preset && preset.domains) || service.domains;
                const target = plan.groups.find(g => g.id === preset.target);
                const empty = target?.region && !members(target, data).length;
                const change = (patch: Partial<typeof preset>) => save({ ...plan,
                  presets: { ...presets, [key]: { ...preset, ...patch } } });
                return <div key={key} className="flex items-start gap-3 border-b py-4 last:border-0">
                  <Checkbox aria-label={"启用 " + service.name} checked={preset.enabled} disabled={busy}
                    onCheckedChange={on => change({ enabled: !!on })} />
                  <div className="min-w-0 flex-1">
                    <strong>{service.name}</strong>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {!preset.enabled ? "已关闭" : plan.mode !== "rule" ? "当前模式跳过规则" : "规则出口 → " + targetName(preset.target)}
                    </span>
                    {key === "cn" ? <p className="mt-1 text-xs text-muted-foreground">大陆域名及 IPv4、IPv6 网段 · 在其他网站规则之后匹配</p> :
                    <details className="mt-1 text-xs text-muted-foreground">
                      <summary className="cursor-pointer">{domains.length} 个域名后缀 · {"domains" in preset && preset.domains ? "已自定义" : key === "youtube" ? "网页、视频和缩略图" : "ChatGPT、Claude、Gemini 等"}</summary>
                      <p className="mt-2 break-words leading-6">{domains.join("、")}</p>
                    </details>}
                    {empty && preset.enabled && <small>该地区暂无节点，暂用默认代理</small>}
                  </div>
                  {key !== "cn" && <Button size="sm" disabled={busy} aria-label={service.name + "编辑规则"}
                    onClick={() => {
                      setError("");
                      setRule({ id: key, preset: key, type: "suffix", target: preset.target, value: domains.join("\n") });
                    }}>
                    <Pencil size={14} /> 编辑
                  </Button>}
                  <Select aria-label={service.name + "出口"} className="w-48" value={preset.target}
                    disabled={busy} onValueChange={target => change({ target })}>{key === "cn" && <option value="DIRECT">直连</option>}{targets}</Select>
                  <Button size="sm" disabled={busy} aria-label={service.name + "添加多出口"}
                    onClick={() => openEditor({
                      ...defaultPolicy().groups[0], id: randomUUID(), source: "", favorite: false,
                      name: service.name + " · 多出口", strategy: data.settings.localCore === "mihomo" ? "fallback" : "url-test",
                      members: [preset.target === "DIRECT" ? "DIRECT" : "group:" + preset.target],
                    }, key)}>
                    <Plus size={14} /> 多出口
                  </Button>
                </div>;
              })}
            </section>
          )}
          <h3 className="mb-2">自定义规则</h3>
          <p className="mb-3 text-xs text-muted-foreground">自定义规则优先。点击「多出口」可组合地区、节点或链路，创建后自动用于对应规则。</p>
          {plan.rules.map((r, i) => (
            <div
              key={r.id}
              className="flex items-center gap-3 border-b py-3 text-sm"
            >
              <Checkbox aria-label={"启用 " + (r.name || r.value)} checked={r.enabled !== false} disabled={busy}
                onCheckedChange={on => save({ ...plan, rules: plan.rules.map(rule =>
                  rule.id === r.id ? { ...rule, enabled: on === true } : rule) })} />
              <small>{i + 1}</small>
              <Badge>{r.type === "suffix" ? "域名后缀" : "完整域名"}</Badge>
              <div className="min-w-0 flex-1">
                <strong className="block truncate">{r.name || r.value}</strong>
                {r.additionalDomains?.length ? (
                  <details className="text-xs text-muted-foreground">
                    <summary className="cursor-pointer">{r.additionalDomains.length + 1} 个域名</summary>
                    <p className="break-words">{[r.value, ...r.additionalDomains].join("、")}</p>
                  </details>
                ) : r.name && <small>{r.value}</small>}
              </div>
              {r.enabled === false && <span className="text-muted-foreground">已关闭</span>}
              {targetName(r.target)}
              {[-1, 1].map((delta) => (
                <Button
                  key={delta}
                  variant="ghost"
                  size="icon-sm"
                  aria-label={delta < 0 ? "上移" : "下移"}
                  disabled={
                    busy || i + delta < 0 || i + delta >= plan.rules.length
                  }
                  onClick={() =>
                    save({ ...plan, rules: move(plan.rules, i, delta) })
                  }
                >
                  {delta < 0 ? <ArrowUp /> : <ArrowDown />}
                </Button>
              ))}
              <Button
                variant="ghost"
                size="sm"
                aria-label={"编辑 " + (r.name || r.value)}
                disabled={busy}
                onClick={() => {
                  setError("");
                  setRule({ ...r, value: [r.value, ...(r.additionalDomains ?? [])].join("\n") });
                }}
              >
                <Pencil /> 编辑
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={"移除 " + (r.name || r.value)}
                disabled={busy}
                onClick={() =>
                  save({
                    ...plan,
                    rules: plan.rules.filter((x) => x.id !== r.id),
                  })
                }
              >
                <Trash2 />
              </Button>
            </div>
          ))}
        </>
      )}
      {editing && (
        <Modal
          wide
          open
          title={existing ? "编辑代理组" : "新建代理组"}
          onClose={() => {
            if (existing && (busy || dirty)) {
              setClosing(true);
              return;
            }
            edit(undefined);
          }}
          footer={
            <>
              {!editing.region && editing.id !== "default" &&
                plan.groups.some((g) => g.id === editing.id) && (
                  <Button
                    variant="danger"
                    disabled={busy}
                    onClick={async () => {
                      if (
                        await save({
                          ...plan,
                          groups: plan.groups
                            .filter((g) => g.id !== editing.id)
                            .map((g) =>
                              editing.gate &&
                              g.id === "default" &&
                              g.selected !== "group:" + editing.id
                                ? {
                                    ...g,
                                    members: g.members.filter(
                                      (m) => m !== "group:" + editing.id,
                                    ),
                                  }
                                : g,
                            ),
                        })
                      )
                        edit(undefined);
                    }}
                  >
                    移除组
                  </Button>
                )}
              {existing ? (
                <small role="status">
                  {busy || dirty
                    ? "正在自动保存…"
                    : error
                      ? "未保存，关闭将放弃本次修改"
                      : "修改自动保存"}
                </small>
              ) : (
                <Button
                  variant="default"
                  loading={busy}
                  disabled={
                    !editing.name.trim() ||
                    !!gateAction ||
                    !!editorProbe?.running ||
                    (!!gate && (!gate.frontId || !editorAddresses.length))
                  }
                  onClick={() => void commitEditor()}
                >
                  创建
                </Button>
              )}
            </>
          }
        >
          <div className="grid grid-cols-2 gap-x-4">
            <Field label="代理组名称">
              <Input
                value={editing.name}
                maxLength={80}
                onChange={(e) => edit({ ...editing, name: e.target.value })}
              />
            </Field>
            {gate ? (
              <Field label="前置节点">
                <Select
                  disabled={!!gateAction}
                  value={gate.frontId}
                  onValueChange={(frontId) =>
                    edit({
                      ...editing,
                      gate: { ...gate, frontId, pinned: undefined },
                    })
                  }
                >
                  <option value="">选择已有节点</option>
                  {data.nodes
                    .filter((n) => !n.preferredIPSourceId)
                    .map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                </Select>
              </Field>
            ) : (
              <>
                <Field label="选择策略">
                  <Select
                    value={editing.strategy}
                    onValueChange={(value) =>
                      edit({
                        ...editing,
                        strategy: value as PolicyGroup["strategy"],
                      })
                    }
                  >
                    {Object.entries(strategies).map(([v, name]) => (
                      <option
                        key={v}
                        value={v}
                        disabled={
                          data.settings.localCore !== "mihomo" &&
                          ["fallback", "load-balance"].includes(v)
                        }
                      >
                        {name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="动态来源">
                  <Select
                    value={editing.origin ? "kind:"+editing.origin : editing.source}
                    onValueChange={(source) => edit({ ...editing,
                      source: source.startsWith("kind:") ? "all" : source,
                      origin: source === "kind:vps" ? "vps" : source === "kind:subscription" ? "subscription" : undefined })}
                  >
                    {!editing.region && <option value="">仅手动添加</option>}
                    {editing.region && <option value="kind:vps">仅自建 VPS</option>}
                    {editing.region && <option value="kind:subscription">仅订阅节点</option>}
                    <option value="all">所有原始节点</option>
                    {data.tags
                      .map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                  </Select>
                </Field>
                <Field label="名称包含任一关键词">
                  <Input
                    disabled={!editing.source}
                    placeholder="例如 香港,HK"
                    value={editing.filter}
                    onChange={(e) =>
                      edit({ ...editing, filter: e.target.value })
                    }
                  />
                </Field>
              </>
            )}
          </div>
          {gate ? (
            <div className="grid gap-3">
              <p className="hint">
                清单全局共享。优先经所选前置获取，未选或失败时直连官方及备用镜像。首次保存后经前置分批测速，最多选入{" "}
                {gateGroupLimit}{" "}
                个出口。节点类型按主机名推测，地区及住宅属性未经核实。请勿传输敏感信息。
              </p>
              {data.settings.localCore !== "mihomo" && (
                <p className="error-text">
                  请先在「设置 → 本机代理」选择 Mihomo。
                </p>
              )}
              <div className="flex items-center gap-2">
                <Button
                  disabled={!!gateAction}
                  loading={gateAction === "refresh"}
                  onClick={() => requestGate("refresh")}
                >
                  刷新国家清单
                </Button>
                {pool && (
                  <small>
                    {pool.source ?? "本机缓存"} ·{" "}
                    {new Date(pool.updatedAt).toLocaleString()}
                  </small>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="节点类型">
                  <Select
                    disabled={!!gateAction}
                    value={gate.filter ?? "all"}
                    onValueChange={(v) => {
                      const filter = v as GateFilter;
                      edit({
                        ...editing,
                        gate: {
                          ...gate,
                          filter,
                          country: eligible(pool, gate.country, filter).length
                            ? gate.country
                            : "",
                          pinned: undefined,
                        },
                      });
                    }}
                  >
                    <option value="all">全部兼容节点</option>
                    <option value="residential">疑似住宅节点</option>
                    <option value="exclude-public">排除官方机房</option>
                  </Select>
                </Field>
                <Field label="出口国家">
                  <Select
                    disabled={!!gateAction || !pool}
                    value={gate.country}
                    onValueChange={(country) =>
                      edit({
                        ...editing,
                        gate: { ...gate, country, pinned: undefined },
                        name: editing.name.startsWith("VPN Gate")
                          ? "VPN Gate · " + country
                          : editing.name,
                      })
                    }
                  >
                    <option value="">选择国家</option>
                    {Object.keys(pool?.countries ?? {})
                      .map(
                        (code) =>
                          [code, eligible(pool, code, gate.filter)] as const,
                      )
                      .filter(([, ips]) => ips.length)
                      .map(([code, ips]) => (
                        <option key={code} value={code}>
                          {countryName(code)} · {ips.length} 个
                        </option>
                      ))}
                  </Select>
                </Field>
                <Field label="入选依据">
                  <Select
                    disabled={!!gateAction}
                    value={gate.metric}
                    onValueChange={(value) =>
                      edit({
                        ...editing,
                        gate: {
                          ...gate,
                          routing: gateRouting(gate),
                          metric: value as typeof gate.metric,
                          pinned: undefined,
                        },
                      })
                    }
                  >
                    <option value="latency">整链延迟</option>
                    <option value="download">整链下载速度</option>
                  </Select>
                </Field>
              </div>
              <div className="flex items-center gap-3">
                <Button
                  loading={gateAction === "measure" || editorProbe?.running}
                  disabled={
                    !gate.frontId ||
                    Object.values(pool?.probes ?? {}).some((p) => p.running) ||
                    !editorAddresses.length ||
                    !!gateAction ||
                    data.settings.localCore !== "mihomo"
                  }
                  onClick={() => requestGate("measure")}
                >
                  {gate.metric === "download" ? "整链下载测速" : "整链延迟测试"}
                </Button>
                <small>
                  {editorProbe ? (
                    <ProbeProgress
                      probe={editorProbe}
                      total={editorAddresses.length}
                      stop={() => stopProbe(gate.frontId)}
                    />
                  ) : gateScores ? (
                    "上次测通 " +
                    gateScores.scores.length +
                    " 个 · " +
                    new Date(gateScores.testedAt).toLocaleString()
                  ) : (
                    "使用 Mac 通过指定前置测试"
                  )}
                </small>
              </div>
              <p className="hint">
                最多并发探测 {Math.min(data.settings.concurrency, 3)}{" "}
                条整链，单次连接超时 {timeout} ms。
                {gate.metric === "download" &&
                  "连通后逐个下载，单次下载超时 " +
                    Math.min(data.settings.timeoutMs, gateDownloadTimeout) +
                    " ms。"}
                {gate.metric === "download" &&
                  editorAddresses.length > 0 &&
                  `全部候选均尝试下载时最多约 ${Math.ceil((editorAddresses.length * Math.min(gateSampleBytes, data.settings.downloadBytes)) / 1000000)} MB。`}
              </p>
            </div>
          ) : (
            <>
              <div className="mb-2 flex items-center gap-3">
                <strong>成员 · {editorItems.length}</strong>
                <Input
                  className="max-w-60"
                  type="search"
                  placeholder="筛选节点、链路或其他组"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              </div>
              <div className="grid max-h-60 grid-cols-2 gap-2 overflow-auto">
                {[...new Set([...editorItems, ...(editing.region ? sourceIds : [...plan.groups.map(group => "group:" + group.id), ...items.keys()])])]
                  .filter(
                    (id) =>
                      id !== "group:" + editing.id &&
                      label(id).toLowerCase().includes(filter.toLowerCase()),
                  )
                  .map((id) => (
                    <label className="checkbox min-w-0" key={id}>
                      <Checkbox
                        checked={editorItems.includes(id)}
                        onCheckedChange={(on) => {
                          const members = editing.members.filter(
                              (k) => k !== id,
                            ),
                            excluded = editing.excluded.filter((k) => k !== id);
                          if (on && !sourceIds.has(id)) members.push(id);
                          if (!on && sourceIds.has(id)) excluded.push(id);
                          edit({ ...editing, members, excluded });
                        }}
                      />
                      <span className="truncate">{label(id)}</span>
                      {editing.strategy === "fallback" && editorItems.includes(id) && (editing.region || !editing.source) && (
                        <button type="button" className="text-xs text-primary" aria-label={"优先使用 " + label(id)}
                          onClick={e => {
                            e.preventDefault();
                            const order = [id, ...editorItems.filter(item => item !== id)];
                            edit(editing.region ? { ...editing, priority: order } : { ...editing, members: order });
                          }}>{editorItems.indexOf(id) === 0 ? "首选" : "置顶"}</button>
                      )}
                      <small className="muted">
                        {sourceIds.has(id) ? "动态" : items.get(id)?.detail}
                      </small>
                    </label>
                  ))}
              </div>
            </>
          )}
          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
          )}
        </Modal>
      )}
      {rule && (
        <Modal
          open
          title={rule.preset ? services[rule.preset].name + " · 编辑规则" : "网站分流"}
          onClose={() => {
            setRule(undefined);
            setError("");
          }}
          footer={
            <Button
              variant="default"
              loading={busy}
              onClick={async () => {
                const values = [...new Set(rule.value.toLowerCase().split(/[\s,，、]+/).filter(Boolean))];
                if (!values.length || values.length > 500) {
                  setError("每条规则请填写 1 至 500 个域名");
                  return;
                }
                const key = rule.preset;
                if (key && presets) {
                  const domains = values.join("\n") === services[key].domains.join("\n")
                    ? undefined : values;
                  if (await save({
                    ...plan,
                    presets: { ...presets, [key]: { ...presets[key], domains, target: rule.target } },
                  })) setRule(undefined);
                  return;
                }
                const [value, ...rest] = values;
                const next: PolicyRule = {
                  id: rule.id, type: rule.type, target: rule.target, enabled: rule.enabled,
                  name: rule.name?.trim() || undefined, value,
                  additionalDomains: rest.length ? rest : undefined,
                };
                if (await save({
                  ...plan,
                  rules: plan.rules.some(r => r.id === next.id)
                    ? plan.rules.map(r => r.id === next.id ? next : r)
                    : [...plan.rules, next],
                })) setRule(undefined);
              }}
            >
              保存规则
            </Button>
          }
        >
          {!rule.preset && <>
          <Field label="规则名称（可选）">
            <Input value={rule.name ?? ""} maxLength={80}
              onChange={e => setRule({ ...rule, name: e.target.value })} />
          </Field>
          <Field label="匹配方式">
            <Select
              value={rule.type}
              onValueChange={(type) =>
                setRule({ ...rule, type: type as PolicyRule["type"] })
              }
            >
              <option value="suffix">域名后缀（含子域）</option>
              <option value="domain">完整域名</option>
            </Select>
          </Field>
          </>}
          <Field label="域名">
            <Textarea className="h-40 overflow-y-auto font-mono" value={rule.value}
              placeholder="example.com"
              onChange={e => { setError(""); setRule({ ...rule, value: e.target.value }); }} />
          </Field>
          <p className="text-xs text-muted-foreground">
            每行一个域名，删除整行即可移除。{rule.type === "suffix" ? "包含子域名。" : "仅匹配完整域名。"}
          </p>
          {rule.preset && <Button size="sm" disabled={busy} onClick={() => {
            if (!rule.preset) return;
            setError("");
            setRule({ ...rule, value: services[rule.preset].domains.join("\n") });
          }}>恢复默认域名</Button>}
          <Field label="使用出口">
            <Select
              value={rule.target}
              onValueChange={(target) => setRule({ ...rule, target })}
            >
              {targets}
              {rule.target.startsWith("node:") && <option value={rule.target}>{label(rule.target)} · 固定节点</option>}
              {!rule.preset && <option value="DIRECT">直连</option>}
              {!rule.preset && <option value="REJECT">拒绝</option>}
            </Select>
          </Field>
          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
          )}
        </Modal>
      )}
    </div>
  );
}
