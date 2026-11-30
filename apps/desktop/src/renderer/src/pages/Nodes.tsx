import { Tabs, TabsList, TabsTrigger, TabsContent } from "../components/ui/tabs";
import { useEffect, useState } from "react";
import { randomUUID } from "../utils";
import { Plus, MoreHorizontal, ArrowUp, ArrowDown, Download, Upload, RefreshCw, Gauge, Activity, Workflow, Search, Pencil, Trash2, Layers, Tag as TagIcon, Rss, Server } from "lucide-react";
import { nodeSchema, resolveTag, type Chain, type ProxyNode, type Tag, type TestResult, type CloudflareIPStatus } from "@gungun/domain";
import { useApp } from "../api";
import { Badge, Button, Confirm, Empty, Field, Modal, PageHeader, protocolLabels, Checkbox, Select, Input, Table, TableHeader, TableRow, TableHead, TableBody, TableCell, Textarea } from "../components/ui";
type Candidate = {
  address: string;
  latencyMs: number | null;
  tcpMs?: number | null;
  tlsMs?: number | null;
  httpStatus?: number | null;
  speedMBps: number | null;
  cfstLatencyMs?: number | null;
  cfstLossRate?: number | null;
  error: string | null;
  status?: "success" | "partial" | "failed";
};
export default function Nodes() {
  const { data, call, run } = useApp();
  const [tagId, setTagId] = useState("all");
  const [sourceIds, setSourceIds] = useState(["local"]);
  const [displaySource, setDisplaySource] = useState("local");
  const [selected, setSelected] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"name" | "latency" | "speed">("name");
  const [editing, setEditing] = useState<ProxyNode | null>(null);
  const [chain, setChain] = useState<Chain | null>(null);
  const [tag, setTag] = useState<Tag | null>(null);
  const [importText, setImportText] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(
    null,
  );
  const [details, setDetails] = useState<string | null>(null);
  const [optimizing, setOptimizing] = useState<ProxyNode | null>(null);
  const [addresses, setAddresses] = useState("");
  const [ipStatus, setIpStatus] = useState<CloudflareIPStatus | null>(null);
  const [cfstDownloadUrl, setCfstDownloadUrl] = useState("");
  const [optTask, setOptTask] = useState("");
  const [optHistoryTaskId, setOptHistoryTaskId] = useState("");
  const [optSort, setOptSort] = useState<"speed" | "latency">("latency");
  const [optFilter, setOptFilter] = useState<"all" | "success" | "partial" | "failed">("all");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const runAction = (id: string, action: () => Promise<unknown>, success = "") => {
    if (pendingAction) return;
    void run(async () => {
      setPendingAction(id);
      try { await action(); } finally { setPendingAction(null); }
    }, success);
  };

  useEffect(() => {
    if (!menu) return;
    const dismissOutside = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(".context-menu")
      )
        return;
      setMenu(null);
    };
    const dismissEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    window.addEventListener("pointerdown", dismissOutside);
    window.addEventListener("keydown", dismissEscape);
    return () => {
      window.removeEventListener("pointerdown", dismissOutside);
      window.removeEventListener("keydown", dismissEscape);
    };
  }, [menu]);

  useEffect(() => { void call<CloudflareIPStatus>("cloudflareIPStatus").then((status) => { setIpStatus(status); setCfstDownloadUrl(status.settings.downloadUrl || ""); }).catch(() => {}); }, [call]);
  useEffect(() => { if (data?.tasks.some((task) => task.type.includes("扫描 Cloudflare IP") && ["success", "failed", "cancelled"].includes(task.state))) void call<CloudflareIPStatus>("cloudflareIPStatus").then((status) => { setIpStatus(status); setCfstDownloadUrl(status.settings.downloadUrl || ""); }).catch(() => {}); }, [data?.tasks, call]);
  if (!data) return null;
  const isChain = tagId === "chains";
  let nodes: ProxyNode[] = [];
  try {
    nodes = resolveTag(isChain ? "all" : tagId, data.nodes, data.tags);
  } catch {
    nodes = [];
  }
  const subjects: (ProxyNode | Chain)[] = isChain ? data.chains : nodes;
  const result = (id: string): TestResult | undefined =>
    data.results.find(
      (r) =>
        r.subjectId === id &&
        r.kind === (isChain ? "chain" : "node") &&
        r.sourceId === displaySource,
    );
  const visible = subjects
    .filter((n) => n.name.toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) =>
      sort === "name"
        ? a.name.localeCompare(b.name)
        : sort === "latency"
          ? (result(a.id)?.latencyMs ?? Infinity) -
            (result(b.id)?.latencyMs ?? Infinity)
          : (result(b.id)?.speedMBps ?? -1) - (result(a.id)?.speedMBps ?? -1),
    );
  const currentTag = data.tags.find((t) => t.id === tagId);
  const selectedCount = subjects.filter((subject) =>
    selectedIds.includes(subject.id),
  ).length;
  const allSelected = subjects.length > 0 && selectedCount === subjects.length;
  const partialSelection = selectedCount > 0 && !allSelected;
  const batchSubjectIds = partialSelection
    ? subjects
        .filter((subject) => selectedIds.includes(subject.id))
        .map((subject) => subject.id)
    : undefined;
  const test = (speed: boolean, subjectIds?: string[]) =>
    runAction(speed ? "test-speed" : "test-latency", () => call("test", { tagId, sourceIds, speed, subjectIds }), "测速任务已加入队列");
  const addNode = () => {
    let target = currentTag;
    if (!target || target.kind === "aggregate")
      target = data.tags.find((t) => t.kind === "manual");
    runAction("add-node", async () => {
      if (!target) {
        target = {
          id: randomUUID(),
          name: "手动导入",
          kind: "manual",
          tagIds: [],
          url: "",
        };
        await call("saveTag", target);
      }
      setEditing(
        nodeSchema.parse({
          id: randomUUID(),
          name: "新节点",
          protocol: "vless-ws",
          address: "localhost",
          port: 443,
          tagId: target.id,
          source: "manual",
        }),
      );
    });
  };
  const menuSubject = subjects.find((n) => n.id === menu?.id);
  const activeTest = data.tasks.some((task) => ["真连接延迟测试", "多主机延迟和速度测试"].includes(task.type) && ["queued", "running", "cancelling"].includes(task.state));
  const activeSubscriptionUpdate = data.tasks.some((task) => task.type === "更新外部订阅" && ["queued", "running", "cancelling"].includes(task.state));
  type OptimizationReport = {
    kind: "proxy-ip-optimization";
    nodeId: string;
    nodeName: string;
    originalAddress: string;
    sourceId: string;
    sourceName: string;
    testedAt: string;
    completedAt?: string;
    testMode?: "cloudflare-edge-http";
    resultStatus?: "success" | "partial" | "failed";
    targetHost?: string;
    results: Candidate[];
  };
  const optHistory = data.tasks.filter((task) => {
    const output = task.output as Partial<OptimizationReport> | undefined;
    return output?.kind === "proxy-ip-optimization" && output.nodeId === optimizing?.id;
  }).reverse();
  const activeOptTask = data.tasks.find((task) => task.id === optTask);
  const selectedOptTask = data.tasks.find((task) => task.id === (optHistoryTaskId || optTask));
  const optReport = selectedOptTask?.output as OptimizationReport | undefined;
  const optResults = optReport?.results || [];
  const candidateStatus = (result: Candidate) =>
    result.status || (result.latencyMs === null ? "failed" : result.error ? "partial" : "success");
  const successfulOptResults = optResults.filter((result) => candidateStatus(result) === "success");
  const partialOptResults = optResults.filter((result) => candidateStatus(result) === "partial");
  const bestOptResult = [...successfulOptResults].sort((a, b) => (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity))[0];
  const sortedOptResults = [...optResults]
    .filter((result) => optFilter === "all" || candidateStatus(result) === optFilter)
    .sort((a, b) => optSort === "speed"
      ? (b.speedMBps ?? -1) - (a.speedMBps ?? -1)
      : (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity));
  return (
    <>
      <PageHeader
        title="节点与订阅"
        description="统一管理节点、动态聚合和链式代理。VPS 节点通过 SSH 手动同步。"
        actions={
          <>
            <Button
              disabled={pendingAction !== null}
              onClick={() =>
                setTag({
                  id: randomUUID(),
                  name: "",
                  kind: "manual",
                  tagIds: [],
                  url: "",
                })
              }
            >
              <Plus size={16} />
              新建分组
            </Button>
            <Button
              variant="default"
              disabled={pendingAction !== null}
              onClick={() =>
                isChain
                  ? setChain({
                      id: randomUUID(),
                      name: "新链路",
                      nodeIds: ["", ""],
                    })
                  : addNode()
              }
            >
              <Plus size={16} />
              {isChain ? "创建链路" : "添加节点"}
            </Button>
          </>
        }
      />
      <section className="section settings-section">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2>Cloudflare IP 候选池</h2>
            <p className="muted">{ipStatus?.latest ? `最近扫描 ${new Date(ipStatus.latest.scannedAt).toLocaleString()} · ${ipStatus.latest.scannedCount} 个 IP 完成延迟扫描 · 保存 ${ipStatus.latest.candidateCount} 个候选` : "尚无扫描结果。首次扫描会下载 CloudflareSpeedTest 并扫描数千个候选 IP。"}</p>
            {ipStatus?.lastError && <p className="error-text">上次扫描失败：{ipStatus.lastError}</p>}
            {ipStatus?.nextScanAt && <p className="muted">下次自动扫描：{new Date(ipStatus.nextScanAt).toLocaleString()}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="checkbox compact">
              <Checkbox checked={ipStatus?.settings.autoScanEnabled ?? true} onCheckedChange={(checked) => { void run(async () => setIpStatus(await call<CloudflareIPStatus>("saveCloudflareIPSettings", { autoScanEnabled: checked, intervalDays: 3, downloadUrl: cfstDownloadUrl })), "自动扫描设置已保存"); }} />
              每 3 天自动扫描
            </label>
            <Button disabled={pendingAction !== null || data.tasks.some((task) => task.type.includes("扫描 Cloudflare IP") && ["queued", "running", "cancelling"].includes(task.state))} loading={data.tasks.some((task) => task.type.includes("扫描 Cloudflare IP") && ["queued", "running", "cancelling"].includes(task.state))} onClick={() => runAction("cloudflare-ip-scan", async () => { await call("scanCloudflareIPs"); setIpStatus(await call<CloudflareIPStatus>("cloudflareIPStatus")); }, "Cloudflare IP 扫描任务已加入任务中心")}>立即扫描</Button>
          </div>
        </div>
        <div className="mt-3 grid gap-2">
          <Field label="高级：自定义下载测速地址（可选）" hint="默认使用 Cloudflare 官方 Speed Test（约 95 MB，测速 5 秒）。自定义地址必须是 Cloudflare CDN 直链，文件建议 200–512 MiB；扫描前会检查文件大小和 CF-Ray。">
            <Input value={cfstDownloadUrl} onChange={(event) => setCfstDownloadUrl(event.target.value)} placeholder="https://speed.example.com/100mb.bin" />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={pendingAction !== null || cfstDownloadUrl === (ipStatus?.settings.downloadUrl || "")} loading={pendingAction === "save-cfst-url"} onClick={() => runAction("save-cfst-url", async () => { const status = await call<CloudflareIPStatus>("saveCloudflareIPSettings", { autoScanEnabled: ipStatus?.settings.autoScanEnabled ?? true, intervalDays: 3, downloadUrl: cfstDownloadUrl }); setIpStatus(status); setCfstDownloadUrl(status.settings.downloadUrl || ""); }, "测速地址设置已保存")}>保存测速地址</Button>
            <span className="text-xs text-muted-foreground">{cfstDownloadUrl.trim() ? "扫描前会检查 HTTPS、HTTP 200、Content-Length、文件大小和 CF-Ray" : "当前使用 Cloudflare 官方 Speed Test 直连接口（约 95 MB，5 秒测速）"}</span>
          </div>
        </div>
      </section>
      <Tabs
        value={tagId}
        onValueChange={(value) => {
          setTagId(String(value));
          setSelected("");
          setSelectedIds([]);
        }}
        orientation="vertical"
        className="nodes-layout"
      >
        <aside className="nodes-groups-panel">
          <div className="nodes-groups-heading">分组</div>
          <TabsList variant="default" className="node-groups-list" aria-label="节点分组">
        {[
          { id: "all", name: "所有节点" },
          { id: "chains", name: "链式代理" },
          ...data.tags,
        ].map((t) => (
          <TabsTrigger key={t.id} value={t.id} className="node-group-trigger">
            <span className="node-group-icon" aria-hidden="true">
              {t.id === "all" ? <Layers size={15} /> :
                t.id === "chains" ? <Workflow size={15} /> :
                  data.tags.find((tag) => tag.id === t.id)?.kind === "subscription" ? <Rss size={15} /> :
                    data.tags.find((tag) => tag.id === t.id)?.kind === "aggregate" ? <Layers size={15} /> :
                      data.tags.find((tag) => tag.id === t.id)?.kind === "vps" ? <Server size={15} /> :
                        <TagIcon size={15} />}
            </span>
            <span className="node-group-name">{t.name}</span>
            <small className="node-group-count">
              {t.id === "all"
                ? data.nodes.length
                : t.id === "chains"
                  ? data.chains.length
                  : (() => {
                      try {
                        return resolveTag(t.id, data.nodes, data.tags).length;
                      } catch {
                        return 0;
                      }
                    })()}
            </small>
          </TabsTrigger>
        ))}
          </TabsList>
        </aside>
        <TabsContent value={tagId} className="nodes-main">
      <div className="test-toolbar">
        <div className="actions">
          <Button
            onClick={() => {
              void test(false, batchSubjectIds);
            }}
            loading={activeTest || pendingAction === "test-latency"}
            disabled={!subjects.length || activeTest || pendingAction !== null}
          >
            <Activity size={15} />
            一键测试真连接延迟
          </Button>
          <Button
            onClick={() => {
              void test(true, batchSubjectIds);
            }}
            loading={activeTest || pendingAction === "test-speed"}
            disabled={!subjects.length || activeTest || pendingAction !== null}
          >
            <Gauge size={15} />
            一键多线程测试延迟和速度
          </Button>
        </div>
        <span className="muted">
          {partialSelection
            ? `已选 ${selectedCount} / ${subjects.length} 项`
            : `当前 Tag · ${subjects.length} 项`} · 并发 {data.settings.concurrency}
        </span>
      </div>
      <div className="source-toolbar">
        <span className="muted">测试主机</span>
        {[{ id: "local", name: "Mac 本机" }, ...data.vps].map((v) => (
          <label className="checkbox compact" key={v.id}>
            <Checkbox
              
              checked={sourceIds.includes(v.id)}
              onCheckedChange={(checked) =>
                setSourceIds((old) =>
                  checked
                    ? [...old, v.id]
                    : old.filter((id) => id !== v.id),
                )}
            />
            {v.name}
          </label>
        ))}
        <span className="grow" />
        <span className="muted">显示来源</span>
        <Select
          className="inline-select"
          value={displaySource}
          onValueChange={(value) => setDisplaySource(value)}
        >
          <option value="local">Mac 本机</option>
          {data.vps.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </Select>
      </div>
      <div className="toolbar">
        <div className="search">
          <Search size={16} />
          <Input
            aria-label="搜索节点"
            value={search}
            placeholder="搜索节点"
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Select
          className="inline-select"
          value={sort}
          onValueChange={(value) => setSort(value as typeof sort)}
          aria-label="排序"
        >
          <option value="name">按名称</option>
          <option value="latency">延迟从低到高</option>
          <option value="speed">速度从高到低</option>
        </Select>
        <span className="grow" />
        {currentTag?.kind === "subscription" && (
          <Button
            loading={activeSubscriptionUpdate}
            disabled={activeSubscriptionUpdate}
            onClick={() => {
              void run(
                () => call("updateSubscription", currentTag.id),
                "订阅更新任务已加入队列",
              );
            }}
          >
            <RefreshCw size={14} />
            更新订阅
          </Button>
        )}
        {currentTag && currentTag.kind !== "vps" && (
          <Button variant="ghost" onClick={() => setTag(currentTag)}>
            <Pencil size={14} />
            分组设置
          </Button>
        )}
        {!isChain && (
          <Button onClick={() => setImportText("")}>
            <Upload size={14} />
            导入
          </Button>
        )}
        <Button
          loading={pendingAction === "export-mihomo"}
          disabled={pendingAction !== null}
          onClick={() => {
            runAction("export-mihomo", () => call("export", { tagId, format: "mihomo", subjectIds: batchSubjectIds }),
              "已导出 Mihomo YAML",
            );
          }}
        >
          <Download size={14} />
          Mihomo
        </Button>
        {!isChain && (
          <Button
            loading={pendingAction === "export-base64"}
            disabled={pendingAction !== null}
            onClick={() => {
              runAction("export-base64", () => call("export", { tagId, format: "base64", subjectIds: batchSubjectIds }),
                "已复制 V2Ray Base64 订阅到剪贴板",
              );
            }}
          >
            复制 Base64
          </Button>
        )}
      </div>
      {visible.length ? (
        <div className="table-wrap">
          <Table className="node-table">
            <TableHeader>
              <TableRow>
                <TableHead className="w-10 text-center">
                  <Checkbox
                    aria-label={isChain ? "全选当前链路" : "全选当前分组节点"}
                    checked={allSelected}
                    indeterminate={partialSelection}
                    onCheckedChange={(checked) =>
                      setSelectedIds(checked ? subjects.map((subject) => subject.id) : [])
                    }
                  />
                </TableHead>
                <TableHead>节点名称</TableHead>
                <TableHead>{isChain ? "连接顺序" : "协议 / 地址"}</TableHead>
                <TableHead>真连接延迟</TableHead>
                <TableHead>下载速度</TableHead>
                <TableHead aria-label="操作" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((n) => {
                const r = result(n.id);
                const checked = selectedIds.includes(n.id);
                return (
                  <TableRow
                    key={n.id}
                    data-state={selected === n.id || checked ? "selected" : undefined}
                    className={selected === n.id || checked ? "bg-primary/10" : ""}
                    onClick={() => setSelected(n.id)}
                    onDoubleClick={() => setDetails(n.id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSelected(n.id);
                      setMenu({
                        id: n.id,
                        x: Math.min(e.clientX, window.innerWidth - 225),
                        y: Math.min(e.clientY, window.innerHeight - 310),
                      });
                    }}
                  >
                    <TableCell
                      className="w-10 text-center"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Checkbox
                        aria-label={`选择 ${n.name}`}
                        checked={checked}
                        onCheckedChange={(value) =>
                          setSelectedIds((current) =>
                            value
                              ? current.includes(n.id)
                                ? current
                                : [...current, n.id]
                              : current.filter((id) => id !== n.id),
                          )
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <strong>{n.name}</strong>
                      {data.activeProxy?.id === n.id && data.activeProxy.kind === (isChain ? "chain" : "node") && <Badge tone="good">活动</Badge>}
                      {"nodeIds" in n ? (
                        <Badge tone="blue">{n.nodeIds.length} 跳</Badge>
                      ) : (
                        n.access !== "direct" && (
                          <Badge>{n.access.toUpperCase()}</Badge>
                        )
                      )}
                    </TableCell>
                    <TableCell>
                      {"nodeIds" in n ? (
                        <span className="muted">
                          {n.nodeIds
                            .map(
                              (id) =>
                                data.nodes.find((x) => x.id === id)?.name ||
                                "节点已删除",
                            )
                            .join(" → ")}
                        </span>
                      ) : (
                        <>
                          <span>{protocolLabels[n.protocol]}</span>
                          <small className="address">
                            {n.address}:{n.port}
                          </small>
                        </>
                      )}
                    </TableCell>
                    <TableCell>
                      {r?.error ? (
                        <span className="error-text" title={r.error}>
                          失败
                        </span>
                      ) : r?.latencyMs != null ? (
                        <span className="latency">
                          {r.latencyMs.toFixed(0)} ms
                        </span>
                      ) : (
                        <span className="muted">未测试</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {r?.speedMBps != null ? (
                        `${r.speedMBps.toFixed(2)} MB/s`
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Button
                        variant="ghost"
                        aria-label={`${n.name} 的操作`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setMenu({
                            id: n.id,
                            x: Math.min(
                              e.clientX - 190,
                              window.innerWidth - 225,
                            ),
                            y: Math.min(e.clientY, window.innerHeight - 310),
                          });
                        }}
                      >
                        <MoreHorizontal size={18} />
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : (
        <Empty title={isChain ? "创建第一条代理链" : "这个分组还没有节点"}>
          {isChain
            ? "选择已有节点作为第一跳和最终出口，可以调整连接顺序。"
            : "从 VPS 手动同步、更新外部订阅，或导入节点分享链接。"}
        </Empty>
      )}
      {menu && (
        <div
          className="context-menu"
          role="menu"
          style={{ left: menu.x, top: menu.y }}
        >
            <button onClick={() => {
              void run(() => call("activateProxy", { kind: isChain ? "chain" : "node", id: menu.id }), "活动节点已更新");
              setMenu(null);
            }}>设为活动{isChain ? "链路" : "节点"}</button>
            <button
              onClick={() => {
                setDetails(menu.id);
                setMenu(null);
              }}
            >
              查看详情与测试结果
            </button>
            <button
              onClick={() => {
                if (menuSubject) {
                  if ("nodeIds" in menuSubject) setChain(menuSubject);
                  else setEditing(menuSubject);
                }
                setMenu(null);
              }}
            >
              编辑{isChain ? "链路" : "节点"}
            </button>
            <button
              onClick={() => {
                void test(false, [menu.id]);
                setMenu(null);
              }}
            >
              测试真连接延迟
            </button>
            <button
              onClick={() => {
                void test(true, [menu.id]);
                setMenu(null);
              }}
            >
              测试下载速度
            </button>
            {menuSubject &&
              !("nodeIds" in menuSubject) &&
              menuSubject.access !== "direct" && (
                <button
                  onClick={() => {
                    setOptimizing(menuSubject);
                    setOptTask("");
                    setOptSort("latency");
                    setOptFilter("all");
                    setMenu(null);
                    const previous = data.tasks.filter((task) => {
                      const output = task.output as { kind?: string; nodeId?: string } | undefined;
                      return output?.kind === "proxy-ip-optimization" && output.nodeId === menuSubject.id;
                    }).at(-1);
                    setOptHistoryTaskId(previous?.id || "");
                    void call<CloudflareIPStatus>("cloudflareIPStatus").then((status) => { setIpStatus(status); setAddresses(status.latest?.candidates.map((item) => item.address).join("\n") || ""); }).catch(() => setAddresses(""));
                  }}
                >
                  优选 IP
                </button>
              )}
            <button
              className="error-text"
              onClick={() => {
                setDetails(menu.id);
                setMenu(null);
              }}
            >
              删除…
            </button>
        </div>
      )}
      <Modal
        open={!!chain}
        onClose={() => setChain(null)}
        title="链式代理"
        description="按顺序选择节点：Mac → 第一跳 → 最终出口。参数始终从原始节点读取。"
        footer={
          <>
            <Button type="button" disabled={!!chain && chain.nodeIds.length >= 8} onClick={() => chain && setChain({ ...chain, nodeIds: [...chain.nodeIds, ""] })}>添加一跳</Button>
            <Button form="nodes-chain-form" type="submit" variant="default" loading={pendingAction === "save-chain"} disabled={pendingAction !== null}>{pendingAction === "save-chain" ? "保存中…" : "保存链路"}</Button>
          </>
        }
      >
        {chain && (
          <form
            id="nodes-chain-form"
            onSubmit={(e) => {
              e.preventDefault();
              runAction("save-chain", async () => {
                await call("saveChain", chain);
                setChain(null);
              }, "代理链已保存");
            }}
          >
            <Field label="链路名称">
              <Input
                required
                value={chain.name}
                onChange={(e) => setChain({ ...chain, name: e.target.value })}
              />
            </Field>
            {chain.nodeIds.map((id, i) => (
              <div className="chain-hop" key={i}>
                <div className="hop-number">{i + 1}</div>
                <Field
                  label={
                    i === 0
                      ? "第一跳"
                      : i === chain.nodeIds.length - 1
                        ? "最终出口"
                        : `第 ${i + 1} 跳`
                  }
                >
                  <Select
                    required
                    value={id}
                    onValueChange={(value) =>
                      setChain({
                        ...chain,
                        nodeIds: chain.nodeIds.map((n, j) =>
                          j === i ? value : n,
                        ),
                      })}
                  >
                    <option value="">选择节点</option>
                    {data.nodes.map((n) => (
                      <option
                        key={n.id}
                        value={n.id}
                        disabled={chain.nodeIds.includes(n.id) && n.id !== id}
                      >
                        {n.name} · {protocolLabels[n.protocol]}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Button
                  type="button"
                  disabled={i === 0}
                  aria-label="上移"
                  onClick={() => {
                    const ids = [...chain.nodeIds];
                    [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]];
                    setChain({ ...chain, nodeIds: ids });
                  }}
                >
                  <ArrowUp size={15} />
                </Button>
                <Button
                  type="button"
                  disabled={i === chain.nodeIds.length - 1}
                  aria-label="下移"
                  onClick={() => {
                    const ids = [...chain.nodeIds];
                    [ids[i + 1], ids[i]] = [ids[i], ids[i + 1]];
                    setChain({ ...chain, nodeIds: ids });
                  }}
                >
                  <ArrowDown size={15} />
                </Button>
                {chain.nodeIds.length > 2 && (
                  <Button
                    type="button"
                    aria-label="移除此跳"
                    onClick={() =>
                      setChain({
                        ...chain,
                        nodeIds: chain.nodeIds.filter((_, j) => j !== i),
                      })
                    }
                  >
                    <Trash2 size={15} />
                  </Button>
                )}
              </div>
            ))}
            <p className="hint">
              后续跳暂不支持 Hysteria2 / TUIC 的 UDP 拨号。请使用 VLESS、AnyTLS
              或 Snell 出口。QUIC 第一跳后仅支持 AnyTLS / Snell：当前核心 QUIC → VLESS 实测下载不稳定。保存后请测试完整链路。
            </p>
          </form>
        )}
      </Modal>
      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        title="编辑节点"
        description="仅修改本机节点。VPS 节点重新同步时以远程配置为准。"
        wide
        footer={<Button form="nodes-edit-form" type="submit" variant="default">保存节点</Button>}
      >
        {editing && (
          <form
            id="nodes-edit-form"
            onSubmit={(e) => {
              e.preventDefault();
              runAction("save-node", async () => {
                await call("saveNode", editing);
                setEditing(null);
              }, "节点已保存");
            }}
          >
            <div className="form-grid">
              {(
                [
                  { key: "name", label: "名称" },
                  { key: "address", label: "Address" },
                  { key: "port", label: "端口", type: "number" },
                  { key: "sni", label: "TLS Server Name" },
                  { key: "uuid", label: "UUID" },
                  { key: "password", label: "密码 / PSK", type: "password" },
                  { key: "host", label: "WebSocket Host" },
                  { key: "path", label: "WebSocket Path" },
                  { key: "publicKey", label: "Reality 公钥" },
                  { key: "shortId", label: "Reality Short ID" },
                ] as const
              )
                .filter((f) => {
                  if (["name", "address", "port"].includes(f.key)) return true;
                  if (f.key === "sni") return editing.protocol !== "snell";
                  if (f.key === "uuid")
                    return (
                      editing.protocol.startsWith("vless") ||
                      editing.protocol === "tuic"
                    );
                  if (f.key === "password")
                    return !editing.protocol.startsWith("vless");
                  if (f.key === "host" || f.key === "path")
                    return editing.protocol === "vless-ws";
                  return editing.protocol === "vless-reality";
                })
                .map((f) => (
                  <Field key={f.key} label={f.label}>
                    <Input
                      type={"type" in f ? f.type : "text"}
                      required={["name", "address", "port"].includes(f.key)}
                      value={editing[f.key]}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          [f.key]:
                            f.key === "port"
                              ? Number(e.target.value)
                              : e.target.value,
                        })
                      }
                    />
                  </Field>
                ))}
              <Field label="协议">
                <Select
                  value={editing.protocol}
                  onValueChange={(value) =>
                    setEditing({
                      ...editing,
                      protocol: value as ProxyNode["protocol"],
                      access:
                        value === "vless-ws"
                          ? editing.access
                          : "direct",
                    })}
                >
                  {Object.entries(protocolLabels).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
              {editing.protocol === "vless-ws" && (
                <Field
                  label="接入方式"
                  hint="外部 CDN / Argo 节点可标记后使用优选 IP。"
                >
                  <Select
                    value={editing.access}
                    onValueChange={(value) =>
                      setEditing({
                        ...editing,
                        access: value as ProxyNode["access"],
                      })}
                  >
                    <option value="direct">直连</option>
                    <option value="cdn">Cloudflare CDN</option>
                    <option value="argo">Argo Tunnel</option>
                  </Select>
                </Field>
              )}
              {editing.protocol === "snell" ? (
                <Field label="Snell v6 模式">
                  <Select
                    value={editing.snellMode}
                    onValueChange={(value) =>
                      setEditing({
                        ...editing,
                        snellMode: value as ProxyNode["snellMode"],
                      })}
                  >
                    {["default", "unshaped", "unsafe-raw"].map((mode) => (
                      <option key={mode} value={mode}>
                        {mode}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : (
                <Field
                  label="ALPN"
                  hint="多个值用逗号分隔，留空使用协议默认值。"
                >
                  <Input
                    value={editing.alpn.join(",")}
                    onChange={(e) =>
                      setEditing({
                        ...editing,
                        alpn: e.target.value
                          .split(",")
                          .map((x) => x.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                </Field>
              )}
              {!["snell", "vless-reality"].includes(editing.protocol) && (
                <Field
                  label="证书 SHA256 固定指纹"
                  hint="仅用于保留导入和导出参数；sing-box 不支持整张证书指纹，填写后无法执行测试。请使用可信证书。"
                >
                  <Input
                    value={editing.certificatePin}
                    onChange={(e) =>
                      setEditing({ ...editing, certificatePin: e.target.value })
                    }
                  />
                </Field>
              )}
              {editing.protocol === "hysteria2" && (
                <>
                  <Field label="Hysteria2 混淆">
                    <Select
                      value={editing.obfs}
                      onValueChange={(value) =>
                        setEditing({
                          ...editing,
                          obfs: value as ProxyNode["obfs"],
                        })}
                    >
                      <option value="">无</option>
                      <option value="salamander">Salamander</option>
                    </Select>
                  </Field>
                  {editing.obfs && (
                    <Field label="混淆密码">
                      <Input
                        type="password"
                        required
                        value={editing.obfsPassword}
                        onChange={(e) =>
                          setEditing({
                            ...editing,
                            obfsPassword: e.target.value,
                          })
                        }
                      />
                    </Field>
                  )}
                </>
              )}
              <Field label="所属 Tag">
                <Select
                  value={editing.tagId}
                  onValueChange={(value) =>
                    setEditing({ ...editing, tagId: value })}
                >
                  {data.tags
                    .filter((t) => t.kind !== "aggregate")
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                </Select>
              </Field>
              <Field label="TLS">
                <label className="checkbox">
                  <Checkbox
                    
                    checked={editing.tls}
                    onCheckedChange={(checked) =>
                      setEditing({ ...editing, tls: checked })}
                  />
                  启用 TLS
                </label>
              </Field>
              <Field label="证书校验">
                <label className="checkbox">
                  <Checkbox
                    
                    checked={editing.insecure}
                    onCheckedChange={(checked) =>
                      setEditing({ ...editing, insecure: checked })}
                  />
                  跳过证书校验
                </label>
              </Field>
            </div>
          </form>
        )}
      </Modal>
      <Modal
        open={!!tag}
        onClose={() => setTag(null)}
        title="分组设置"
        footer={
          <>
            {data.tags.some((item) => item.id === tag?.id) && (
              <Confirm
                title="删除这个分组？"
                description="同时删除该组节点及引用它们的代理链；聚合组本身不存储节点。"
                onConfirm={async () => {
                  if (!tag) return;
                  await call("delete", { kind: "tags", id: tag.id, confirmAffected: true });
                  setTag(null);
                  setTagId("all");
                }}
              >
                删除分组
              </Confirm>
            )}
            <Button form="nodes-tag-form" type="submit" variant="default" loading={pendingAction === "save-tag"} disabled={pendingAction !== null}>{pendingAction === "save-tag" ? "保存中…" : "保存分组"}</Button>
          </>
        }
      >
        {tag && (
          <form
            id="nodes-tag-form"
            onSubmit={(e) => {
              e.preventDefault();
              runAction("save-tag", async () => {
                await call("saveTag", tag);
                setTagId(tag.id);
                setTag(null);
              }, "分组已保存");
            }}
          >
            <Field label="名称">
              <Input
                required
                value={tag.name}
                onChange={(e) => setTag({ ...tag, name: e.target.value })}
              />
            </Field>
            <Field label="类型">
              <Select
                value={tag.kind}
                onValueChange={(value) =>
                  setTag({ ...tag, kind: value as Tag["kind"] })}
              >
                <option value="manual">手动分组</option>
                <option value="subscription">外部订阅</option>
                <option value="aggregate">动态聚合</option>
              </Select>
            </Field>
            {tag.kind === "subscription" && (
              <Field label="订阅 URL">
                <Input
                  type="url"
                  required
                  value={tag.url}
                  onChange={(e) => setTag({ ...tag, url: e.target.value })}
                />
              </Field>
            )}
            {tag.kind === "aggregate" && (
              <Field
                label="映射 Tag"
                hint="节点保持原始 ID，新增、编辑和删除会自动反映。"
              >
                {data.tags
                  .filter((t) => t.id !== tag.id)
                  .map((t) => (
                    <label className="checkbox" key={t.id}>
                      <Checkbox
                        
                        checked={tag.tagIds.includes(t.id)}
                        onCheckedChange={(checked) =>
                          setTag({
                            ...tag,
                            tagIds: checked
                              ? [...tag.tagIds, t.id]
                              : tag.tagIds.filter((id) => id !== t.id),
                          })}
                      />
                      {t.name}
                    </label>
                  ))}
              </Field>
            )}

          </form>
        )}
      </Modal>
      <Modal
        open={importText !== null}
        onClose={() => setImportText(null)}
        title="导入节点"
        description="支持分享链接、V2Ray Base64 和 Mihomo YAML。"
        footer={
          <>
            <Button type="button" loading={pendingAction === "import-file"} disabled={pendingAction !== null} onClick={() => runAction("import-file", async () => { const text = await call<string | null>("importFile"); if (text) setImportText(text); })}>从文件读取</Button>
            <Button form="nodes-import-form" type="submit" variant="default" loading={pendingAction === "import"} disabled={pendingAction !== null}>{pendingAction === "import" ? "导入中…" : "导入"}</Button>
          </>
        }
      >
        {importText !== null && (
          <form
            id="nodes-import-form"
            onSubmit={(e) => {
              e.preventDefault();
              runAction("import", async () => {
                let target = currentTag;
                if (!target || target.kind === "aggregate") {
                  target = data.tags.find((t) => t.kind === "manual");
                  if (!target) {
                    target = {
                      id: randomUUID(),
                      name: "手动导入",
                      kind: "manual",
                      tagIds: [],
                      url: "",
                    };
                    await call("saveTag", target);
                  }
                }
                await call("importSubscription", {
                  tagId: target.id,
                  text: importText,
                  replace: false,
                });
                setTagId(target.id);
                setImportText(null);
              }, "节点已导入");
            }}
          >
            <Field label="节点内容">
              <Textarea
                required
                rows={10}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder="粘贴节点分享链接或订阅内容"
              />
            </Field>
          </form>
        )}
      </Modal>
      <Modal
        open={!!details}
        onClose={() => setDetails(null)}
        title="详情与测试结果"
        wide
        footer={details ? (
          <Confirm
            title="删除此项？"
            description={isChain
              ? "删除保存的代理链，原始节点保留。"
              : `删除节点将影响这些链路：${data.chains.filter((item) => item.nodeIds.includes(details)).map((item) => item.name).join("、") || "无"}。确认后会同时删除受影响链路。`}
            onConfirm={async () => {
              await call("delete", { kind: isChain ? "chains" : "nodes", id: details, confirmAffected: true });
              setDetails(null);
            }}
          >
            删除{isChain ? "链路" : "节点"}
          </Confirm>
        ) : undefined}
      >
        {details && (
          <>
            <h3>{subjects.find((n) => n.id === details)?.name}</h3>
            {data.results.filter(
              (r) =>
                r.subjectId === details &&
                r.kind === (isChain ? "chain" : "node"),
            ).length ? (
              data.results
                .filter(
                  (r) =>
                    r.subjectId === details &&
                    r.kind === (isChain ? "chain" : "node"),
                )
                .map((r) => (
                  <div className="result-detail" key={r.sourceId}>
                    <strong>
                      {r.sourceId === "local"
                        ? "Mac 本机"
                        : data.vps.find((v) => v.id === r.sourceId)?.name ||
                          r.sourceId}
                    </strong>
                    <p>
                      {r.latencyMs?.toFixed(0) ?? "—"} ms ·{" "}
                      {r.speedMBps?.toFixed(2) ?? "—"} MB/s
                    </p>
                    {r.error && <p className="error-text">{r.error}</p>}
                    {r.hops?.map((h, i) => (
                      <div key={h.nodeId} className="hop-result">
                        <Badge tone={h.state === "blocked" ? undefined : h.ok ? "good" : "bad"}>
                          第 {i + 1} 跳 · {h.state === "blocked" ? "未测试" : h.ok ? "通过" : "失败"}
                        </Badge>
                        <span>
                          {data.nodes.find((n) => n.id === h.nodeId)?.name}
                        </span>
                        <small>
                          {h.error || `${h.latencyMs?.toFixed(0)} ms`}
                        </small>
                      </div>
                    ))}
                    <small className="muted">
                      {new Date(r.testedAt).toLocaleString()}
                    </small>
                  </div>
                ))
            ) : (
              <p className="quiet">尚未测试。请在节点操作菜单中发起测试。</p>
            )}

          </>
        )}
      </Modal>
      <Modal
        open={!!optimizing}
        onClose={() => setOptimizing(null)}
        title="优选 IP"
        description="直接探测当前 CDN / Argo 域名：固定候选 IP，保留 SNI 和 Host，不经过 VLESS 或 WARP。下载速度沿用第一阶段 CFST 结果。"
        wide
        footer={
          <>
            <Button loading={pendingAction === "candidate-ips"} disabled={pendingAction !== null || !ipStatus?.latest} onClick={() => runAction("candidate-ips", async () => { const status = await call<CloudflareIPStatus>("cloudflareIPStatus"); setIpStatus(status); setAddresses(status.latest?.candidates.map((item) => item.address).join("\n") || ""); })}>载入已保存候选 IP</Button>
            <Button variant="default" loading={!!activeOptTask && ["queued", "running", "cancelling"].includes(activeOptTask.state)} disabled={!addresses.trim() || pendingAction !== null || (!!activeOptTask && ["queued", "running", "cancelling"].includes(activeOptTask.state))} onClick={() => { runAction("optimize", async () => { const id = await call<string>("optimize", { nodeId: optimizing!.id, addresses: addresses.trim().split(/\s+/), sourceId: displaySource }); setOptTask(id); setOptHistoryTaskId(id); }, "Cloudflare Edge 接入测试已加入任务中心"); }}>测试当前节点</Button>
          </>
        }
      >
        {optimizing && (
          <div className="grid gap-4">
            <Field label="候选地址，每行一个">
              <Textarea rows={4} value={addresses} onChange={(event) => setAddresses(event.target.value)} />
            </Field>
            {optHistory.length > 0 && (
              <Field label="历史测试记录">
                <Select value={optHistoryTaskId || optHistory[optHistory.length - 1].id} onValueChange={setOptHistoryTaskId}>
                  {optHistory.map((task) => {
                    const report = task.output as OptimizationReport;
                    return <option key={task.id} value={task.id}>{new Date(report.testedAt).toLocaleString()} · {report.sourceName} · {report.results?.length || 0} 个结果 · {task.state === "success" ? "完成" : task.state === "failed" ? "失败" : "执行中"}</option>;
                  })}
                </Select>
              </Field>
            )}
            {selectedOptTask && optReport && (
              <div className="grid gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm text-muted-foreground">{optReport.nodeName} · {optReport.targetHost || optReport.sourceName} · {new Date(optReport.testedAt).toLocaleString()}</span>
                  <Badge tone={optReport.resultStatus === "partial" ? "blue" : selectedOptTask.state === "success" ? "good" : selectedOptTask.state === "failed" ? "bad" : "blue"}>{optReport.resultStatus === "partial" ? "部分可达" : selectedOptTask.state === "success" ? "已完成" : selectedOptTask.state === "failed" ? "失败" : "执行中"}</Badge>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-md border p-3"><div className="text-xl font-semibold tabular-nums">{optResults.length}</div><div className="text-xs text-muted-foreground">已测试 IP</div></div>
                  <div className="rounded-md border p-3"><div className="text-xl font-semibold tabular-nums">{successfulOptResults.length}</div><div className="text-xs text-muted-foreground">HTTP 200</div></div>
                  <div className="rounded-md border p-3"><div className="text-xl font-semibold tabular-nums">{bestOptResult?.latencyMs?.toFixed(0) || "—"} <span className="text-xs font-normal">ms</span></div><div className="text-xs text-muted-foreground">最佳首字节响应</div></div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Select className="inline-select" value={optSort} onValueChange={(value) => setOptSort(value as "speed" | "latency")}>
                      <option value="latency">按响应时间排序</option>
                      <option value="speed">按 CFST 下载速度排序</option>
                    </Select>
                    <Select className="inline-select" value={optFilter} onValueChange={(value) => setOptFilter(value as "all" | "success" | "partial" | "failed")}>
                      <option value="all">全部结果</option>
                      <option value="success">HTTP 200</option>
                      <option value="partial">HTTP 非 200 / 部分成功</option>
                      <option value="failed">连接失败</option>
                    </Select>
                  </div>
                  <span className="text-xs text-muted-foreground">共 {optResults.length} 条 · 部分结果 {partialOptResults.length} 条</span>
                </div>
                <div className="overflow-hidden rounded-lg border">
                  <div className="grid grid-cols-[36px_minmax(110px,1fr)_55px_55px_65px_55px_72px] gap-2 border-b bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                    <span>排名</span><span>IP / CFST</span><span className="text-right">TCP</span><span className="text-right">TLS</span><span className="text-right">响应</span><span className="text-right">HTTP</span><span className="text-right">操作</span>
                  </div>
                  <div className="max-h-[320px] overflow-y-auto">
                    {sortedOptResults.map((result, index) => {
                      const status = candidateStatus(result);
                      const isBest = status === "success" && result.address === bestOptResult?.address;
                      const canApply = status !== "failed" && result.latencyMs !== null && (result.httpStatus == null || result.httpStatus === 200);
                      return <div key={result.address} className="grid grid-cols-[36px_minmax(110px,1fr)_55px_55px_65px_55px_72px] items-center gap-2 border-b px-3 py-2.5 text-sm last:border-b-0">
                        <span className="font-medium tabular-nums text-muted-foreground">{optSort === "latency" && index < 3 && status === "success" ? ["🥇", "🥈", "🥉"][index] : "#" + (index + 1)}</span>
                        <div className="min-w-0">
                          <div className="truncate font-mono text-xs">{result.address}</div>
                          <div className="truncate text-[10px] text-muted-foreground">{result.speedMBps == null ? "CFST 速度 —" : "CFST " + result.speedMBps.toFixed(2) + " MB/s"}{result.cfstLatencyMs == null ? "" : " · " + result.cfstLatencyMs.toFixed(0) + " ms"}{result.cfstLossRate == null ? "" : " · 丢包 " + (result.cfstLossRate * 100).toFixed(0) + "%"}</div>
                          {isBest && <Badge tone="good">最佳响应</Badge>}
                          {result.error && <div className="truncate text-xs text-destructive" title={result.error}>{result.error}</div>}
                        </div>
                        <span className="text-right tabular-nums">{result.tcpMs == null ? "—" : result.tcpMs.toFixed(0) + " ms"}</span>
                        <span className="text-right tabular-nums">{result.tlsMs == null ? "—" : result.tlsMs.toFixed(0) + " ms"}</span>
                        <span className="text-right tabular-nums font-medium">{result.latencyMs == null ? "—" : result.latencyMs.toFixed(0) + " ms"}</span>
                        <span className="text-right tabular-nums">{result.httpStatus ?? "—"}</span>
                        <div className="text-right">{canApply ? <Button size="sm" loading={pendingAction === "apply-ip-" + result.address} disabled={pendingAction !== null} onClick={() => runAction("apply-ip-" + result.address, () => call("applyIP", { nodeId: optimizing.id, address: result.address }), "Address 已更新")}>应用</Button> : <Badge tone="bad">失败</Badge>}</div>
                      </div>;
                    })}
                    {sortedOptResults.length === 0 && <div className="p-6 text-center text-sm text-muted-foreground">暂无符合条件的测试结果</div>}
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">TCP / TLS 为连接阶段耗时；响应为 HTTP 首字节时间（TTFB）。CFST 下载速度来自第一阶段扫描，不是本阶段重复下载测得。</p>
              </div>
            )}
            {optTask && activeOptTask && ["queued", "running", "cancelling"].includes(activeOptTask.state) && <p className="text-xs text-muted-foreground">测试任务正在执行，结果会持续保存；关闭此窗口不会中断测试。</p>}
          </div>
        )}
      </Modal>
        </TabsContent>
      </Tabs>
    </>
  );
}

