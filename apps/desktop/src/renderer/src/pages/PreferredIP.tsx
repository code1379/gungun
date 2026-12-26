import { RouteHint } from "../components/NetworkRoutes";
import { SubscriptionExport } from "../components/SubscriptionExport";
import { isTaskActive } from "../components/PageTasks";
import { useEffect, useRef, useState } from "react";
import { Radar } from "lucide-react";
import { cloudflareIPDefaultDownloadUrl, preferredIPConnection, type CloudflareIPSettings, type CloudflareIPStatus } from "@gungun/domain";
import { useApp } from "../api";
import {
  Badge, Button, Checkbox, Empty, Field, Input, Modal, PageHeader, Select,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Textarea,
} from "../components/ui";

const addressFamilies = { ipv4: "IPv4", ipv6: "IPv6", both: "IPv4 + IPv6" } as const;

export default function PreferredIP({node,clearNode}:{node:string;clearNode:()=>void}) {
  const { data, call, run } = useApp();
  const [status, setStatus] = useState<CloudflareIPStatus | null>(null);
  const [draft, setDraft] = useState<CloudflareIPSettings | null>(null);
  const [selectedScanId, setSelectedScanId] = useState("");
  const [selection, setSelection] = useState<{ scanId: string; addresses: string[] } | null>(null);
  const [nodeId, setNodeId] = useState("");
  const [applying, setApplying] = useState<{ address: string; scanId: string } | null>(null);
  const [sort, setSort] = useState<"speed" | "latency">("speed");
  const [preview, setPreview] = useState(false);
  const [pending, setPending] = useState("");
  const [fillMode, setFillMode] = useState<"append" | "replace" | null>(null);
  const settingsRevision = useRef(0);
  const tasks = data?.tasks.filter((task) => task.type.includes("扫描 Cloudflare IP") || task.type === "一键自动优选") || [];
  const active = tasks.find(isTaskActive);
  const lastFinished = tasks.findLast((task) => !isTaskActive(task))?.updatedAt;
  const connectionRevision = JSON.stringify(data?.nodes.flatMap((node) => {
    const connection = preferredIPConnection(node);
    return connection ? [[node.id, connection]] : [];
  }));

  useEffect(() => {
    let disposed = false;
    const revision = settingsRevision.current;
    void call<CloudflareIPStatus>("cloudflareIPStatus").then((fresh) => {
      if (disposed || settingsRevision.current !== revision) return;
      setStatus(fresh);
      setDraft((current) => current ?? fresh.settings);
    }).catch((error) => {
      if (!disposed) void run(() => Promise.reject(error));
    });
    return () => { disposed = true; };
  }, [call, connectionRevision, lastFinished, run]);

  if (!data) return null;
  const templates = data.nodes.filter(preferredIPConnection);
  const focused = templates.find(n=>n.id===node);
  const reports = status?.latest ? [status.latest, ...status.history] : [];
  const report = reports.find((item) => item.id === selectedScanId) ?? reports[0];
  const candidates = (report?.candidates || []).filter((item) => item.speedMBps > 0).sort(
    (a, b) => sort === "latency" ? a.latencyMs - b.latencyMs : b.speedMBps - a.speedMBps,
  );
  const selected = selection?.scanId === report?.id ? selection?.addresses ?? [] : [];
  const applyIds = candidates.find((item) => item.address === applying?.address && report?.id === applying?.scanId)?.verifiedNodeIds ?? [];
  const applyTargets = templates.filter((node) => applyIds.includes(node.id));
  const target = applyTargets.find((node) => node.id === nodeId);
  const selectedCandidates = candidates.filter((candidate) => selected.includes(candidate.address));
  const addressesInPool = new Set((status?.pool ?? []).map((item) => item.address));
  const appendCount = selectedCandidates.filter((candidate) => !addressesInPool.has(candidate.address)).length;
  const canBackfill = !!report?.nodeVerification && selectedCandidates.length > 0;
  const coloCounts = new Map<string, number>();
  for (const candidate of candidates) {
    const colo = candidate.colo || "未知";
    coloCounts.set(colo, (coloCounts.get(colo) ?? 0) + 1);
  }
  const checkedAll = candidates.length > 0 && selected.length === candidates.length;
  const edit = (patch: Partial<CloudflareIPSettings>) => {
    setDraft((current) => current && { ...current, ...patch });
  };
  const perform = (key: string, action: () => Promise<unknown>, message = "") => {
    if (pending) return;
    setPending(key);
    void run(async () => {
      try {
        await action();
      } finally {
        setPending("");
      }
    }, message);
  };
  const save = async () => {
    if (!draft) return;
    const fresh = await call<CloudflareIPStatus>("saveCloudflareIPSettings", draft);
    settingsRevision.current++;
    setStatus(fresh);
    setDraft((current) => current === draft ? fresh.settings : current);
  };
  const backfill = (mode: "append" | "replace") => {
    if (!report || !canBackfill) return;
    perform(mode, async () => {
      const fresh = await call<CloudflareIPStatus>("backfillPreferredIPs", {
        scanId: report.id, addresses: selected, mode,
      });
      settingsRevision.current++;
      setStatus(fresh);
      setFillMode(null);
    }, mode === "append" ? "已增量回填至优选 IP 池" : "已覆盖优选 IP 池");
  };
  const applyCandidate = () => {
    if (!applying || !target) return;
    perform("apply", async () => {
      await call("applyIP", { ...applying, nodeId: target.id });
      setApplying(null);
    }, "已固定当前节点入口，原始地址未修改");
  };
  const saved = status?.settings;
  const validNumber = (value: number | null | undefined, max: number) =>
    value == null || (Number.isInteger(value) && value >= 1 && value <= max);
  const validSettings = validNumber(draft?.retainCount, 30) && validNumber(draft?.downloadDurationSeconds, 60);
  const outdatedScanner = !!status && !status.supportsLiveScanStages;
  const dirty = !!draft && !!saved && JSON.stringify(draft) !== JSON.stringify(saved);
  const savedSources = [
    saved?.customIPList ? "手动清单" : "",
    saved?.customIPUrl ? "清单链接" : "",
  ].filter(Boolean).join(" + ") || "Cloudflare 官方与 CFST 网段";

  return (
    <>
      {focused && <div className="mb-4 flex items-center gap-3 rounded-lg border p-3">
        <strong className="min-w-0 truncate" title={focused.name}>固定入口 · {focused.name}</strong>
        <span className="muted">选择已通过该节点验证的 IP 后点击应用</span>
        <Button size="sm" onClick={clearNode}>清除目标</Button>
      </div>}
      <PageHeader
        title="优选 IP"
        description="扫描完成后可一键优选。每个节点实测最多 3 个已验证 IP，应用真延迟最低的入口，保留手动固定的 IP。"
        actions={<RouteHint name="IP 优选" />}
      />
      {draft && (
        <section className="settings-card settings-section">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2>扫描设置</h2>
              {!active && status?.nextScanAt && draft.autoScanEnabled && <p className="muted">下次自动扫描 · {new Date(status.nextScanAt).toLocaleString()}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button disabled={!!active || !!pending || !templates.length || !(status?.latest || status?.pool?.length)}
                loading={pending === "optimize" || active?.type === "一键自动优选"} onClick={() => perform("optimize", () => call("autoEntries"))}>
                一键自动优选
              </Button>
              <Button disabled={!!active || !!pending || !data.entries?.length} loading={pending === "restore"}
                title="取消所有节点的自动优选和手动固定 IP，保留优选 IP 池"
                onClick={() => perform("restore", () => call("clearEntries"), "已恢复所有节点的原始地址")}>
                一键使用原始地址
              </Button>
              <Button disabled={!dirty || !!pending || !validSettings} loading={pending === "save"} onClick={() => perform("save", save, "扫描设置已保存")}>保存设置</Button>
              <Button variant="default" disabled={!!active || !!pending || outdatedScanner || !validSettings} loading={pending === "scan" || active?.type.includes("扫描 Cloudflare IP")} onClick={() =>
                  perform("scan", async () => {
                    if (dirty) await save();
                    await call("scanCloudflareIPs");
                    setSelectedScanId("");
                  })}><Radar size={16} /> 扫描并测速</Button>
            </div>
          </div>
          {outdatedScanner && (
            <p role="alert" className="mb-4 rounded-md border border-border px-3 py-2 text-sm">
              扫描后台仍在运行旧版。请退出并重新打开 Gungun，再开始扫描。
            </p>
          )}
          {saved && (
            <div className="mb-4 grid gap-1 rounded-md border border-border bg-muted/35 px-3 py-2 text-xs text-muted-foreground" aria-label="已保存的扫描配置" role="group">
              <p><strong className="text-foreground">当前生效</strong> · {addressFamilies[saved.addressFamily]} · {savedSources}{dirty ? " · 表单有未保存修改" : ""}</p>
              <p>保留 {saved.retainCount ?? "全部"} · 测速时长 {saved.downloadDurationSeconds == null ? "自动" : saved.downloadDurationSeconds + " 秒"}</p>
              <p className="break-all">测速地址 {saved.downloadUrl || cloudflareIPDefaultDownloadUrl}</p>
            </div>
          )}
          <p className="mb-4 text-sm text-muted-foreground">
            {templates.length
              ? `探测全部 ${templates.length} 个 CDN 或 Argo 的 VLESS + WS 节点。自动读取域名、端口和路径，相同配置共用验证结果。`
              : "当前没有 CDN 或 Argo 的 VLESS + WS 节点。仍可扫描候选 IP，添加节点后可重新扫描以验证入口。"}
          </p>
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="地址族">
              <Select value={draft.addressFamily} onValueChange={(value) => edit({ addressFamily: value as CloudflareIPSettings["addressFamily"] })}>
                <option value="ipv4">IPv4</option>
                <option value="ipv6">IPv6</option>
                <option value="both">IPv4 + IPv6</option>
              </Select>
            </Field>
            <Field label="下载测速地址" hint="留空使用 Cloudflare 官方接口。自定义 HTTPS 直链须能通过候选 IP 下载至少 1 MiB 的文件。">
              <Input type="url" value={draft.downloadUrl} onChange={(event) => edit({ downloadUrl: event.target.value })} placeholder={cloudflareIPDefaultDownloadUrl} />
            </Field>
            <Field label="保留条数" hint="留空保留本轮全部测速达标的 IP。">
              <Input type="number" min={1} max={30} placeholder="全部" value={draft.retainCount ?? ""}
                onChange={(event) => edit({ retainCount: event.target.value === "" ? null : Number(event.target.value) })} />
            </Field>
            <Field label="测速时长（秒）" hint="每个候选 IP 的下载时长上限，留空自动。">
              <Input type="number" min={1} max={60} placeholder="自动" value={draft.downloadDurationSeconds ?? ""}
                onChange={(event) => edit({ downloadDurationSeconds: event.target.value === "" ? null : Number(event.target.value) })} />
            </Field>
            <Field label="自定义 IP 清单" hint="输入 IPv4、IPv6 或 CIDR。两种自定义来源均留空时，扫描内置来源。">
              <Textarea rows={3} value={draft.customIPList} onChange={(event) => edit({ customIPList: event.target.value })} placeholder="每行一个 IP 或网段" />
            </Field>
            <Field label="自定义 IP 清单链接" hint="HTTPS 文本清单。与手动输入并用时会合并去重。">
              <Input type="url" value={draft.customIPUrl} onChange={(event) => edit({ customIPUrl: event.target.value })} placeholder="未配置外部清单" />
            </Field>
          </div>
          {!validSettings && <p className="error-text mt-2">保留条数可填 1 到 30，测速时长可填 1 到 60 秒。</p>}
          <label className="checkbox compact mt-4">
            <Checkbox checked={draft.autoScanEnabled} onCheckedChange={(checked) => edit({ autoScanEnabled: checked })} />
            每 3 天自动扫描
          </label>
          {!lastFinished && status?.lastError && <p className="error-text mt-2">{status.lastError}</p>}
        </section>
      )}
      <section className="section settings-section mt-4">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2>候选结果</h2>
            {report && <p className="muted">{report.scannedCount} 个已扫描 · {report.passedDownloadCount ?? candidates.length} 个通过下载测速{report.passedDownloadCount != null &&
              report.passedDownloadCount > candidates.length ? ` · 保留 ${candidates.length} 个` : ""} · {Math.round(report.durationMs / 1000)} 秒</p>}
            {report?.nodeVerification?.checkedIPs ? (
              <p className="muted">入口验证 {report.nodeVerification.eligibleIPs} / {report.nodeVerification.checkedIPs} 个 IP 通过
                {report.nodeVerification.eligibleIPs === 0 ? " · 请检查节点域名、端口和路径后重试" : ""}</p>
            ) : report && (
              <p className="muted">{report.nodeVerification
                ? "扫描时没有符合条件的节点。添加节点后重新扫描即可验证入口。"
                : "这份旧报告只有 IP 测速结果。重新扫描后才能按节点验证并回填。"}</p>
            )}
            {report?.parameters?.coarseDownload && (
              <p className="muted">
                短测 {report.parameters.coarseDownload.measured} / {report.parameters.coarseDownload.candidates}
                {" 个测得速度 · 精测 "}{report.parameters.downloadCandidates} 个
              </p>
            )}
            {report?.parameters?.downloadUrl && (
              <p className="mt-1 break-all text-xs text-muted-foreground">本轮测速地址 {report.parameters.downloadUrl}</p>
            )}
          </div>
          {reports.length > 0 && (
            <Select value={report.id} onValueChange={(value) => { setSelectedScanId(value); setSelection(null); }} aria-label="扫描报告">
              {reports.map((item) => <option key={item.id} value={item.id}>{new Date(item.scannedAt).toLocaleString()} · {item.candidateCount} 个候选</option>)}
            </Select>
          )}
        </div>
        {report ? (
          <>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label="本轮机房分布">
                {Array.from(coloCounts, ([colo, count]) => <Badge key={colo}>{colo} · {count}</Badge>)}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="muted" aria-live="polite">已选 {selected.length} 个 IP</span>
                <Button disabled={!canBackfill || !!pending} onClick={() => setFillMode("append")}>增量回填</Button>
                <Button disabled={!canBackfill || !!pending} onClick={() => setFillMode("replace")}>覆盖回填</Button>
              </div>
            </div>
            <div className="max-h-[460px] overflow-auto rounded-lg border">
              <Table>
                <TableHeader className="sticky top-0 z-10 bg-background">
                  <TableRow>
                    <TableHead><Checkbox aria-label="选择全部候选 IP" checked={checkedAll} indeterminate={selected.length > 0 && !checkedAll} onCheckedChange={(checked) =>
                      setSelection({ scanId: report.id, addresses: checked ? candidates.map((item) => item.address) : [] })} /></TableHead>
                    <TableHead>候选 IP</TableHead>
                    <TableHead>测速入口机房</TableHead>
                    <TableHead><Button variant="ghost" size="sm" onClick={() => setSort("latency")} aria-pressed={sort === "latency"}>延迟 ↓</Button></TableHead>
                    <TableHead>丢包</TableHead>
                    <TableHead><Button variant="ghost" size="sm" onClick={() => setSort("speed")} aria-pressed={sort === "speed"}>下载速度 ↓</Button></TableHead>
                    <TableHead>验证通过节点</TableHead>
                    <TableHead>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {candidates.map((item) => (
                    <TableRow key={item.address}>
                      <TableCell><Checkbox aria-label={`选择 ${item.address}`} checked={selected.includes(item.address)} onCheckedChange={(checked) =>
                        setSelection({ scanId: report.id, addresses: checked ? [...selected, item.address] : selected.filter((address) => address !== item.address) })} /></TableCell>
                      <TableCell className="font-mono">{item.address}</TableCell>
                      <TableCell>{item.colo || "—"}</TableCell>
                      <TableCell className="tabular-nums">{item.latencyMs.toFixed(0)} ms</TableCell>
                      <TableCell className="tabular-nums">{(item.lossRate * 100).toFixed(0)}%</TableCell>
                      <TableCell className="tabular-nums">{item.speedMBps.toFixed(2)} MB/s</TableCell>
                      <TableCell className="tabular-nums">{item.verifiedNodeIds?.length ?? 0}</TableCell>
                      <TableCell>
                        <Button size="sm" disabled={!item.verifiedNodeIds?.length || !!pending || (!!focused && !item.verifiedNodeIds.includes(focused.id))} onClick={() => {
                          setNodeId(focused?.id ?? "");
                          setApplying({ address: item.address, scanId: report.id });
                        }}>应用</Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </>
        ) : <Empty title="暂无扫描结果">完成一次扫描后，这里会显示可应用的 IPv4 或 IPv6 地址。</Empty>}
      </section>
      <section className="section settings-section mt-4" aria-labelledby="preferred-ip-pool-heading">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 id="preferred-ip-pool-heading">优选 IP 池</h2>
          <Button size="sm" disabled={!status?.pool?.length} onClick={() => setPreview(true)}>优选池预览</Button>
          {preview && <SubscriptionExport request={{ tagId: "all", format: "mihomo", poolOnly: true, groupName: "优选 IP 池" }}
            close={() => setPreview(false)} onImported={() => setPreview(false)} />}
          <span className="muted text-sm">{status?.pool?.length ?? 0} 个 IP</span>
        </div>
        {status?.pool?.length ? (
          <div className="max-h-64 overflow-auto rounded-lg border">
            <Table>
              <TableHeader className="sticky top-0 bg-background">
                <TableRow><TableHead>IP 地址</TableHead><TableHead>测速入口机房</TableHead>
                  <TableHead>下载速度</TableHead><TableHead>验证通过节点</TableHead></TableRow>
              </TableHeader>
              <TableBody>{status.pool.map((item) => (
                <TableRow key={item.address}><TableCell className="font-mono">{item.address}</TableCell>
                  <TableCell>{item.colo || "—"}</TableCell>
                  <TableCell>{item.speedMBps.toFixed(2)} MB/s</TableCell>
                  <TableCell>{item.verifiedNodeIds?.length ?? 0}</TableCell></TableRow>
              ))}</TableBody>
            </Table>
          </div>
        ) : <p className="muted">勾选候选结果并回填后，可在「节点中心」的导出预览里使用这些 IP。</p>}
      </section>
      <Modal
        open={!!applying}
        onClose={() => { if (!pending) setApplying(null); }}
        title="应用候选 IP"
        description={applying?.address+" · 所有引用此节点的组和链路将共用这个入口，保留原始地址。"}
        footer={<>
          <Button disabled={!!pending} onClick={() => setApplying(null)}>取消</Button>
          <Button variant="default" disabled={!target || target.address === applying?.address || !!pending}
            loading={pending === "apply"} onClick={applyCandidate}>确认应用</Button>
        </>}
      >
        <Field label="目标节点">
          <Select value={target?.id || ""} onValueChange={setNodeId}>
            <option value="">选择节点</option>
            {applyTargets.map((node) => <option key={node.id} value={node.id}>{node.name} · {node.address}</option>)}
          </Select>
        </Field>
      </Modal>
      <Modal
        open={fillMode !== null}
        onClose={() => { if (!pending) setFillMode(null); }}
        title={fillMode === "replace" ? "覆盖回填" : "增量回填"}
        description={fillMode === "replace"
          ? `用已选的 ${selectedCandidates.length} 个 IP 替换池中现有的 ${addressesInPool.size} 个 IP。`
          : `向池中新增 ${appendCount} 个 IP，更新已存在条目的验证记录。`}
        footer={<>
          <Button disabled={!!pending} onClick={() => setFillMode(null)}>取消</Button>
          <Button variant={fillMode === "replace" ? "danger" : "default"}
            disabled={!canBackfill || !!pending}
            loading={!!fillMode && pending === fillMode}
            onClick={() => { if (fillMode) backfill(fillMode); }}>
            {fillMode === "replace" ? "确认覆盖" : "确认增量回填"}
          </Button>
        </>}
      >
        <p className="muted">回填保存 IP 和节点入口验证结果。下发的节点可在「节点中心」里预览。</p>
      </Modal>
    </>
  );
}
