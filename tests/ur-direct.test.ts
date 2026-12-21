import { beforeEach, expect, it, vi } from "vitest";
import { createUrProbe, issuedNode } from "../apps/desktop/src/main/urnetwork";
import type { Benchmark } from "../apps/desktop/src/main/benchmark";

const configs = vi.hoisted(() => [] as string[]);
vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(),
  setTimeout: async () => {},
}));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execFile: (_file: string, args: string[], _options: unknown, done: (err: null, data: string) => void) => ({
    stdin: {
      on() { return this; },
      end(config: string) {
        configs.push(config);
        const url = args.at(-1)!;
        if (url.includes("ip-api.com")) {
          done(null, JSON.stringify({
            status: "success", query: "192.0.2.1", city: "Boston", countryCode: "US",
            isp: "Comcast", org: "Comcast", as: "", hosting: false, proxy: false,
          }));
        } else done(null, url.includes("generate_204") ? "204 0 0" : "200 1048576 2000000");
      },
    },
  }),
}));

const node = issuedNode({ https_proxy_url: "https://example.org:7143" }, "test");
const filter = { country: "US", mode: "home" as const, strict: false, minimum: 0 };
const signal = new AbortController().signal;
const bench: Pick<Benchmark, "withDirectNode"> = {
  withDirectNode: async (_node, _signal, run) => run(12345),
};
beforeEach(() => { configs.length = 0; });

it("TUN 下两次出口检查和三个站点都只经过临时核心", async () => {
  const result = await createUrProbe(bench, () => true)(node, filter, signal);
  expect(result.mbps).toBe("16.00");
  expect(configs).toEqual(Array(5).fill('proxy = "socks5h://127.0.0.1:12345"\n'));
});
it("无法绑定出口时不回退到当前代理", async () => {
  const probe = createUrProbe({ withDirectNode: async () => { throw new Error("utun"); } }, () => true);
  await expect(probe(node, filter, signal)).rejects.toThrow("直连检测");
  expect(configs).toHaveLength(0);
});
it("未开启 TUN 时直接连接候选代理，检测过程中开启 TUN 就停止采样", async () => {
  const probe = createUrProbe(bench, () => configs.length > 0);
  await expect(probe(node, filter, signal)).rejects.toThrow("TUN 状态变化");
  expect(configs).toHaveLength(1);
  expect(configs[0]).toContain("example.org:7143");
});
