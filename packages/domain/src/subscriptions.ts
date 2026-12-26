import { parseSingBox } from "./singbox-import";
import { parse, stringify } from "yaml";
import { parseProxyURL, proxyURL } from "./proxy-url";
import { isProxyProtocol, nodeSchema, type ProxyNode } from "./model";
import { parseWireGuardConfig } from "./wireguard";
export function shareLink(n: ProxyNode) {
  if (isProxyProtocol(n.protocol)) return proxyURL(n);
  if (n.masque) throw new Error("请在 WARP 页面导出 Mihomo YAML");
  if (n.protocol === "wireguard") throw new Error("WireGuard 请导出 Mihomo YAML");
  if (n.protocol === "snell")
    throw new Error("Snell v6 无标准 V2Ray 分享格式，请导出 Mihomo YAML");
  if (n.protocol === "vmess") {
    const vm = n.vmess!;
    const data = {
      v: "2", ps: n.name, add: n.address, port: String(n.port), id: n.uuid,
      aid: String(vm.alterId), scy: vm.cipher, net: vm.network, type: "none",
      host: n.host, path: vm.network === "grpc" ? vm.serviceName : n.path,
      tls: n.tls ? "tls" : "", sni: n.sni, fp: n.fingerprint,
      alpn: n.alpn.join(","), allowInsecure: n.insecure, pinSHA256: n.certificatePin,
    };
    return "vmess://" + Buffer.from(JSON.stringify(data)).toString("base64");
  }
  const scheme = n.protocol.startsWith("vless") ? "vless" : n.protocol;
  const u = new URL(`${scheme}://placeholder`);
  u.hostname = n.address.includes(":") ? `[${n.address}]` : n.address;
  u.port = String(n.port);
  u.username =
    n.protocol.startsWith("vless") || n.protocol === "tuic"
      ? n.uuid
      : n.password;
  if (n.protocol === "tuic") u.password = n.password;
  const p = u.searchParams;
  p.set("sni", n.sni || n.address);
  if (n.insecure) p.set("allowInsecure", "1");
  if (n.protocol.startsWith("vless")) {
    p.set("encryption", "none");
    p.set(
      "security",
      n.protocol === "vless-reality" ? "reality" : n.tls ? "tls" : "none",
    );
    p.set("type", n.protocol === "vless-ws" ? "ws" : "tcp");
    if (n.protocol === "vless-ws") {
      p.set("host", n.host);
      p.set("path", n.path);
    } else {
      p.set("pbk", n.publicKey);
      p.set("sid", n.shortId);
      p.set("flow", "xtls-rprx-vision");
      p.set("fp", n.fingerprint);
    }
  }
  if (n.certificatePin) p.set("pinSHA256", n.certificatePin);
  if (n.protocol === "hysteria2" && n.obfs) {
    p.set("obfs", n.obfs);
    p.set("obfs-password", n.obfsPassword);
  }
  if (n.alpn.length) p.set("alpn", n.alpn.join(","));
  u.hash = n.name;
  return u.toString();
}
export function exportBase64(nodes: ProxyNode[], hasChains = false) {
  if (hasChains)
    throw new Error("V2Ray Base64 无法表达代理链，请导出 Mihomo YAML");
  return Buffer.from(nodes.map(shareLink).join("\n")).toString("base64");
}
function parseVmess(line: string, tagId: string, id: string, skip?: (type: string) => void) {
  let data;
  try {
    data = JSON.parse(Buffer.from(line.slice(8).split("#")[0], "base64").toString());
  } catch {
    throw new Error("VMess 分享链接需要 Base64 编码的 JSON");
  }
  const network = data.net || "tcp";
  if (!["tcp", "ws", "grpc"].includes(network) || (data.type && data.type !== "none" && !(network === "grpc" && data.type === "gun")) ||
      (data.tls && !["none", "tls", true].includes(data.tls))) {
    if (!skip) throw new Error("不支持此 VMess 传输、伪装或 TLS 类型");
    skip("VMess 传输或伪装");
    return [];
  }
  return nodeSchema.parse({
    id, tagId, source: "subscription", protocol: "vmess",
    name: data.ps || `VMess-${data.add}`, address: data.add, port: Number(data.port),
    uuid: data.id, tls: data.tls === "tls" || data.tls === true,
    insecure: [true, 1, "1", "true"].includes(data.allowInsecure),
    host: data.host || "", path: network === "ws" ? data.path || "/" : "/",
    sni: data.sni || "", fingerprint: data.fp || "", certificatePin: data.pinSHA256 || "",
    alpn: Array.isArray(data.alpn) ? data.alpn : (data.alpn || "").split(",").filter(Boolean),
    vmess: { network, cipher: data.scy || "auto", alterId: Number(data.aid || 0),
      serviceName: network === "grpc" ? data.path || "" : "" },
  });
}

export function parseExternalSubscription(input: string, tagId: string, makeId: () => string) {
  const skipped = new Map<string, number>();
  const nodes = parseSubscription(input, tagId, makeId, (type) => {
    skipped.set(type, (skipped.get(type) || 0) + 1);
  });
  const summary = Array.from(skipped, ([type, count]) => type + " × " + count).join("、");
  if (!nodes.length) throw new Error("没有可用节点，已保留原分组" + (summary ? "，不支持 " + summary : ""));
  return { nodes, summary };
}

export function parseSubscription(
  input: string,
  tagId: string,
  makeId: () => string,
  skip?: (type: string) => void,
): ProxyNode[] {
  let text = input.trim();
  if (/^\s*\[interface\]\s*(?:[#;].*)?$/im.test(text))
    return [parseWireGuardConfig(text, tagId, makeId())];
  if (!text.startsWith("{") && !text.includes("://") && !text.includes("proxies:")) {
    try {
      text = Buffer.from(text, "base64").toString("utf8");
    } catch {
      throw new Error("无效 Base64 订阅");
    }
  }
  if (text.trimStart().startsWith("{")) return parseSingBox(text, tagId, makeId, skip);
  if (text.includes("proxies:")) {
    const data = parse(text, { maxAliasCount: 30 }) as {
      proxies?: Record<string, unknown>[];
    };
    if (!Array.isArray(data.proxies)) throw new Error("YAML 缺少 proxies");
    return data.proxies.flatMap((p) => {
      if (skip && !p["dialer-proxy"] && typeof p.type === "string" &&
          !["vmess", "vless", "hysteria2", "trojan", "tuic", "anytls", "snell", "wireguard", "http", "https", "socks5"].includes(p.type)) {
        skip(/^[a-z0-9+-]{1,24}$/i.test(p.type) ? p.type : "未知协议");
        return [];
      }
      if (skip && !p["dialer-proxy"] && p.type === "vmess" && p.network &&
          !["ws", "tcp", "grpc"].includes(String(p.network))) {
        skip("VMess 传输");
        return [];
      }
      return fromMihomo(p, tagId, makeId());
    });
  }
  const lines = text.split(/\r?\n/).filter((s) => s.trim());
  if (!lines.length) throw new Error("订阅为空");
  return lines.flatMap((line) => {
    if (/^vmess:\/\//i.test(line.trim())) return parseVmess(line.trim(), tagId, makeId(), skip);
    if (/^(https?|socks5):\/\//i.test(line.trim())) {
      try { return parseProxyURL(line.trim(), tagId, makeId()); }
      catch (error) {
        if (!skip) throw error;
        skip("无效代理地址");
        return [];
      }
    }
    if (!URL.canParse(line.trim())) throw new Error("订阅内容无法识别，请检查分享链接或订阅格式");
    const u = new URL(line.trim());
    const p = u.searchParams;
    const proto = u.protocol.slice(0, -1);
    if (!["vless", "hysteria2", "hy2", "trojan", "tuic", "anytls"].includes(proto)) {
      if (skip && line.trim().includes("://")) {
        skip(proto.length <= 24 ? proto : "未知协议");
        return [];
      }
      throw new Error(`不支持协议 ${proto}`);
    }
    if (proto === "trojan" && (!["tcp", "raw", ""].includes(p.get("type") || "") ||
        !["tls", ""].includes(p.get("security") || "") || p.has("plugin"))) {
      if (!skip) throw new Error("Trojan 仅支持 TCP + TLS");
      skip("Trojan 传输方式");
      return [];
    }
    if (
      proto === "vless" &&
      p.get("encryption") &&
      !["none", ""].includes(p.get("encryption")!)
    )
      throw new Error("不支持 VLESS ENC，请使用普通 VLESS");
    const protocol =
      proto === "vless"
        ? p.get("security") === "reality"
          ? "vless-reality"
          : "vless-ws"
        : proto === "hy2"
          ? "hysteria2"
          : proto;
    if (proto === "vless" && protocol === "vless-ws" && p.get("type") !== "ws")
      throw new Error("当前仅支持 VLESS WS 或 Reality");
    if (
      proto === "vless" &&
      protocol === "vless-reality" &&
      p.get("type") &&
      !["tcp", "raw"].includes(p.get("type")!)
    )
      throw new Error("当前 Reality 仅支持 TCP，不能静默转换其他传输");
    return nodeSchema.parse({
      id: makeId(),
      name: decodeURIComponent(u.hash.slice(1)) || `${protocol}-${u.hostname}`,
      protocol,
      address: u.hostname.replace(/^\[|\]$/g, ""),
      port: u.port ? Number(u.port) : 443,
      uuid: ["vless", "tuic"].includes(proto)
        ? decodeURIComponent(u.username)
        : "",
      password:
        proto === "tuic"
          ? decodeURIComponent(u.password)
          : proto === "vless"
            ? ""
            : decodeURIComponent(u.username),
      sni: p.get("sni") || p.get("peer") || u.hostname,
      tls: p.get("security") !== "none",
      insecure: ["1", "true"].includes(
        p.get("allowInsecure") ||
          p.get("insecure") ||
          p.get("allow_insecure") ||
          "",
      ),
      host: p.get("host") || "",
      path: p.get("path") || "/",
      publicKey: p.get("pbk") || "",
      shortId: p.get("sid") || "",
      fingerprint: p.get("fp") || "chrome",
      certificatePin: p.get("pinSHA256") || "",
      obfs: p.get("obfs") || "",
      obfsPassword: p.get("obfs-password") || "",
      alpn: p.get("alpn")?.split(",") || [],
      tagId,
      source: "subscription",
    });
  });
}
function bandwidthMbps(value: unknown) {
  const match = /^(\d+)\s*(?:mbps)?$/i.exec(String(value));
  return match ? Number(match[1]) || undefined : undefined;
}
function fromMihomo(
  p: Record<string, unknown>,
  tagId: string,
  id: string,
): ProxyNode {
  if (p["dialer-proxy"])
    throw new Error(
      "含 dialer-proxy 的订阅不能扁平化为普通节点，请使用链式代理模块",
    );
  const type = String(p.type);
  if (isProxyProtocol(type)) {
    if (type === "socks5" && p.tls) throw new Error("暂不支持带 TLS 的 SOCKS5 代理");
    if (p.tls !== undefined && typeof p.tls !== "boolean") throw new Error("代理 TLS 必须为布尔值");
    const protocol = type === "http" && p.tls ? "https" : type;
    return nodeSchema.parse({
      id, tagId, source: "subscription", protocol, name: typeof p.name === "string" ? p.name.slice(0, 120) : p.name, address: p.server, port: p.port,
      username: p.username ?? "", password: p.password ?? "", tls: protocol === "https",
      sni: p.sni ?? "", insecure: p["skip-cert-verify"] ?? false, certificatePin: p.fingerprint ?? "",
    });
  }
  if (type === "wireguard") {
    if (p.peers !== undefined && (!Array.isArray(p.peers) || p.peers.length !== 1))
      throw new Error("WireGuard 节点需要单个 Peer");
    const peer = (Array.isArray(p.peers) ? p.peers[0] : p) as Record<string, unknown> | null;
    const result = nodeSchema.safeParse({
      id, tagId, protocol: type, name: p.name, source: "subscription",
      address: peer?.server, port: peer?.port,
      wireguard: {
        ipv4: p.ip, ipv6: p.ipv6, privateKey: p["private-key"], publicKey: peer?.["public-key"],
        preSharedKey: peer?.["pre-shared-key"], mtu: p.mtu, keepalive: p["persistent-keepalive"], udp: p.udp,
        allowedIPs: peer?.["allowed-ips"] ?? [...(p.ip ? ["0.0.0.0/0"] : []), ...(p.ipv6 ? ["::/0"] : [])],
        dns: p["remote-dns-resolve"] ? p.dns : [],
      },
    });
    if (!result.success) throw new Error("Mihomo YAML 中的 WireGuard 节点参数无效");
    return result.data;
  }
  if (type === "trojan" && ((p.network && p.network !== "tcp") || p["reality-opts"] || p.plugin))
    throw new Error("Trojan 仅支持 TCP + TLS");
  if (type === "snell" && Number(p.version) !== 6)
    throw new Error("当前仅支持 Snell v6，不能转换其他版本");
  if (type === "vless" && p.encryption && p.encryption !== "none")
    throw new Error("不支持 VLESS ENC");
  if (
    type === "vless" &&
    p["reality-opts"] &&
    p.network &&
    !["tcp", "raw"].includes(String(p.network))
  )
    throw new Error("当前 Reality 仅支持 TCP");
  const reality = p["reality-opts"] as Record<string, string> | undefined;
  const ws = p["ws-opts"] as
    { path?: string; headers?: { Host?: string } } | undefined;
  if (type === "vless" && !reality && p.network !== "ws")
    throw new Error("仅支持 VLESS WS 或 Reality");
  return nodeSchema.parse({
    id,
    name: p.name,
    protocol:
      type === "vless" ? (reality ? "vless-reality" : "vless-ws") : type,
    address: p.server,
    port: p.port,
    password: p.password || p.psk || "",
    uuid: p.uuid || "",
    sni: p.servername || p.sni || "",
    tls: p.tls ?? (type !== "vmess"),
    ...(type === "vmess" ? {
      vmess: {
        network: p.network || "tcp", cipher: p.cipher || "auto",
        alterId: Number(p.alterId ?? 0),
        serviceName: (p["grpc-opts"] as Record<string, unknown>)?.["grpc-service-name"] || "",
      },
    } : {}),
    insecure: p["skip-cert-verify"] ?? false,
    publicKey: reality?.["public-key"] || "",
    shortId: reality?.["short-id"] || "",
    path: ws?.path || "/",
    host: ws?.headers?.Host || "",
    snellMode: p.mode || "default",
    certificatePin: p.fingerprint || "",
    ...(type === "hysteria2" && {
      upMbps: bandwidthMbps(p.up), downMbps: bandwidthMbps(p.down),
    }),
    fingerprint: p["client-fingerprint"] || (type === "vmess" ? "" : "chrome"),
    obfs: type === "hysteria2" ? p.obfs || "" : "",
    obfsPassword: p["obfs-password"] || "",
    alpn: p.alpn || [],
    tagId,
    source: "subscription",
  });
}
export function canonicalNode(n: ProxyNode) {
  const { id: _id, name: _name, tagId: _tag, source: _source, ...identity } = n;
  return stringify(identity);
}
