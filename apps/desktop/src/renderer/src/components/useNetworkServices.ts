import { useCallback, useEffect, useRef, useState } from "react";
import type { NetworkService } from "../../../main/system-proxy";
import { useApp } from "../api";

export function useNetworkServices() {
  const { call } = useApp();
  const [services, setServices] = useState<NetworkService[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const reload = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true);
    setError("");
    setServices([]);
    try {
      const list = await call<NetworkService[]>("networkServices");
      if (current !== generation.current) return null;
      setServices(list);
      return list;
    } catch (cause) {
      if (current === generation.current)
        setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, [call]);
  return { services, loading, error, reload };
}
