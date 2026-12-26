import { _electron as electron, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../apps/desktop/src/main/store.ts";

const dir = await mkdtemp(join(tmpdir(), "gungun-subscription-"));
const db = new Store(join(dir, "gungun.db"));
const tag = {
  id: "subscription-test",
  kind: "subscription",
  name: "示例订阅",
  url: "https://example.invalid/config",
};
db.saveTag(tag);
const task = db.task("更新外部订阅", null, undefined, tag.name, tag.id);
const message = "订阅 JSON 缺少 sing-box outbounds 列表";
db.putRaw("tasks", {
  ...task,
  state: "failed",
  error: message,
  steps: [
    {
      name: "下载并原子更新订阅",
      state: "failed",
      message,
      at: task.createdAt,
    },
  ],
});
db.close();
const app = await electron.launch({
  executablePath: resolve(
    "apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
  ),
  args: ["--user-data-dir=" + join(dir, "electron"), resolve("apps/desktop")],
  env: { ...process.env, GUNGUN_DATA_DIR: dir },
});
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => console.error(e.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setMinimumSize(1024, 680);
    win.setSize(1024, 680);
  });
  await button("节点中心").click();
  await page.getByRole("tab", { name: /示例订阅/ }).click();
  const layout = page.locator(".nodes-layout:visible");
  const panel = page.getByRole("region", { name: "最近任务" });
  const before = await layout.boundingBox();
  await button("更新失败").click();
  await expect(panel.getByText(message).first()).toBeVisible();
  await expect(panel.getByRole("button", { name: "重新执行" })).toBeVisible();
  await expect(page.locator(".feedback")).toHaveCount(0);
  expect(await layout.boundingBox()).toEqual(before);
  await page.screenshot({ path: "test-results/subscription-light.png" });
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  const imported = await page.evaluate(
    async (tagId) =>
      window.gungun.invoke("importSubscription", {
        tagId,
        text: JSON.stringify({
          outbounds: [
            {
              type: "trojan",
              tag: "测试节点".repeat(25),
              server: "example.invalid",
              server_port: 443,
              password: "fixture",
              tls: { enabled: true },
            },
          ],
        }),
      }),
    tag.id,
  );
  expect(imported.ok).toBe(true);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator(".node-table")).toContainText("测试节点");
  await button("任务记录").focus();
  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();
  await panel.locator("summary").click();
  await page.screenshot({ path: "test-results/subscription-dark.png" });
  for (const el of [panel, page.locator(".page-panel:visible")])
    expect(await el.evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0);
  await button("全部历史").click();
  await expect(
    page.getByRole("heading", { name: "任务历史", exact: true }),
  ).toBeVisible();
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
