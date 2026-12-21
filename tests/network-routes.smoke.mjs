import { _electron as electron, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "gungun-routes-"));
const app = await electron.launch({
  executablePath: resolve(
    "apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
  ),
  args: ["--user-data-dir=" + join(dir, "electron"), resolve("apps/desktop")],
  env: { ...process.env, GUNGUN_DATA_DIR: dir },
});
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => console.error(e.message));
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setMinimumSize(1024, 680);
    win.setSize(1024, 680);
  });
  const button = (name) => page.getByRole("button", { name });
  await button(/网络与绕过/).click();
  await expect(page.getByText("内部请求", { exact: true })).toBeVisible();
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect(page.locator("html")).toHaveAttribute(
      "data-theme",
      colorScheme,
    );
    await page.screenshot({
      path: "test-results/routes-" + colorScheme + ".png",
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  }
  await button("添加本机与局域网规则").click();
  const input = page.getByLabel("域名、IP 或 CIDR");
  await expect(input).toHaveValue(/192\.168/);
  await input.focus();
  await expect(input).toBeFocused();
  await input.fill("example.com\n10.0.0.0/8");
  await button("保存设置").click();
  await expect(button(/网络与绕过 · 2/)).toBeVisible();
  await button("仅看失败").click();
  await expect(page.getByText("暂无匹配的请求记录")).toBeVisible();
  await page.screenshot({ path: "test-results/routes-rules.png" });
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
