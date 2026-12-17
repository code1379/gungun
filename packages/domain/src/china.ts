// Offline snapshot of MetaCubeX/meta-rules-dat. See resources/THIRD_PARTY_NOTICES.md.
import bundled from "./china.json";
import { z } from "zod";

export type ChinaRules = typeof bundled;
export const builtinChina = bundled;
export interface GeoFilesStatus {
  digest: string;
  updatedAt: string | null;
  domains: number;
  ipv4: number;
  ipv6: number;
}

export function chinaProviders(china = builtinChina) {
  return {
    "cn-domain": { type: "inline", behavior: "domain", payload: china.domains },
    "cn-ip": { type: "inline", behavior: "ipcidr", payload: china.cidrs },
  };
}

export function chinaSingBoxRules(outbound: string, china = builtinChina) {
  return [
    {
      domain_suffix: china.domains.map((d) => d.slice(2)),
      action: "route",
      outbound,
    },
    { ip_cidr: china.cidrs, action: "route", outbound },
  ];
}

// The renderer previews literal IPs and suffixes without sending the input to DNS.
function bits(ip: string) {
  if (!ip.includes(":"))
    return ip
      .split(".")
      .map((n) => Number(n).toString(2).padStart(8, "0"))
      .join("");
  const [left, right = []] = ip
    .split("::")
    .map((part) => (part ? part.split(":") : []));
  const words = [
    ...left,
    ...Array(8 - left.length - right.length).fill("0"),
    ...right,
  ];
  return words
    .map((n) => parseInt(n, 16).toString(2).padStart(16, "0"))
    .join("");
}

const indexes = new WeakMap<
  ChinaRules,
  { suffixes?: Set<string>; networks: Map<number, Set<string>> }
>();
export function matchesChina(host: string, china = builtinChina) {
  let index = indexes.get(china);
  if (!index) {
    index = { networks: new Map() };
    indexes.set(china, index);
  }
  const { networks } = index;
  const ip = host.replace(/^\[(.*)\]$/, "$1");
  const v6 = ip.includes(":");
  if (v6 || z.ipv4().safeParse(ip).success) {
    if (v6 && !z.ipv6().safeParse(ip).success) return false;
    const address = bits(
      v6 ? new URL("http://[" + ip + "]").hostname.slice(1, -1) : ip,
    );
    if (!networks.size) {
      for (const cidr of china.cidrs) {
        const [base, length] = cidr.split("/");
        const binary = bits(base);
        const prefixes = networks.get(binary.length) ?? new Set<string>();
        prefixes.add(binary.slice(0, Number(length)));
        networks.set(binary.length, prefixes);
      }
    }
    const prefixes = networks.get(address.length);
    for (let i = 1; i <= address.length; i++)
      if (prefixes?.has(address.slice(0, i))) return true;
    return false;
  }
  const suffixes = (index.suffixes ??= new Set(
    china.domains.map((d) => d.slice(2)),
  ));
  const labels = host.split(".");
  return labels.some((_, i) => suffixes.has(labels.slice(i).join(".")));
}
