import { useCallback, useEffect, useState } from "react";
import type { RuntimeStatus } from "../../../main/local-runtime";
import type { SystemProxyStatus } from "../../../main/system-proxy";
import type { MacProxyServiceStatus } from "../../../main/macos-registration";
import { useApp } from "../api";

export interface ProxyStatus {
  runtime: RuntimeStatus;
  system: SystemProxyStatus;
  supportsTun?: boolean;
  supportsSystemProxy: boolean;
  developmentProxy?: boolean;
  registration?: { state: MacProxyServiceStatus; error?: string };
}

export function useProxyStatus(watching = true, includeRegistration = false) {
  const { call } = useApp();
  const [status, setStatus] = useState<ProxyStatus | null>(null);
  const read = useCallback(() => call<ProxyStatus>("proxyStatus", { includeRegistration }), [call, includeRegistration]);
  const refresh = async () => setStatus(await read());
  useEffect(() => {
    if (!watching) return;
    let alive = true;
    const poll = async () => {
      try {
        const next = await read();
        if (alive) setStatus(next);
      } catch {
        // An action that fails is reported separately through app feedback.
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [read, watching]);
  return { status, refresh };
}
