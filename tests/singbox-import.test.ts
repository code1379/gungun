import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { API } from "../apps/desktop/src/main/api";
import { Store } from "../apps/desktop/src/main/store";
import {
  parseExternalSubscription,
  parseSubscription,
  toSingBox,
  toMihomo,
  shareLink,
  type Task,
} from "../packages/domain/src";

const tls = { enabled: true, server_name: "example.com", insecure: false };
const base = { server: "example.com", server_port: 443 };
const vless = { ...base, type: "vless", uuid: randomUUID() };
const utls = { enabled: true, fingerprint: "firefox" };
const proxies = [
  {
    ...vless,
    tag: "Reality",
    flow: "xtls-rprx-vision",
    tls: {
      ...tls,
      utls,
      reality: { enabled: true, public_key: "key", short_id: "ab" },
    },
  },
  {
    ...vless,
    tag: "WS",
    tls: { ...tls, utls, alpn: ["http/1.1"] },
    transport: {
      type: "ws",
      path: "/ws",
      headers: { Host: "edge.example.com" },
    },
  },
  {
    ...base,
    type: "hysteria2",
    tag: "HY",
    password: "fixture",
    up_mbps: 45,
    down_mbps: 30,
    tls: { ...tls, alpn: ["h3"] },
    obfs: { type: "salamander", password: "fixture" },
  },
  {
    ...base,
    type: "trojan",
    tag: "Trojan",
    password: "test@:/!#?",
    tls: { ...tls, alpn: ["h2", "http/1.1"] },
  },
] as const;
const config = JSON.stringify({
  dns: {},
  route: {},
  inbounds: [{ type: "mixed" }],
  outbounds: [
    { type: "selector" },
    { type: "urltest" },
    ...proxies,
    { type: "direct" },
  ],
});

it("sing-box 只提取代理，保留两种内核的连接参数", () => {
  const { nodes, summary } = parseExternalSubscription(
    config,
    "group",
    randomUUID,
  );
  expect(summary).toBe("");
  expect(nodes.map((n) => toSingBox(n, n.name))).toEqual(proxies);
  expect(toMihomo(nodes[2])).toMatchObject({
    up: "45 Mbps",
    down: "30 Mbps",
    obfs: "salamander",
  });
  expect(toMihomo(nodes[3])).toMatchObject({
    type: "trojan",
    password: proxies[3].password,
  });
  expect(
    parseSubscription(shareLink(nodes[3]), "group", randomUUID)[0],
  ).toMatchObject({ protocol: "trojan", password: proxies[3].password });
  expect(
    parseSubscription(
      Buffer.from(config).toString("base64"),
      "group",
      randomUUID,
    ),
  ).toHaveLength(4);
});

it("跳过无法安全映射的出站，不泄露配置或放弃有效节点", () => {
  const text = JSON.stringify({
    outbounds: [
      { type: "unknown" },
      { ...proxies[3], detour: "private" },
      { ...proxies[2], tls: { ...tls, certificate: "secret" } },
      proxies[0],
    ],
  });
  const { nodes, summary } = parseExternalSubscription(
    text,
    "group",
    randomUUID,
  );
  expect(nodes).toHaveLength(1);
  expect(summary).toContain("unknown");
  expect(summary).not.toMatch(/secret|private/);
  expect(() => parseSubscription(text, "group", randomUUID)).toThrow("第 1 个");
  expect(() =>
    parseExternalSubscription('{"outbounds":[]}', "group", randomUUID),
  ).toThrow("已保留原分组");
});

it("订阅失败保留旧节点，重试读取最新地址并原子更新", async () => {
  const dir = mkdtempSync(join(tmpdir(), "subscription-retry-"));
  const store = new Store(join(dir, "db"));
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('{"error":"secret"}'))
    .mockResolvedValueOnce(new Response(config));
  vi.stubGlobal("fetch", fetch);
  try {
    const api = new API(
      store,
      () => {},
      dir,
      dir,
      () => {},
    );
    const tag = {
      id: "group",
      name: "Test",
      kind: "subscription",
      url: "https://example.com/first",
    };
    store.saveTag(tag);
    store.saveNode({
      id: "original",
      name: "Original",
      tagId: tag.id,
      protocol: "anytls",
      password: "test",
      address: "example.com",
      port: 443,
    });
    const id = (await api.invoke("updateSubscription", tag.id)) as string;
    await vi.waitFor(() =>
      expect(store.get<Task>("tasks", id).state).toBe("failed"),
    );
    expect(store.get<Task>("tasks", id).error).toContain("outbounds");
    expect(store.all("nodes")).toMatchObject([{ id: "original" }]);
    store.saveTag({ ...tag, url: "https://example.com/latest" });
    const retry = (await api.invoke("retryTask", { id })) as string;
    await vi.waitFor(() =>
      expect(store.get<Task>("tasks", retry)).toMatchObject({
        state: "success",
        subscriptionId: tag.id,
        output: { imported: 4 },
      }),
    );
    expect(fetch.mock.calls[1][0]).toBe("https://example.com/latest");
    expect(store.all("nodes")).toHaveLength(4);
  } finally {
    vi.unstubAllGlobals();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
