import { expect, it } from "vitest";
import { detectImport } from "../apps/desktop/src/renderer/src/pages/subscription-url";
import {
  parseSubscription,
  parseExternalSubscription,
  shareLink,
  exportMihomo,
  exportBase64,
  toMihomo,
  toSingBox,
} from "../packages/domain/src/index";

const parse = (text: string) =>
  parseSubscription(text, "manual", () => "id")[0];

it("recognizes proxy authorities and preserves subscription paths and tokens", () => {
  const proxy = "https://example.bringyour.com:7131/";
  for (const input of [
    proxy,
    btoa(proxy),
    "https://example.org:443",
    "http://[::1]:8080",
    "socks5://example.org",
    "https://user:pw@example.org",
  ]) {
    expect(detectImport(input)?.proxy).toBe(true);
  }
  for (const input of [
    "https://example.org",
    proxy + "subscribe",
    proxy + "?token=123",
    btoa(proxy + "feed"),
  ])
    expect(detectImport(input)?.proxy).toBe(false);
  expect(detectImport(proxy, "subscription")?.proxy).toBe(false);
  expect(detectImport("https://example.org/", "proxy")?.proxy).toBe(true);
  expect(
    detectImport("https://user:pw@example.org", "subscription")?.proxy,
  ).toBe(true);
  expect(detectImport(proxy + "\n" + proxy)).toBeUndefined();
});

it.each(["http", "https", "socks5"])(
  "round-trips authenticated %s with IPv6",
  (protocol) => {
    const node = parse(
      protocol +
        "://u%40ser:p%3Aa%2Fb%23%25@[2001:db8::1]:8080#%E6%B5%8B%E8%AF%95",
    );
    const expected = {
      protocol,
      name: "测试",
      username: "u@ser",
      password: "p:a/b#%",
      address: "2001:db8::1",
      port: 8080,
      tls: protocol === "https",
    };
    expect(node).toMatchObject(expected);
    for (const data of [
      shareLink(node),
      exportBase64([node]),
      exportMihomo([node], [], new Map([[node.id, node.name]])),
    ])
      expect(parse(data)).toMatchObject(expected);
    const mihomo = toMihomo(node);
    const sing = toSingBox(node, "out");
    expect(mihomo.type).toBe(protocol === "socks5" ? "socks5" : "http");
    expect(sing.type).toBe(protocol === "socks5" ? "socks" : "http");
    expect(!!mihomo.tls).toBe(protocol === "https");
    expect(!!sing.tls).toBe(protocol === "https");
    expect(sing.username).toBe("u@ser");
  },
);

it("supports anonymous proxies and rejects paths and malformed credentials without exposing them", () => {
  const node = parse("https://example.org");
  expect(node.port).toBe(443);
  expect(toMihomo(node)).toMatchObject({
    type: "http",
    tls: true,
    sni: "example.org",
    "skip-cert-verify": false,
  });
  expect(toSingBox(node, "out")).not.toHaveProperty("username");
  expect(parse("socks5://example.org").port).toBe(1080);
  expect(parse("http://example.org").port).toBe(80);
  for (const value of [
    "http://x:secret%XX@example.org",
    "https://example.org/feed?token=secret",
    "socks5://user:secret@example.org:99999",
  ]) {
    expect(() => parse(value)).toThrow(
      /^代理地址无效[^]*端口，不能包含订阅路径或查询参数$/,
    );
  }
  expect(
    parseExternalSubscription(
      "https://example.org/feed\nsocks5://example.org:1080",
      "tag",
      () => "id",
    ).nodes,
  ).toHaveLength(1);
});
