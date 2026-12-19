import { isProxyProtocol, nodeSchema, type ProxyNode } from "./model";

export function parseProxyURL(text: string, tagId: string, id: string) {
  try {
    if (!/^(https?|socks5):\/\//i.test(text) || /[\s\\]/.test(text))
      throw new Error();
    const u = new URL(text);
    const protocol = u.protocol.slice(0, -1);
    if (
      !isProxyProtocol(protocol) ||
      u.search ||
      (u.pathname && u.pathname !== "/")
    )
      throw new Error();
    const port = Number(
      u.port || { http: 80, https: 443, socks5: 1080 }[protocol],
    );
    const address = u.hostname.replace(/^\[|\]$/g, "");
    return nodeSchema.parse({
      id,
      tagId,
      protocol,
      address,
      port,
      tls: protocol === "https",
      name:
        decodeURIComponent(u.hash.slice(1)) ||
        (protocol.toUpperCase() + " " + u.host).slice(0, 120),
      username: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
    });
  } catch {
    throw new Error(
      "代理地址无效，请使用 协议://[用户名:密码@]主机:端口，不能包含订阅路径或查询参数",
    );
  }
}

export function proxyURL(n: ProxyNode) {
  if (
    n.protocol === "https" &&
    (n.insecure || n.certificatePin || (n.sni && n.sni !== n.address))
  )
    throw new Error("HTTPS 代理的自定义证书设置或 SNI 请导出为 Mihomo YAML");
  const auth = n.username
    ? encodeURIComponent(n.username) +
      ":" +
      encodeURIComponent(n.password) +
      "@"
    : "";
  const host = n.address.includes(":") ? "[" + n.address + "]" : n.address;
  return (
    n.protocol +
    "://" +
    auth +
    host +
    ":" +
    n.port +
    "#" +
    encodeURIComponent(n.name)
  );
}
