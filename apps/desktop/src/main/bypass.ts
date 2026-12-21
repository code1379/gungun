import { isIP } from "node:net";
import type { LocalCore } from "@gungun/domain";

// Only the interactive runtime receives these rules. A benchmark must still
// traverse its test node even if the test URL matches a local exception.
export function applyBypass(
  config: Record<string, unknown>,
  core: LocalCore,
  entries: string[],
  tun = false,
) {
  if (!entries.length) return config;
  const active = [...new Set(entries)].filter(
    (entry) => !/^(process|tcp|udp):/.test(entry) || (tun && core === "mihomo"),
  );
  if (!active.length) return config;
  const rules = active.map((entry) => {
    if (entry.startsWith("process:"))
      return "PROCESS-NAME," + entry.slice(8) + ",DIRECT";
    if (/^(tcp|udp):/.test(entry)) {
      const [network, port] = entry.split(":");
      return `AND,((NETWORK,${network.toUpperCase()}),(DST-PORT,${port})),DIRECT`;
    }
    const [host] = entry.split("/");
    const family = isIP(host);
    const suffix = entry.startsWith("*.");
    const value = family
      ? entry.includes("/")
        ? entry
        : entry + (family === 4 ? "/32" : "/128")
      : suffix
        ? entry.slice(2)
        : entry;
    if (core === "mihomo") {
      const type = family
        ? family === 4
          ? "IP-CIDR"
          : "IP-CIDR6"
        : suffix
          ? "DOMAIN-SUFFIX"
          : "DOMAIN";
      return type + "," + value + ",DIRECT" + (family ? ",no-resolve" : "");
    }
    return {
      [family ? "ip_cidr" : suffix ? "domain_suffix" : "domain"]: [value],
      outbound: "gungun-bypass",
    };
  });
  if (core === "mihomo") {
    config.rules = [
      ...rules,
      ...(Array.isArray(config.rules) ? config.rules : []),
    ];
  } else {
    const route = config.route as Record<string, unknown>;
    route.rules = [
      ...rules,
      ...(Array.isArray(route.rules) ? route.rules : []),
    ];
    (config.outbounds as unknown[]).push({
      type: "direct",
      tag: "gungun-bypass",
    });
  }
  return config;
}
