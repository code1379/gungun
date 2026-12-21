import { _electron as electron, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dir = await mkdtemp(join(tmpdir(), "gungun-sort-"));
const db = new DatabaseSync(join(dir, "gungun.db"));
db.exec(`
  CREATE TABLE objects(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id));
  CREATE TABLE results(kind TEXT,subject_id TEXT,source_id TEXT,data TEXT,PRIMARY KEY(kind,subject_id,source_id));
`);
for (const [id, latencyMs, speedMBps, error] of [
  ["A", 320, 10, null], ["B", 90, 2, null], ["C", 0, 100, "failed"], ["D", null, null, null],
]) {
  db.prepare("INSERT INTO objects VALUES('nodes',?,?)").run(id, JSON.stringify({
    id, name: "Test " + id, protocol: "anytls", password: "fixture-password", alpn: [], address: "example.com", port: 443, tagId: "manual", access: "direct",
  }));
  if (id !== "D") db.prepare("INSERT INTO results VALUES('node',?,'local',?)").run(id, JSON.stringify({
    kind: "node", subjectId: id, sourceId: "local", latencyMs, speedMBps, error, testedAt: new Date().toISOString(),
  }));
}
for (let i = 0; i < 30; i++) {
  db.prepare("INSERT INTO objects VALUES('nodes',?,?)").run("Z" + i, JSON.stringify({
    id: "Z" + i, name: "Z" + i, protocol: "anytls", password: "fixture-password", alpn: [], address: "example.com", port: 443, tagId: "manual", access: "direct",
  }));
}
db.close();
const app = await electron.launch({
  executablePath: resolve("apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  args: ["--user-data-dir=" + join(dir, "electron"), resolve("apps/desktop")],
  env: { ...process.env, GUNGUN_DATA_DIR: dir },
});
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(5000);
  const button = name => page.getByRole("button", { name, exact: true });
  await button("节点中心").click({ timeout: 8000 });
  for (const width of [1280, 1200]) {
    await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setSize(w, 800), width);
    await expect.poll(async () => page.evaluate(() => window.innerWidth)).toBe(width);
    const boxes = await Promise.all(["测延迟", "测速", "导入", "导出"].map(name => button(name).boundingBox()));
    const centers = boxes.map(b => b.y + b.height / 2);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(2);
  }
  const header = page.locator(".node-table thead");
  const before = await header.boundingBox();
  const scroll = await page.locator(".table-wrap").evaluate(el => {
    el.scrollTop = 500;
    return el.scrollTop;
  });
  expect(scroll).toBe(500);
  await expect.poll(async () => (await header.boundingBox()).y).toBe(before.y);
  for (const [label, order, ids] of [
    ["真连接延迟", "ascending", "BACD"], ["真连接延迟", "descending", "ABCD"],
    ["下载速度", "descending", "ABCD"], ["下载速度", "ascending", "BACD"],
  ]) {
    await button(label).click({ timeout: 5000 });
    await expect(page.getByRole("columnheader", { name: label })).toHaveAttribute("aria-sort", order);
    await expect(page.locator(".node-table tbody tr:nth-child(-n+4) td:nth-child(3) strong")).toHaveText([...ids].map(id => "Test " + id));
  }
  await expect(page.getByRole("tab", { name: /优选 IP/ })).toHaveCount(0);
  await button("Cloudflare").click();
  await button("入口 IP 优选").click();
  await expect(button("一键自动优选")).toBeDisabled();
  await expect(page.getByRole("heading", { name: "节点入口" })).toHaveCount(0);
  await button("节点中心").click();
  for (const id of ["B", "A"]) {
    await button("选用 · Test " + id).click();
    await button("当前 · Test " + id).waitFor();
    await button("代理组").click();
    const group = page.getByRole("region", { name: "默认代理" });
    await expect(group.locator(".policy-member[aria-pressed=true]")).toHaveCount(1);
    await expect(group.locator(".policy-member[aria-pressed=true]")).toContainText("Test " + id);
    const { value: snapshot } = await page.evaluate(() => window.gungun.invoke("snapshot"));
    expect(snapshot.activeProxy).toEqual({ kind: "policy", id: "main" });
    expect(snapshot.policy.groups[0].selected).toBe("node:" + id);
    await button("可用").click();
    await expect(group.locator(".policy-node")).toHaveCount(2);
    await button("延迟从低到高").click();
    await expect(group.locator(".policy-node").first()).toContainText("Test B");
    await button("失败").click();
    await expect(group.locator(".policy-node")).toHaveCount(1);
    await button("按来源分组").click();
    await expect(group.locator("details summary")).toBeVisible();
    await button("全部").click();
    await button("按来源分组").click();
    await button("延迟从低到高").click();
    await button("节点中心").click();
  }
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
