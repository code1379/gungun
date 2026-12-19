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
  type api,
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
const vault = {
  encryptString: (s: string) => Buffer.from(s),
  decryptString: (v: Buffer) => v.toString(),
  isEncryptionAvailable: () => true,
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "gungun-ur-"));
  const store = new Store(join(dir, "db"));
  let n = 0;
  const req = vi.fn<typeof api>(async (_key, method) => {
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
    vault,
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
    .mockResolvedValueOnce({ locations: [location] })
    .mockResolvedValueOnce({ providers: [{ client_id: "one" }] })
    .mockImplementationOnce(async () => {
      await issued;
      return { client_id: "late", proxy_config_result: config };
    });
  const job = ur.start({ id, filter, replace: false });
  try {
    await vi.waitFor(() => expect(req).toHaveBeenCalledTimes(3));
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
