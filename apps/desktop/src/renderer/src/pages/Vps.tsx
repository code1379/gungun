import { KeyPassword } from "../components/KeyPassword";
import { recoveryZone } from "@gungun/domain";
import type { RecoveryPreview } from "../../../main/vps-recovery";
import { isTaskActive, usePageTasks } from "../components/PageTasks";
import { VpsServiceStatus } from "../components/VpsServiceStatus";
import { useEffect, useRef, useState } from "react";
import { Plus, ChevronLeft, Terminal, ScrollText, RefreshCw, Pencil, Server, CheckCircle2, AlertCircle } from "lucide-react";
import { settingsDefaults, type VPS } from "@gungun/domain";
import type { VpsRemovalPreview } from "../../../main/vps-retirement";
import { errorText, useApp } from "../api";
import { Badge, Button, Empty, Field, HelpTip, Modal, PageHeader, pretty, Input, Select, Checkbox } from "../components/ui";

type HostKeyChallenge = {
  code: "HOST_KEY_UNKNOWN" | "HOST_KEY_CHANGED";
  address: string;
  fingerprint: string;
  message: string;
};

type SSHAuthMethod = "password" | "mainKey" | "privateKey";

type TestResult =
  | {
      status: "success";
      latencyMs: number;
      output: string;
      jumpSummary: string;
      recovery?: RecoveryPreview | null;
      warning?: string;
      draft: VPS;
    }
  | { status: "failed"; message: string }
  | { status: "host-key"; challenge: HostKeyChallenge };

function parseHostKeyChallenge(error: unknown): HostKeyChallenge | null {
  const message = error instanceof Error ? error.message : String(error);
  const start = message.indexOf("{");
  const end = message.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(message.slice(start, end + 1)) as Partial<HostKeyChallenge>;
    if (
      (value.code !== "HOST_KEY_UNKNOWN" && value.code !== "HOST_KEY_CHANGED") ||
      typeof value.address !== "string" ||
      !value.address ||
      typeof value.fingerprint !== "string" ||
      !/^SHA256:[A-Za-z0-9+/]{43}$/.test(value.fingerprint)
    )
      return null;
    return {
      code: value.code,
      address: value.address,
      fingerprint: value.fingerprint,
      message: typeof value.message === "string" ? value.message : "需要核验 SSH 主机指纹",
    };
  } catch {
    return null;
  }
}
const sshLabels = {
  unknown: "尚未测试 SSH 连接",
  checking: "正在检查 SSH 连接",
  connected: "最近一次 SSH 测试成功",
  failed: "最近一次 SSH 测试失败",
  untrusted: "请在编辑 VPS 时测试连接并核验 SSH 主机指纹",
};

export default function Vps({
  visible,
  deploy,
  openNodes,
  selectedVpsId: _selectedVpsId,
  onSelectVps,
}: {
  visible: boolean;
  deploy: (id: string) => void;
  openNodes: (id: string) => void;
  selectedVpsId?: string;
  onSelectVps?: (id: string) => void;
}) {
  const { data, call, run } = useApp();
  const pageTasks = usePageTasks();
  const [editing, setEditing] = useState<VPS | null>(null);
  const [authMethod, setAuthMethod] = useState<SSHAuthMethod>("password");
  const [selected, setSelected] = useState<string | null>(null);
  const [overridePublicAddress, setOverridePublicAddress] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [detail, setDetail] = useState<unknown>(null);
  const [detailLabel, setDetailLabel] = useState("");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [retirementPreview, setRetirementPreview] = useState<VpsRemovalPreview | null>(null);
  const [removeCloudflare, setRemoveCloudflare] = useState(true);
  const [uninstallRemote, setUninstallRemote] = useState(true);
  const [connectionStatus, setConnectionStatus] = useState<Record<string, keyof typeof sshLabels>>({});
  const startedChecks = useRef(false);
  useEffect(() => {
    if (!visible || !data?.vps.length || startedChecks.current) return;
    startedChecks.current = true;
    const ids = data.vps.map((host) => host.id);
    setConnectionStatus(Object.fromEntries(ids.map((id) => [id, "checking" as const])));
    // Share the queue across workers to limit simultaneous SSH handshakes.
    const queue = ids.values();
    const checkHosts = async () => {
      for (const id of queue) {
        let status: keyof typeof sshLabels = "connected";
        try {
          await call("sshCheck", id);
        } catch (error) {
          status = parseHostKeyChallenge(error) ? "untrusted" : "failed";
        }
        // A newer manual test takes precedence.
        setConnectionStatus((old) => old[id] === "checking" ? { ...old, [id]: status } : old);
      }
    };
    for (let i = 0; i < Math.min(ids.length, 4); i++) void checkHosts();
  }, [visible, data?.vps, call]);
  if (!data) return null;
  const current = data.vps.find((v) => v.id === selected);
  const zoneName = current && recoveryZone(current, data.nodes);
  const latestHostTask = current && data.tasks.findLast((task) => task.vpsId === current.id);
  const canTestOrSave = editing && (authMethod === "password" ? !!editing.password
    : authMethod === "privateKey" ? !!editing.keyPath.trim()
    : true);
  const openEditor = (vps: VPS) => {
    setAuthMethod(vps.auth === "password" ? "password" : vps.keyPath ? "privateKey" : "mainKey");
    setTestResult(null);
    setOverridePublicAddress(vps.publicAddress !== vps.address);
    setEditing(vps);
  };
  const connectionDraft = (vps: VPS): VPS => ({
    ...vps,
    publicAddress: overridePublicAddress ? vps.publicAddress : vps.address,
    auth: authMethod === "password" ? "password" : "key",
    keyPath: authMethod === "privateKey" ? vps.keyPath : "",
    password: authMethod === "password" ? vps.password : "",
  });
  const recovery = testResult?.status === "success" && editing &&
    JSON.stringify(testResult.draft) === JSON.stringify(connectionDraft(editing))
    ? testResult.recovery : null;
  const needsRetest = testResult?.status === "success" && !!testResult.recovery && !recovery;
  const set = <K extends keyof VPS>(k: K, v: VPS[K]) =>
    setEditing((old) => (old ? { ...old, [k]: v } : old));
  const runAction = (id: string, action: () => Promise<unknown>, success = "") => {
    void run(async () => {
      setPendingAction(id);
      try {
        await action();
      } finally {
        setPendingAction(null);
      }
    }, success);
  };
  const activeTest = useRef<number | null>(null);
  useEffect(() => () => {
    if (activeTest.current !== null) window.clearTimeout(activeTest.current);
    activeTest.current = null;
  }, []);
  const stopWaiting = () => {
    if (activeTest.current !== null) window.clearTimeout(activeTest.current);
    activeTest.current = null;
    setTesting(false);
  };
  const runConnectionTest = async (challenge?: HostKeyChallenge) => {
    if (!editing || !canTestOrSave || activeTest.current !== null) return;
    const target = connectionDraft(editing);
    const seconds = target.jumpId ? 40 : 20;
    const timer = window.setTimeout(() => {
      stopWaiting();
      setTestResult({ status: "failed", message: `连接测试超时（${seconds} 秒），请检查网络和 SSH 端口后重试。` });
    }, seconds * 1000);
    activeTest.current = timer;
    setTestResult(null);
    setTesting(true);
    try {
      if (challenge) {
        await call("trustHost", {
          address: challenge.address,
          fingerprint: challenge.fingerprint,
        });
        if (activeTest.current !== timer) return;
      }
      let jumpSummary = "";
      if (target.jumpId) {
        const jump = data.vps.find((v) => v.id === target.jumpId);
        if (!jump) throw new Error("所选跳板机不存在");
        const jumpResult = await call<{ latencyMs: number }>("sshTest", jump);
        if (activeTest.current !== timer) return;
        setConnectionStatus((old) => ({ ...old, [jump.id]: "connected" }));
        jumpSummary = `跳板机 ${jump.name} ${jumpResult.latencyMs} ms`;
      }
      const result = await call<{ latencyMs: number; output: string; recovery?: RecoveryPreview | null; warning?: string }>("sshTest", target);
      if (activeTest.current !== timer) return;
      setConnectionStatus((old) => ({ ...old, [target.id]: "connected" }));
      setTestResult({
        status: "success",
        latencyMs: result.latencyMs,
        output: result.output,
        jumpSummary,
        draft: target, recovery: result.recovery, warning: result.warning,
      });
    } catch (error) {
      if (activeTest.current !== timer) return;
      const challenge = parseHostKeyChallenge(error);
      if (challenge) {
        setTestResult({ status: "host-key", challenge });
        return;
      }
      setConnectionStatus((old) => ({ ...old, [target.id]: "failed" }));
      setTestResult({ status: "failed", message: errorText(String(error)) });
    } finally {
      if (activeTest.current === timer) stopWaiting();
    }
  };
  return (
    <>
      <PageHeader
        title={current ? current.name : "VPS 管理"}
        description={
          current
            ? "配置与节点以这台 VPS 的 fq 数据为准。"
            : "管理 SSH 连接、公网与 NAT 主机。"
        }
        leading={
          current ? (
            <Button
              variant="ghost"
              onClick={() => {
                setSelected(null);
                setDetail(null);
              }}
            >
              <ChevronLeft size={15} />
              所有主机
            </Button>
          ) : undefined
        }
        actions={
          <Button
            variant="default"
            loading={pendingAction === "new-vps"}
            disabled={pendingAction !== null}
            onClick={() => {
              runAction("new-vps", async () => openEditor(await call<VPS>("newVps")));
            }}
          >
            <Plus size={16} />
            添加 VPS
          </Button>
        }
      />
      {current ? (
        <>
          <div className="detail-banner">
            <div className="host-symbol">
              <Server size={25} />
            </div>
            <div className="grow">
              <h2 className="flex items-center gap-2">
                <span
                  className={`ssh-status-dot ${connectionStatus[current.id] || "unknown"}`}
                  title={sshLabels[connectionStatus[current.id] || "unknown"]}
                />
                {current.name}
              </h2>
              <p>
                {current.username}@{current.address}:{current.sshPort}
              </p>
            </div>
            <Button onClick={() => deploy(current.id)}>部署此主机</Button>
            <Button onClick={() => openNodes(current.id)}>查看节点</Button>
            <Badge>{current.kind === "nat" ? "NAT VPS" : "公网 VPS"}</Badge>
            {current.tailscale && <Badge tone="blue">Tailscale</Badge>}
          </div>
          <div className="toolbar wrap">
            {current.auth === "password" ? (
              <Button
                loading={pendingAction === "install-key"}
                disabled={pendingAction !== null}
                onClick={() => runAction("install-key", async () => {
                  const result = await call("installSSHKey", { vpsId: current.id });
                  setDetail(result);
                  setDetailLabel("SSH 主密钥安装与验证结果");
                }, "SSH 公钥已安装并验证，已切换为密钥认证")}
              >
                安装 SSH 主密钥
              </Button>
            ) : (
              <Badge tone="good">SSH 密钥认证已启用</Badge>
            )}
            <Button
              onClick={() => openEditor(current)}
            >
              <Pencil size={15} />
              编辑
            </Button>
            <Button
              loading={pendingAction === "terminal"}
              disabled={pendingAction !== null}
              onClick={() => runAction("terminal", () =>
                call("openWindow", { type: "terminal", id: current.id }),
              )}
            >
              <Terminal size={15} />
              SSH 终端
            </Button>
            <Button
              loading={pendingAction === "logs"}
              disabled={pendingAction !== null}
              onClick={() => runAction("logs", () =>
                call("openWindow", { type: "logs", id: current.id }),
              )}
            >
              <ScrollText size={15} />
              实时日志
            </Button>
            <Button
              loading={pendingAction === "install-fq"}
              disabled={pendingAction !== null}
              onClick={() => runAction("install-fq", () => pageTasks.submit("installFq", current.id))}
            >
              安装 / 更新 fq
            </Button>
            <Button
              loading={pendingAction === "sync" || data.tasks.some(t => t.vpsId === current.id && t.type === "手动同步 VPS 节点" && ["queued","running","cancelling"].includes(t.state))}
              disabled={pendingAction !== null}
              onClick={() => runAction("sync", () => pageTasks.submit("syncVps", current.id))}
            >
              <RefreshCw size={15} />
              手动同步节点
            </Button>
            <div className="inline-flex items-center gap-1">
              <Button
                loading={pendingAction === "status"}
                disabled={pendingAction !== null}
                onClick={() => runAction("status", async () => {
                  setDetail(await call("remoteRead", { vpsId: current.id, action: "status", manual: true }));
                  setDetailLabel("远程服务状态检查结果");
                })}
              >
                检查远程服务状态
              </Button>
              <HelpTip
                label="检查远程服务状态说明"
                title="检查远程服务状态"
                description="通过 SSH 执行 fq status，查看远程服务的原始状态。"
                steps={[
                  "查看 sing-box、Caddy、Tunnel 和 WARP 的运行状态。",
                  "如果服务器安装了 Tailscale，还会尝试读取服务器端 Tailscale 状态。",
                  "如果你只想确认 SSH 是否能连接，请在添加或编辑 VPS 窗口中使用「测试连接」。",
                ]}
              />
            </div>
            <Button
              loading={pendingAction === "ssh-config"}
              disabled={pendingAction !== null}
              onClick={() => runAction("ssh-config", async () => {
                const result = await call<{
                  includeAdded: boolean;
                  sshConfigPath: string;
                  path: string;
                  alias: string;
                  command: string;
                }>("sshConfig", current.id);
                setDetail(result);
                setDetailLabel(
                  result.includeAdded
                    ? "独立 SSH config 已生成，并已添加 Include"
                    : "独立 SSH config 已生成，Include 已存在",
                );
              })}
            >
              生成独立 SSH config
            </Button>
          </div>
          <VpsServiceStatus
            key={current.id}
            vpsId={current.id}
            visible={visible}
            busy={data.tasks.some((task) => task.vpsId === current.id && isTaskActive(task))}
            taskRevision={latestHostTask ? `${latestHostTask.id}:${latestHostTask.state}` : ""}
            restart={(unit) => runAction(unit, () => pageTasks.submit("restartRemoteService", { vpsId: current.id, unit }))}
            pendingAction={pendingAction}
          />
          {detail !== null && (
            <details className="result-disclosure">
              <summary>{detailLabel || "查看最近操作结果"}</summary>
              <pre className="output">{pretty(detail)}</pre>
            </details>
          )}
          <dl className="details">
            <dt>公网地址</dt>
            <dd>{current.publicAddress}</dd>
            <dt>跳板机</dt>
            <dd>
              {data.vps.find((v) => v.id === current.jumpId)?.name || "无"}
            </dd>
            <dt>独立域名空间标识</dt>
            <dd className="namespace-detail">
              <code className="namespace-code">{current.namespace}</code>
              <span className="muted">
                {zoneName
                  ? current.zoneId ? `绑定 Zone：${zoneName}` : `原 Zone：${zoneName}（待绑定）`
                  : "尚未绑定 Cloudflare Zone"}
              </span>
            </dd>
            <dt>Tunnel</dt>
            <dd>{current.tunnelId || "部署 Argo 时创建"}</dd>
          </dl>
          <div className="danger-zone">
            <Button
              variant="danger"
              loading={pendingAction === "retirement-preview"}
              disabled={pendingAction !== null}
              onClick={() => runAction("retirement-preview", async () => {
                const preview = await call<VpsRemovalPreview>("vpsRemovalPreview", { vpsId: current.id });
                setRetirementPreview(preview);
                setRemoveCloudflare(preview.cloudflare.verified);
                setUninstallRemote(preview.remote.canUninstall);
              })}
            >
              {pendingAction === "retirement-preview" ? "检查中…" : "检查并退役 VPS"}
            </Button>
          </div>
          <Modal
            wide
            open={!!retirementPreview}
            onClose={() => setRetirementPreview(null)}
            title={`退役 ${current.name}`}
            description="检查本地依赖、Cloudflare 资源和远程服务。共享、外部或无法确认归属的资源会保留。"
            footer={
              <>
                <Button onClick={() => setRetirementPreview(null)}>取消</Button>
                <Button
                  variant="danger"
                  loading={pendingAction === "retire-vps"}
                  disabled={!!retirementPreview?.local.blockers.length || (removeCloudflare && !retirementPreview?.cloudflare.verified) || (uninstallRemote && !retirementPreview?.remote.canUninstall) || pendingAction !== null}
                  onClick={() => runAction("retire-vps", async () => {
                    await pageTasks.submit("retireVps", { vpsId: current.id, removeCloudflare, uninstallRemote });
                    setRetirementPreview(null);
                  })}
                >
                  {pendingAction === "retire-vps" ? "正在提交退役…" : "确认退役并删除"}
                </Button>
              </>
            }
          >
            {retirementPreview && (
              <div className="grid gap-4">
                <section className="grid gap-2">
                  <strong>本地依赖</strong>
                  <p className="text-sm">VPS 节点 {retirementPreview.local.nodes} 个 · 关联链路：{retirementPreview.local.chains.join("、") || "无"}</p>
                  {retirementPreview.local.blockers.map((item) => <p key={item} className="text-sm text-destructive">{item}</p>)}
                </section>
                <section className="grid gap-2">
                  <strong>Cloudflare DNS</strong>
                  {retirementPreview.cloudflare.dns.length ? retirementPreview.cloudflare.dns.map((item) => <p key={item.id} className="text-sm">{item.action === "delete" ? "将删除" : "保留"} · {item.hostname} · {item.detail} · {item.reason}</p>) : <p className="hint">没有找到可确认归属的 DNS 记录</p>}
                  <strong>Origin Rules</strong>
                  {retirementPreview.cloudflare.origins.length ? retirementPreview.cloudflare.origins.map((item) => <p key={item.id} className="text-sm">{item.action === "delete" ? "将删除" : "保留"} · {item.hostname} · {item.reason}</p>) : <p className="hint">没有找到可确认归属的回源规则</p>}
                  {retirementPreview.cloudflare.unverifiedOrigins.length > 0 && (
                    <>
                      <strong>待核验 Origin Rules（不会自动删除）</strong>
                      {retirementPreview.cloudflare.unverifiedOrigins.map((item) => <p key={item.id} className="text-sm">保留 · {item.hostname} · {item.reason}</p>)}
                    </>
                  )}
                  {retirementPreview.cloudflare.unverifiedDNS.length > 0 && (
                    <>
                      <strong>待核验 DNS（不会自动删除）</strong>
                      {retirementPreview.cloudflare.unverifiedDNS.map((item) => <p key={item.id} className="text-sm">保留 · {item.hostname} · {item.detail} · {item.reason}</p>)}
                    </>
                  )}
                  <strong>Cloudflare Tunnel</strong>
                  <p className="text-sm">{retirementPreview.cloudflare.tunnel.action} · {retirementPreview.cloudflare.tunnel.name || retirementPreview.cloudflare.tunnel.id || "无"} · {retirementPreview.cloudflare.tunnel.reason}</p>
                  {retirementPreview.cloudflare.tunnel.removeRoutes.map((host) => <p key={host} className="text-sm">移除 Tunnel 路由：{host}</p>)}
                  {retirementPreview.cloudflare.tunnel.keepRoutes.map((host) => <p key={host} className="text-sm">保留 Tunnel 路由：{host}</p>)}
                  {retirementPreview.cloudflare.tunnel.externalDNSHosts.map((host) => <p key={host} className="text-sm">外部 DNS 仍引用 Tunnel：{host}</p>)}
                  {retirementPreview.cloudflare.tunnel.externalRouteReferences.map((host) => <p key={host} className="text-sm">DNS 别名仍引用 Tunnel 路由：{host}</p>)}
                  {retirementPreview.cloudflare.warnings.map((item) => <p key={item} className="text-sm text-destructive">{item}</p>)}
                  <p className="hint">{retirementPreview.cloudflare.edgeCertificate}</p>
                </section>
                <section className="grid gap-2">
                  <strong>远程 VPS</strong>
                  <p className="text-sm">{retirementPreview.remote.sshReachable
                    ? retirementPreview.remote.identityMatches
                      ? "SSH 在线，fq 主机 ID 与域名空间匹配，可执行远程卸载"
                      : retirementPreview.remote.error || "SSH 可连接，但无法确认远程主机身份"
                    : "SSH 不可连接：按离线退役处理，跳过远程卸载；仍可继续检查和清理 Cloudflare 资源"}</p>
                  <p className="text-sm">协议服务 {retirementPreview.remote.stateAvailable ? `${retirementPreview.remote.serviceCount} 项` : "无法读取"} · 网站 {retirementPreview.remote.stateAvailable ? `${retirementPreview.remote.websiteCount} 项` : "无法读取"} · 伪装站 {retirementPreview.remote.stateAvailable ? (retirementPreview.remote.hasCamouflage ? "有" : "无") : "无法读取"}</p>
                  <p className="text-sm">源站证书域名：{retirementPreview.remote.certificateDomains.join("、") || "无/无法读取"}</p>
                </section>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox checked={removeCloudflare} onCheckedChange={(v) => setRemoveCloudflare(v === true)} disabled={!retirementPreview.cloudflare.verified} />
                  删除已确认归属于此 VPS 的 DNS、Origin Rules 和 Tunnel 路由
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <Checkbox checked={uninstallRemote} onCheckedChange={(v) => setUninstallRemote(v === true)} disabled={!retirementPreview.remote.canUninstall} />
                  通过 SSH 卸载此 VPS 上的 Gungun 服务，并清理 fq 配置、备份和源站证书
                </label>
                <p className="hint">Cloudflare Zone 和 Edge 证书始终保留。未勾选的资源也会保留。</p>
              </div>
            )}
          </Modal>
        </>
      ) : data.vps.length ? (
        <div className="host-list">
          {data.vps.map((v) => (
            <button
              key={v.id}
              className="host-row interactive"
              onClick={() => {
                setSelected(v.id);
                onSelectVps?.(v.id);
              }}
            >
              <div className="host-symbol">
                <Server size={21} />
              </div>
              <div className="grow">
                <span className="flex items-center gap-2">
                  <span
                    className={`ssh-status-dot ${connectionStatus[v.id] || "unknown"}`}
                    title={sshLabels[connectionStatus[v.id] || "unknown"]}
                  />
                  <strong>{v.name}</strong>
                </span>
                <p>
                  {v.address ? `${v.address}:${v.sshPort}` : "尚未填写服务器地址"}
                </p>
                <p className="muted">
                  独立域名空间：{v.namespace}{v.zoneName ? `.${v.zoneName}` : ""}
                </p>
              </div>
              {v.jumpId && (
                <Badge>
                  经 {data.vps.find((x) => x.id === v.jumpId)?.name}
                </Badge>
              )}
              <Badge>{v.kind === "nat" ? "NAT VPS" : "公网 VPS"}</Badge>
              <span className="muted">查看详情</span>
            </button>
          ))}
        </div>
      ) : (
        <Empty title="还没有 VPS">
          添加主机后即可测试 SSH
          连接。新增和编辑时都会检查服务器上的 fq 配置。
        </Empty>
      )}
      <Modal
        open={!!editing}
        onClose={() => { if (!pendingAction) { stopWaiting(); setEditing(null); } }}
        title={
          data.vps.some((v) => v.id === editing?.id) ? "编辑 VPS" : "添加 VPS"
        }
        description="使用独立连接配置，不覆盖现有 SSH config。"
        wide
        footer={
          <>
            <Button
              type="button"
              loading={testing}
              disabled={testing || pendingAction !== null || !canTestOrSave}
              onClick={() => { void runConnectionTest(); }}
            >
              {testing ? "测试中…" : "测试连接"}
            </Button>
            {recovery && <span className="text-xs">发现 {recovery.name} · {recovery.serviceCount} 个服务</span>}
            <span className="grow" />
            <Button type="button" disabled={pendingAction !== null} onClick={testing ? stopWaiting : () => setEditing(null)}>
              {testing ? "停止等待" : "取消"}
            </Button>
            <Button form="vps-edit-form" type="submit" variant="default" loading={pendingAction === "save-vps"} disabled={pendingAction !== null || testing || needsRetest || !canTestOrSave}>
              {pendingAction === "save-vps" ? (recovery ? "恢复中…" : "保存中…") : needsRetest ? "请重新测试" : recovery ? "恢复主机及节点" : "保存 VPS"}
            </Button>
          </>
        }
      >
        {editing && (
          <form
            id="vps-edit-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (testing || needsRetest || !canTestOrSave) return;
              void run(async () => {
                setPendingAction("save-vps");
                try {
                  if (recovery) {
                    const result = await call<{ id: string }>("recoverVps", {
                      draft: connectionDraft(editing), expected: recovery,
                    });
                    setSelected(result.id);
                    onSelectVps?.(result.id);
                  } else {
                    const draft = connectionDraft(editing);
                    const start = performance.now();
                    const result = await call<VPS | { recovery: RecoveryPreview }>("saveVps", draft);
                    if ("recovery" in result) {
                      setTestResult({
                        status: "success", draft, recovery: result.recovery,
                        latencyMs: Math.round(performance.now() - start), output: "", jumpSummary: "",
                      });
                      return;
                    }
                  }
                  setEditing(null);
                } catch (error) {
                  const challenge = parseHostKeyChallenge(error);
                  if (!challenge) throw error;
                  setTestResult({ status: "host-key", challenge });
                } finally {
                  setPendingAction(null);
                }
              }, recovery ? "已恢复 VPS 和节点" : "");
            }}
          >
            <div className="form-grid">
              <Field
                label="名称"
                hint="建议使用简短英文名称，并作为 SSH Host 别名，例如 hk、hk02、jp。重复名称会在生成配置时自动追加编号。"
              >
                <Input
                  required
                  value={editing.name}
                  onChange={(e) => set("name", e.target.value)}
                />
              </Field>
              <Field label="主机类型">
                <Select
                  value={editing.kind}
                  onValueChange={(value) => set("kind", value as VPS["kind"])}
                >
                  <option value="public">普通公网 VPS</option>
                  <option value="nat">NAT VPS</option>
                </Select>
              </Field>
              <Field
                label="服务器地址"
                hint="Gungun 使用此地址建立 SSH 连接；可填写公网 IP、域名或 Tailscale IP"
                help={{
                  title: "服务器地址与节点对外地址",
                  description: "服务器地址只用于 SSH 管理连接；节点对外地址用于生成代理节点和 DNS 回源地址。",
                  steps: [
                    "普通公网 VPS 通常两个地址相同。",
                    "NAT VPS 的服务器地址可填写 Tailscale IP 或跳板机可达的内网地址。",
                    "NAT VPS 的节点对外地址应填写服务商分配的公网映射 IP。",
                  ],
                }}
              >
                <Input
                  required
                  placeholder="例如 203.0.113.10"
                  value={editing.address}
                  onChange={(e) => {
                    const address = e.target.value;
                    setEditing((old) =>
                      old
                        ? {
                            ...old,
                            address,
                            publicAddress: overridePublicAddress ? old.publicAddress : address,
                          }
                        : old,
                    );
                  }}
                />
              </Field>
              <Field
                label="节点对外地址"
                hint={overridePublicAddress
                  ? "用于生成节点连接地址与 DNS 回源；NAT VPS 填运营商分配的映射公网 IP。"
                  : "默认与服务器地址相同。只有 NAT 映射或独立对外入口时才需要单独指定。"}
              >
                <div className="grid gap-3">
                  <label className="checkbox">
                    <Checkbox
                      checked={!overridePublicAddress}
                      onCheckedChange={(checked) => {
                        setOverridePublicAddress(!checked);
                        if (checked) set("publicAddress", editing.address);
                      }}
                    />
                    与服务器地址相同
                  </label>
                  {overridePublicAddress && (
                    <Input
                      required
                      placeholder="例如 NAT 映射公网 IP"
                      value={editing.publicAddress}
                      onChange={(e) => set("publicAddress", e.target.value)}
                    />
                  )}
                </div>
              </Field>
              <Field label="SSH 端口">
                <Input
                  type="number"
                  min={1}
                  max={65535}
                  value={editing.sshPort}
                  onChange={(e) => set("sshPort", Number(e.target.value))}
                />
              </Field>
              <Field label="SSH 用户">
                <Input
                  required
                  value={editing.username}
                  onChange={(e) => set("username", e.target.value)}
                />
              </Field>
              <Field label="SSH 认证方式" hint={authMethod === "mainKey"
                ? `使用远程管理中的主密钥 ${data.settings.sshKeyPath || settingsDefaults.sshKeyPath}，该公钥需已授权给这个 SSH 用户。`
                : undefined}>
                <Select
                  value={authMethod}
                  disabled={testing || pendingAction !== null}
                  onValueChange={(value) => {
                    setAuthMethod(value as SSHAuthMethod);
                    setTestResult(null);
                  }}
                >
                  <option value="password">密码</option>
                  <option value="mainKey">Gungun 主密钥</option>
                  <option value="privateKey">指定私钥文件</option>
                </Select>
              </Field>
              {authMethod === "privateKey" && (
                <Field label="SSH 私钥文件" hint="选择服务商下载的私钥，或输入它在本机的路径。Gungun 只保存路径。">
                  <div className="flex min-w-0 items-center gap-2">
                    <Input
                      required
                      aria-label="SSH 私钥文件"
                      disabled={testing || pendingAction !== null}
                      value={editing.keyPath}
                      placeholder="例如 ~/.ssh/oci-instance.key"
                      onChange={(e) => {
                        set("keyPath", e.target.value);
                        setTestResult(null);
                      }}
                    />
                    <Button type="button" loading={pendingAction === "choose-key"}
                      disabled={testing || pendingAction !== null}
                      onClick={() => runAction("choose-key", async () => {
                        const path = await call<string | null>("chooseKey");
                        if (!path) return;
                        setEditing((old) => old?.id === editing.id ? { ...old, keyPath: path } : old);
                        setTestResult(null);
                      })}>
                      选择文件
                    </Button>
                  </div>
                </Field>
              )}
              {authMethod !== "password" && <KeyPassword path={authMethod === "privateKey" ? editing.keyPath : data.settings.sshKeyPath || settingsDefaults.sshKeyPath} />}
              {authMethod === "password" && (
                <Field
                  label="SSH 登录密码"
                  help={{
                    title: "首次 SSH 登录",
                    description: "使用服务商提供的密码连接并核验主机指纹后，可以在 VPS 详情中安装本机主密钥。",
                    steps: [
                      "在服务商控制台或初始化邮件中找到 SSH 登录密码。",
                      "先使用密码测试并保存 VPS。",
                      "进入 VPS 详情，点击「安装 SSH 主密钥」。程序会把公钥追加到 authorized_keys，并实际验证密钥登录。",
                      "验证成功后，Gungun 自动切换为密钥认证并清除本地保存的 SSH 密码。",
                    ],
                  }}
                >
                  <Input
                    type="password"
                    autoComplete="off"
                    required
                    value={editing.password}
                    disabled={testing || pendingAction !== null}
                    placeholder="输入 VPS SSH 密码"
                    onChange={(e) => {
                      set("password", e.target.value);
                      setTestResult(null);
                    }}
                  />
                </Field>
              )}
              <Field
                label="跳板机"
                help={{
                  title: "跳板机",
                  description: "当 Mac 无法直接连接目标 VPS 的 SSH 端口时，可选择一台已添加且能够访问目标的 VPS。Gungun 会先登录跳板机，再通过 SSH 转发连接目标。",
                }}
              >
                <Select
                  value={editing.jumpId || ""}
                  onValueChange={(value) => set("jumpId", value || null)}
                >
                  <option value="">无，直接连接</option>
                  {data.vps
                    .filter((v) => v.id !== editing.id)
                    .map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                </Select>
              </Field>
              <Field
                label="网络"
                help={{
                  title: "Tailscale 连接",
                  description: "如果 SSH 地址填写的是 Tailscale IP，需要本机和 VPS 都已经加入同一个可互通的 Tailnet。此开关仅作连接方式标记，不会自动替你加入 Tailnet。",
                  url: "https://tailscale.com/kb/1017/install",
                  linkLabel: "查看 Tailscale 安装说明",
                }}
              >
                <label className="checkbox">
                  <Checkbox
                    
                    checked={editing.tailscale}
                    onCheckedChange={(checked) => set("tailscale", checked)}
                  />
                  使用 Tailscale 地址连接
                </label>
              </Field>
              <Field
                label="独立域名空间标识"
                hint="创建 VPS 时自动生成的 5 位随机标识，用于拼接 node.xxx.example.com 等服务域名；保存后固定，不需要手动填写。"
                help={{
                  title: "独立域名空间标识",
                  description: "Gungun 在打开「添加 VPS」表单时自动生成 5 位随机字符，例如 s2cp2。保存后该标识固定，用于区分不同 VPS 的自动生成域名。",
                }}
              >
                <Input value={editing.namespace} readOnly />
              </Field>
            </div>
            {testResult && (
                <div
                  role={testResult.status === "failed" ? "alert" : "status"}
                  className={`inline-status-panel ${
                    testResult.status === "success"
                      ? "success"
                      : testResult.status === "host-key"
                        ? "warning"
                        : "error"
                  } w-full`}
                >
                  {testResult.status === "success" ? (
                    <CheckCircle2 size={15} />
                  ) : (
                    <AlertCircle size={15} />
                  )}
                  <div className="inline-status-content">
                    {testResult.status === "success" ? (
                      <>
                        <strong>SSH 连接成功</strong>
                        <span>
                          {[testResult.jumpSummary, `目标 ${testResult.latencyMs} ms`]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                        {testResult.warning && <span>{testResult.warning}</span>}
                        {testResult.recovery && !recovery && <span>表单已变更，请重新测试后恢复。</span>}
                        {recovery && <>
                          <strong>发现已有主机 · {recovery.name}</strong>
                          {data.vps.some(v => v.id === editing?.id) && <>
                            <span>本地 ID 与远端不一致。确认后替换本地身份，旧节点保留在独立分组。</span>
                            <code className="mono break-all">本地 ID · {editing?.id}</code>
                          </>}
                          <code className="mono break-all">远端 ID · {recovery.hostId}</code>
                          <span>已部署 {recovery.serviceCount} 个服务 · 域名空间 {recovery.namespace}</span>
                          <span>恢复将沿用服务器上的主机信息，仅写入本地，不会重新部署。</span>
                        </>}
                        {testResult.output && (
                          <details>
                            <summary>查看系统信息</summary>
                            <pre className="output">{testResult.output}</pre>
                          </details>
                        )}
                      </>
                    ) : testResult.status === "host-key" ? (
                      <>
                        <strong>
                          {testResult.challenge.code === "HOST_KEY_CHANGED"
                            ? "SSH 主机指纹发生变化"
                            : "首次连接，需要核验 SSH 主机指纹"}
                        </strong>
                        <span>{testResult.challenge.address}</span>
                        <code className="mono break-all text-foreground">
                          {testResult.challenge.fingerprint}
                        </code>
                        <p>
                          {testResult.challenge.code === "HOST_KEY_CHANGED"
                            ? "此地址已有受信任的指纹，但服务器返回了不同指纹。请先通过服务商控制台或其他可信渠道重新核验。"
                            : "请先通过服务商控制台或其他可信渠道核验此指纹。信任后，Gungun 会自动保存并重新执行 SSH 测试。"}
                        </p>
                        <div className="mt-2">
                          <Button
                            type="button"
                            variant="default"
                            loading={testing}
                            disabled={testing || pendingAction !== null}
                            onClick={() => {
                              void runConnectionTest(testResult.challenge);
                            }}
                          >
                            {testing
                              ? "正在信任并重新测试…"
                              : testResult.challenge.code === "HOST_KEY_CHANGED"
                                ? "已核验，更新指纹并继续测试"
                                : "信任指纹并继续测试"}
                          </Button>
                        </div>
                      </>
                    ) : (
                      <>
                        <strong>SSH 连接失败</strong>
                        <span>{testResult.message}</span>
                      </>
                    )}
                  </div>
                </div>
            )}
          </form>
        )}
      </Modal>
    </>
  );
}

