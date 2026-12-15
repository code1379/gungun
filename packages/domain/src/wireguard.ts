import { z } from "zod";
import { nodeSchema, portSchema, type ProxyNode } from "./model";

const splitList = (value = "") => value.split(",").map((part) => part.trim()).filter(Boolean);

export function parseWireGuardConfig(text: string, tagId: string, id: string, name?: string) {
  const sections = new Map<string, Map<string, string>>();
  let section: Map<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split(/[;#]/, 1)[0].trim();
    if (!line) continue;
    const heading = /^\[(interface|peer)\]$/i.exec(line);
    if (heading) {
      const key = heading[1].toLowerCase();
      if (sections.has(key)) throw new Error("请导入包含一个 Interface 和一个 Peer 的 WireGuard 配置");
      section = new Map();
      sections.set(key, section);
      continue;
    }
    const field = /^([a-z][a-z0-9]*)\s*=\s*(.+)$/i.exec(line);
    if (!section || !field) throw new Error("WireGuard 配置格式无效");
    const key = field[1].toLowerCase();
    const previous = section.get(key);
    if (previous !== undefined && !["address", "dns", "allowedips"].includes(key))
      throw new Error(`WireGuard 配置重复填写了 ${key}`);
    section.set(key, previous === undefined ? field[2] : `${previous},${field[2]}`);
  }
  const local = sections.get("interface");
  const peer = sections.get("peer");
  if (!local || !peer) throw new Error("WireGuard 配置需要 Interface 和 Peer 两段");
  const endpoint = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(peer.get("endpoint") ?? "");
  const port = portSchema.safeParse(Number(endpoint?.[3]));
  if (!endpoint || !port.success || (endpoint[1] && !z.ipv6().safeParse(endpoint[1]).success))
    throw new Error("WireGuard Endpoint 需要地址和端口，IPv6 对端地址用方括号括起来");
  const addresses = splitList(local.get("address"));
  const ipv4 = addresses.filter((address) => !address.includes(":"));
  const ipv6 = addresses.filter((address) => address.includes(":"));
  if (ipv4.length > 1 || ipv6.length > 1) throw new Error("WireGuard 节点最多支持一个 IPv4 和一个 IPv6 隧道地址");
  const dns = splitList(local.get("dns"));
  if (!dns.every((value) => z.ipv4().safeParse(value).success || z.ipv6().safeParse(value).success))
    throw new Error("WireGuard 配置中的 DNS 必须是 IP 地址");
  const server = endpoint[1] ?? endpoint[2];
  const config = nodeSchema.safeParse({
    id, tagId, name: name || `WireGuard ${server}`.slice(0, 120), protocol: "wireguard", address: server, port: port.data,
    wireguard: {
      ipv4: ipv4[0], ipv6: ipv6[0], dns,
      privateKey: local.get("privatekey"), publicKey: peer.get("publickey"), preSharedKey: peer.get("presharedkey"),
      allowedIPs: splitList(peer.get("allowedips")),
      mtu: local.has("mtu") ? Number(local.get("mtu")) : undefined,
      keepalive: peer.has("persistentkeepalive") ? Number(peer.get("persistentkeepalive")) : undefined,
    },
  });
  if (!config.success) throw new Error("WireGuard 配置的密钥、地址、AllowedIPs 或其他参数无效");
  return config.data;
}

export function formatWireGuardConfig(node: ProxyNode): string {
  const wg = node.wireguard;
  if (!wg) throw new Error("缺少 WireGuard 配置");
  const server = node.address.includes(":") ? `[${node.address}]` : node.address;
  return [
    "[Interface]",
    `PrivateKey = ${wg.privateKey}`,
    `Address = ${[wg.ipv4, wg.ipv6].filter(Boolean).join(", ")}`,
    ...(wg.dns.length ? [`DNS = ${wg.dns.join(", ")}`] : []),
    ...(wg.mtu !== undefined ? [`MTU = ${wg.mtu}`] : []),
    "",
    "[Peer]",
    `PublicKey = ${wg.publicKey}`,
    ...(wg.preSharedKey ? [`PresharedKey = ${wg.preSharedKey}`] : []),
    `AllowedIPs = ${wg.allowedIPs.join(", ")}`,
    `Endpoint = ${server}:${node.port}`,
    ...(wg.keepalive !== undefined ? [`PersistentKeepalive = ${wg.keepalive}`] : []),
    "",
  ].join("\n");
}
