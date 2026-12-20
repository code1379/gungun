import {
  createHash,
  createECDH,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import { defaultWarpOptions, type WarpOptions } from "../warp-sources";
import { official, type Listed } from "./warp-sources";
import { isIP } from "node:net";
import { z } from "zod";

export type AccountKind = "WARP" | "Zero Trust";
export type Pending = {
  id: string;
  access_token: string;
  private_key: string;
  type: AccountKind;
};
export type Account = Pending & {
  endpoint_pub_key: string;
  ipv4: string;
  ipv6: string;
  endpoint_v4: string;
  endpoint_v6: string;
  endpoint_h2_v4: string;
  endpoint_h2_v6: string;
};
export type Endpoint = {
  dns?: string[];
  sni?: string;
  source?: string;
  region?: string;
  ip: string;
  port: number;
  protocol: "H3" | "H2";
};
const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const ip = (v: unknown, n: number) => {
  const s = clean(v).split("/")[0];
  return isIP(s) === n ? s : "";
};
const der = (s: string) =>
  Buffer.from(s.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""), "base64");
function privateKey(key: string) {
  let bytes = der(key);
  // RFC 5915 permits omitting the public point. Electron's BoringSSL
  // requires it. Only expand the exact P-256 named-curve encoding.
  if (
    bytes.length === 51 &&
    bytes.subarray(0, 7).equals(Buffer.from("30310201010420", "hex")) &&
    bytes.subarray(39).equals(Buffer.from("a00a06082a8648ce3d030107", "hex"))
  ) {
    const ec = createECDH("prime256v1");
    ec.setPrivateKey(bytes.subarray(7, 39));
    bytes = Buffer.concat([
      Buffer.from([0x30, 0x77]),
      bytes.subarray(2),
      Buffer.from("a144034200", "hex"),
      ec.getPublicKey(),
    ]);
  }
  try {
    return createPrivateKey({ key: bytes, format: "der", type: "sec1" });
  } catch {
    return createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
  }
}
export function fingerprint(a: Pending) {
  const pub = createPublicKey(privateKey(a.private_key)).export({
    type: "spki",
    format: "der",
  });
  return createHash("sha256").update(pub).digest("hex");
}
export function parseAccount(text: string, kind?: AccountKind): Account {
  let raw: Record<string, unknown>;
  try {
    raw = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
  } catch {
    throw new Error("请导入 WARP 账户 JSON 文件");
  }
  const t = clean(raw.type ?? raw.t)
    .toLowerCase()
    .replace(/[ _-]/g, "");
  const endpoint = ip(raw.endpoint_v4 ?? raw.endpoint, 4);
  const type =
    kind ??
    (["zt", "zerotrust", "team"].includes(t)
      ? "Zero Trust"
      : ["warp", "free", "consumer"].includes(t)
        ? "WARP"
        : endpoint.startsWith("162.159.197.")
          ? "Zero Trust"
          : /^162\.159\.19[89]\./.test(endpoint)
            ? "WARP"
            : null);
  if (!type) throw new Error("未识别账户类型，请手动选择 WARP 或 Zero Trust");
  const primary = type === "Zero Trust" ? "162.159.197.2" : "162.159.198.2";
  const ipv4 = ip(raw.ipv4, 4),
    ipv6 = ip(raw.ipv6, 6);
  if (!ipv4 && !ipv6) throw new Error("账户缺少有效的隧道地址");
  let key;
  try {
    key = privateKey(clean(raw.private_key ?? raw.privateKey));
    if (key.asymmetricKeyType !== "ec") throw new Error();
  } catch {
    throw new Error("无法解析 MASQUE 设备私钥，请检查 private_key 字段");
  }
  try {
    const peer = createPublicKey({
      key: der(
        clean(raw.endpoint_pub_key ?? raw.endpointPubKey ?? raw.public_key),
      ),
      format: "der",
      type: "spki",
    });
    if (peer.asymmetricKeyType !== "ec") throw new Error();
    return {
      type,
      ipv4,
      ipv6,
      id: clean(raw.id),
      access_token: clean(raw.access_token),
      private_key: key
        .export({ format: "der", type: "sec1" })
        .toString("base64"),
      endpoint_pub_key: peer.export({ format: "pem", type: "spki" }).toString(),
      endpoint_v4: endpoint || primary,
      endpoint_v6: ip(raw.endpoint_v6, 6),
      endpoint_h2_v4: ip(raw.endpoint_h2_v4, 4) || primary,
      endpoint_h2_v6: ip(raw.endpoint_h2_v6, 6),
    };
  } catch {
    throw new Error("无法解析 MASQUE 端点公钥，请检查 endpoint_pub_key 字段");
  }
}

// Keep credentials on the Cloudflare origin even on HTTP redirects.
async function request(
  path: string,
  body: object,
  headers: Record<string, string>,
) {
  const response = await fetch(
    "https://api.cloudflareclient.com/v0a4471/reg" + path,
    {
      method: path ? "PATCH" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(25000),
      headers: {
        "Content-Type": "application/json",
        "CF-Client-Version": "a-6.35-4471",
        ...headers,
      },
      body: JSON.stringify(body),
    },
  ).catch(() => {
    throw new Error(
      path
        ? "设备绑定超时或网络不可用，可重试绑定"
        : "注册结果未知，请检查网络后再操作",
    );
  });
  if (response.status === 429)
    throw new Error("Cloudflare 限制了请求频率，请稍后重试");
  if (!response.ok)
    throw new Error(
      "Cloudflare " + (path ? "绑定" : "注册") + "失败 HTTP " + response.status,
    );
  return response.json().catch(() => {
    throw new Error("Cloudflare 响应格式异常");
  });
}
export async function register(jwt: string): Promise<Pending> {
  const wg = generateKeyPairSync("x25519")
    .publicKey.export({ format: "der", type: "spki" })
    .subarray(-32);
  const device = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const result = await request(
    "",
    {
      key: wg.toString("base64"),
      install_id: "",
      fcm_token: "",
      tos: new Date().toISOString().replace("Z", "+00:00"),
      model: "PC",
      serial_number: randomBytes(8).toString("hex"),
      os_version: "",
      key_type: "curve25519",
      tunnel_type: "wireguard",
      locale: "zh_CN",
    },
    jwt ? { "CF-Access-Jwt-Assertion": jwt } : {},
  );
  const parsed = z
    .object({ id: z.string().regex(/^[\w-]+$/), token: z.string().min(1) })
    .safeParse(result);
  if (!parsed.success) throw new Error("注册结果缺少设备凭据，请勿重复提交");
  return {
    type: jwt ? "Zero Trust" : "WARP",
    id: parsed.data.id,
    access_token: parsed.data.token,
    private_key: device.privateKey
      .export({ type: "sec1", format: "der" })
      .toString("base64"),
  };
}
export async function enroll(a: Pending) {
  const key = createPublicKey(privateKey(a.private_key))
    .export({ type: "spki", format: "der" })
    .toString("base64");
  const result = await request(
    "/" + a.id,
    { key, key_type: "secp256r1", tunnel_type: "masque", name: "Gungun" },
    { Authorization: "Bearer " + a.access_token },
  );
  const cfg = z
    .object({
      config: z.object({
        peers: z
          .array(
            z.object({
              public_key: z.string(),
              endpoint: z.object({ v4: z.string(), v6: z.string() }),
            }),
          )
          .min(1),
        interface: z.object({
          addresses: z.object({ v4: z.string(), v6: z.string() }),
        }),
      }),
    })
    .safeParse(result);
  if (!cfg.success) throw new Error("未收到完整的 MASQUE 绑定结果，可重试绑定");
  const { peers, interface: iface } = cfg.data.config;
  return parseAccount(
    JSON.stringify({
      ...a,
      endpoint_pub_key: peers[0].public_key,
      ipv4: iface.addresses.v4,
      ipv6: iface.addresses.v6,
      endpoint_v4: peers[0].endpoint.v4.split(":")[0],
      endpoint_v6: peers[0].endpoint.v6.replace(/^\[|\]:\d+$/g, ""),
    }),
  );
}
export function candidates(
  a: Account,
  protocol: Endpoint["protocol"],
  custom: string,
  options: WarpOptions = defaultWarpOptions,
  third4: Listed[] = [],
  third6: Listed[] = [],
): Endpoint[] {
  const list: Endpoint[] = [];
  const add = (ip: string, port: number, source: string, region?: string) => {
    if (!isIP(ip) || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("请填写 IP:端口 或 [IPv6]:端口");
    if (!list.some((e) => e.ip === ip && e.port === port))
      list.push({ ip, port, protocol, source, region });
  };
  const { ipv4, ipv6 } = official(a.type, protocol);
  // IPv4 is unconditional, regardless of account overrides or optional sources.
  for (const port of options.ports) {
    for (const ip of ipv4) add(ip, port, "官方 IPv4");
    if (options.ipv6) for (const ip of ipv6) add(ip, port, "官方 IPv6");
  }
  if (options.third4)
    for (const e of third4) add(e.ip, e.port, "第三方 IPv4", e.region);
  if (options.third6)
    for (const e of third6)
      for (const port of options.ports)
        add(e.ip, port, "第三方 IPv6", e.region);
  if (custom.trim())
    for (const item of custom.trim().split(/[\s,，]+/)) {
      const m = /^(?:\[([^\]]+)\]|([\d.]+))(?::(\d+))?$/.exec(item);
      if (!m) throw new Error("请填写 IP:端口 或 [IPv6]:端口");
      for (const port of m[3] ? [Number(m[3])] : options.ports)
        add(m[1] || m[2], port, "自定义");
    }
  if (!list.length || list.length > 256)
    throw new Error("每轮可测试 1 至 256 条线路，请减少端口或来源");
  return list;
}
