import { afterEach, expect, it, vi } from "vitest";
import { settingsSchema } from "@gungun/domain";
import {
  configureNetwork,
  internalRequest,
} from "../apps/desktop/src/main/internal-request";
import { applyBypass } from "../apps/desktop/src/main/bypass";
import { createUrApi } from "../apps/desktop/src/main/urnetwork";
import { EgressHistory } from "../apps/desktop/src/main/egress";
import * as direct from "../apps/desktop/src/main/ip-direct";

afterEach(() => {
  configureNetwork(undefined);
  vi.restoreAllMocks();
});

it("ur 管理请求使用绑定工具，不重试写入，不泄露凭据或回落到 fetch", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("unexpected"));
  const history = new EgressHistory(() => {});
  const run = vi
    .fn()
    .mockResolvedValueOnce([{ Status: 200, Body: '{"clients":[]}' }])
    .mockResolvedValueOnce([{ Status: 429, Body: "{}", RetryAfter: "90" }])
    .mockRejectedValue(new Error("secret"));
  vi.spyOn(direct, "directScanner").mockResolvedValue({ device: "en7", run });
  const send = createUrApi("helper", history.record);
  await expect(send("secret", "proxies", undefined)).resolves.toEqual({
    clients: [],
  });
  await expect(send("secret", "auth-client", {})).rejects.toMatchObject({
    seconds: 90,
  });
  await expect(
    send("secret", "remove-client", { client_id: "secret" }),
  ).rejects.toThrow("物理直连失败");
  expect(fetch).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(history.events)).not.toContain("secret");
  expect(history.events[2].route).toContain("en7");
  expect(history.events[0].route).not.toContain("en7");
});

it("rejects rule injection and prepends direct destinations on both engines", () => {
  const entries = settingsSchema.parse({
    bypass: ["localhost", "*.lan", "10.0.0.0/8", "::1"],
  }).bypass;
  for (const input of [
    "MATCH,DIRECT",
    "*",
    "example.com\nMATCH",
    "256.0.0.1",
    "10.0.0.0/38",
  ])
    expect(settingsSchema.safeParse({ bypass: [input] }).success).toBe(false);
  expect(
    applyBypass({ rules: ["MATCH,proxy"] }, "mihomo", entries).rules,
  ).toEqual([
    "DOMAIN,localhost,DIRECT",
    "DOMAIN-SUFFIX,lan,DIRECT",
    "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
    "IP-CIDR6,::1/128,DIRECT,no-resolve",
    "MATCH,proxy",
  ]);
  const result = applyBypass(
    { route: { final: "proxy" }, outbounds: [] },
    "sing-box",
    entries,
  );
  expect(result.route).toMatchObject({
    final: "proxy",
    rules: expect.arrayContaining([
      { domain_suffix: ["lan"], outbound: "gungun-bypass" },
    ]),
  });
});

it("restricts process and port exemptions to TUN", () => {
  const entries = settingsSchema.parse({
    bypass: ["process:Safari", "tcp:22", "udp:123"],
  }).bypass;
  expect(applyBypass({}, "mihomo", entries)).toEqual({});
  expect(applyBypass({}, "mihomo", entries, true).rules).toEqual([
    "PROCESS-NAME,Safari,DIRECT",
    "AND,((NETWORK,TCP),(DST-PORT,22)),DIRECT",
    "AND,((NETWORK,UDP),(DST-PORT,123)),DIRECT",
  ]);
  for (const rule of ["tcp:65536", "process:x,DIRECT", "process:x)"])
    expect(settingsSchema.safeParse({ bypass: [rule] }).success).toBe(false);
});

it("falls back only for auto reads, never writes or strict routes", async () => {
  const history = new EgressHistory(() => {});
  const routes = settingsSchema.parse({}).requestRoutes;
  const signal = new AbortController().signal;
  const url = "https://example.org/private";
  configureNetwork({
    binary: "helper",
    routes: () => routes,
    port: () => 12345,
    record: history.record,
  });
  const scan = vi
    .spyOn(direct, "directScanner")
    .mockRejectedValue(new Error("offline"));
  const proxy = vi
    .spyOn(direct, "runDirect")
    .mockResolvedValue([
      {
        Status: 200,
        Bytes: "b2s=",
        Index: 0,
        Received: 0,
        Latency: 0,
        Speed: 0,
        Colo: "",
        Size: 0,
        Body: "",
      },
    ]);
  expect(
    await (await internalRequest("subscription", url, { signal })).text(),
  ).toBe("ok");
  await expect(
    internalRequest("cloudflare", url, { signal, method: "POST" }),
  ).rejects.toThrow("offline");
  routes.github = "direct";
  await expect(internalRequest("github", url, { signal })).rejects.toThrow(
    "offline",
  );
  expect(proxy).toHaveBeenCalledTimes(1);
  routes.gate = "proxy";
  await internalRequest("gate", url, { signal });
  expect(scan).toHaveBeenCalledTimes(3);
  expect(proxy.mock.calls[1][2]).toMatchObject({ proxyPort: 12345 });
  expect(JSON.stringify(history.events)).not.toContain("private");
});
