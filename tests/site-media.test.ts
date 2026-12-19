import { it, expect, vi } from "vitest";
import {
  MediaCache,
  rememberMedia,
  downloadSamples,
  type MediaTarget,
} from "../apps/desktop/src/main/site-media";
import { summarizeSites, type SiteResult } from "../packages/domain/src";

it("临时保留同域分片地址和必要请求头，不保存凭据、列表和广告", () => {
  const targets = new Map<string, MediaTarget>();
  const headers = {
    Origin: "https://example.org",
    Cookie: "session",
    Authorization: "secret",
    Referer: "https://example.org/watch",
    "User-Agent": "test",
    "X-Api-Key": "private",
  };
  for (const url of [
    "https://cdn.example.org/v.m3u8",
    "https://imasdk.googleapis.com/v.ts",
    "http://example.org/a.ts",
    "https://cdn.example.org/a.ts?exp=123",
  ])
    rememberMedia(targets, url, "video/mp2t", 200000, headers);
  expect(targets.size).toBe(1);
  const cache = new MediaCache();
  cache.save("id", targets);
  expect(cache.take("other", "cdn.example.org")).toBeUndefined();
  const media = cache.take("id", "cdn.example.org")!;
  expect(media.target.url).toBe("https://cdn.example.org/a.ts?exp=123");
  expect(media.target.headers).toEqual({
    origin: headers.Origin,
    referer: headers.Referer,
    "user-agent": "test",
  });
  expect(cache.take("id", "cdn.example.org")).toBeUndefined();
  cache.clear("id");
  expect(media.signal.aborted).toBe(true);
});

it("十分钟后清理未使用的样本和正在使用的地址", () => {
  vi.useFakeTimers();
  try {
    const cache = new MediaCache();
    const targets = new Map<string, MediaTarget>();
    for (const domain of ["a", "b"])
      rememberMedia(
        targets,
        "https://" + domain + ".example.org/a.mp4",
        "video/mp4",
        100000,
        {},
      );
    cache.save("id", targets);
    const media = cache.take("id", "a.example.org")!;
    vi.advanceTimersByTime(600000);
    expect(media.signal.aborted).toBe(true);
    expect(targets.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("实际媒体才计算速度，验证页面及拒绝访问不冒充下载成功", async () => {
  const signal = new AbortController().signal;
  const probe = (status: number, mime: string) =>
    downloadSamples(
      async () =>
        new Response(new Uint8Array(150000), {
          status,
          headers: { "content-type": mime },
        }),
      signal,
      () => true,
    );
  const valid = await probe(206, "video/mp4");
  expect(valid.speeds).toHaveLength(3);
  expect(valid.speeds.every((s) => s > 0)).toBe(true);
  expect(await probe(403, "text/html")).toEqual({
    speeds: [],
    reason: "HTTP 403",
  });
  expect((await probe(200, "text/html")).speeds).toHaveLength(0);
});

it("媒体速度优先于首页延迟，失败时不回退为延迟推荐", () => {
  const test: SiteResult = {
    host: "cdn.example.org",
    kind: "video",
    currentName: "默认",
    current: [300, 300, 300],
    currentMedia: { speeds: [2, 2, 2] },
    candidates: [
      {
        group: "香港",
        groupId: "hk",
        node: "1",
        samples: [600, 600, 600],
        media: { speeds: [5, 5.1, 5.2] },
      },
      {
        group: "日本",
        groupId: "jp",
        node: "2",
        samples: [50, 50, 50],
        media: { speeds: [0.2, 7, 7] },
      },
    ],
  };
  const r = summarizeSites([test]);
  expect(r.best?.groupId).toBe("hk");
  expect(r.best?.speed).toBe(5.1);
  expect(r.recommend).toBe(true);
  for (const c of test.candidates) c.media = { speeds: [], reason: "HTTP 403" };
  expect(summarizeSites([test]).best).toBeUndefined();
});
