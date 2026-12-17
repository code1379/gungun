import { expect, it } from "vitest";
import { summarizeConnections } from "../apps/desktop/src/main/gate-controller";
import {
  compilePolicy,
  defaultPolicy,
  nodeSchema,
  withRegions,
} from "../packages/domain/src";

it("只显示真实连接经过的节点，视频、网页和 AI 分开统计，支持多个出口", () => {
  const data = {
    nodes: ["us02", "hk01", "jp"].map((name) =>
      nodeSchema.parse({
        name,
        id: name,
        address: "127.0.0.1",
        port: 443,
        protocol: "anytls",
        password: "secret",
        tagId: "local",
      }),
    ),
    chains: [],
    tags: [],
  };
  const plan = withRegions(defaultPolicy(), data);
  plan.groups[0].selected = "node:us02";
  const { exitLabels, config } = compilePolicy(
    plan,
    data,
    "mihomo",
    12345,
    "https://example.com",
  );
  expect(JSON.stringify(config)).not.toContain("hk01");
  const connection = (host: string, ...chains: string[]) => ({
    metadata: { host },
    chains,
  });
  const payload = {
    connections: [
      connection("r1.GOOGLEVIDEO.com.", "path-1", "policy-region-HK"),
      connection("r2.googlevideo.com", "path-1", "policy-region-HK"),
      connection("googlevideo.com", "path-0"),
      connection("www.youtube.com", "DIRECT"),
      connection("api.openai.com", "path-0", "policy-region-US"),
      connection("notyoutube.com", "unknown"),
      connection("private.example", "path-0"),
    ],
  };
  expect(summarizeConnections(payload, exitLabels)).toEqual({
    state: "running",
    video: ["香港 · hk01", "美国 · us02"],
    youtube: ["直连"],
    ai: ["美国 · us02"],
  });
  expect(summarizeConnections({ connections: null }, exitLabels).video).toEqual(
    [],
  );
  expect(
    summarizeConnections(
      { connections: [connection("youtube.com", "path-99")] },
      exitLabels,
    ).youtube,
  ).toEqual(["出口未识别"]);
});

it("实时出口使用修改后的内置域名列表", () => {
  const connections = ["api.custom.example", "muse.ai"].map((host, i) => ({
    metadata: { host }, chains: [String(i)],
  }));
  expect(summarizeConnections({ connections }, { "0": "新", "1": "旧" }, {
    ai: { enabled: true, target: "default", domains: ["custom.example"] },
    youtube: { enabled: true, target: "default" },
  }).ai).toEqual(["新"]);
});
