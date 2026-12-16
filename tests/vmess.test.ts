import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  exportBase64, exportMihomo, parseExternalSubscription, parseSubscription,
  toMihomo, toSingBox, protocolSchema,
} from "../packages/domain/src/index";

const uuid = randomUUID();
function link(net: string) {
  return "vmess://" + Buffer.from(JSON.stringify({
    v: "2", ps: "上海", add: "example.com", port: "8443", net,
    id: uuid, aid: "0", scy: "aes-128-gcm", tls: "tls", sni: "tls.example.com",
    host: net === "ws" ? "ws.example.com" : "", path: net === "ws" ? "/ws" : "test",
    alpn: "h2,http/1.1", fp: "chrome",
  })).toString("base64url");
}

it.each(["tcp", "ws", "grpc"])("VMess %s 导入及两种格式往返", (network) => {
  const [node] = parseSubscription(link(network), "tag", randomUUID);
  expect(node).toMatchObject({ name: "上海", uuid, tls: true, port: 8443, vmess: { network } });
  expect(toSingBox(node, "test")).toMatchObject({ type: "vmess", uuid, security: "aes-128-gcm" });
  expect(toMihomo(node)).toMatchObject({ type: "vmess", uuid, network, cipher: "aes-128-gcm" });
  for (const encoded of [exportBase64([node]), exportMihomo([node], [], new Map([[node.id, node.name]]))]) {
    expect(parseSubscription(encoded, "tag", () => node.id)).toEqual([node]);
  }
});

it("外部订阅汇总跳过的协议，空结果和错误配置阻止覆盖", () => {
  const mixed = Buffer.from(["ss://secret", link("ws"), "ss://other"].join("\n")).toString("base64");
  const result = parseExternalSubscription(mixed, "tag", randomUUID);
  expect(result.nodes).toHaveLength(1);
  expect(result.summary).toBe("ss × 2");
  expect(parseExternalSubscription(link("kcp") + "\n" + link("tcp"), "tag", randomUUID).nodes).toHaveLength(1);
  const yaml = 'proxies:\n- {type: ss}\n- {type: vmess, name: test, server: example.com, port: 443, uuid: ' + uuid + '}';
  expect(parseExternalSubscription(yaml, "tag", randomUUID).nodes[0].tls).toBe(false);
  for (const input of ["ss://secret", "proxies: []", "vmess://broken", link("kcp")])
    expect(() => parseExternalSubscription(input, "tag", randomUUID)).toThrow();
  expect(() => parseSubscription("ss://secret", "tag", randomUUID)).toThrow("不支持协议");
  expect(protocolSchema.safeParse("vmess").success).toBe(false);
});
