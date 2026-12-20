import { observeExit } from "../apps/desktop/src/main/warp-probe";
import { parse } from "yaml";
import {
  getList,
  parseList,
  lastUpdate,
} from "../apps/desktop/src/main/warp-sources";
import {
  buildWarpYaml,
  generateNodes,
} from "../apps/desktop/src/main/warp-export";
import {
  defaultWarpOptions,
  exportDefaults,
  warpSources,
} from "../apps/desktop/src/warp-sources";
import { vi, it, expect, afterEach } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  toMihomo,
  validateChain,
  chainSchema,
  type ProxyNode,
} from "@gungun/domain";
import {
  parseAccount,
  register,
  enroll,
  candidates,
} from "../apps/desktop/src/main/warp-account";
import {
  Tunnel,
  tunnelInput,
  trace,
} from "../apps/desktop/src/main/warp-tunnel";
import { Store } from "../apps/desktop/src/main/store";
import { Warp } from "../apps/desktop/src/main/warp";

vi.mock("../apps/desktop/src/main/local-runtime", () => ({
  availablePort: async () => 33333,
}));
const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const private_key = pair.privateKey
  .export({ type: "sec1", format: "der" })
  .toString("base64");
const endpoint_pub_key = pair.publicKey
  .export({ type: "spki", format: "pem" })
  .toString();
const config = {
  type: "zt",
  private_key,
  endpoint_pub_key,
  ipv4: "172.16.0.2",
  access_token: "secret-bearer",
};
const input = JSON.stringify(config);
const account = parseAccount(input);
const bound = {
  config: {
    interface: { addresses: { v4: config.ipv4, v6: "fd00::1" } },
    peers: [
      {
        public_key: endpoint_pub_key,
        endpoint: { v4: "162.159.198.1:0", v6: "[2606:4700::1]:0" },
      },
    ],
  },
};
const cleanup: (() => void)[] = [];
function fixture(probe?: ConstructorParameters<typeof Warp>[4]) {
  const dir = mkdtempSync(join(tmpdir(), "ggwarp-"));
  const db = new Store(join(dir, "test.db"));
  const warp = new Warp(db, "", () => {}, dir, probe);
  cleanup.push(() => {
    warp.shutdown();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { warp, db, dir };
}
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("normalizes Zero Trust and WARP without leaking malformed config", () => {
  expect(account.type).toBe("Zero Trust");
  expect(parseAccount(input, "WARP").type).toBe("WARP");
  expect(
    parseAccount(
      JSON.stringify({
        ...config,
        endpoint_pub_key: undefined,
        endpointPubKey: endpoint_pub_key,
      }),
    ),
  ).toEqual(account);
  expect(() => parseAccount("secret-bearer")).toThrow("JSON");
  expect(() =>
    parseAccount(JSON.stringify({ ...config, private_key: "bad" })),
  ).toThrow("私钥");
  expect(() => parseAccount(JSON.stringify({ ...config, type: "" }))).toThrow(
    "类型",
  );
});
it("registers using public keys only and separates organization JWT from device credentials", async () => {
  const req = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: "device", token: "bearer" }))
    .mockResolvedValueOnce(Response.json(bound));
  vi.stubGlobal("fetch", req);
  const pending = await register("jwt");
  const a = await enroll(pending);
  expect(a.endpoint_v6).toBe("2606:4700::1");
  expect(a.type).toBe("Zero Trust");
  expect(req.mock.calls[0][1].headers["CF-Access-Jwt-Assertion"]).toBe("jwt");
  expect(req.mock.calls[1][1].headers.Authorization).toBe("Bearer bearer");
  expect(JSON.stringify(req.mock.calls[1])).not.toContain("jwt");
  expect(JSON.stringify(req.mock.calls)).not.toContain(a.private_key);
  for (const [url, init] of req.mock.calls) {
    expect(new URL(url).hostname).toBe("api.cloudflareclient.com");
    expect(init.redirect).toBe("error");
  }
});
it("rejects unverified exits and invalid endpoints", () => {
  expect(() => trace("ip=1.1.1.1\nwarp=off")).toThrow("未验证");
  expect(trace("ip=1.1.1.1\nwarp=plus\nloc=HK").country).toBe("HK");
  expect(
    candidates(account, "H3", "[2606:4700::1]:443,1.1.1.1,1.1.1.1"),
  ).toHaveLength(13);
  expect(() => candidates(account, "H2", "192.0.2.4:65536")).toThrow("端口");
});
it("uses H2 directly and does not give the tunnel a device token", () => {
  const e = candidates(account, "H2", "")[0];
  const { args, config } = tunnelInput(account, e, 32010, "local");
  expect(args).toContain("--http2");
  expect(args).not.toContain(private_key);
  expect(config).not.toHaveProperty("access_token");
  expect(config.endpoint_h2_v4).toBe(e.ip);
});
it("recovers failed enrollment without a second registration", async () => {
  const { warp } = fixture();
  const req = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: "device", token: "bearer" }))
    .mockResolvedValueOnce(new Response("", { status: 429 }))
    .mockResolvedValueOnce(Response.json(bound));
  vi.stubGlobal("fetch", req);
  vi.spyOn(Tunnel.prototype, "open").mockRejectedValue(new Error("offline"));
  await expect(warp.invoke({ action: "register" })).rejects.toThrow("条款");
  expect(req).not.toHaveBeenCalled();
  await expect(
    warp.invoke({ action: "register", consent: true }),
  ).rejects.toThrow("频率");
  const row = warp.list().rows[0];
  expect(row.pending).toBe(true);
  await warp.invoke({ action: "retry", id: row.id });
  expect(warp.list().rows[0].pending).toBe(false);
  expect(req.mock.calls.map((c) => c[1].method)).toEqual([
    "POST",
    "PATCH",
    "PATCH",
  ]);
});
it("ranks tested paths, fails over, publishes one local node and refuses destructive deletion", async () => {
  const { warp, db } = fixture();
  const id = await warp.invoke({ action: "import", input });
  await expect(warp.invoke({ action: "import", input })).rejects.toThrow(
    "已导入",
  );
  expect(JSON.stringify(warp.list())).not.toContain(private_key);
  expect(JSON.stringify(db.local("warpAccounts"))).not.toContain(
    "secret-bearer",
  );
  const start = vi
    .spyOn(Tunnel.prototype, "open")
    .mockImplementation(async (_a, e) => ({
      exit: "192.0.2.5",
      country: "JP",
      ms: e.ip.endsWith(".1") ? 10 : 50,
    }));
  await warp.invoke({ action: "scan", id });
  expect(warp.list().rows[0].results[0].ip).toBe("162.159.197.1");
  start.mockRejectedValueOnce(new Error("unavailable"));
  await warp.invoke({ action: "connect", id });
  expect(warp.list().rows[0].active?.protocol).toBe("H3");
  await warp.invoke({ action: "publish", id });
  await warp.invoke({ action: "publish", id });
  const nodes = db.all<ProxyNode>("nodes");
  expect(nodes).toHaveLength(1);
  const n = nodes[0];
  expect(n.address).toBe("127.0.0.1");
  const chain = chainSchema.parse({
    id: crypto.randomUUID(),
    name: "chain",
    nodeIds: ["external", id],
  });
  expect(() => validateChain(chain, [n, { ...n, id: "external" }])).toThrow(
    "第一跳",
  );
  await warp.invoke({ action: "stop", id });
  await expect(warp.invoke({ action: "delete", id })).rejects.toThrow("移除");
  db.remove("nodes", n.id);
  await warp.invoke({ action: "delete", id });
  expect(warp.list().rows).toHaveLength(0);
});

it("keeps fixed paths fixed on failure and retains the last completed scan after cancellation", async () => {
  const { warp } = fixture();
  const id = await warp.invoke({ action: "import", input });
  const start = vi
    .spyOn(Tunnel.prototype, "open")
    .mockResolvedValue({ exit: "192.0.2.2", ms: 15, country: "HK" });
  await warp.invoke({ action: "scan", id });
  const rows = warp.list().rows[0].results;
  expect(rows.length).toBeGreaterThan(1);
  start.mockClear().mockRejectedValueOnce(new Error("unreachable"));
  await expect(
    warp.invoke({ action: "connect", id, index: 0 }),
  ).rejects.toThrow("unreachable");
  expect(start).toHaveBeenCalledTimes(1);
  expect(warp.list().rows[0].active).toBeUndefined();
  const scan = warp.invoke({ action: "scan", id, custom: "192.0.2.42" });
  await warp.invoke({ action: "cancel" });
  await expect(scan).rejects.toThrow("已取消");
  expect(warp.list().rows[0].results).toEqual(rows);
});
it("uses the Zero Trust SNI and account-specific default endpoint, with a short type alias", () => {
  const a = parseAccount(
    JSON.stringify({ ...config, type: undefined, t: "zt" }),
  );
  const e = candidates(a, "H2", "")[0];
  expect(e.ip).toBe("162.159.197.2");
  expect(tunnelInput(a, e, 30000, "local").args).toContain(
    "zt-masque.cloudflareclient.com",
  );
});

it("keeps the local key private and reloads an imported account without Electron Keychain access", async () => {
  const { warp, db, dir } = fixture();
  const id = await warp.invoke({ action: "import", input });
  expect(statSync(join(dir, "warp.key")).mode & 0o777).toBe(0o600);
  const rows = db.local<{ sealed: string }[]>("warpAccounts")!;
  expect(rows[0].sealed).toMatch(/^v1\./);
  const next = new Warp(db, "", () => {}, dir);
  vi.spyOn(Tunnel.prototype, "open").mockResolvedValue({
    exit: "192.0.2.2",
    country: "HK",
    ms: 5,
  });
  await next.invoke({ action: "scan", id, mode: "H2" });
  expect(next.list().rows[0].results[0].country).toBe("HK");
  rows[0].sealed = "v1." + Buffer.alloc(40).toString("base64");
  db.saveLocal("warpAccounts", rows);
  await expect(next.invoke({ action: "scan", id })).rejects.toThrow("无法解密");
  next.shutdown();
});

it("normalizes compact P-256 SEC1 without changing device identity", () => {
  const compact = Buffer.from(private_key, "base64").subarray(0, 51);
  compact[1] = 49;
  const parse = () =>
    parseAccount(
      JSON.stringify({
        ...config,
        private_key: compact.toString("base64"),
        endpoint_pub_key: pair.publicKey
          .export({ type: "spki", format: "der" })
          .toString("base64"),
      }),
    );
  expect(parse().private_key).toBe(private_key);
  compact.fill(0, 7, 39);
  expect(parse).toThrow("设备私钥");
  expect(() =>
    parseAccount(JSON.stringify({ ...config, endpoint_pub_key: "bad" })),
  ).toThrow("端点公钥");
});

it("keeps legacy fixed H2 choices, rejects implicit upstream routing and only scans the selected protocol", async () => {
  const { warp, db } = fixture();
  const id = await warp.invoke({ action: "import", input });
  const rows = db.local<Record<string, unknown>[]>("warpAccounts")!;
  Object.assign(rows[0], {
    mode: "自动",
    fixed: 1,
    results: [
      { protocol: "H3", exit: "192.0.2.1" },
      { protocol: "H2", exit: "192.0.2.2" },
    ],
  });
  db.saveLocal("warpAccounts", rows);
  expect(warp.list().rows[0]).toMatchObject({
    mode: "H2",
    fixed: 0,
    results: [{ protocol: "H2" }],
  });
  await expect(
    warp.invoke({ action: "scan", id, mode: "自动" }),
  ).rejects.toThrow();
  await expect(
    warp.invoke({ action: "scan", id, front: "vps" }),
  ).rejects.toThrow();
  rows[0].front = "old";
  db.saveLocal("warpAccounts", rows);
  await expect(warp.invoke({ action: "connect", id })).rejects.toThrow(
    "旧版链路",
  );
  const open = vi
    .spyOn(Tunnel.prototype, "open")
    .mockResolvedValue({ exit: "192.0.2.2", country: "HK", ms: 5 });
  await warp.invoke({ action: "scan", id, mode: "H2" });
  expect(open.mock.calls.map((c) => c[1].protocol)).toEqual([
    "H2",
    "H2",
    "H2",
    "H2",
  ]);
  expect(warp.list().rows[0].front).toBeUndefined();
});

it("checks each generated route and syncs verified exit labels and local latency without a persistent tunnel", async () => {
  const probe = vi.fn<NonNullable<ConstructorParameters<typeof Warp>[4]>>(
    async (_a, e) => {
      if (e.port === 8443) throw new Error("offline");
      return { ...e, ms: 51, country: "JP", exit: "192.0.2.3" };
    },
  );
  const { warp, db } = fixture(probe);
  const id = await warp.invoke({ action: "import", input });
  const open = vi
    .spyOn(Tunnel.prototype, "open")
    .mockResolvedValue({ ms: 15, country: "HK", exit: "192.0.2.10" });
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const options = {
    ...defaultWarpOptions,
    ports: [443, 8443],
    ipv6: true,
    third6: true,
  };
  await warp.invoke({
    action: "generate",
    mode: "H2",
    id,
    options,
    custom: "1.1.1.1:8443",
  });
  const row = warp.list().rows[0];
  expect(row.generated).toHaveLength(29);
  expect(row.generated?.slice(0, 2).map((n) => n.source)).toEqual([
    "官方 IPv4",
    "官方 IPv6",
  ]);
  expect(row.generated?.some((n) => n.ip === "1.1.1.1")).toBe(true);
  expect(open).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(probe).toHaveBeenCalledTimes(29);
  expect(row.results).toHaveLength(29);
  const nodes = db.all<ProxyNode>("nodes");
  expect(
    nodes
      .filter((n) => n.port === 443)
      .every(
        (n) =>
          n.name.includes("机房未知") &&
          n.masque?.country === "JP" &&
          n.masque?.exit === "192.0.2.3",
      ),
  ).toBe(true);
  expect(
    nodes
      .filter((n) => n.port === 8443)
      .every((n) => n.name.includes("出口检测失败") && !n.masque?.exit),
  ).toBe(true);
  expect(db.results()).toHaveLength(29);
  expect(db.results().find((r) => r.subjectId === nodes[0].id)?.latencyMs).toBe(
    51,
  );
  expect(toMihomo(warp.bindLocal(nodes)[0]).type).toBe("masque");
  expect(JSON.stringify(row)).not.toContain(private_key);
  await warp.invoke({ action: "connectGenerated", id, index: 0 });
  expect(open).toHaveBeenCalledOnce();
  expect(warp.list().rows[0].active?.protocol).toBe("H2");
});
it("selects account-specific public lists and falls back to last valid data", async () => {
  const { db } = fixture();
  const req = vi
    .fn()
    .mockResolvedValueOnce(new Response("1.1.1.1:8883@SG | public"))
    .mockResolvedValueOnce(new Response("bad"));
  vi.stubGlobal("fetch", req);
  const first = await getList(db, "Zero Trust", 4, false);
  expect(req.mock.calls[0][0]).toBe(warpSources.zt4);
  expect(req.mock.calls[0][1]).toMatchObject({
    redirect: "error",
    credentials: "omit",
  });
  expect(first.items[0].port).toBe(8883);
  await getList(db, "Zero Trust", 4, false);
  expect(req).toHaveBeenCalledOnce();
  const refreshed = await getList(db, "Zero Trust", 4, true);
  expect(refreshed.warning).toContain("失败");
  expect(refreshed.items).toEqual(first.items);
  expect((await getList(db, "WARP", 6, false)).items).toHaveLength(24);
  expect(lastUpdate(Date.parse("2026-12-20T04:30:00+08:00"))).toBe(
    Date.parse("2026-12-19T22:00:00+08:00"),
  );
  expect(() =>
    parseList(
      `127.0.0.1:443@bad
192.168.1.1:443
[::1]:443`,
      4,
    ),
  ).toThrow();
});
it.each(["H2", "H3"] as const)(
  "exports %s Mihomo YAML with only tunnel credentials",
  (mode) => {
    const settings = { ...exportDefaults, interval: 600, tolerance: 50 };
    const pool = candidates(account, mode, "", {
      ...defaultWarpOptions,
      ipv6: true,
    });
    const yaml = buildWarpYaml(
      account,
      generateNodes(pool, account.type, settings),
      settings,
    );
    expect(yaml).not.toContain("secret-bearer");
    const parsed = parse(yaml);
    expect(parsed.ipv6).toBe(true);
    expect(parsed.proxies[0]["private-key"]).toBe(private_key);
    expect(parsed.proxies[0].network).toBe(mode === "H2" ? "h2" : undefined);
    expect(parsed["proxy-groups"][1]).toMatchObject({
      type: "url-test",
      interval: 600,
      tolerance: 50,
    });
  },
);
it("migrates saved endpoints once, keeps stable nodes and resolves keys only locally", async () => {
  const { db, warp, dir } = fixture();
  const id = await warp.invoke({ action: "import", input });
  const q = {
    action: "generate",
    id,
    settings: {
      ...exportDefaults,
      dns: "DoT · Cloudflare + Google",
      cc: "bbr",
    },
  };
  await warp.invoke(q);
  const nodes = () => db.all<ProxyNode>("nodes");
  const before = nodes();
  expect(before).toHaveLength(8);
  expect(before.every((n) => n.tagId === "warp")).toBe(true);
  expect(JSON.stringify(before)).not.toContain(private_key);
  expect(() => toMihomo(before[0])).toThrow("本机");
  const local = warp.bindLocal(nodes());
  expect(toMihomo(local[0])).toMatchObject({
    type: "masque",
    "private-key": private_key,
    "congestion-controller": "bbr",
    dns: ["tls://1.1.1.1", "tls://8.8.8.8"],
  });
  expect(JSON.stringify(local)).not.toContain(private_key);
  await warp.invoke(q);
  expect(
    nodes()
      .map((n) => n.id)
      .sort(),
  ).toEqual(before.map((n) => n.id).sort());
  await expect(warp.invoke({ action: "delete", id })).rejects.toThrow("移除");
  const rows = db.local<{ catalog?: unknown }[]>("warpAccounts")!;
  delete rows[0].catalog;
  db.saveLocal("warpAccounts", rows);
  db.remove("tags", "warp");
  new Warp(db, "", () => {}, dir).shutdown();
  expect(nodes()).toHaveLength(8);
  db.remove("nodes", before[0].id);
  new Warp(db, "", () => {}, dir).shutdown();
  expect(nodes()).toHaveLength(7);
});
it("keeps DNS transport separate from IPv6 and exports the selected Geo and MRS rules", () => {
  const settings = {
    ...exportDefaults,
    dns: "DoH · Cloudflare + Google",
    rule: "MetaCubeX Geo 四件套 + MRS 混合",
    cc: "new_reno",
  } as const;
  const generated = generateNodes(
    candidates(account, "H3", ""),
    account.type,
    settings,
  );
  const yaml = parse(buildWarpYaml(account, generated, settings));
  expect(yaml.ipv6).toBe(false);
  expect(yaml["geox-url"].asn).toContain("GeoLite2-ASN.mmdb");
  expect(yaml["rule-providers"].cn.format).toBe("mrs");
  expect(yaml.proxies[0]["congestion-controller"]).toBe("new_reno");
  expect(yaml.proxies[0].dns[0]).toBe("https://1.1.1.1/dns-query");
  expect(
    parse(
      buildWarpYaml(account, generated, { ...settings, dns: "Google IPv6" }),
    ).ipv6,
  ).toBe(true);
});
it("cancels generation without replacing the last verified catalog", async () => {
  const { db, warp } = fixture(async (_a, e, _cc, _download, signal) => {
    if (e.protocol === "H2")
      await new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("abort"))),
      );
    return { ...e, exit: "192.0.2.7", ms: 12, country: "DE" };
  });
  const id = await warp.invoke({ action: "import", input });
  await warp.invoke({ action: "generate", id });
  const before = db.all("nodes"),
    results = db.results();
  const next = warp.invoke({ action: "generate", mode: "H2", id });
  await new Promise((r) => setTimeout(r, 10));
  await warp.invoke({ action: "cancel" });
  await expect(next).rejects.toThrow("已取消");
  expect(db.all("nodes")).toEqual(before);
  expect(db.results()).toEqual(results);
});
it("refreshes failed WARP labels on local retests and separates unknown geography from latency", async () => {
  const { db, warp } = fixture(async () => {
    throw new Error("timeout");
  });
  const id = await warp.invoke({ action: "import", input });
  await warp.invoke({ action: "generate", id });
  const first = () => db.all<ProxyNode>("nodes")[0];
  const original = first();
  const test = {
    subjectId: original.id,
    kind: "node" as const,
    sourceId: "local",
    latencyMs: 187,
    speedMBps: null,
    error: null,
    testedAt: new Date().toISOString(),
  };
  expect(original.name).toContain("出口检测失败");
  expect(
    warp.recordRetest(original, test, {
      exit: "192.0.2.4",
      country: "JP",
      colo: "HKG",
    }),
  ).toBe(true);
  const verified = first();
  expect(verified.name).toBe("ZT1 · H3 · 🇭🇰 香港 HKG · 443 #1");
  expect(verified.masque?.country).toBe("JP");
  expect(verified.masque?.exit).toBe("192.0.2.4");
  expect(warp.list().rows[0].generated?.[0].name).toContain("香港 HKG");
  expect(toMihomo(warp.bindLocal([verified])[0]).type).toBe("masque");
  expect(warp.recordRetest(original, test, {})).toBe(false);
  expect(warp.recordRetest(verified, test, {})).toBe(true);
  expect(first().name).toContain("地区未核实");
  expect(first().masque?.exit).toBeUndefined();
  expect(db.results().find((r) => r.subjectId === original.id)?.latencyMs).toBe(
    187,
  );
});
it("does not contact other providers when Trace returns a valid region", async () => {
  const request = vi
    .fn()
    .mockResolvedValue("ip=192.0.2.2\nloc=CN\nwarp=on\ncolo=NRT");
  expect(await observeExit(new AbortController().signal, request)).toEqual({
    exit: "192.0.2.2",
    country: "CN",
    colo: "NRT",
  });
  expect(request).toHaveBeenCalledTimes(1);
});
it("labels Ping0 from the same route without treating geolocation as WARP verification", async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce("2001:db8::1\n中国 香港 九龙\nAS123\nexample");
  const info = await observeExit(new AbortController().signal, request);
  expect(info).toEqual({
    geo: { provider: "Ping0", country: "HK", ip: "2001:db8::1" },
  });
  expect(request).toHaveBeenCalledTimes(2);
  const { db, warp } = fixture(async (_a, e) => ({ ...e, ...info, ms: 151 }));
  const id = await warp.invoke({ action: "import", input });
  await warp.invoke({ action: "generate", id });
  const n = db.all<ProxyNode>("nodes")[0];
  expect(n.name).toContain("机房未知");
  expect(n.masque?.geo).toEqual(info.geo);
  expect(n.masque?.exit).toBeUndefined();
  expect(toMihomo(warp.bindLocal([n])[0]).type).toBe("masque");
  await expect(warp.invoke({ action: "connect", id })).rejects.toThrow(
    "请先测试端点",
  );
});
it("keeps IP.SB and Trace IPs distinct, handles blocked responses and cancellation", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce("ip=192.0.2.2\nloc=XX\nwarp=plus")
    .mockResolvedValueOnce("<html>blocked</html>")
    .mockResolvedValueOnce('{"ip":"192.0.2.3","country_code":"US"}');
  expect(await observeExit(new AbortController().signal, request)).toEqual({
    exit: "192.0.2.2",
    geo: { provider: "IP.SB", ip: "192.0.2.3", country: "US" },
  });
  expect(request.mock.calls[2][0]).toBe("https://api.ip.sb/geoip");
  expect(
    await observeExit(new AbortController().signal, async () => "blocked"),
  ).toEqual({});
  const controller = new AbortController();
  const cancel = vi.fn(async () => {
    controller.abort();
    throw new Error("cancelled");
  });
  await expect(observeExit(controller.signal, cancel)).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
});
it("uses distinct compact WARP names for a shared Trace colo, without inferring a city from IP geolocation", async () => {
  const { db, warp } = fixture(async (_a, e) => ({
    ...e,
    exit: "192.0.2.4",
    country: "CN",
    colo: "NRT",
    ms: 32,
  }));
  const id = await warp.invoke({
    action: "import",
    input: JSON.stringify({ ...config, type: "warp" }),
  });
  await warp.invoke({ action: "generate", id });
  const nodes = db.all<ProxyNode>("nodes");
  expect(new Set(nodes.map((n) => n.name)).size).toBe(nodes.length);
  expect(nodes[0].name).toContain("WARP1 · H3 · 🇯🇵 东京 NRT");
  expect(nodes[0].name).not.toContain(nodes[0].address);
  expect(nodes[0].masque).toMatchObject({ country: "CN", colo: "NRT" });
  expect(
    trace("ip=192.0.2.4\nloc=CN\nwarp=on\ncolo=invalid").colo,
  ).toBeUndefined();
});
