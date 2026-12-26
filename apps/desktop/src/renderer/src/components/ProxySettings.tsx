import { useEffect, useState } from "react";
import { localCoreSchema, settingsDefaults, type LocalCore } from "@gungun/domain";
import { useApp } from "../api";
import { Badge, Button, Field, Input, Modal, Select } from "./ui";
import { useNetworkServices } from "./useNetworkServices";
import { useProxyStatus } from "./useProxyStatus";

const registrationLabels = {
  enabled: { text: "已授权", tone: "neutral" },
  requiresApproval: { text: "已安装，待系统批准", tone: "blue" },
  notRegistered: { text: "未安装", tone: "neutral" },
  notFound: { text: "未安装", tone: "neutral" },
  unknown: { text: "状态不可用", tone: "neutral" },
} as const;

export default function ProxySettings({
  core,
  onCoreChange,
  port,
  onPortChange,
}: {
  core: LocalCore;
  onCoreChange: (core: LocalCore) => void;
  port: number | "";
  onPortChange: (port: number | "") => void;
}) {
  const { data, call, run } = useApp();
  const geo = data?.geoFiles;
  const network = useNetworkServices();
  const services = network.services;
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [result, setResult] = useState("");
  const [logsOpen, setLogsOpen] = useState(false);
  const { status, refresh } = useProxyStatus(true, true);
  const [connected, setConnected] = useState<boolean | null>(null);
  const checkHelper = async () => {
    setConnected(null);
    try { setConnected(await call<boolean>("checkProxyHelper")); }
    catch { setConnected(false); }
    await refresh();
  };
  const reload = network.reload;
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    if (!status?.supportsSystemProxy) return;
    let alive = true;
    void call<boolean>("checkProxyHelper").then(
      ok => { if (alive) setConnected(ok); },
      () => { if (alive) setConnected(false); },
    );
    return () => { alive = false; };
  }, [call, status?.supportsSystemProxy]);
  const registration = status?.registration;
  const registrationLabel = registration ? registrationLabels[registration.state] : null;
  const running = status?.runtime.state === "running";
  const coreBusy = busy || status?.runtime.state === "starting" || status?.runtime.state === "switching";
  const execute = (id: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setBusyAction(id);
    setResult("");
    void run(fn).finally(() => { setBusy(false); setBusyAction(null); });
  };
  return (
    <div className="grid gap-4">
    <section className="settings-card settings-section">
      <h2>本机代理</h2>
      <p>配置本机运行的代理核心、监听端口与大陆规则数据。</p>
      <div className="form-grid">
        <Field label="本机代理内核" hint="用于本机连接节点和本机测速。更换前请先停止本机代理。">
          <Select aria-label="本机代理内核" value={core} disabled={busy} onValueChange={(value) => {
            onCoreChange(localCoreSchema.parse(value));
            setResult("");
          }}>
            <option value="sing-box">sing-box</option>
            <option value="mihomo">mihomo</option>
          </Select>
        </Field>
        <Field
          label="本机 mixed 监听端口"
          hint={`默认 ${settingsDefaults.localProxyPort}。HTTP 和 SOCKS 共用 127.0.0.1，修改前请先停止本机核心。`}
        >
          <Input
            type="number"
            min={1024}
            max={65535}
            value={port}
            placeholder={String(settingsDefaults.localProxyPort)}
            onChange={(e) => onPortChange(e.target.value === "" ? "" : e.target.valueAsNumber)}
          />
        </Field>
      </div>
      {geo && <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border border-border bg-[var(--subcard)] p-4">
        <div className="min-w-0 flex-1">
          <strong>GeoFiles · 中国大陆</strong>
          <p className="hint">
            {geo.updatedAt ? "更新于 " + new Date(geo.updatedAt).toLocaleString() : "应用内置"}
            {" · "}{geo.domains.toLocaleString()} 个域名 · {geo.ipv4.toLocaleString()} 个 IPv4 网段 · {geo.ipv6.toLocaleString()} 个 IPv6 网段
          </p>
          <p className="hint">来源为 MetaCubeX。更新后自动应用，使用该规则时连接可能短暂中断。</p>
        </div>
        {(["check", "update"] as const).map(action => (
          <Button key={action} type="button" size="sm" disabled={coreBusy}
            loading={busyAction === "geo-" + action}
            onClick={() => execute("geo-" + action, async () => {
              setResult(await call<string>("updateGeoFiles", action === "update"));
            })}>
            {action === "check" ? "仅检查" : "检查并更新"}
          </Button>
        ))}
      </div>}
      {result && <p role="status" className="hint py-2">{result}</p>}
      {status?.developmentProxy ? (
        <p className="hint">开发版复用签名版 Gungun.app 的后台助手。首次开启时请允许后台运行，后续开关会复用授权。请保留已登记的应用。</p>
      ) : status?.supportsSystemProxy === false ? (
        <p className="hint">
          当前平台只支持本机监听，不会更改 macOS 系统代理。启动后可在应用中配置 HTTP 或 SOCKS5 代理
          {" "}<code>127.0.0.1:{running ? status.runtime.port : data?.settings.localProxyPort ?? settingsDefaults.localProxyPort}</code>。

        </p>
      ) : <p className="hint">开启系统代理时会自动启动本机核心，并使用 macOS 当前的主网络服务。</p>}
    </section>
    <section aria-labelledby="proxy-diagnostics" className="settings-card settings-section">
        <h2 id="proxy-diagnostics">代理诊断</h2>
        <p>检查系统代理特权辅助程序、核心日志与本机网络服务状态。</p>
        {status?.supportsSystemProxy && <div className="my-3 rounded-lg border border-border bg-[var(--subcard)] p-4">
          <div className="flex flex-wrap items-center gap-2">
            <strong>系统代理辅助程序</strong>
            <span role="status" aria-label="辅助程序安装状态" title={registration?.error}>
              <Badge tone={registrationLabel?.tone}>{registrationLabel?.text ?? "读取授权中"}</Badge>
            </span>
            <Badge tone={connected === null ? "neutral" : connected ? "good" : "bad"}>
              {connected === null ? "检测中" : connected ? "连接正常" : "未连接"}
            </Badge>
            <Button type="button" disabled={busy || connected === null} onClick={() => void checkHelper()}>重新检测</Button>
            <Button type="button" loading={busyAction === "authorize"}
              disabled={coreBusy || connected === null || status.system.enabled || status.runtime.tun}
              onClick={() => execute("authorize", async () => {
                try { await call("authorizeProxy"); }
                finally { await checkHelper(); await network.reload(); }
              })}>
              {registration?.state === "enabled" ? "修复辅助程序" : "安装并授权辅助程序"}
            </Button>
          </div>
          <p className="hint mt-2">{registration?.state === "requiresApproval"
            ? "请在 macOS「系统设置 → 通用 → 登录项与扩展」中允许 Gungun 后台运行，然后重新检测。"
            : status.system.enabled || status.runtime.tun ? "如需修复，请先关闭系统代理和 TUN。"
            : connected === false && registration?.state === "enabled"
              ? "macOS 已授权，但助手没有响应。点击「修复辅助程序」重新登记并检测连接。"
              : "系统代理和 TUN 都需要此助手。修复时会先检查连接，正常运行的助手会保留。"}</p>
        </div>}
        <strong>本机核心</strong>
        <div className="toolbar wrap">
          <Button type="button" onClick={() => setLogsOpen(true)}>核心运行日志</Button>
          <Button
            type="button"
            loading={busyAction === "download-core"}
            disabled={busy}
            onClick={() =>
              execute("download-core", async () => {
                const checked = await call<{ core: LocalCore; version: string }>("downloadLocalCore", core);
                setResult(`${checked.core} ${checked.version} 已通过版本检查`);
              })
            }
          >
            下载 / 检查 {core}
          </Button>
        </div>
        <details className="mb-4">
          <summary>高级选项 · 手动配置 HTTP / SOCKS5</summary>
          <p className="hint my-2">使用系统代理或 TUN 时无需单独启动。仅当某个应用需要手动填写代理时，才需启动监听并在该应用中填写 <code>127.0.0.1:{running ? status.runtime.port : data?.settings.localProxyPort ?? settingsDefaults.localProxyPort}</code>。此操作不会修改系统代理设置。</p>
          {status && !status.runtime.tun && !status.system.enabled && !status.system.conflict && <Button type="button" disabled={coreBusy || (!running && !data?.activeProxy)}
            loading={busyAction === "start" || busyAction === "stop"}
            onClick={() => {
              const action = running ? "stop" : "start";
              execute(action, async () => {
                await call("localProxyAction", { action });
                await refresh();
              });
            }}>
            {running ? "停止本机监听" : "启动本机监听"}
          </Button>}
        </details>
        {status?.runtime.error && <p role="alert" className="error-text">{status.runtime.error}</p>}
        {status?.supportsSystemProxy === false
          ? <p className="hint">
              {running && <>本机代理正在监听 <code>127.0.0.1:{status.runtime.port}</code>。请在需要使用代理的应用中手动填写这个地址。{" "}</>}
              当前平台不支持自动设置系统代理。
            </p>
          : status?.system.error && <p role="alert" className="error-text">{status.system.error}</p>}
        <h3 className="mb-2 font-medium">网络服务</h3>
        {network.loading && <p role="status" className="hint">正在读取网络服务…</p>}
        {network.error && <p role="alert" className="error-text">读取网络服务失败：{network.error}</p>}
        {!network.loading && !network.error && !services.length &&
          <p className="hint">未发现已启用的网络服务。</p>}
        <Button
          type="button"
          disabled={busy || network.loading}
          loading={network.loading}
          onClick={() => void network.reload()}
        >
          刷新网络服务
        </Button>
        {services.map((s) => (
          <details key={s.id}>
            <summary>{s.name} 当前代理设置</summary>
            <p className="hint">服务 ID：{s.id}</p>
            <pre className="output">{JSON.stringify(s.proxies, null, 2)}</pre>
          </details>
        ))}
        {status?.system.conflict && <Button
          type="button"
          variant="ghost"
          loading={busyAction === "proxy-conflict"}
          disabled={busy}
          onClick={() => {
            if (
              window.confirm(
                "仅在你已核验并手动处理 macOS 网络代理设置后继续。此操作会放弃发生冲突的旧恢复记录，保留当前系统配置。确认？",
              )
            )
              execute("proxy-conflict", () => call("acknowledgeProxyConflict", true));
          }}
        >
          {busyAction === "proxy-conflict" ? "正在解除恢复记录…" : "已手动处理冲突，解除旧恢复记录"}
        </Button>}
      </section>
      <Modal open={logsOpen} onClose={() => setLogsOpen(false)} wide title="本机核心日志">
        {running && <p className="hint">正在运行 {status.runtime.tun && "TUN · "}{status.runtime.core} {status.runtime.version}</p>}
        <pre className="output max-h-96 overflow-auto">{status?.runtime.logs.join("") || "暂无运行日志"}</pre>
        <p className="hint">日志保留本次应用会话的最近内容，节点凭据会被脱敏。</p>
      </Modal>
    </div>
  );
}
