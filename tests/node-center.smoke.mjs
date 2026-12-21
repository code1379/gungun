import { _electron as electron, expect } from "@playwright/test";
import { mkdtemp, rm, copyFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:https";
import { createServer as createSocks } from "node:net";
import { execFileSync } from "node:child_process";
import { Store } from "../apps/desktop/src/main/store.ts";
import { parseProxyURL } from "@gungun/domain";

const dir = await mkdtemp(join(tmpdir(), "gungun-center-"));
const core = process.env.TEST_MIHOMO ? "mihomo" : "sing-box";
if (process.env.TEST_MIHOMO) {
  await mkdir(join(dir, "core"));
  await copyFile(
    process.env.TEST_MIHOMO,
    join(dir, "core", "mihomo-darwin-arm64"),
  );
}
let requests = 0;
const respond = (socket) =>
  socket.once("data", () => {
    requests++;
    socket.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
  });
const protocol = process.env.TEST_SOCKS ? "socks5" : "https";
let server;
if (protocol === "socks5") {
  server = createSocks((socket) =>
    socket.once("data", () => {
      socket.write(Buffer.from([5, 0]));
      socket.once("data", () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
        respond(socket);
      });
    }),
  );
} else {
  const key = join(dir, "test.key"),
    cert = join(dir, "test.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
    ],
    { stdio: "ignore" },
  );
  server = createServer({
    key: await readFile(key),
    cert: await readFile(cert),
  });
  server.on("connect", (_, socket) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    respond(socket);
  });
}
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const id = "ur-" + "a".repeat(64);
const db = new Store(join(dir, "gungun.db"));
db.saveSettings({
  localCore: core,
  latencyUrl: "http://example.test/generate_204",
  timeoutMs: 3000,
});
db.saveLocal("urKeys", [{ id, suffix: "test", cipher: "fixture" }]);
db.saveLocal("urClient:" + id, "test-client");
db.saveTag({ id: "fixture", name: "ur.io", kind: "manual" });
db.saveNode({
  ...parseProxyURL(
    protocol + "://127.0.0.1:" + server.address().port,
    "fixture",
    id,
  ),
  insecure: protocol === "https",
  name: "ur.io · Seattle · " + "Long Name ".repeat(8),
});
db.db.close();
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
  const button = (name) => page.getByRole("button", { name, exact: true });
  const tab = (name) => page.getByRole("tab", { name });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1200, 680),
  );
  expect(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getMinimumSize()[0],
  )).toBe(1200);
  await button("节点中心").click();
  await tab(/ur.io/).click();
  await expect.poll(() => requests, { timeout: 12000 }).toBe(1);
  await expect(page.locator(".node-table")).toContainText("正常");
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect(page.locator("html")).toHaveAttribute(
      "data-theme",
      colorScheme,
    );
    await page.screenshot({
      path: "test-results/center-" + colorScheme + ".png",
    });
    expect(
      await page
        .locator(".table-wrap")
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);
    await button("自动筛选与 Key 管理").click();
    const management = page.locator(".nodes-main");
    await expect(management.getByText(/Seattle/).first()).toBeVisible();
    await expect(management.getByText(/本机 · 正常/)).toBeVisible();
    await expect(button("选用")).toBeVisible();
    await expect(button("选用")).toBeInViewport({ ratio: 1 });
    expect(await management.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.screenshot({ path: "test-results/key-" + colorScheme + ".png" });
    await button("详情").click();
    await expect(page.getByRole("dialog")).toContainText("Seattle");
    await page.keyboard.press("Escape");
    await expect(button("自动筛选与 Key 管理")).toHaveAttribute("aria-pressed", "true");
    expect(
      await page
        .locator(".page-panel:visible")
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBe(0);
    await button("节点列表").click();
  }
  await tab(/所有节点/).click();
  await tab(/ur.io/).click();
  await page.evaluate(() =>
    window.gungun.invoke("urHealth", "ur-" + "a".repeat(64)),
  );
  expect(requests).toBe(1);
  await button("测延迟").click();
  await expect.poll(() => requests).toBe(2);
  await page.locator(".node-table tbody tr").first().click({ button: "right" });
  await button("收藏节点").click();
  await tab(/收藏/).click();
  await expect(page.locator(".node-table")).toContainText("Seattle");
  await page.getByRole("checkbox", { name: /选择 ur.io/ }).check();
  await button("加入代理组").click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "默认代理" })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const snapshot = await page.evaluate(() => window.gungun.invoke("snapshot"));
  expect(snapshot.value.policy.groups[0].members).toContain("node:" + id);
  expect(snapshot.value.activeProxy).toBeNull();
  // Keep the long country menu test independent of the live ur.io service.
  await app.evaluate(({ BrowserWindow, ipcMain }, snapshot) => {
    const win = BrowserWindow.getAllWindows()[0];
    snapshot.urKeys[0].needsInput = false;
    snapshot.urKeys[0].filter.country = "PT";
    snapshot.urKeys.push({ ...snapshot.urKeys[0], id: "second", suffix: "two2", occupied: false });
    const pools = Array.from({ length: 71 }, (_, i) => ({
      code: i === 0 ? "US" : i === 20 ? "PT" : "C" + i,
      name: i === 0 ? "美国" : i === 20 ? "葡萄牙" : "地区 " + i,
      count: 1000 - i,
    }));
    ipcMain.removeHandler("invoke");
    ipcMain.handle("invoke", (_, op) => ({
      ok: true,
      value: {
        snapshot, urPools: pools, urDiscover: { count: 0 },
        urQuota: { total: 30 * 1024 ** 3, remaining: 30 * 1024 ** 3, used: 0, pending: 0 },
      }[op],
    }));
    win.webContents.send("changed");
  }, snapshot.value);
  await tab(/ur.io/).click();
  await button("自动筛选与 Key 管理").click();
  const country = page.getByRole("combobox", { name: "所有在线国家和地区" });
  await expect(country).toContainText("葡萄牙");
  await country.scrollIntoViewIfNeeded();
  await country.click();
  const usa = page.getByRole("option", { name: /^美国/ });
  await usa.scrollIntoViewIfNeeded();
  await expect(usa).toBeInViewport({ ratio: 1 });
  const bar = await page.locator(".topbar").boundingBox();
  expect((await usa.boundingBox()).y).toBeGreaterThanOrEqual(bar.y + bar.height);
  await usa.click();
  await expect(country).toContainText("美国");
  await expect(button("重新筛选 · 美国")).toBeEnabled();
  await page.getByRole("button", { name: /^地区 1 / }).click();
  await page.getByRole("button", { name: /^美国/ }).click();
  await expect(country).toContainText("美国");
  const keys = page.getByRole("button", { name: /^Key [12] / });
  const quotas = page.getByRole("meter", { name: "今日已用及待结算流量" });
  await quotas.nth(1).click();
  await expect(keys.nth(1)).toHaveAttribute("aria-pressed", "true");
  await button("释放").click();
  await expect(page.getByRole("dialog")).toContainText("••••test");
  await button("取消").click();
  await expect(keys.nth(1)).toHaveAttribute("aria-pressed", "true");
  await page.getByText(/^今日额度/).first().click();
  await expect(keys.first()).toHaveAttribute("aria-pressed", "true");
  await button("删除 Key").click();
  await expect(page.getByRole("dialog")).toContainText("••••two2");
  await button("取消").click();
  await expect(keys.first()).toHaveAttribute("aria-pressed", "true");
  await keys.nth(1).press("Space");
  await expect(keys.nth(1)).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: "test-results/key-selection.png" });
  console.log(
    "Node center passed",
    core,
    protocol,
    "auto cache, manual test, favorites and membership.",
  );
} finally {
  await app.close();
  server.close();
  await rm(dir, { recursive: true, force: true });
}
