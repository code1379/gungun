import { isIP } from "node:net";
import seed from "../../../../resources/warp-ipv6.json";
import { warpSources } from "../warp-sources";
import type { AccountKind } from "./warp-account";
import type { Store } from "./store";

export type Listed = { ip: string; port: number; region: string };
type Cached = { items: Listed[]; updated: number };
export function parseList(text: string, family: 4 | 6) {
  const items: Listed[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match =
      /^(?:\[([\da-f:]+)\]|([\d.]+)):(\d{1,5})(?:@([^|]*)(?:\|.*)?)?$/i.exec(
        line.trim(),
      );
    if (!match) continue;
    const ip = match[1] || match[2],
      port = Number(match[3]);
    if (isIP(ip) !== family || port < 1 || port > 65535) continue;
    // Subscription data must never address local, private or multicast services.
    if (family === 6) {
      if (!/^[23][a-f0-9]{3}:/i.test(ip) || /^2001:0?db8:/i.test(ip)) continue;
    } else {
      const [a, b] = ip.split(".").map(Number);
      if (
        [0, 10, 127].includes(a) ||
        a >= 224 ||
        (a === 169 && b === 254) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19))
      )
        continue;
    }
    if (items.some((e) => e.ip === ip && e.port === port)) continue;
    const region = (match[4] ?? "")
      .trim()
      .replace(/\s+IPv6$/i, "")
      .slice(0, 40);
    items.push({ ip, port, region });
    if (items.length === 128) break;
  }
  if (!items.length) throw new Error("订阅未返回可用端点");
  return items;
}

export function official(kind: AccountKind, protocol: "H2" | "H3") {
  const warp = kind === "WARP";
  const ipv4 = warp
    ? ["162.159.198.2", "162.159.199.2"]
    : ["162.159.197.2", "162.159.197.1"];
  const ipv6 = warp
    ? ["2606:4700:103::2", "2606:4700:104::2"]
    : ["2606:4700:102::2", "2606:4700:102::1"];
  const count = warp || protocol === "H3" ? 2 : 1;
  return { ipv4: ipv4.slice(0, count), ipv6: ipv6.slice(0, count) };
}

// Refresh on first use after the publisher's Beijing-time update windows.
export function lastUpdate(now: number) {
  const hour = 3600000,
    midnight =
      Math.floor((now + 8 * hour) / (24 * hour)) * 24 * hour - 8 * hour;
  return [22, 17, 12, 5, -2]
    .map((h) => midnight + h * hour)
    .find((t) => t <= now)!;
}
export async function getList(
  store: Store,
  kind: AccountKind,
  family: 4 | 6,
  refresh: boolean,
) {
  const group = kind === "WARP" ? "warp" : "zt";
  const key = `${group}${family}` as const;
  const name = "warp-list-" + key;
  const cache = store.local<Cached>(name);
  const local = cache ?? {
    items: family === 6 ? parseList(seed[group].join("\n"), 6) : [],
    updated: 0,
  };
  if (!refresh && (family === 6 || local.updated >= lastUpdate(Date.now())))
    return { ...local, warning: "" };
  try {
    const response = await fetch(warpSources[key], {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok || !response.body) throw new Error();
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 128 * 1024) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(Buffer.from(value));
    }
    const items = parseList(Buffer.concat(chunks).toString(), family);
    const data = { items, updated: Date.now() };
    store.saveLocal(name, data);
    return { ...data, warning: "" };
  } catch {
    if (!local.items.length)
      throw new Error(
        "第三方 IPv" + family + " 列表获取失败，请重试或取消勾选",
      );
    return { ...local, warning: "更新失败，正在使用上次保存的列表" };
  }
}
