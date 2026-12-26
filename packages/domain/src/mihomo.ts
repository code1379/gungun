import { stringify } from "yaml";
import { isProxyProtocol, settingsDefaults, type Chain, type ProxyNode } from "./model";
import { validateChain } from "./chains";
// Only local runtime nodes receive a resolver. Catalog copies and IPC snapshots cannot serialize it.
type MasqueCredentials = { private_key: string; endpoint_pub_key: string; ipv4?: string; ipv6?: string };
const masqueKeys = new WeakMap<ProxyNode, () => MasqueCredentials>();
export function bindMasque(node: ProxyNode, resolve: () => MasqueCredentials) {
  masqueKeys.set(node, resolve);
}
export function masqueOutbound(account: MasqueCredentials, endpoint: {
  name: string; ip: string; port: number; sni: string; dns: string[]; protocol: "H2" | "H3"; cc: string;
}) {
  return {
    name: endpoint.name, type: "masque", server: endpoint.ip, port: endpoint.port, sni: endpoint.sni,
    "private-key": account.private_key, "public-key": account.endpoint_pub_key.replace(/-----[^-]+-----|\s/g, ""),
    ip: account.ipv4 || undefined, ipv6: account.ipv6 || undefined, uri: "https://cloudflareaccess.com",
    mtu: 1280, udp: true, "remote-dns-resolve": true, dns: endpoint.dns,
    ...(endpoint.protocol === "H2" ? { network: "h2" } : { "congestion-controller": endpoint.cc }),
  };
}
export function needsMihomoIPv6(proxy: Record<string, unknown>) {
  if (proxy.type === "wireguard") return !!proxy.ipv6;
  if (proxy.type !== "masque") return false;
  return [proxy.server, ...(Array.isArray(proxy.dns) ? proxy.dns : [])].some(ip =>
    typeof ip === "string" && ip.includes(":") && !ip.includes("://"));
}
export function toMihomo(n: ProxyNode, name = n.name): Record<string, unknown> {
  if (n.masque) {
    const account = masqueKeys.get(n)?.();
    if (!account) throw new Error("请在本机使用 WARP 节点，导出请前往 WARP 页面");
    return masqueOutbound(account, { name, ip:n.address, port:n.port, sni:n.sni, ...n.masque });
  }
  if (isProxyProtocol(n.protocol)) {
    return {
      name, type: n.protocol === "socks5" ? "socks5" : "http", server: n.address, port: n.port,
      ...(n.username ? { username: n.username, password: n.password } : {}),
      ...(n.protocol === "https" ? {
        tls: true, sni: n.sni || n.address, "skip-cert-verify": n.insecure,
        fingerprint: n.certificatePin || undefined,
      } : {}),
    };
  }
  if (n.protocol === "wireguard") {
    const wg = n.wireguard!;
    const defaultDNS = "2606:4700:4700::1111";
    const dns = wg.dns.length ? wg.dns : !wg.ipv4 && (
      wg.allowedIPs.includes("::/0") ||
      (wg.allowedIPs.includes("::/1") && wg.allowedIPs.includes("8000::/1"))
    ) ? [defaultDNS] : [];
    // Prefer AAAA for destinations even when the peer is a hostname.
    // A strict IPv6 policy would also block IPv4-only peer endpoints.
    return {
      name, type: "wireguard", ip: wg.ipv4, ipv6: wg.ipv6,
      "ip-version": !wg.ipv4 ? "ipv6-prefer" : undefined,
      "private-key": wg.privateKey, mtu: wg.mtu, "persistent-keepalive": wg.keepalive, udp: wg.udp,
      "remote-dns-resolve": dns.length > 0, dns: dns.length ? dns : undefined,
      peers: [{
        server: n.address, port: n.port, "public-key": wg.publicKey,
        "pre-shared-key": wg.preSharedKey, "allowed-ips": wg.allowedIPs,
      }],
    };
  }
  const base: Record<string, unknown> = {
    name,
    type: n.protocol.startsWith("vless") ? "vless" : n.protocol,
    server: n.address,
    port: n.port,
    udp: true,
  };
  if (n.protocol.startsWith("vless") || n.protocol === "vmess" || n.protocol === "tuic")
    base.uuid = n.uuid;
  else if (n.protocol === "snell") {
    base.psk = n.password;
    base.version = 6;
    base.mode = n.snellMode;
  } else base.password = n.password;
  if (n.protocol === "tuic") {
    base.password = n.password;
    base["congestion-controller"] = "bbr";
  }
  if (n.protocol !== "snell")
    Object.assign(base, {
      sni: n.sni || n.address,
      "skip-cert-verify": n.insecure,
      alpn: n.alpn.length ? n.alpn : undefined,
    });
  if (n.protocol === "vmess") {
    const { network, alterId, cipher, serviceName } = n.vmess!;
    Object.assign(base, { network, alterId, cipher, tls: n.tls,
      servername: n.sni || n.host || n.address,
      "client-fingerprint": n.fingerprint || undefined });
    if (network === "grpc") base["grpc-opts"] = { "grpc-service-name": serviceName };
    if (network === "ws") base["ws-opts"] = {
      path: n.path || "/", headers: { Host: n.host || n.sni || n.address },
    };
  }
  if (n.protocol.startsWith("vless")) {
    base.tls = n.tls;
    base.servername = n.sni || n.address;
    base["client-fingerprint"] = n.fingerprint;
    if (n.protocol === "vless-ws") {
      base.network = "ws";
      base["ws-opts"] = {
        path: n.path,
        headers: { Host: n.host || n.sni || n.address },
      };
    } else {
      base.flow = "xtls-rprx-vision";
      base["reality-opts"] = {
        "public-key": n.publicKey,
        "short-id": n.shortId,
      };
    }
  }
  if (n.certificatePin) base.fingerprint = n.certificatePin;
  if (n.protocol === "hysteria2") {
    if (n.upMbps) base.up = n.upMbps + " Mbps";
    if (n.downMbps) base.down = n.downMbps + " Mbps";
  }
  if (n.protocol === "hysteria2" && n.obfs) {
    base.obfs = n.obfs;
    base["obfs-password"] = n.obfsPassword;
  }
  if (n.protocol === "anytls") base["client-fingerprint"] = n.fingerprint;
  return base;
}
export function chainProxies(chain: Chain, nodes: ProxyNode[]) {
  return validateChain(chain, nodes).map((n, i) => {
    const p = toMihomo(n, `chain-${chain.id}-${i + 1}`);
    if (i > 0) p["dialer-proxy"] = `chain-${chain.id}-${i}`;
    return p;
  });
}
export function mihomoConfig(nodes: ProxyNode[], chain?: Chain, port = settingsDefaults.localProxyPort) {
  if (!chain && nodes.length !== 1)
    throw new Error("本机代理需要一个节点或一条代理链");
  const proxies = chain ? chainProxies(chain, nodes) : [toMihomo(nodes[0], "gungun-outbound")];
  return {
    "mixed-port": port,
    "allow-lan": false,
    "bind-address": "127.0.0.1",
    "log-level": "warning",
    ...(proxies.some(needsMihomoIPv6) ? { ipv6: true } : {}),
    mode: "rule",
    proxies,
    rules: [`MATCH,${proxies.at(-1)!.name}`, "MATCH,REJECT"],
  };
}
export function exportMihomo(nodes: ProxyNode[], chains: Chain[] = [], namesById?: ReadonlyMap<string, string>) {
  if (!nodes.length && !chains.length) throw new Error("没有可导出的节点");
  const proxies: Record<string, unknown>[] = chains.length
    ? []
    : nodes.map((n) => toMihomo(n, namesById?.get(n.id) ?? `${n.name} [${n.id}]`));
  const names = proxies.map((p) => p.name);
  for (const c of chains) {
    const parts = chainProxies(c, nodes);
    proxies.push(...parts);
    names.push(parts.at(-1)!.name);
  }
  return stringify({
    "mixed-port": settingsDefaults.localProxyPort,
    "allow-lan": false,
    ...(proxies.some(needsMihomoIPv6) ? { ipv6: true } : {}),
    mode: "rule",
    proxies,
    "proxy-groups": [{ name: "Gungun", type: "select", proxies: names }],
    rules: ["MATCH,Gungun"],
  });
}

