import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../apps/desktop/src/main/store";
import {
  UrNetwork,
  onlinePools,
  issuedNode,
  residentialExit,
  parseUrResponse,
  type createUrApi,
  type verify,
} from "../apps/desktop/src/main/urnetwork";
import type { Task } from "@gungun/domain";

const location = {
  location_type: "country",
  location_id: "us-id",
  country_code: "us",
  provider_count: 250,
};
const exit = {
  status: "success" as const,
  query: "192.0.2.1",
  city: "Boston",
  countryCode: "US",
  isp: "Comcast",
  org: "Comcast",
  as: "",
  hosting: false as const,
  proxy: false as const,
  mbps: "16.00",
};
const config = {
  https_proxy_url: "https://example.org:443",
  proxy_host: "example.org",
  auth_token: "token",
};
const filter = { mode: "home", country: "US", minimum: 0, strict: false };
const key = "urn_test_12345";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "gungun-ur-"));
  const store = new Store(join(dir, "db"));
  let n = 0;
  const req = vi.fn<ReturnType<typeof createUrApi>>(async (_key, method) => {
    if (method === "proxies") return { clients: [] };
    if (method === "provider-locations") return { locations: [location] };
    if (method === "find-providers2")
      return {
        providers: [
          { client_id: "provider" + n },
          { client_id: "provider" + n },
        ],
      };
    if (method === "auth-client")
      return { client_id: "client" + ++n, proxy_config_result: config };
    if (method === "remove-client") return {};
    throw new Error("unexpected");
  });
  const test = vi.fn<typeof verify>(async () => exit);
  const ur = new UrNetwork(
    store,
    () => {},
    () => {},
    req,
    test,
  );
  cleanup.push(async () => {
    await ur.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = ur.add(key);
  const task = (id: string) => store.get<Task>("tasks", id);
  const wait = (id: string, state: string) =>
    vi.waitFor(() => expect(task(id).state).toBe(state));
  return { ur, id, req, test, wait, store, task };
}
it("只计在线国家，不叠加城市或地区", () => {
  expect(
    onlinePools([
      location,
      { ...location, location_type: "city" },
      { ...location, country_code: "jp", provider_count: 0 },
      { ...location, country_code: "de", provider_count: 300 },
    ]).map((p) => p.code),
  ).toEqual(["DE", "US"]);
});
it("只使用签发的代理，并核对家宽和运营商", () => {
  expect(issuedNode(config, "id")).toMatchObject({
    protocol: "https",
    username: "token",
    port: 443,
  });
  expect(
    issuedNode(
      { ...config, socks_proxy_url: "socks5h://example.org:1234" },
      "id",
    ),
  ).toMatchObject({ protocol: "socks5", port: 1234, username: "token" });
  expect(() => issuedNode({ auth_token: "token" }, "id")).toThrow();
  expect(residentialExit(exit, "US", true).query).toBe(exit.query);
  for (const bad of [
    { hosting: true },
    { proxy: true },
    { countryCode: "DE" },
    { org: "unrelated" },
    { isp: "cloud" },
  ])
    expect(() => residentialExit({ ...exit, ...bad }, "US", true)).toThrow();
});
it("连续淘汰超过五个候选，跨批去重，每次先释放再申请，保存至同一手动标签", async () => {
  const { ur, id, req, test, wait, store } = fixture();
  store.saveTag({ id: "existing", name: "ur.io", kind: "manual" });
  expect(() => ur.add(key)).toThrow();
  req.mockResolvedValueOnce({
    start_balance_byte_count: 1, balance_byte_count: 1, open_transfer_byte_count: 0,
    plan_label: "Pro",
  });
  await ur.quota(id);
  for (let i = 0; i < 6; i++) test.mockRejectedValueOnce(new Error("failed"));
  const job = ur.start({ id, filter, replace: false });
  expect(() => ur.start({ id, filter, replace: false })).toThrow();
  await wait(job, "success");
  expect(
    req.mock.calls.filter((c) => c[1] === "find-providers2").at(-1)?.[2],
  ).toMatchObject({
    exclude_client_ids: expect.arrayContaining(["provider0", "provider5"]),
  });
  expect(
    req.mock.calls.filter((c) => c[1].endsWith("-client")).map((c) => c[1]),
  ).toEqual([
    ...Array(6).fill(["auth-client", "remove-client"]).flat(),
    "auth-client",
  ]);
  expect(store.snapshot().nodes).toMatchObject([{ tagId: "existing", id }]);
  expect(JSON.stringify([ur.list(), store.snapshot()])).not.toContain(key);
  expect(() => ur.start({ id, filter, replace: false })).toThrow();
  await wait(ur.start({ id, filter, replace: true }), "success");
  expect(store.snapshot().nodes).toHaveLength(1);
  await ur.release(id);
  ur.remove(id);
  expect(ur.list()).toHaveLength(0);
  expect(store.snapshot().nodes).toHaveLength(0);
});
it("并行任务独立，取消正在检测的 Key 会释放客户端，另一个继续保留", async () => {
  const { ur, id, req, test, wait, store } = fixture();
  const other = ur.add("urn_second_8888");
  test.mockImplementation(async (n, _filter, signal) => {
    if (n.id === id)
      await new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    return exit;
  });
  const a = ur.start({ id, filter, replace: false });
  const b = ur.start({
    id: other,
    filter: { ...filter, mode: "speed" },
    replace: false,
  });
  await wait(b, "success");
  expect(
    req.mock.calls.some(
      (c) =>
        c[0] === "urn_second_8888" &&
        c[1] === "find-providers2" &&
        (c[2] as { rank_mode: string }).rank_mode === "speed",
    ),
  ).toBe(true);
  expect(ur.tasks.cancel(a)).toBe(true);
  await wait(a, "cancelled");
  expect(ur.list().map((k) => k.occupied)).toEqual([false, true]);
  expect(store.snapshot().nodes.map((n) => n.id)).toEqual([other]);
});
it("释放失败保留远端记录，停止后续签发，等待手动处理", async () => {
  const { ur, id, req, test, wait } = fixture();
  test.mockImplementationOnce(async () => {
    req.mockRejectedValueOnce(new Error("fail"));
    throw new Error("timeout");
  });
  await wait(ur.start({ id, filter, replace: false }), "failed");
  expect(ur.list()[0].occupied).toBe(true);
  expect(() => ur.remove(id)).toThrow();
  expect(test).toHaveBeenCalledTimes(1);
  await ur.release(id);
  expect(ur.list()[0].occupied).toBe(false);
});
it("签发期间取消仍等待客户端 ID 并且释放，不进入测速", async () => {
  const { ur, id, req, test, wait } = fixture();
  let finish!: () => void;
  const issued = new Promise<void>((resolve) => {
    finish = resolve;
  });
  req
    .mockResolvedValueOnce({ clients: [] })
    .mockResolvedValueOnce({ locations: [location] })
    .mockResolvedValueOnce({ providers: [{ client_id: "one" }] })
    .mockImplementationOnce(async () => {
      await issued;
      return { client_id: "late", proxy_config_result: config };
    });
  const job = ur.start({ id, filter, replace: false });
  try {
    await vi.waitFor(() => expect(req).toHaveBeenCalledTimes(4));
    ur.tasks.cancel(job);
  } finally {
    finish();
  }
  await wait(job, "cancelled");
  expect(test).not.toHaveBeenCalled();
  expect(req).toHaveBeenLastCalledWith(key, "remove-client", {
    client_id: "late",
  });
  expect(ur.list()[0].occupied).toBe(false);
});
it("没有新候选时保留原节点，手动停止可中断等待", async () => {
  const { ur, id, req, wait, task, store } = fixture();
  await wait(ur.start({ id, filter, replace: false }), "success");
  req
    .mockResolvedValueOnce({ locations: [location] })
    .mockResolvedValueOnce({ providers: [] });
  const job = ur.start({ id, filter, replace: true });
  await vi.waitFor(() =>
    expect(task(job).progressDetail).toMatchObject({
      status: expect.stringContaining("暂无新节点"),
    }),
  );
  ur.tasks.cancel(job);
  await wait(job, "cancelled");
  expect(store.snapshot().nodes).toHaveLength(1);
  expect(req.mock.calls.some((c) => c[1] === "remove-client")).toBe(false);
});

it("旧版记录无需访问钥匙串，同一 Key 重新输入后保留节点和设置", async () => {
  const { store, ur, id, wait } = fixture();
  await wait(ur.start({ id, filter, replace: false }), "success");
  store.saveLocal("urKeys", [{ id, suffix: key.slice(-4), cipher: "legacy" }]);
  expect(ur.list()[0]).toMatchObject({ needsInput: true, occupied: true });
  expect(() => ur.start({ id, filter, replace: true })).toThrow("重新输入");
  expect(ur.add(key)).toBe(id);
  expect(ur.list()).toMatchObject([
    { id, filter, needsInput: false, occupied: true },
  ]);
  expect(store.local("urKeys")).toEqual([{ id, key, suffix: key.slice(-4) }]);
  expect(store.snapshot().nodes[0].id).toBe(id);
  expect(JSON.stringify([ur.list(), store.snapshot()])).not.toContain(key);
  await ur.release(id);
});

it("远端已占用时只读发现，导入既有 HTTPS 节点且不签发或释放", async () => {
  const { ur, id, req, store, wait, task } = fixture();
  req.mockResolvedValue({
    clients: [{ client_id: "existing", proxy_client: config }],
  });
  const job = ur.start({ id, filter, replace: false });
  await wait(job, "failed");
  expect(task(job).error).toContain("已有代理");
  const info = await ur.discover(id);
  expect(info).toMatchObject({ count: 1, protocol: "HTTPS" });
  expect(JSON.stringify(info)).not.toContain("token");
  expect(store.snapshot().nodes).toHaveLength(0);
  await ur.discover(id, info.fingerprint!);
  const { nodes, tags } = store.snapshot();
  expect(nodes).toMatchObject([
    { id, protocol: "https", tagId: tags.find((t) => t.name === "ur.io")?.id },
  ]);
  expect(ur.list()[0]).toMatchObject({ occupied: true, taskId: undefined });
  expect(req.mock.calls.every((c) => c[1] === "proxies")).toBe(true);
  expect(store.local("urClient:" + id)).toBe("existing");
});
it("查询失败、多个代理或导入前代理已变化时不覆盖任何节点", async () => {
  const { ur, id, req, store } = fixture();
  const a = { client_id: "a", proxy_client: config },
    b = { ...a, client_id: "b" };
  req
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ clients: [a, b] })
    .mockResolvedValueOnce({ clients: [a] })
    .mockResolvedValueOnce({ clients: [b] });
  await expect(ur.discover(id)).rejects.toThrow();
  expect(await ur.discover(id)).toEqual({ count: 2 });
  const info = await ur.discover(id);
  await expect(ur.discover(id, info.fingerprint!)).rejects.toThrow("变化");
  expect(store.snapshot().nodes).toHaveLength(0);
  expect(ur.list()[0].occupied).toBe(false);
});
it("每个 Key 分别查询实际额度，待结算不重复计入已用，不返回其他账户字段", async () => {
  const { ur, id, req } = fixture();
  const second = ur.add("urn_second_8888");
  const mib = 1024 ** 2;
  req
    .mockResolvedValueOnce({
      start_balance_byte_count: 30 * 1024 * mib,
      balance_byte_count: 30 * 1024 * mib - 40 * mib,
      open_transfer_byte_count: 3 * mib,
      active_transfer_balances: [{ purchase_token: "private" }],
    })
    .mockResolvedValueOnce({
      start_balance_byte_count: 5 * mib,
      balance_byte_count: 0,
      open_transfer_byte_count: 0,
    })
    .mockResolvedValueOnce({});
  expect(await ur.quota(id)).toEqual({
    total: 30 * 1024 * mib,
    remaining: 30 * 1024 * mib - 40 * mib,
    pending: 3 * mib,
    used: 37 * mib,
  });
  expect(await ur.quota(second)).toEqual({
    total: 5 * mib,
    remaining: 0,
    pending: 0,
    used: 5 * mib,
  });
  expect(req).toHaveBeenNthCalledWith(
    2,
    "urn_second_8888",
    "subscription/balance",
    undefined,
  );
  await expect(ur.quota(id)).rejects.toThrow("额度");
});

it("相同限制标记下仅对创建频率限制作等待重试处理", async () => {
  const refused = (message: string) => Response.json({
    error: { client_limit_exceeded: true, upgrade_required: true, message },
  });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(refused("Your plan allows 5 new proxies a minute. Try again in a minute."))
    .mockResolvedValueOnce(refused("Your plan's limit of 1 active proxy is reached."))
    .mockResolvedValueOnce(refused("Client limit exceeded."))
    .mockResolvedValueOnce(new Response(null, { status: 402 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "85" } })));
  const create = async () => parseUrResponse("auth-client", await fetch("https://example.invalid"));
  await expect(create()).rejects.toMatchObject({ seconds: 60 });
  await expect(create()).rejects.toThrow("代理名额已满");
  await expect(create()).rejects.toThrow("客户端限制");
  await expect(create()).rejects.toThrow("套餐不支持");
  await expect(create()).rejects.toMatchObject({ seconds: 85 });
});

it("等待代理创建限流解除时可以停止，未签发的客户端无需释放", async () => {
  const { ur, id, req, task, wait } = fixture();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    error: { client_limit_exceeded: true, message: "Try again in a minute." },
  })));
  const original = req.getMockImplementation()!;
  req.mockImplementation((token, method, body, signal) =>
    method === "auth-client"
      ? fetch("https://example.invalid").then(response => parseUrResponse(method, response))
      : original(token, method, body, signal),
  );
  const job = ur.start({ id, filter, replace: false });
  await vi.waitFor(() => expect(task(job).progressDetail).toMatchObject({
    status: "代理申请过于频繁，60 秒后继续",
  }));
  expect(ur.tasks.cancel(job)).toBe(true);
  await wait(job, "cancelled");
  expect(ur.list()[0].occupied).toBe(false);
  expect(req.mock.calls.some(([, method]) => method === "remove-client")).toBe(false);
});

it("免费账号在第六次申请前等待，同账号换 Key 也不能重置，窗口到期自动继续", async () => {
  const { ur, id, req, test, task, wait } = fixture();
  const other = ur.add("urn_second_8888");
  for (const k of [id, other]) {
    req.mockResolvedValueOnce({
      start_balance_byte_count: 1, balance_byte_count: 1, open_transfer_byte_count: 0,
      active_transfer_balances: [{ network_id: "shared" }],
    });
    await ur.quota(k);
  }
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  for (let i = 0; i < 5; i++) test.mockRejectedValueOnce(new Error("failed"));
  const count = () => req.mock.calls.filter(([, method]) => method === "auth-client").length;
  const waiting = (job: string) => vi.waitFor(() =>
    expect(task(job).progressDetail).toMatchObject({ status: expect.stringContaining("等待代理申请间隔") }));
  const first = ur.start({ id, filter, replace: false });
  await waiting(first);
  expect(count()).toBe(5);
  expect(task(first).progressDetail).toMatchObject({ attempts: 5 });
  ur.tasks.cancel(first);
  await wait(first, "cancelled");
  clock.mockReturnValue(start + 60_800);
  const next = ur.start({ id: other, filter, replace: false });
  await waiting(next);
  expect(count()).toBe(5);
  clock.mockReturnValue(start + 61_000);
  await wait(next, "success");
  expect(count()).toBe(6);
});

it("重新筛选等待期间保留原节点，取消不会释放", async () => {
  const { ur, id, req, test, task, wait } = fixture();
  for (let i = 0; i < 4; i++) test.mockRejectedValueOnce(new Error("failed"));
  await wait(ur.start({ id, filter, replace: false }), "success");
  req.mockClear();
  const job = ur.start({ id, filter, replace: true });
  await vi.waitFor(() => expect(task(job).progressDetail).toMatchObject({
    status: expect.stringContaining("等待代理申请间隔"),
  }));
  ur.tasks.cancel(job);
  await wait(job, "cancelled");
  expect(req.mock.calls.some(([, method]) => method.endsWith("-client"))).toBe(false);
  expect(ur.list()[0].occupied).toBe(true);
});
