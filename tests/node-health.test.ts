import { it, expect, vi } from "vitest";
import {
  checkHealth,
  probeFailure,
} from "../apps/desktop/src/main/node-health";

const url = "https://www.google.com/generate_204";
it("保留主目标失败记录，备用成功只表示部分可用", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce("200 0.05")
    .mockRejectedValueOnce({ code: 28 })
    .mockResolvedValue("204 0.12");
  const result = await checkHealth(url, 20000, request);
  expect(result).toMatchObject({ state: "部分可用", latencyMs: 120 });
  expect(result.attempts[1]).toContain("超时");
  expect(request).toHaveBeenCalledTimes(3);
});
it("重试成功，或耗尽总预算", async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce({ code: 6 })
    .mockResolvedValue("204 0.4");
  expect((await checkHealth(url, 20000, request)).state).toBe("波动");
  let time = 0;
  const timeout = vi.fn(async () => {
    time += 20000;
    throw { code: 28 };
  });
  expect((await checkHealth(url, 20000, timeout, () => time)).state).toBe(
    "未完成",
  );
  expect(timeout).toHaveBeenCalledTimes(2);
});
it("区分站点响应异常、离线和自定义目标", async () => {
  expect((await checkHealth(url, 20000, async () => "200 1")).state).toBe(
    "响应异常",
  );
  expect(
    (await checkHealth("https://example.com/", 20000, async () => "200 1"))
      .state,
  ).toBe("正常");
  expect(
    (
      await checkHealth(url, 20000, async () => {
        throw { code: 6 };
      })
    ).state,
  ).toBe("疑似离线");
  expect(probeFailure({ code: 60, stderr: "secret" })).toBe(
    "TLS 握手或证书异常",
  );
});
