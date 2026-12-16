import { useState } from "react";
import { Activity } from "lucide-react";
import { settingsDefaults, vpnGateExitNames, vpnGateExitSchema } from "@gungun/domain";
import { useApp } from "../api";
import { Button } from "./ui";
import { useProxyStatus } from "./useProxyStatus";

export default function ProxyBar({ openSettings }: { openSettings: () => void }) {
  const { data, call, run } = useApp();
  const { status, refresh } = useProxyStatus();
  const [busy, setBusy] = useState(false);
  const [showUnavailable, setShowUnavailable] = useState(false);
  const [awaitingApproval, setAwaitingApproval] = useState(false);
  const active = data?.activeProxy;
  const pool = active?.kind === "vpnGate" ? vpnGateExitSchema.safeParse(active.id) : null;
  const subjectName = pool?.success ? vpnGateExitNames[pool.data] : active?.kind === "chain"
    ? data?.chains.find((chain) => chain.id === active.id)?.name
    : data?.nodes.find((node) => node.id === active?.id)?.name;
  const running = status?.runtime.state === "running";
  const tun = !!status?.runtime.tun;
  const enabled = !!status?.system.enabled;
  const conflict = status?.system.conflict;
  const processing = busy || status?.runtime.state === "starting" || status?.runtime.state === "switching";
  const port = running ? status.runtime.port : data?.settings.localProxyPort ?? settingsDefaults.localProxyPort;
  const toggle = (useTun: boolean) => {
    if (!status || processing) return;
    if (!status.supportsSystemProxy) {
      setShowUnavailable(true);
      return;
    }
    const action = useTun ? (tun ? "disableTun" : "enableTun") : enabled ? "disableSystem" : "enableSystem";
    setBusy(true);
    setAwaitingApproval(false);
    void run(async () => {
      const result = await call<true | "enabled" | "requiresApproval">("localProxyAction", { action });
      setAwaitingApproval(result === "requiresApproval");
      await refresh();
    }).finally(() => setBusy(false));
  };

  function renderSwitch(useTun: boolean, checked: boolean, blocked: boolean) {
    const hint = blocked ? (useTun ? "请先关闭系统代理或处理冲突" : "请先关闭 TUN 模式")
      : useTun ? "通过虚拟网卡接管流量，沿用当前节点或分流规则" : "配置 macOS 系统代理";
    return (
      <span title={hint}>
        <button type="button" role="switch" aria-checked={checked}
          disabled={!status || processing || (!checked && (blocked || !subjectName))}
          onClick={() => toggle(useTun)}
          className="inline-flex items-center gap-2 rounded-md px-2 py-1 text-sm focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50">
          {useTun ? "TUN 模式" : "系统代理"}
          <span aria-hidden="true" className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${checked ? "bg-primary" : "bg-muted-foreground/45"}`}>
            <span className={`absolute top-0.5 left-0.5 size-4 rounded-full bg-white shadow transition-transform ${checked ? "translate-x-4" : ""}`} />
          </span>
        </button>
      </span>
    );
  }
  return (
    <footer className="proxy-bar border-t border-border bg-card" aria-label="本机代理控制栏">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Activity size={16} />
        <div className="min-w-0">
          <strong className="block truncate">{subjectName || "尚未设置活动节点"}</strong>
          {running && <small className="text-muted-foreground">{tun ? "TUN 模式 · " : !enabled && "仅本机监听 · "}127.0.0.1:{port}</small>}
        </div>
      </div>
      {status?.supportsTun && renderSwitch(true, tun, enabled || !!conflict)}
      {conflict ? <Button size="sm" onClick={openSettings}>处理代理冲突</Button> : renderSwitch(false, enabled, tun)}
      {showUnavailable && status?.supportsSystemProxy === false && (
        <p role="status" className="m-0 basis-full text-muted-foreground">
          开启系统代理需要已签名的 Gungun.app。开发模式可在「设置 → 本机代理 → 代理诊断」点击「启动本机 HTTP / SOCKS 代理」。
        </p>
      )}
      {awaitingApproval && !enabled && (
        <p role="status" className="m-0 basis-full text-muted-foreground">
          请在 macOS「登录项与扩展」中允许 Gungun 的后台辅助程序，然后回来再次打开所选模式。
        </p>
      )}
    </footer>
  );
}
