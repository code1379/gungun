import { z } from "zod";
import { nodeSchema, type ProxyNode } from "./model";

// Only accept connection options that can be represented by both local cores.
// In particular, never discard a detour or a TLS verification constraint.
const tls = z
  .object({
    enabled: z.literal(true),
    server_name: z.string().optional(),
    insecure: z.boolean().optional(),
    alpn: z.array(z.string()).optional(),
  })
  .strict();
const common = {
  tag: z.string().optional(),
  server: z.string(),
  server_port: z.number(),
};
const password = z.string().min(1);
const vless = {
  ...common,
  type: z.literal("vless"),
  uuid: z.string().regex(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i),
};
const vlessTLS = tls.extend({
  utls: z
    .object({ enabled: z.literal(true), fingerprint: z.string().optional() })
    .strict()
    .optional(),
});
const outbound = z.union([
  z
    .object({
      ...vless,
      flow: z.literal("xtls-rprx-vision"),
      tls: vlessTLS.extend({
        reality: z
          .object({
            enabled: z.literal(true),
            public_key: z.string().min(1),
            short_id: z.string().optional(),
          })
          .strict(),
      }),
    })
    .strict(),
  z
    .object({
      ...vless,
      tls: vlessTLS.optional(),
      transport: z
        .object({
          type: z.literal("ws"),
          path: z.string().optional(),
          headers: z
            .object({
              Host: z.string().optional(),
              host: z.string().optional(),
            })
            .strict()
            .optional(),
        })
        .strict(),
    })
    .strict(),
  z.object({ ...common, type: z.literal("trojan"), password, tls }).strict(),
  z
    .object({
      ...common,
      type: z.literal("hysteria2"),
      password,
      tls,
      up_mbps: z.number().optional(),
      down_mbps: z.number().optional(),
      obfs: z
        .object({ type: z.literal("salamander"), password })
        .strict()
        .optional(),
    })
    .strict(),
]);

export function parseSingBox(
  text: string,
  tagId: string,
  makeId: () => string,
  skip?: (reason: string) => void,
) {
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new Error("订阅 JSON 格式无效，请检查配置是否完整");
  }
  if (!Array.isArray(config?.outbounds))
    throw new Error("订阅 JSON 缺少 sing-box outbounds 列表");
  const nodes: ProxyNode[] = [];
  const reject = (reason: string, index: number) => {
    if (!skip)
      throw new Error(
        `sing-box 第 ${index + 1} 个出站配置不支持或无效（${reason}）`,
      );
    skip(reason);
  };
  for (const [index, entry] of config.outbounds.entries()) {
    if (["selector", "urltest", "direct", "block", "dns"].includes(entry?.type))
      continue;
    const type =
      typeof entry?.type === "string" && /^[a-z0-9+-]{1,24}$/i.test(entry.type)
        ? entry.type
        : "未知协议";
    const parsed = outbound.safeParse(entry);
    if (!parsed.success) {
      reject(
        ["vless", "trojan", "hysteria2"].includes(type)
          ? type + " 参数或传输方式"
          : type,
        index,
      );
      continue;
    }
    const o = parsed.data;
    const ws = "transport" in o ? o.transport : undefined;
    const reality = "flow" in o ? o.tls.reality : undefined;
    const node = nodeSchema.safeParse({
      id: makeId(),
      tagId,
      source: "subscription",
      name: o.tag || o.server,
      address: o.server,
      port: o.server_port,
      tls: !!o.tls,
      sni: o.tls?.server_name,
      insecure: o.tls?.insecure,
      alpn: o.tls?.alpn,
      protocol:
        o.type === "vless" ? (ws ? "vless-ws" : "vless-reality") : o.type,
      ...(o.type === "vless"
        ? {
            uuid: o.uuid,
            fingerprint: o.tls?.utls?.fingerprint,
            publicKey: reality?.public_key,
            shortId: reality?.short_id,
            path: ws?.path,
            host: ws?.headers?.Host ?? ws?.headers?.host,
          }
        : { password: o.password }),
      ...(o.type === "hysteria2" && {
        upMbps: o.up_mbps,
        downMbps: o.down_mbps,
        obfs: o.obfs?.type,
        obfsPassword: o.obfs?.password,
      }),
    });
    if (node.success) nodes.push(node.data);
    else reject(type + " 节点参数", index);
  }
  if (!nodes.length && !skip)
    throw new Error("sing-box 配置中没有可导入的代理节点");
  return nodes;
}
