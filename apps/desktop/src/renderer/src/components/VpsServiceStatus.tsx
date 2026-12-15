import { useEffect, useState } from "react";
import { RotateCw } from "lucide-react";
import { useApp } from "../api";
import { Badge, Button } from "./ui";

const services = [
  { unit: "gungun-sing-box", name: "sing-box" },
  { unit: "gungun-caddy", name: "Caddy" },
  { unit: "gungun-tunnel", name: "Tunnel" },
] as const;

type ManagedUnit = typeof services[number]["unit"];
type UnitStatus = { active: boolean; status: string };
type RemoteStatus = { services: Partial<Record<ManagedUnit, UnitStatus>> };

function statusLabel(service: UnitStatus | undefined) {
  if (!service) return { text: "未知", tone: "neutral", canRestart: false } as const;
  if (service.active) return { text: "运行中", tone: "good", canRestart: true } as const;
  if (/\b(?:crashed|failed)\b/i.test(service.status))
    return { text: "已崩溃", tone: "bad", canRestart: true } as const;
  if (/does not exist|not found|not loaded/i.test(service.status))
    return { text: "未安装", tone: "neutral", canRestart: false } as const;
  return { text: "未运行", tone: "neutral", canRestart: true } as const;
}

export function VpsServiceStatus({ vpsId, visible, busy, taskRevision, restart, pendingAction }: {
  vpsId: string;
  visible: boolean;
  busy: boolean;
  taskRevision: string;
  restart: (unit: ManagedUnit) => void;
  pendingAction: string | null;
}) {
  const { call } = useApp();
  const [snapshot, setSnapshot] = useState<RemoteStatus | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!visible || busy) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const status = await call<RemoteStatus>("remoteRead", { vpsId, action: "status" });
        if (disposed) return;
        setSnapshot(status);
        setError("");
      } catch (cause) {
        if (disposed) return;
        setSnapshot(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (!disposed) timer = setTimeout(() => void poll(), 30000);
      }
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [busy, call, taskRevision, visible, vpsId]);

  return (
    <section aria-label="远程服务状态" className="my-4 rounded-lg border border-border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">远程服务状态</h3>
        {busy && <span className="text-xs text-muted-foreground">操作结束后刷新</span>}
      </div>
      {error && <p className="mt-2 text-xs text-destructive" role="status">{error}</p>}
      {!snapshot && !error && <p className="mt-2 text-xs text-muted-foreground">正在读取服务状态…</p>}
      {snapshot && (
        <ul className="mt-2 divide-y divide-border">
          {services.map(({ unit, name }) => {
            const service = snapshot.services[unit];
            const state = statusLabel(service);
            return (
              <li key={unit} className="flex items-center justify-between gap-3 py-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-sm">{name}</span>
                  <span title={service?.status}><Badge tone={state.tone}>{state.text}</Badge></span>
                </div>
                {state.canRestart && <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`重启 ${name}`}
                  disabled={busy || pendingAction !== null}
                  loading={pendingAction === unit}
                  onClick={() => restart(unit)}
                ><RotateCw size={13} />重启</Button>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
