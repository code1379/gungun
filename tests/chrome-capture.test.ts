import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { parseChromeCapture } from "../apps/desktop/src/renderer/src/components/chrome-capture";

it("扩展只在当前标签页取资源快照，复制后可直接导入并过滤广告", async () => {
  const code = readFileSync("resources/chrome-capture/popup.js", "utf8");
  let clipboard = "";
  const button = { disabled: true, onclick: async () => {} };
  const context = {
    URL,
    location: { hostname: "watch.example.org", protocol: "https:" },
    performance: {
      getEntriesByType: () => [
        {
          name: "https://cdn.example.org/secret.m4s?sig=secret",
          initiatorType: "fetch",
        },
        { name: "https://cdn.example.org/2.m4s", initiatorType: "video" },
        {
          name: "https://api.example.net/session?secret",
          initiatorType: "fetch",
        },
        { name: "https://a.doubleclick.net/tag", initiatorType: "script" },
        { name: "http://127.0.0.1/secret", initiatorType: "fetch" },
      ],
    },
    document: { querySelector: (s: string) => (s === "button" ? button : {}) },
    navigator: {
      clipboard: {
        writeText: (text: string) => {
          clipboard = text;
        },
      },
    },
    chrome: {
      tabs: {
        query: (options: unknown) => {
          expect(options).toEqual({ active: true, currentWindow: true });
          return [{ id: 42 }];
        },
      },
      scripting: {
        executeScript: ({
          target,
          func,
        }: {
          target: unknown;
          func: () => unknown;
        }) => {
          expect(target).toEqual({ tabId: 42 });
          return [{ result: func() }];
        },
      },
    },
  };
  await runInNewContext(code, context);
  expect(button.disabled).toBe(false);
  expect(clipboard).toBe("");
  await button.onclick();
  expect(clipboard).not.toMatch(/secret|127\.0\.0\.1/);
  const rows = parseChromeCapture(clipboard);
  expect(rows).toMatchObject([
    { host: "watch.example.org", selected: true },
    { host: "cdn.example.org", requests: 2, kinds: ["媒体资源"] },
    { host: "api.example.net", kinds: ["接口"] },
    { host: "a.doubleclick.net", filtered: true, selected: false },
  ]);
});

it("普通网址保持原粘贴行为，拒绝伪造的快照字段和非域名内容", () => {
  expect(parseChromeCapture("https://example.org")).toBeUndefined();
  const row = { host: "example.org", kinds: ["主站"], requests: 1 };
  for (const data of [
    [{ ...row, selected: true }],
    [{ ...row, host: "localhost" }],
    [{ ...row, host: "example.org/path" }],
    [row, row],
    [],
  ])
    expect(() =>
      parseChromeCapture("gungun-tab-v1:" + JSON.stringify(data)),
    ).toThrow();
});
