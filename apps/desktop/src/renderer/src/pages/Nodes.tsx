import { RouteHint } from "../components/NetworkRoutes";
import { useNodeWidths } from "../components/NodeWidths";
import { isTaskActive, usePageTasks } from "../components/PageTasks";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../components/ui/tabs";
import { SubscriptionExport, type SubscriptionExportRequest } from "../components/SubscriptionExport";
import VpnGate from "../components/VpnGate";
import Warp from "./Warp";
import UrNetwork from "./UrNetwork";
import { ShareNodeModal } from "../components/ShareNodeModal";
import { createPortal } from "react-dom";
import { Star, Globe, Cloud, AlertTriangle } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { randomUUID } from "../utils";
import { Plus, MoreHorizontal, ArrowUp, ArrowDown, ArrowUpDown, Download, Upload, RefreshCw, Gauge, Activity, Workflow, Search, Pencil, Share2, Trash2, Layers, Tag as TagIcon, Rss, Server } from "lucide-react";
import { isProxyProtocol, validateChain, formatWireGuardConfig, nodeSchema, parseWireGuardConfig, preferredIPConnection, resolveTag, type Chain, type ProxyNode, type Tag, type TestResult } from "@gungun/domain";
import { detectImport, subscriptionURL } from "./subscription-url";
import { dnsEditor, dnsPresets } from "./wireguard-dns";
import { nodeComparator, type NodeSort } from "./node-sort";
import { useApp } from "../api";
import { Badge, Button, Confirm, Empty, Field, Modal, PageHeader, protocolLabels, Checkbox, Select, Input, Table, TableHeader, TableRow, TableHead, TableBody, TableCell, Textarea } from "../components/ui";
const regionNames = new Intl.DisplayNames("zh-CN",{type:"region"});
function warpDetail(m:NonNullable<ProxyNode["masque"]>) {
  const country=m.geo?.country??m.country;
  const label=country && /^[A-Z]{2}$/.test(country) ? regionNames.of(country)+" "+country : "地区未核实";
  const ip=m.geo?.ip??m.exit;
  if(!ip)return "未获取出口 IP";
  return "出口 "+ip+" · "+label+" · "+(m.geo?.provider??"Trace")+(m.geo && m.exit && m.exit!==ip?" · Trace "+m.exit:"");
}
const clientLabels: Record<string, string> = { ...protocolLabels, vmess: "VMess", trojan: "Trojan", http: "HTTP", https: "HTTPS", socks5: "SOCKS5" };
const nodeProtocolLabel = (protocol: ProxyNode["protocol"]) =>
  protocol === "masque" ? "MASQUE" : protocol === "wireguard" ? "WireGuard" : clientLabels[protocol];

export default function Nodes({visit, deploy, visible:pageVisible, openIPs}:{
  visit?:{tag:string}; deploy:(id:string)=>void; visible:boolean; openIPs:(id:string)=>void;
}) {
  const { data, call, run, setTaskPanel } = useApp();
  const pageTasks = usePageTasks();
  const widths = useNodeWidths();
  const [tagId, changeGroup] = useState("all");
  const [sourceIds, setSourceIds] = useState(["local"]);
  const [displaySource, setDisplaySource] = useState(() => data?.nodeTests?.[0]?.items[0]?.sourceId ?? "local");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const updateSearch = (value: string) => {
    setSearch(value);
    setSelectedIds([]);
  };
  const [sort, setSort] = useState<NodeSort>("name");
  const [manage, setManage] = useState("");
  const [focus, setFocus] = useState("");
  const [groupPicker, pickGroup] = useState(false);
  const [favorites, setFavorites] = useState(() => new Set<string>((localStorage.getItem("favoriteNodes") || "").split(",").filter(Boolean)));
  const table = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<string,{search:string;sort:NodeSort;top:number}>());
  const setTagId = (id:string) => {
    positions.current.set(tagId,{search,sort,top:table.current?.scrollTop ?? 0});
    const old = positions.current.get(id);
    changeGroup(id);
    updateSearch(old?.search ?? "");
    setSort(old?.sort ?? "name");
    setManage("");
    setFocus("");
    setMenu(null);
  };
  useEffect(() => {
    if (visit) { setTagId(visit.tag); updateSearch(""); }
  }, [visit]);
  useEffect(()=>{
    if (table.current) table.current.scrollTop = positions.current.get(tagId)?.top ?? 0;
  },[tagId]);
  const urIds = new Set(data?.urKeys.map(k=>k.id));
  const urSource = tagId === "ur-source";
  const favoriteSource = tagId === "favorites";
  const scoped = favoriteSource || urSource;
  const visibleHealthIds = pageVisible && urSource && (manage === "ur-source" || displaySource === "local")
    ? data?.urKeys.filter(k=>k.occupied &&
      data.nodes.some(n=>n.id===k.id) && !data.tasks.some(t=>t.id===k.taskId && isTaskActive(t))).map(k=>k.id).join(",") : "";
  useEffect(()=>{
    if (!visibleHealthIds) return;
    const check = () => {
      if (document.hidden) return;
      for(const id of visibleHealthIds.split(",")) void call("urHealth",id).catch(()=>undefined);
    };
    check();
    const timer = setInterval(check,300000);
    return ()=>clearInterval(timer);
  },[visibleHealthIds,call]);
  const [editing, setEditing] = useState<ProxyNode | null>(null);
  const [wireGuardConfig, setWireGuardConfig] = useState("");
  const dns = dnsEditor(wireGuardConfig);
  const closeNodeEditor = () => {
    setEditing(null);
    setWireGuardConfig("");
  };
  const [chain, setChain] = useState<Chain | null>(null);
  const [tag, setTag] = useState<Tag | null>(null);
  const [importText, updateImportText] = useState<string | null>(null);
  const [importOverride, setImportOverride] = useState<"proxy" | "subscription">();
  const setImportText = (text: string | null) => {
    setImportOverride(undefined);
    updateImportText(text);
  };
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(
    null,
  );
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [shareNodeId, setShareNodeId] = useState<string | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!menu) {
      setMenuPos(null);
      return;
    }
    const rect = menuRef.current?.getBoundingClientRect();
    const width = rect?.width ?? 220;
    const height = rect?.height ?? 280;
    setMenuPos({
      left: Math.max(8, Math.min(menu.x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(menu.y, window.innerHeight - height - 8)),
    });
  }, [menu]);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [exportRequest, setExportRequest] = useState<SubscriptionExportRequest | null>(null);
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

  if (!data) return null;
  const detected = detectImport(importText ?? "", importOverride);
  const subscription = detected?.proxy ? undefined : detected?.url;
  const editingProxy = editing && isProxyProtocol(editing.protocol);
  const existingSubscription = subscription && data.tags.find(t =>
    t.kind === "subscription" && subscriptionURL(t.url)?.href === subscription.href);
  const isChain = tagId === "chains";
  let nodes: ProxyNode[] = [];
  try {
    nodes = scoped ? data.nodes.filter(n => favoriteSource ? favorites.has(n.id) : urIds.has(n.id) || data.tags.some(t=>t.id===n.tagId && t.name==="ur.io" && t.kind==="manual"))
      : resolveTag(isChain ? "all" : tagId, data.nodes, data.tags);
    if (focus) nodes = nodes.filter(n=>n.masque?.accountId===focus);
  } catch {
    nodes = [];
  }
  const subjects: (ProxyNode | Chain)[] = isChain ? data.chains : nodes;
  const results = new Map<string, TestResult>();
  for (const r of data.results) {
    if (r.kind === (isChain ? "chain" : "node") && r.sourceId === displaySource && !results.has(r.subjectId))
      results.set(r.subjectId, r);
  }
  function sortHeader(label: string, asc: NodeSort, desc: NodeSort, first: NodeSort) {
    const order = sort === asc ? "ascending" : sort === desc ? "descending" : "none";
    const Icon = sort === asc ? ArrowUp : sort === desc ? ArrowDown : ArrowUpDown;
    const next = sort === asc ? desc : sort === desc ? asc : first;
    return (
      <TableHead aria-sort={order}>
        <button type="button" className={`inline-flex cursor-pointer items-center gap-1 hover:text-primary ${order === "none" ? "" : "text-primary"}`}
          title={label + (next === asc ? "从低到高" : "从高到低")}
          onClick={() => setSort(next)}>
          {label}<Icon size={13} aria-hidden />
        </button>
        {widths.handle(first === "latency" ? "latency" : "speed", label)}
      </TableHead>
    );
  }
  const query = search.trim().toLowerCase();
  const nodeById = new Map(data.nodes.map((node) => [node.id, node]));
  const matchesNode = (node: ProxyNode) =>
    [node.name, node.address + ":" + node.port, node.protocol, nodeProtocolLabel(node.protocol), node.masque ? warpDetail(node.masque) : ""]
      .some((value) => value.toLowerCase().includes(query));
  const visible = subjects
    .filter((n) => {
      if (!query) return true;
      if (!("nodeIds" in n)) return matchesNode(n);
      return n.name.toLowerCase().includes(query) || n.nodeIds.some((id) => {
        const node = nodeById.get(id);
        return node && matchesNode(node);
      });
    })
    .sort(nodeComparator(sort, results));
  const currentTag = data.tags.find((t) => t.id === tagId && t.id !== "warp");
  const manualTag = data.tags.find(t => t.kind === "manual" && t.id !== "warp" && t.name !== "ur.io");
  const visibleIds = new Set(visible.map((subject) => subject.id));
  const checkedIds = selectedIds.filter((id) => visibleIds.has(id));
  const selectedCount = checkedIds.length;
  const allSelected = visible.length > 0 && selectedCount === visible.length;
  const partialSelection = selectedCount > 0 && !allSelected;
  const batchSubjectIds = selectedCount ? checkedIds : query || scoped || focus ? [...visibleIds] : undefined;
  const scopeLabel = selectedCount ? `已选 ${selectedCount} / ${visible.length} 项`
    : query ? `匹配 ${visible.length} / ${subjects.length} 项` : `本组 ${subjects.length} 项`;
  const openExport = () => {
    const groupName = currentTag?.name || (isChain ? "代理链路" : "所有节点");
    setExportRequest({
      tagId: scoped ? "all" : tagId, format: "mihomo", subjectIds: batchSubjectIds,
      groupName: batchSubjectIds ? scopeLabel : groupName,
    });
  };
  const activeTests = (data.nodeTests ?? []).flatMap((progress) => {
    const task = data.tasks.find((task) => task.id === progress.taskId);
    return task && isTaskActive(task) ? [{ progress, task }] : [];
  });
  const rowTests = new Map<string, { label: string; speed: boolean }>();
  for (const { progress, task } of activeTests) {
    if (progress.kind !== (isChain ? "chain" : "node")) continue;
    for (const item of progress.items) {
      if (item.sourceId !== displaySource || item.state === "completed") continue;
      rowTests.set(item.subjectId, {
        label: task.state === "cancelling" ? "正在取消…" : item.state === "running" ? "测试中…" : "等待测试…",
        speed: progress.speed,
      });
    }
  }
  const testDisabled = activeTests.length > 0 || pendingAction !== null || sourceIds.length === 0;
  const test = (speed: boolean, subjectIds?: string[]) => {
    if (testDisabled) return;
    runAction(speed ? "test-speed" : "test-latency", async () => {
      await call("test", { tagId: scoped ? "all" : tagId, sourceIds, speed, subjectIds });
      if (!sourceIds.includes(displaySource)) setDisplaySource(sourceIds[0]);
    });
  };
  const addNode = () => {
    let target = currentTag;
    if (!target || target.kind === "aggregate")
      target = manualTag;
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
  const editSubject = (subject: ProxyNode | Chain) => {
    if ("nodeIds" in subject) setChain(subject);
    else {
      setWireGuardConfig(subject.wireguard ? formatWireGuardConfig(subject) : "");
      setEditing(subject);
    }
  };
  let chainError = "";
  if (chain && chain.nodeIds.every(Boolean)) {
    try {
      validateChain(chain, data.nodes);
    } catch (error) {
      chainError = error instanceof Error ? error.message : "链路无效";
    }
  }
  const kind = isChain ? "chain" : "node";
  const root = data.policy?.groups.find(g => g.id === "default");
  const selected = data.activeProxy?.kind === "policy" && root?.strategy === "select" && !root.gate
    ? root.selected : undefined;
  const activeId = data.activeProxy?.kind === kind ? data.activeProxy.id
    : selected?.startsWith(kind + ":") ? selected.slice(kind.length + 1) : undefined;
  const activate = (id: string) => {
    if (pendingAction || id === activeId) return;
    runAction(`activate:${id}`, () => call("activateProxy", { kind, id }));
  };
  const renderUrNode = (id: string) => {
    const node = nodeById.get(id);
    if (!node) return null;
    const endpoint = nodeProtocolLabel(node.protocol) + " · " + node.address + ":" + node.port;
    const result = data.results.find(r => r.kind === "node" && r.subjectId === id && r.sourceId === "local");
    const status = result?.health?.state ?? (result?.error ? "失败" : result?.latencyMs != null ? "正常" : "未检测");
    const active = activeId === id;
    return (
      <div className="mt-2 flex flex-wrap items-center gap-3 border-t pt-2">
        <div className="min-w-0 flex-[1_1_160px]">
          <strong className="block truncate" title={node.name}>{node.name}</strong>
          <span className="block truncate text-xs text-muted-foreground" title={endpoint}>{endpoint}</span>
        </div>
        <span className="text-xs tabular-nums text-muted-foreground" title={result && new Date(result.testedAt).toLocaleString()}>
          本机 · {status}{result?.latencyMs != null && ` ${result.latencyMs.toFixed(0)} ms`}
          {result?.speedMBps != null && (!result.error || result.health) &&
            ` · ${result.speedMBps.toFixed(2)} MB/s${result.health && (status === "历史" || result.speedAt !== result.lastSuccess) ? " · 历史" : ""}`}
        </span>
        <div className="ml-auto flex shrink-0 gap-1">
          <Button size="sm" variant="ghost" onClick={() => setDetails(id)}>详情</Button>
          <Button size="sm" variant={active ? "default" : "outline"} aria-pressed={active}
            loading={pendingAction === "activate:" + id} disabled={pendingAction !== null}
            onClick={() => activate(id)}>{active ? "当前" : "选用"}</Button>
        </div>
      </div>
    );
  };
  const menuSubject = subjects.find((n) => n.id === menu?.id);
  const host = data.vps.find(v=>"vps-"+v.id===tagId);
  const urRunning = data.urKeys.some(k=>data.tasks.some(t=>t.id===k.taskId && isTaskActive(t)));
  const sourceGroups = [
    {id:"all",name:"所有节点"},{id:"favorites",name:"收藏"},{id:"chains",name:"链式代理"},
    {id:"ur-source", name:urRunning ? "ur.io · 筛选中" : "ur.io"}, {id:"warp",name:"WARP"},
    ...data.tags.filter(t=>t.id!=="warp" && !(t.kind==="manual" && t.name==="ur.io"))
      .sort((a,b)=>["vps","subscription","manual","aggregate"].indexOf(a.kind)-["vps","subscription","manual","aggregate"].indexOf(b.kind))
  ];
  const showResults = (id?:string) => {
    setFocus(id??""); setManage(""); updateSearch("");
    if (urSource) setDisplaySource("local");
    table.current?.closest(".page-panel")?.scrollTo(0,0);
  };
  const updates = new Map<string, (typeof data.tasks)[number]>();
  for (const task of data.tasks) {
    if (task.subscriptionId) updates.set(task.subscriptionId, task);
  }
  const update = updates.get(tagId);
  const activeSubscriptionUpdate = !!update && isTaskActive(update);
  return (
    <>
      <PageHeader
        title="节点中心"
        description="按来源管理节点与订阅，勾选节点可加入代理组。"
        actions={manage ? <RouteHint name="本机检测" /> :
          <>
            <VpnGate />
            <Button
              variant="outline"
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
              <Plus size={14} />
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
              <Plus size={14} />
              {isChain ? "创建链路" : "添加节点"}
            </Button>
          </>
        }
      />
      <Tabs
        value={tagId}
        onValueChange={(value) => setTagId(String(value))}
        orientation="vertical"
        className="nodes-layout"
        style={widths.style}
      >
        <aside className="nodes-groups-panel">
          <div className="nodes-groups-heading">来源与分组</div>
          <TabsList variant="default" className="node-groups-list" aria-label="节点分组">
        {sourceGroups.map((t) => (
          <TabsTrigger key={t.id} value={t.id} className="node-group-trigger">
            <span className="node-group-icon" aria-hidden="true">
              {updates.get(t.id)?.state === "failed" ? <AlertTriangle size={16} className="error-text" /> :
              t.id === "favorites" ? <Star size={14}/> : t.id==="ur-source" ? <Globe size={14}/> : t.id==="warp" ? <Cloud size={14}/> :
              t.id === "all" ? <Layers size={14} /> :
                t.id === "chains" ? <Workflow size={14} /> :
                  data.tags.find((tag) => tag.id === t.id)?.kind === "subscription" ? <Rss size={14} /> :
                    data.tags.find((tag) => tag.id === t.id)?.kind === "aggregate" ? <Layers size={14} /> :
                      data.tags.find((tag) => tag.id === t.id)?.kind === "vps" ? <Server size={14} /> :
                        <TagIcon size={14} />}
            </span>
            <span className="node-group-name" title={t.name}>{t.name}</span>
            <small className="node-group-count">
              {t.id === "favorites" ? data.nodes.filter(n=>favorites.has(n.id)).length :
                t.id==="ur-source" ? data.nodes.filter(n=>urIds.has(n.id) || data.tags.some(tag=>tag.id===n.tagId && tag.name==="ur.io" && tag.kind==="manual")).length :
                t.id === "all"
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
          {widths.handle("groups", "分组")}
        </aside>
        <TabsContent value={tagId} className="nodes-main">
          {(urSource || tagId==="warp") && <div className="mb-4 flex flex-wrap items-center gap-2">
            <div className="workspace-switch">
              <Button variant="ghost" size="sm" aria-pressed={!manage} onClick={()=>showResults()}>节点列表</Button>
              <Button variant="ghost" size="sm" aria-pressed={!!manage} onClick={()=>setManage(tagId)}>
                {urSource ? "自动筛选与 Key 管理" : "生成节点与账户管理"}
              </Button>
            </div>
            {focus && !manage && <Button size="sm" onClick={()=>showResults()}>本次结果 · 显示全部</Button>}
            {urSource && !manage && <span className="muted text-xs">Mac 本机每 5 分钟检测 · 双击查看详情</span>}
          </div>}
          {host && <div className="mb-3 flex flex-wrap gap-2">
            <Button size="sm" onClick={()=>deploy(host.id)}>部署配置</Button>
            <Button size="sm" loading={pendingAction==="sync" || data.tasks.some(t=>t.vpsId===host.id && t.type==="手动同步 VPS 节点" && isTaskActive(t))}
              onClick={()=>runAction("sync",()=>pageTasks.submit("syncVps",host.id))}>同步节点</Button>
          </div>}
          <div hidden={manage!=="ur-source"}><UrNetwork visible={pageVisible && manage==="ur-source"} renderNode={renderUrNode}/></div>
          <div hidden={manage!=="warp"}><Warp visible={pageVisible && manage==="warp"} openNodes={showResults}/></div>
          <div hidden={!!manage}>

      <div className="toolbar wrap">
        <div className="search">
          <Search size={14} />
          <Input
            aria-label="搜索节点"
            value={search}
            placeholder={isChain ? "搜索链路或途经节点" : "名称、地址或协议"}
            type="search"
            onChange={(e) => updateSearch(e.target.value)}
          />
        </div>
        <Select
          className="inline-select w-auto min-w-32"
          value={sort}
          onValueChange={(value) => setSort(value as typeof sort)}
          aria-label="排序"
        >
          <option value="name">按名称</option>
          <option value="latency">真延迟从低到高</option>
          <option value="latency-desc">真延迟从高到低</option>
          <option value="speed">速度从高到低</option>
          <option value="speed-asc">速度从低到高</option>
        </Select>
        <span className="grow" />
        {currentTag?.kind === "subscription" && (
          update?.state === "failed" ? (
            <Button className="error-text" title="查看失败原因并重试" onClick={() => setTaskPanel(update.id)}>
              <AlertTriangle size={14} /> 更新失败
            </Button>
          ) : (
            <Button loading={activeSubscriptionUpdate}
              onClick={() => void run(() => pageTasks.submit("updateSubscription", currentTag.id))}>
              {activeSubscriptionUpdate ? "更新中" : <><RefreshCw size={14} /> 更新订阅</>}
            </Button>
          )
        )}
        {currentTag && tagId !== "warp" && currentTag.kind !== "vps" && (
          <Button variant="ghost" onClick={() => setTag(currentTag)}>
            <Pencil size={14} />
            分组设置
          </Button>
        )}
        <div className="flex items-center gap-1">
          <Button size="sm" variant="outline"
            onClick={() => {
              void test(false, batchSubjectIds);
            }}
            loading={activeTests.some(({ progress }) => !progress.speed) || pendingAction === "test-latency"}
            disabled={!visible.length || testDisabled}
          >
            <Activity size={14} />
            测延迟
          </Button>
          <Button size="sm" variant="outline"
            onClick={() => {
              void test(true, batchSubjectIds);
            }}
            loading={activeTests.some(({ progress }) => progress.speed) || pendingAction === "test-speed"}
            disabled={!visible.length || testDisabled}
          >
            <Gauge size={14} />
            测速
          </Button>
          {!isChain && (
            <Button size="sm" variant="secondary" onClick={() => setImportText("")}>
              <Upload size={14} />
              导入
            </Button>
          )}
          <Button variant="ghost" size="sm" disabled={!visible.length || pendingAction !== null} onClick={openExport}>
            <Download size={14} />导出
          </Button>
        </div>
      </div>
      <div className="test-toolbar">
        <div className="actions">
          <span className="muted text-xs">{scopeLabel} · 并发 {data.settings.concurrency}</span>
          {selectedCount > 0 && <>
            <Button size="sm" disabled={!!data.policyDraft} title={data.policyDraft ? "请先处理代理组草稿" : undefined} onClick={()=>pickGroup(true)}>加入代理组</Button>
            {!isChain && <Button size="sm" disabled={selectedCount > 8 || pendingAction !== null}
              title="按勾选顺序排列，最多 8 跳"
              onClick={() => setChain({
                id: randomUUID(), name: "新链路",
                nodeIds: selectedCount === 1 ? [checkedIds[0], ""] : checkedIds,
              })}>
              <Workflow size={14} />{selectedCount > 8 ? "最多 8 跳" : "用所选节点组链"}
            </Button>}
            <Button size="sm" variant="ghost" onClick={() => setSelectedIds([])}>取消选择</Button>
          </>}
        </div>
      </div>
      {activeTests.map(({ task, progress }) => (
        <div key={task.id} className="flex items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
          <span role="status">
            {task.state === "cancelling" ? "正在取消测试" : "节点测试"}
            {" · 已完成 "}{progress.items.filter((item) => item.state === "completed").length} / {progress.items.length}
          </span>
          <Button size="sm" variant="ghost" disabled={task.state === "cancelling" || pendingAction !== null}
            onClick={() => runAction("cancel-test", () => call("cancelTask", { id: task.id }))}>
            取消测试
          </Button>
        </div>
      ))}
      {data.vps.length > 0 && <div className="source-toolbar">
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
          className="inline-select w-auto min-w-32"
          aria-label="显示来源"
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
      </div>}
      {exportRequest && <SubscriptionExport request={exportRequest} close={() => setExportRequest(null)} onImported={() => {
        setExportRequest(null);
        setTagId("all");
      }} />}
      {visible.length ? (
        <div ref={table} className="table-wrap [&>[data-slot=table-container]]:overflow-visible">
          <Table className="node-table">
            <colgroup>
              <col style={{width: 40}} />
              {["current", "name", "address", "latency", "speed"].map(key =>
                <col key={key} style={{width: "var(--nodes-" + key + ")"}} />
              )}
              <col />
            </colgroup>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10 text-center">
                  <Checkbox
                    aria-label={query ? "全选搜索结果" : isChain ? "全选当前链路" : "全选当前分组节点"}
                    checked={allSelected}
                    indeterminate={partialSelection}
                    onCheckedChange={(checked) =>
                      setSelectedIds(checked ? [...visibleIds] : [])
                    }
                  />
                </TableHead>
                <TableHead>当前选择{widths.handle("current", "当前选择")}</TableHead>
                <TableHead>{isChain ? "链路名称" : "节点名称"}{widths.handle("name", isChain ? "链路名称" : "节点名称")}</TableHead>
                <TableHead>{isChain ? "连接顺序" : "协议 / 地址"}{widths.handle("address", isChain ? "连接顺序" : "协议 / 地址")}</TableHead>
                {sortHeader("真连接延迟", "latency", "latency-desc", "latency")}
                {sortHeader("下载速度", "speed-asc", "speed", "speed")}
                <TableHead aria-label="操作" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((n) => {
                const r = results.get(n.id);
                const entry = data.entries?.find(e => e.nodeId === n.id);
                const testing = rowTests.get(n.id);
                const checked = selectedIds.includes(n.id);
                const active = activeId === n.id;
                const endpoint = "nodeIds" in n
                  ? n.nodeIds.map(id => nodeById.get(id)?.name ?? "节点已删除").join(" → ")
                  : (entry?.address ?? n.address) + ":" + n.port;
                const keyIndex = data.urKeys.findIndex(k=>k.id===n.id);
                const savedTask = keyIndex<0 ? undefined : data.tasks.find(t=>t.id===data.urKeys[keyIndex].taskId && t.state==="success");
                const savedStatus = (savedTask?.progressDetail as {status?:string} | undefined)?.status;
                const switching = pendingAction === `activate:${n.id}`;
                return (
                  <TableRow
                    key={n.id}
                    data-state={checked ? "selected" : undefined}
                    aria-current={active || undefined}
                    onDoubleClick={() => setDetails(n.id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ id: n.id, x: e.clientX, y: e.clientY });
                    }}
                  >
                    <TableCell
                      className="w-10 text-center"
                      onDoubleClick={(event) => event.stopPropagation()}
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
                    <TableCell onDoubleClick={(event) => event.stopPropagation()}>
                      <Button size="sm" variant={active ? "default" : "outline"}
                        aria-label={`${active ? "当前" : "选用"} · ${n.name}`}
                        aria-pressed={active} loading={switching}
                        disabled={pendingAction !== null} onClick={() => activate(n.id)}>
                        {switching ? "切换中" : active ? "当前" : "选用"}
                      </Button>
                    </TableCell>
                    <TableCell title={n.name}>
                      <strong className="block truncate" title={n.name}>{favorites.has(n.id) && "★ "}{n.name}</strong>
                      <small aria-hidden className="node-compact-address truncate text-muted-foreground" title={endpoint}>{"nodeIds" in n ? "" : nodeProtocolLabel(n.protocol)+" · "}{endpoint}</small>
                      {keyIndex>=0 && <small className="block truncate text-muted-foreground" title={savedStatus}>Key {keyIndex+1}{savedStatus?.endsWith("Mbps") && " · 筛选时 "+savedStatus.split(" · ").at(-1)}</small>}
                      {"masque" in n && n.masque && <small className="block truncate text-muted-foreground" title={warpDetail(n.masque)}>{warpDetail(n.masque)}</small>}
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
                        <span className="muted" title={endpoint}>{endpoint}</span>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-center gap-y-1">
                            <span>{nodeProtocolLabel(n.protocol)}</span>
                            {entry?.mode === "fixed" && <Badge tone="blue">固定 IP</Badge>}
                            {preferredIPConnection(n) && (
                              <span className="ml-2 inline-flex rounded-md bg-muted p-0.5" onDoubleClick={e => e.stopPropagation()}>
                                {(["自动优选", "原始地址"] as const).map((label, index) => {
                                  const selected = index === 0 ? entry?.mode === "auto" : !entry;
                                  return <button key={label} type="button" aria-pressed={selected}
                                    aria-label={label + " · " + n.name} disabled={!!pendingAction || (index === 1 && !entry)}
                                    className="cursor-pointer rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-primary aria-pressed:bg-background aria-pressed:text-primary aria-pressed:shadow-sm"
                                    onClick={() => runAction("entry:" + n.id, () => call(index ? "clearEntry" : "autoEntry", n.id),
                                      index ? "已恢复原始地址" : "已应用实测延迟最低的入口")}>
                                    {pendingAction === "entry:" + n.id && !index ? "测试中…" : label}
                                  </button>;
                                })}
                              </span>
                            )}
                          </div>
                          <small className="address" title={endpoint}>{endpoint}</small>
                        </>
                      )}
                    </TableCell>
                    <TableCell>
                      {testing ? (
                        <span className="text-primary">{testing.label}</span>
                      ) : r?.health ? (
                        <button className="block max-w-full truncate text-left" title={[r.health.target,...r.health.attempts,new Date(r.testedAt).toLocaleString()].join(" · ")} onClick={()=>setDetails(n.id)}>
                          <span className={r.health.state==="正常" ? "latency" : r.health.state==="历史" ? "muted" : "text-[var(--warning)]"}>{r.health.state}{r.latencyMs!=null && " "+r.latencyMs.toFixed(0)+" ms"}</span>
                          <small className="block text-muted-foreground">{new Date(r.testedAt).toLocaleTimeString()}</small>
                        </button>
                      ) : r?.error ? (
                        <span className="error-text" title={r.error}>
                          失败
                        </span>
                      ) : r?.latencyMs != null ? (
                        <span className={r.latencyMs < 250 ? "latency-low" : r.latencyMs < 800 ? "latency-medium" : "latency-high"}>
                          {r.latencyMs.toFixed(0)} ms
                        </span>
                      ) : (
                        <span className="muted">未测试</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {testing?.speed ? (
                        <span className="text-primary">{testing.label}</span>
                      ) : r?.speedMBps != null && (!r.error || !!r.health) ? (
                        <span title={new Date(r.speedAt??r.testedAt).toLocaleString()}>{r.speedMBps.toFixed(2)} MB/s{r.health && (r.health.state==="历史" || r.speedAt!==r.lastSuccess) && " · 历史"}</span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </TableCell>
                    <TableCell onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
                      <div className="flex justify-end">
                      <Button size="icon-sm" variant="ghost" title="测试真连接延迟"
                        aria-label={`测延迟 · ${n.name}`} disabled={testDisabled} onClick={() => test(false, [n.id])}>
                        <Activity />
                      </Button>
                      <Button size="icon-sm" variant="ghost" title="测试延迟和下载速度"
                        aria-label={`测速 · ${n.name}`} disabled={testDisabled} onClick={() => test(true, [n.id])}>
                        <Gauge />
                      </Button>
                      <Button size="icon-sm" variant="ghost" disabled={"masque" in n && !!n.masque} title={isChain ? "编辑链路" : "编辑节点"}
                        aria-label={`编辑 · ${n.name}`} onClick={() => editSubject(n)}>
                        <Pencil />
                      </Button>
                      {!isChain && (
                        <Button size="icon-sm" variant="ghost" title="分享节点 / 二维码"
                          aria-label={`分享 · ${n.name}`} onClick={() => setShareNodeId(n.id)}>
                          <Share2 />
                        </Button>
                      )}
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={`${n.name} 的操作`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setMenu({ id: n.id, x: e.clientX, y: e.clientY });
                        }}
                      >
                        <MoreHorizontal size={18} />
                      </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : query ? (
        <Empty title={isChain ? "没有匹配的链路" : "没有匹配的节点"}
          action={<Button onClick={() => updateSearch("")}>清除搜索</Button>}>
          试试其他名称、地址或协议。
        </Empty>
      ) : (
        <Empty title={isChain ? "创建第一条代理链" : "这个分组还没有节点"}>
          {isChain
            ? "选择已有节点作为第一跳和最终出口，可以调整连接顺序。"
            : "从 VPS 手动同步、更新外部订阅，或导入节点分享链接。"}
        </Empty>
      )}
      {menu && createPortal(
        <div
          ref={menuRef}
          className="context-menu"
          role="menu"
          style={{
            left: menuPos?.left ?? menu.x,
            top: menuPos?.top ?? menu.y,
            visibility: menuPos ? "visible" : "hidden",
          }}
        >
            {!isChain && <button onClick={()=>{
              setShareNodeId(menu.id);
              setMenu(null);
            }}>分享节点 / 二维码…</button>}
            {!isChain && <button onClick={()=>{
              const next=new Set(favorites);
              if(next.has(menu.id)) next.delete(menu.id); else next.add(menu.id);
              setFavorites(next); localStorage.setItem("favoriteNodes",[...next].join(",")); setMenu(null);
            }}>{favorites.has(menu.id) ? "取消收藏" : "收藏节点"}</button>}
            {menuSubject && !("nodeIds" in menuSubject) && preferredIPConnection(menuSubject) && <>
              <button onClick={()=>{setMenu(null);runAction("entry:"+menu.id,()=>call("autoEntry",menu.id),"已应用实测延迟最低的入口");}}>自动优选入口</button>
              <button onClick={()=>{setMenu(null);runAction("entry:"+menu.id,()=>call("clearEntry",menu.id),"已恢复原始地址");}}>恢复原始入口</button>
              <button onClick={()=>{setMenu(null);openIPs(menu.id);}}>固定入口 IP…</button></>}
            <button disabled={pendingAction !== null || menu.id === activeId} onClick={() => {
              activate(menu.id);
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
            <button disabled={!!menuSubject && "masque" in menuSubject && !!menuSubject.masque}
              onClick={() => {
                if (menuSubject) editSubject(menuSubject);
                setMenu(null);
              }}
            >
              编辑{isChain ? "链路" : "节点"}
            </button>
            <button
              disabled={testDisabled}
              onClick={() => {
                void test(false, [menu.id]);
                setMenu(null);
              }}
            >
              测试真连接延迟
            </button>
            <button
              disabled={testDisabled}
              onClick={() => {
                void test(true, [menu.id]);
                setMenu(null);
              }}
            >
              测试下载速度
            </button>
            <button
              className="error-text"
              onClick={() => {
                setDetails(menu.id);
                setMenu(null);
              }}
            >
              删除…
            </button>
        </div>,
        document.body,
      )}
      <Modal compact open={groupPicker} title="加入代理组" onClose={()=>pickGroup(false)}>
        <p className="muted mb-3">将所选 {selectedCount} 项添加到组中，保留当前选择。已启用的分流配置会重新应用。</p>
        {data.policy?.groups.filter(g=>!g.gate && !g.region).map(group=>
          <Button key={group.id} className="mb-2 w-full justify-start" loading={pendingAction==="join:"+group.id}
            disabled={!selectedCount || !!pendingAction || !!data.policyDraft}
            onClick={()=>runAction("join:"+group.id,async()=>{
              const refs=checkedIds.map(id=>kind+":"+id);
              await call("savePolicy",{...data.policy,groups:data.policy!.groups.map(g=>g.id!==group.id?g:{
                ...g,members:[...new Set([...g.members,...refs])],excluded:g.excluded.filter(ref=>!refs.includes(ref))
              })});
              pickGroup(false); setSelectedIds([]);
            },"已加入代理组")}>{group.name}</Button>)}
      </Modal>
      <Modal
        open={!!chain}
        onClose={() => setChain(null)}
        title="链式代理"
        description="按顺序选择节点：Mac → 第一跳 → 最终出口。参数始终从原始节点读取。"
        footer={
          <>
            <Button type="button" disabled={!!chain && chain.nodeIds.length >= 8} onClick={() => chain && setChain({ ...chain, nodeIds: [...chain.nodeIds, ""] })}>添加一跳</Button>
            <Button form="nodes-chain-form" type="submit" variant="default" loading={pendingAction === "save-chain"} disabled={pendingAction !== null || !!chainError || !!chain?.nodeIds.includes("")}>{pendingAction === "save-chain" ? "保存中…" : "保存链路"}</Button>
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
                setTagId("chains");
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
            {chainError && <p className="error-text" role="alert">{chainError}</p>}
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
                        {n.name} · {nodeProtocolLabel(n.protocol)}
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
              后续跳暂不支持 Hysteria2 / TUIC / WireGuard 的 UDP 拨号。请使用 VLESS、AnyTLS
              或 Snell 出口。QUIC 第一跳后仅支持 AnyTLS / Snell：当前核心 QUIC → VLESS 实测下载不稳定。保存后请测试完整链路。
            </p>
          </form>
        )}
      </Modal>
      <Modal
        open={!!editing}
        onClose={closeNodeEditor}
        title="编辑节点"
        description={editing?.wireguard
          ? "修改隧道配置后保存。连接 WireGuard 节点需使用本机 Mihomo。"
          : "仅修改本机节点。VPS 节点重新同步时以远程配置为准。"}
        wide
        footer={<Button form="nodes-edit-form" type="submit" variant="default">保存节点</Button>}
      >
        {editing && (
          <form
            id="nodes-edit-form"
            onSubmit={(e) => {
              e.preventDefault();
              runAction("save-node", async () => {
                let node = editing;
                if (editing.wireguard) {
                  const parsed = parseWireGuardConfig(wireGuardConfig, editing.tagId, editing.id);
                  node = {
                    ...editing,
                    address: parsed.address,
                    port: parsed.port,
                    wireguard: { ...parsed.wireguard!, udp: editing.wireguard.udp },
                  };
                }
                await call("saveNode", node);
                closeNodeEditor();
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
                  { key: "username", label: "代理用户名（可选）" },
                  { key: "password", label: editingProxy ? "代理密码（可选）" : "密码 / PSK", type: "password" },
                  { key: "host", label: "WebSocket Host" },
                  { key: "path", label: "WebSocket Path" },
                  { key: "publicKey", label: "Reality 公钥" },
                  { key: "shortId", label: "Reality Short ID" },
                ] as const
              )
                .filter((f) => {
                  if (editing.wireguard) return f.key === "name";
                  if (["name", "address", "port"].includes(f.key)) return true;
                  if (f.key === "username") return editingProxy;
                  if (editingProxy) return f.key === "password" || (f.key === "sni" && editing.protocol === "https");
                  if (f.key === "sni") return editing.protocol !== "snell";
                  if (f.key === "uuid")
                    return (
                      editing.protocol.startsWith("vless") ||
                      editing.protocol === "tuic" || editing.protocol === "vmess"
                    );
                  if (f.key === "password")
                    return !editing.protocol.startsWith("vless") && !editing.vmess;
                  if (f.key === "host" || f.key === "path")
                    return editing.protocol === "vless-ws" || editing.vmess?.network === "ws";
                  return editing.protocol === "vless-reality";
                })
                .map((f) => (
                  <Field key={f.key} label={f.label}>
                    <Input
                      type={"type" in f ? f.type : "text"}
                      required={["name", "address", "port"].includes(f.key)}
                      value={editing[f.key] ?? ""}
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
              {editing.wireguard ? (
                <Field label="协议"><Input value="WireGuard" readOnly /></Field>
              ) : (
                <Field label="协议">
                  <Select
                    value={editing.protocol}
                    onValueChange={(value) =>
                      setEditing({
                        ...editing,
                        protocol: value as ProxyNode["protocol"],
                        ...(editingProxy || isProxyProtocol(value) ? {
                          tls: value === "https" || !isProxyProtocol(value),
                          username: editingProxy && isProxyProtocol(value) ? editing.username : undefined,
                          password: editingProxy && isProxyProtocol(value) ? editing.password : "",
                          insecure: false, certificatePin: "", sni: "", alpn: [], host: "",
                        } : {}),
                        ...(value === "trojan" ? { tls: true } : {}),
                        vmess: value === "vmess" ? {
                          network: "tcp", cipher: "auto", alterId: 0, serviceName: "",
                        } : undefined,
                        access:
                          value === "vless-ws"
                            ? editing.access
                            : "direct",
                      })}
                  >
                    {Object.entries(clientLabels).map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              {editing.vmess && (
                <>
                  <Field label="传输方式">
                    <Select value={editing.vmess.network} onValueChange={(network) =>
                      setEditing({ ...editing, vmess: { ...editing.vmess!, network: network as "tcp" | "ws" | "grpc" } })}>
                      <option value="tcp">TCP</option>
                      <option value="ws">WebSocket</option>
                      <option value="grpc">gRPC</option>
                    </Select>
                  </Field>
                  {editing.vmess.network === "grpc" && (
                    <Field label="gRPC 服务名">
                      <Input value={editing.vmess.serviceName} onChange={(e) =>
                        setEditing({ ...editing, vmess: { ...editing.vmess!, serviceName: e.target.value } })} />
                    </Field>
                  )}
                  <Field label="加密方式">
                    <Select value={editing.vmess.cipher} onValueChange={(cipher) =>
                      setEditing({ ...editing, vmess: { ...editing.vmess!, cipher: cipher as NonNullable<ProxyNode["vmess"]>["cipher"] } })}>
                      {["auto", "aes-128-gcm", "chacha20-poly1305", "none", "zero"].map((c) =>
                        <option key={c} value={c}>{c}</option>)}
                    </Select>
                  </Field>
                  <Field label="Alter ID">
                    <Input type="number" min={0} max={65535} value={editing.vmess.alterId} onChange={(e) =>
                      setEditing({ ...editing, vmess: { ...editing.vmess!, alterId: Number(e.target.value) } })} />
                  </Field>
                </>
              )}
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
              ) : !editing.wireguard && !editingProxy && (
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
              {!editing.wireguard && (!editingProxy || editing.protocol === "https") && !["snell", "vless-reality"].includes(editing.protocol) && (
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
                  {(["upMbps", "downMbps"] as const).map((key) => (
                    <Field key={key} label={key === "upMbps" ? "上行带宽 (Mbps)" : "下行带宽 (Mbps)"}>
                      <Input type="number" min={1} placeholder="自动" value={editing[key] ?? ""}
                        onChange={(e) => setEditing({ ...editing, [key]: e.target.value ? Number(e.target.value) : undefined })} />
                    </Field>
                  ))}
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
              {!editing.wireguard && (!editingProxy || editing.protocol === "https") && (
                <>
                  {!editingProxy && <Field label="TLS">
                    <label className="checkbox">
                      <Checkbox
                        disabled={editing.protocol === "trojan"}
                        checked={editing.tls}
                        onCheckedChange={(checked) =>
                          setEditing({ ...editing, tls: checked })}
                      />
                      启用 TLS
                    </label>
                  </Field>}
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
                </>
              )}
            </div>
            {editing.wireguard && (
              <>
                <div className="grid items-start gap-x-4 md:grid-cols-[13rem_minmax(0,1fr)]">
                  <Field label="DNS 预设">
                    <Select value={dns.preset} disabled={dns.disabled} placeholder="自定义"
                      onValueChange={(value) => setWireGuardConfig(dns.update(value))}>
                      <option value="">默认（不指定）</option>
                      {dnsPresets.map(([label, addresses]) => (
                        <option key={addresses} value={addresses}>{label}</option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="DNS 地址" hint={dns.disabled
                    ? "请先在配置中补上 [Interface]。"
                    : "可手动修改，多个 IP 用逗号分隔，最多 8 个。"}>
                    <Input className="font-mono" autoComplete="off" spellCheck={false}
                      placeholder="输入 IPv4 或 IPv6 地址" disabled={dns.disabled}
                      value={dns.value} onChange={(e) => setWireGuardConfig(dns.update(e.target.value))} />
                  </Field>
                </div>
                <Field label="WireGuard 配置" hint="DNS64 可配合 NAT64 访问仅支持 IPv4 的网站。使用公共网关时，这部分流量会经过第三方。">
                  <Textarea
                    required
                    rows={10}
                    spellCheck={false}
                    autoComplete="off"
                    className="font-mono"
                    value={wireGuardConfig}
                    onChange={(e) => setWireGuardConfig(e.target.value)}
                  />
                </Field>
              </>
            )}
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
                  placeholder="HTTPS 地址或其 Base64 编码"
                  onChange={(e) => setTag({ ...tag, url: subscriptionURL(e.target.value)?.href ?? e.target.value })}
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
        description="自动识别订阅地址、HTTP / HTTPS / SOCKS5 代理、分享链接、Base64、Mihomo YAML、sing-box JSON 和 WireGuard .conf。"
        footer={
          <>
            <Button type="button" loading={pendingAction === "import-file"} disabled={pendingAction !== null} onClick={() => runAction("import-file", async () => { const text = await call<string | null>("importFile"); if (text) setImportText(text); })}>从文件读取</Button>
            <Button form="nodes-import-form" type="submit" variant="default" loading={pendingAction === "import"} disabled={pendingAction !== null}>{pendingAction === "import" ? "导入中…" : detected?.proxy ? "导入代理" : subscription ? (existingSubscription ? "更新订阅" : "添加订阅") : "导入"}</Button>
          </>
        }
      >
        {importText !== null && (
          <form
            id="nodes-import-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (subscription) {
                runAction("import", async () => {
                  const target = existingSubscription ?? {
                    id: randomUUID(), kind: "subscription", tagIds: [],
                    name: subscription.hostname.slice(0, 80), url: subscription.href,
                  };
                  if (!existingSubscription) await call("saveTag", target);
                  await pageTasks.submit("updateSubscription", target.id);
                  setTagId(target.id);
                  setImportText(null);
                });
                return;
              }
              runAction("import", async () => {
                let target = currentTag;
                if (!target || target.kind === "aggregate" || (detected?.proxy && target.kind !== "manual")) {
                  target = manualTag;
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
                  text: detected?.proxy ? detected.text : importText,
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
                placeholder="粘贴订阅、代理地址或配置，例如 https://主机:端口"
                spellCheck={false}
                autoComplete="off"
              />
            </Field>
            {detected && (
              <div className="flex items-center justify-between gap-3">
                <p role="status" className="text-xs text-muted-foreground">
                  {detected.proxy
                    ? `已识别为 ${detected.url.protocol.slice(0, -1).toUpperCase()} 代理服务器，将保存为手动节点。`
                    : `订阅地址 · ${existingSubscription ? "更新已有订阅分组" : "新建分组并下载节点"}`}
                </p>
                {detected.ambiguous && (
                  <Button type="button" size="sm" variant="ghost" disabled={pendingAction !== null}
                    onClick={() => setImportOverride(detected.proxy ? "subscription" : "proxy")}>
                    {detected.proxy ? "改为订阅地址" : "改为代理服务器"}
                  </Button>
                )}
              </div>
            )}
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
                    {r.health && <>
                      <p>{r.health.state} · {r.health.target}</p>
                      {r.health.attempts.map((a,i)=><p key={i}>{i+1}. {a}</p>)}
                      {r.lastSuccess && <p>最近连通 {new Date(r.lastSuccess).toLocaleString()}</p>}
                      {r.speedAt && <p>下载测速 {new Date(r.speedAt).toLocaleString()}</p>}
                    </>}
                    {r.error && (!r.health || r.latencyMs!=null) && <p className="error-text">{r.error}</p>}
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
      <ShareNodeModal nodeId={shareNodeId} onClose={() => setShareNodeId(null)} />
          </div>
        </TabsContent>
      </Tabs>
    </>
  );
}

