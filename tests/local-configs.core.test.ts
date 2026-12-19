import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, randomBytes } from "node:crypto";
import {
  nodeSchema,
  parseWireGuardConfig, parseSubscription,
  mihomoConfig, compilePolicy, defaultPolicy,
  singboxConfig,
  type LocalCore,
  type Protocol,
} from "../packages/domain/src/index";
import { coreCommand } from "../apps/desktop/src/main/local-core";
const exec = promisify(execFile);
const core =
  process.env.SING_BOX_BINARY ||
  resolve(
    `resources/bin/sing-box-${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`,
  );
const protocols: Protocol[] = [
  "hysteria2",
  "tuic",
  "anytls",
  "snell",
  "vless-ws",
  "vless-reality",
];
const node = (protocol: Protocol) =>
  nodeSchema.parse({
    id: randomUUID(),
    name: protocol,
    protocol,
    address: "127.0.0.1",
    port: 443,
    tagId: "test",
    uuid: randomUUID(),
    password: "syntax-only-secret",
    publicKey: randomBytes(32).toString("base64url"),
    shortId: "aabb",
    alpn: protocol === "tuic" ? ["h3"] : [],
  });
async function check(config: unknown, engine: LocalCore = "sing-box", binary = core) {
  const directory = await mkdtemp(join(tmpdir(), "gungun-config-check-"));
  try {
    const command = coreCommand(engine, directory);
    await writeFile(command.configPath, JSON.stringify(config), {
      mode: 0o600,
    });
    await exec(binary, command.check, { env: command.env, timeout: 10000 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
it.each(["http", "https", "socks5"])("checks %s proxy outbounds", async protocol => {
  const [proxy] = parseSubscription(protocol + "://user:pass@example.org:8080", "test", randomUUID);
  await check(singboxConfig([proxy]));
  if (process.env.MIHOMO_BINARY)
    await check(mihomoConfig([proxy]), "mihomo", process.env.MIHOMO_BINARY);
});

describe("sing-box 1.14.4 实际配置语法校验（不代表真实协议连接）", () => {
  it.each(protocols)("%s 转换后通过官方核心 check", async (protocol) => {
    await check(singboxConfig([node(protocol)], undefined, 10808));
  });
  it.each([
    ["snell", "snell"],
    ["anytls", "snell"],
    ["vless-ws", "anytls"],
    ["hysteria2", "anytls", "snell"],
  ] as Protocol[][])("链路 %j 配置合法并保留 detour", async (...types) => {
    const nodes = types.map(node);
    const chain = {
      id: randomUUID(),
      name: "chain",
      nodeIds: nodes.map((n) => n.id),
    };
    const config = singboxConfig(nodes, chain);
    expect(config.outbounds.at(-1)?.detour).toBe(
      `gungun-hop-${nodes.length - 1}`,
    );
    await check(config);
  });
  it("后续 UDP 拨号和已知不稳定链路明确拒绝", () => {
    for (const types of [
      ["snell", "tuic"],
      ["tuic", "vless-ws"],
      ["anytls", "hysteria2"],
    ] as Protocol[][]) {
      const nodes = types.map(node);
      expect(() =>
        singboxConfig(nodes, {
          id: randomUUID(),
          name: "bad",
          nodeIds: nodes.map((n) => n.id),
        }),
      ).toThrow();
    }
  });
});

describe.skipIf(!process.env.MIHOMO_BINARY)("mihomo 现有节点配置校验", () => {
  it.each(protocols)("%s 转换后通过官方核心检查", async (protocol) => {
    await check(mihomoConfig([node(protocol)]), "mihomo", process.env.MIHOMO_BINARY!);
  });
  it("接受 IPv4 对端、分段 AllowedIPs、DNS 和 MTU 的 IPv6 WireGuard 配置", async () => {
    const config = parseWireGuardConfig(`[Interface]
PrivateKey = ${randomBytes(32).toString("base64")}
Address = 2001:db8::2/64
DNS = 2001:db8::53
MTU = 1280
[Peer]
PublicKey = ${randomBytes(32).toString("base64")}
AllowedIPs = ::/1, 8000::/1
Endpoint = 192.0.2.10:51820
PersistentKeepalive = 15`, "test", "wireguard");
    await check(mihomoConfig([config]), "mihomo", process.env.MIHOMO_BINARY!);
  });
});

describe.each(["sing-box","mihomo"] as const)("代理组 · %s", engine=>{
  it.skipIf(engine==="mihomo"&&!process.env.MIHOMO_BINARY)("多出口规则、拒绝及链式优选通过真实内核校验",async()=>{
    const plan=defaultPolicy();
    plan.presets = {
      youtube: { enabled: false, target: "default" },
      ai: { enabled: false, target: "default" },
      cn: { enabled: true, target: "DIRECT" },
    };
    const nodes=[node("anytls"),node("vless-ws")];
    const chains=[{id:randomUUID(),name:"chain",nodeIds:nodes.map(n=>n.id)}];
    plan.groups[0].selected="node:"+nodes[0].id;
    plan.groups.push({...plan.groups[0],name:"other",id:"other",strategy:"url-test",members:["chain:"+chains[0].id]});
    plan.rules.push({type:"domain",id:"r",value:"test.example.com",target:"REJECT"},{type:"suffix",id:"s",value:"example.com",target:"other"});
    const {config}=compilePolicy(plan,{nodes,chains,tags:[]},engine,10808,"https://example.com");
    await check(config,engine,engine==="mihomo"?process.env.MIHOMO_BINARY:core);
  });
});

describe("VMess 客户端", () => {
  it.each(["tcp", "ws", "grpc"])("%s 传输与 TLS", async (network) => {
    const vm = nodeSchema.parse({
      ...node("anytls"), protocol: "vmess", password: "", host: "edge.example.org",
      vmess: { network, cipher: "auto", alterId: 0, serviceName: "test" },
    });
    await check(singboxConfig([vm], undefined, 10808));
    if (process.env.MIHOMO_BINARY)
      await check(mihomoConfig([vm]), "mihomo", process.env.MIHOMO_BINARY);
  });
});
