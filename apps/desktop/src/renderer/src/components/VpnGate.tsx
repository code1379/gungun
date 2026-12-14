import { useState } from "react";
import { Globe2 } from "lucide-react";
import { vpnGateExitNames, type VpnGateExit, type VpnGateSummary } from "@gungun/domain";
import { useApp } from "../api";
import { Badge, Button, Field, Modal, Select, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui";

const exits: VpnGateExit[] = ["JP", "KR", "auto"];
const descriptions: Record<VpnGateExit, string> = {
  JP: "自动模式只在日本池切换。",
  KR: "自动模式只在韩国池切换。",
  auto: "日本优先，其次韩国，最后使用前置节点。",
};
const formatNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export default function VpnGate() {
  const { call, data, run } = useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [summary, setSummary] = useState<VpnGateSummary | null>(null);
  const [frontId, setFrontId] = useState("");
  const [generationError, setGenerationError] = useState("");
  const active = data?.activeProxy?.kind === "vpnGate" ? data.activeProxy.id : null;
  const hasFront = !!data?.nodes.some((node) => node.id === frontId);
  const hasSavedFront = !!data?.nodes.some((node) => node.id === summary?.frontId);
  const frontSaved = hasSavedFront && frontId === summary?.frontId;
  const enabled = data?.settings.localCore === "mihomo";
  const execute = (action: string, work: () => Promise<unknown>) => {
    setBusy(action);
    void run(work).finally(() => setBusy(undefined));
  };
  const generate = (nodeId: string) => {
    setFrontId(nodeId);
    setGenerationError("");
    if (!nodeId) return;
    execute("generate", async () => {
      try {
        setSummary(await call<VpnGateSummary>("refreshVpnGate", nodeId));
      } catch (error) {
        setGenerationError(String(error instanceof Error ? error.message : error));
        if (hasSavedFront && summary) setFrontId(summary.frontId);
      }
    });
  };

  return (
    <>
      <Button type="button" onClick={() => {
        setOpen(true);
        if (busy) return;
        execute("load", async () => {
          const current = await call<VpnGateSummary | null>("vpnGateStatus");
          setSummary(current);
          setFrontId(current?.frontId ?? "");
        });
      }}><Globe2 size={16} />日韩家宽</Button>
      <Modal open={open} onClose={() => setOpen(false)} wide title="日韩家宽">
        <p className="hint">流量先经过你选择的前置节点，再从 VPN Gate 的日本或韩国节点出站。</p>
        <Field label="前置节点">
          <Select aria-label="前置节点" value={hasFront ? frontId : ""} disabled={!!busy} onValueChange={generate}>
            <option value="">选择一个已有节点</option>
            {data?.nodes.map((node) => <option key={node.id} value={node.id}>{node.name} · {node.address}</option>)}
          </Select>
        </Field>
        <div className="toolbar wrap mt-3">
          {(hasFront || busy === "generate") && <Button type="button" disabled={!hasFront || !!busy} loading={busy === "generate"} onClick={() => generate(frontId)}>
            {busy === "generate" ? "正在生成" : "重新生成"}
          </Button>}
        </div>
        {busy === "generate" && <p role="status" className="hint">正在通过所选前置获取 VPN Gate 清单并生成日韩 TCP 节点池。</p>}
        {generationError && <p role="alert" className="error-text">{generationError}{summary ? "。已保留上次的节点池。" : ""}</p>}
        {summary && !hasSavedFront && <p role="status" className="hint">原前置节点已移除，请重新选择。</p>}
        {summary && !enabled && <p role="status" className="hint">在「设置 → 本机代理」选择并下载 mihomo 后，即可在本机使用这些出口。</p>}
        {summary && <>
          <p className="hint">节点池更新于 {new Date(summary.updatedAt).toLocaleString()}</p>
          <div className="my-3 grid gap-2 sm:grid-cols-3">
            {exits.map((exit) => {
              const count = exit === "auto" ? summary.JP.length + summary.KR.length : summary[exit].length;
              const pinned = exit === "auto" ? undefined : summary.manual[exit];
              const missing = exit !== "auto" && !!pinned && !summary[exit].some((node) => node.id === pinned);
              return <section key={exit} className="flex flex-col gap-2 rounded-lg border border-border p-3">
                <h3 className="m-0 flex flex-wrap items-center gap-2 text-sm font-semibold">
                  {vpnGateExitNames[exit]} {active === exit && <Badge tone="good">活动</Badge>}
                </h3>
                <p className="hint m-0">{count} 个家宽候选。{pinned ? "手动选中的节点断开时会停止连接。" : descriptions[exit]}</p>
                {exit !== "auto" && <Select className="w-full" aria-label={`${vpnGateExitNames[exit]}节点选择`} value={pinned ?? "auto"} disabled={!frontSaved || !!busy} onValueChange={(value) => {
                  execute(`choice-${exit}`, async () => {
                    setSummary(await call<VpnGateSummary>("setVpnGateChoice", { country: exit, nodeId: value === "auto" ? null : value }));
                  });
                }}>
                  <option value="auto">自动切换</option>
                  {missing && <option value={pinned} disabled>手动节点已离池</option>}
                  {summary[exit].map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
                </Select>}
                <Button type="button" size="sm" disabled={!enabled || !frontSaved || !count || missing || !!busy || active === exit} loading={busy === exit} onClick={() => {
                  execute(exit, () => call("activateProxy", { kind: "vpnGate", id: exit }));
                }}>设为活动出口<span className="sr-only"> · {vpnGateExitNames[exit]}</span></Button>
              </section>;
            })}
          </div>
          <Button type="button" disabled={!frontSaved || !!busy} loading={busy === "export"} onClick={() => {
            const exit = exits.find((item) => item === active) ?? (summary.JP.length ? "JP" : "KR");
            execute("export", () => call("exportVpnGate", exit));
          }}>{busy === "export" ? "正在测速并导出" : "导出 Mihomo YAML"}</Button>
          <details className="mt-4">
            <summary>查看候选节点与排序</summary>
            <p className="hint">同档按上报带宽 ÷（活跃会话数 + 1）排序。运行时通过前置探测连通性。</p>
            <Table>
              <TableHeader><TableRow><TableHead>国家</TableHead><TableHead>节点</TableHead><TableHead>上报带宽</TableHead><TableHead>会话数</TableHead></TableRow></TableHeader>
              <TableBody>{(["JP", "KR"] as const).flatMap((country) => summary[country].map((node, index) => (
                <TableRow key={`${country}-${index}`}>
                  <TableCell>{country === "JP" ? "日本" : "韩国"}</TableCell><TableCell>{node.name}</TableCell>
                  <TableCell>{node.speedMbps === undefined ? "—" : `${formatNumber.format(node.speedMbps)} Mbps`}</TableCell>
                  <TableCell>{node.sessions ?? "—"}</TableCell>
                </TableRow>
              )))}</TableBody>
            </Table>
          </details>
        </>}
      </Modal>
    </>
  );
}
