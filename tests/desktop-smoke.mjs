import { _electron as electron, expect } from "@playwright/test";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash, generateKeyPairSync } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { desktopSSHFixture } from "./desktop-ssh-fixture.mjs";
const dir = await mkdtemp(join(tmpdir(), "gungun-smoke-"));
const scanAddressV4 = "104.16.0.1";
const scanAddressV6 = "2606:4700::1";
const probeProfile = (host) => createHash("sha256").update(JSON.stringify({
  sni: host, host, port: 443, path: "/ws", tls: true, insecure: false,
})).digest("hex");
const firstProfile = probeProfile("edge.example.com");
const secondProfile = probeProfile("second.example.com");
const db = new DatabaseSync(join(dir, "gungun.db"));
db.exec("CREATE TABLE local_state(key TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)))");
db.prepare("INSERT INTO local_state VALUES(?, ?)").run("cloudflareIPStatus", JSON.stringify({
  settings: { autoScanEnabled: false },
  latest: {
    kind: "cloudflare-ip-scan", id: "smoke-scan", scannedAt: new Date().toISOString(),
    scannedCount: 2, candidateCount: 2, durationMs: 1000,
    nodeVerification: {
      checkedIPs: 2, eligibleIPs: 2,
      profiles: { "smoke-edge": firstProfile, "smoke-edge-2": secondProfile },
      passedByIP: { [scanAddressV4]: [firstProfile, secondProfile], [scanAddressV6]: [firstProfile] },
    },
    candidates: [scanAddressV4, scanAddressV6].map((address) => ({
      address, sent: 4, received: 4, lossRate: 0, latencyMs: 25,
      speedMBps: address === scanAddressV6 ? 8 : 5, colo: address === scanAddressV6 ? "SEA" : "LAX",
    })),
  },
}));
db.prepare("INSERT INTO local_state VALUES(?, ?)").run("gateCatalog", JSON.stringify({
  updatedAt: new Date().toISOString(),
  candidates: [{ country:"JP", stats:{host:"vpn12345"}, proxy:{ name:"JP-01-vpn12345-1234",server:"127.0.0.1",port:9876 } }],
}));
db.close();
const ssh = await desktopSSHFixture(dir);
const args = process.env.PACKAGED_APP ? [] : [resolve("apps/desktop")];
args.unshift(`--user-data-dir=${join(dir, "electron")}`);
if (process.platform === "linux")
  args.unshift("--no-sandbox", "--ozone-platform=headless", "--disable-gpu");
const launchOptions = {
  ...(process.env.PACKAGED_APP
    ? { executablePath: process.env.PACKAGED_APP }
    : {
        executablePath: resolve(
          "apps/desktop/node_modules/electron/dist",
          process.platform === "darwin"
            ? "Electron.app/Contents/MacOS/Electron"
            : "electron",
        ),
      }),
  args,
  env: { ...process.env, GUNGUN_DATA_DIR: dir },
  timeout: 30000,
};
let app = await electron.launch(launchOptions);
const errors = [];
try {
  const page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  const choose = async (label, option) => {
    const trigger = page.getByRole("combobox", { name: label, exact: true });
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page
      .getByRole("option", { name: option, exact: typeof option === "string" })
      .click();
  };
  await page.emulateMedia({ reducedMotion: "reduce" });
  const generatedKey = await page.evaluate(
    (path) => window.gungun.invoke("generateKey", { path }),
    join(dir, "gungun-test-key"),
  );
  if (!generatedKey.ok) throw new Error(generatedKey.error);
  await expect(
    page.getByRole("heading", { name: "代理组", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "节点中心", exact: true }).click();
  await page.getByRole("tab", { name: /ur.io/ }).click();
  await expect(page.getByRole("button",{name:"自动筛选与 Key 管理"})).toBeVisible();
  await page.getByRole("tab", { name: /WARP/ }).click();
  await page.getByRole("button", { name: "生成节点与账户管理" }).click();
  await page.getByRole("button", { name: "添加账户", exact: true }).click();
  const warpDialog = page.getByRole("dialog");
  await expect(warpDialog.getByRole("button", {name: "一键注册"})).toBeDisabled();
  await warpDialog.getByRole("button", {name: "Zero Trust"}).click();
  await expect(warpDialog.locator('input[type="password"]')).toBeVisible();
  await warpDialog.getByRole("button", {name: "导入配置"}).click();
  await expect(warpDialog.getByRole("button", {name: "验证并导入"})).toBeDisabled();
  const warpPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  // Match the converter's 51-byte SEC1 form without the optional point.
  const compactKey = warpPair.privateKey.export({type:"sec1",format:"der"}).subarray(0,51);
  compactKey[1] = 49;
  const warpSample = JSON.stringify({
    type: "zt", ipv4: "100.96.0.1",
    private_key: compactKey.toString("base64"),
    endpoint_pub_key: warpPair.publicKey.export({type:"spki",format:"der"}).toString("base64"),
  });
  await warpDialog.locator("textarea").fill(warpSample);
  await warpDialog.getByRole("button", {name: "验证并导入"}).click();
  await expect(warpDialog).toBeHidden();
  await expect(page.getByText("已保存 · 未连接", {exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"H3 · QUIC / UDP"})).toHaveAttribute("aria-pressed","true");
  await expect(page.getByText("前置节点",{exact:true})).toHaveCount(0);
  await expect(page.getByText(/162\.159\.197\.1/)).toBeVisible();
  await page.getByRole("button",{name:"H2 · HTTP/2 / TCP"}).click();
  await expect(page.getByText("162.159.197.2",{exact:true})).toBeVisible();
  const officialIPv4 = page.getByRole("checkbox", {name:"官方 IPv4",exact:true});
  await expect(officialIPv4).toBeChecked();
  await expect(officialIPv4).toBeDisabled();
  await page.getByRole("checkbox",{name:/官方 IPv6/}).check();
  await page.getByRole("checkbox",{name:/第三方 IPv6/}).check();
  await page.getByRole("button",{name:"生成节点配置",exact:true}).click();
  await expect(page.getByRole("button",{name:"保存 Mihomo YAML"})).toBeVisible();
  await expect(page.getByText("已生成 56 个节点",{exact:true})).toBeVisible();
  await expect(officialIPv4).toBeChecked();
  await expect(page.getByText("已保存 · 未连接", {exact:true})).toBeVisible();
  await page.getByRole("button",{name:"查看 WARP 节点"}).click();
  await expect(page.getByRole("tab",{name:/WARP.*56/})).toHaveAttribute("aria-selected","true");
  await expect(page.getByText("MASQUE",{exact:true}).first()).toBeVisible();
  await page.getByRole("tab",{name:/所有节点/}).click();
  await page.evaluate(()=>window.gungun.invoke("delete",{kind:"tags",id:"warp"}));
  console.log("WARP smoke passed: offline Zero Trust import and generation without a tunnel.");

  await page.getByRole("button", { name: "VPS 管理", exact: true }).click();
  await page.getByRole("button", { name: "添加 VPS", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByLabel("名称", { exact: true }).fill("Smoke NAT");
  await choose("主机类型", /^NAT/);
  await page.getByLabel("服务器地址", { exact: true }).fill("127.0.0.1");
  await page.getByLabel("SSH 端口", { exact: true }).fill(String(ssh.port));
  await page.getByLabel("SSH 登录密码", { exact: true }).fill(ssh.password);
  await page.getByRole("checkbox", { name: "与服务器地址相同" }).uncheck();
  await page.getByPlaceholder("例如 NAT 映射公网 IP").fill("203.0.113.7");
  await page.getByRole("button", { name: "测试连接", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "信任指纹并继续测试", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(ssh.fingerprint, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "信任指纹并继续测试", exact: true }).click();
  await expect(page.getByText("SSH 连接成功", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "保存 VPS", exact: true }).click();
  await expect(page.getByRole("button", { name: /Smoke NAT/ })).toBeVisible();
  const source = await page.evaluate(() => window.gungun.invoke("snapshot"));
  if (!source.ok) throw new Error(source.error);
  const vps = source.value.vps[0];
  await page.getByRole("button", { name: /Smoke NAT/ }).click();
  await page.getByRole("button", { name: "安装 SSH 主密钥", exact: true }).click();
  await expect(page.getByText("SSH 密钥认证已启用", { exact: true })).toBeVisible();
  const installedPublicKey = generatedKey.value.publicKey
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .join(" ");
  if (!ssh.authorizedKeys.split(/\r?\n/).includes(installedPublicKey))
    throw new Error("The generated SSH public key was not written to remote authorized_keys");
  await expect.poll(() => ssh.publicKeyLogins).toBeGreaterThan(0);
  const afterKeyInstall = await page.evaluate(() => window.gungun.invoke("snapshot"));
  if (!afterKeyInstall.ok || afterKeyInstall.value.vps[0].auth !== "key" || afterKeyInstall.value.vps[0].password)
    throw new Error("Password-to-key onboarding did not complete");
  const remoteServices = page.getByRole("region", { name: "远程服务状态" });
  const singBoxStatus = remoteServices.getByRole("listitem").filter({ hasText: "sing-box" });
  await expect(singBoxStatus.getByText("已崩溃", { exact: true })).toBeVisible();
  await singBoxStatus.getByRole("button", { name: "重启 sing-box" }).click();
  await expect(singBoxStatus.getByText("运行中", { exact: true })).toBeVisible();
  await expect(remoteServices.getByRole("listitem").filter({ hasText: "Caddy" })).toContainText("未运行");
  await page.getByRole("button",{name:"部署此主机"}).click();
  await expect(page.locator(".deploy-host[aria-pressed=true]")).toContainText("Smoke NAT");
  await page.getByRole("button",{name:"查看已同步节点"}).click();
  await expect(page.getByRole("tab",{name:/Smoke NAT/})).toHaveAttribute("aria-selected","true");
  await page.getByRole("tab",{name:/所有节点/}).click();
  await page.getByRole("button",{name:"VPS 管理",exact:true}).click();
  const opened = app.waitForEvent("window");
  const open = await page.evaluate(
    (id) => window.gungun.invoke("openWindow", { type: "terminal", id }),
    vps.id,
  );
  if (!open.ok) throw new Error(open.error);
  const terminal = await opened;
  // xterm 6 applies its live theme to the scrollable element. The legacy
  // .xterm-viewport retains a black background independently of that theme.
  const terminalSurface = terminal.locator(".xterm-scrollable-element");
  await expect(terminalSurface).toBeVisible();
  await expect
    .poll(async () => {
      const theme = await terminal.locator("html").getAttribute("data-theme");
      const background = await terminalSurface.evaluate(
        (element) => getComputedStyle(element).backgroundColor,
      );
      return (
        background ===
        (theme === "dark" ? "rgb(23, 25, 28)" : "rgb(255, 255, 255)")
      );
    })
    .toBe(true);
  const terminalWindow = await app.browserWindow(terminal);
  for (const [width,height] of [[700,640],[1000,820]]) {
    await terminalWindow.evaluate((w,size)=>w.setSize(...size),[width,height]);
    await expect.poll(()=>terminal.evaluate(()=>{
      const frame=document.querySelector(".terminal-frame").getBoundingClientRect();
      const screen=document.querySelector(".xterm-screen").getBoundingClientRect();
      return screen.bottom<=frame.bottom-16 && screen.right<=frame.right-16 &&
        screen.left>=frame.left+16 && screen.top>=frame.top+16 && frame.bottom<=innerHeight-16;
    })).toBe(true);
  }
  await expect.poll(() => ssh.shells).toBe(1);
  await terminal.evaluate(() => {
    window.smokeTerminalOutput = "";
    window.gungun.terminalData((text) => {
      window.smokeTerminalOutput += text;
    });
  });
  await page.getByRole("button", { name: "节点中心", exact: true }).click();
  await expect(page.getByRole("tab", { name: /链式代理/ })).toBeVisible();
  await page.getByRole("button", { name: "新建分组" }).click();
  await page.getByLabel("名称", { exact: true }).fill("Smoke Manual");
  await page.getByRole("button", { name: "保存分组" }).click();
  await expect(page.getByRole("tab", { name: /Smoke Manual/ })).toBeVisible();
  await page.getByRole("button", { name: "导入", exact: true }).click();
  await page
    .getByLabel("节点内容")
    .fill(
      "anytls://fixture-password@127.0.0.1:12345?sni=localhost#Smoke%20A\nanytls://other-password@127.0.0.1:12346?sni=localhost#Smoke%20B",
    );
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "导入", exact: true })
    .click();
  await expect(
    page.getByRole("cell", { name: "Smoke A", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const layoutWidths = () => page.locator(".nodes-groups-panel, .node-table th")
    .evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().width)));
  const originalWidths = await layoutWidths();
  for (const name of ["分组宽度", "节点名称宽度"]) {
    const handle = page.getByRole("separator", { name, exact: true });
    await handle.scrollIntoViewIfNeeded();
    await handle.hover();
    const box = await handle.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 32, y, { steps: 5 });
    await page.mouse.up();
  }
  const resizedWidths = await layoutWidths();
  expect(resizedWidths[0]).toBe(originalWidths[0] + 32);
  expect(resizedWidths[3]).toBe(originalWidths[3] + 32);
  await page.getByRole("tab", { name: /所有节点/ }).click();
  await expect.poll(layoutWidths).toEqual(resizedWidths);
  await page.getByRole("tab", { name: /Smoke Manual/ }).click();
  await expect.poll(layoutWidths).toEqual(resizedWidths);
  for (const name of ["分组宽度", "节点名称宽度"])
    await page.getByRole("separator", { name, exact: true }).dblclick();
  await expect.poll(layoutWidths).toEqual(originalWidths);
  await page.getByRole("checkbox", { name: "Mac 本机", exact: true }).uncheck();
  await page.getByRole("checkbox", { name: "Smoke NAT", exact: true }).check();
  const smokeA = page.getByRole("row", { name: /Smoke A/ });
  const smokeB = page.getByRole("row", { name: /Smoke B/ });
  const searchNodes = page.getByLabel("搜索节点");
  await searchNodes.fill("127.0.0.1:12345");
  await expect(smokeB).toHaveCount(0);
  await page.getByRole("checkbox", { name: "全选搜索结果" }).check();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const filteredExport = page.getByRole("dialog");
  await expect(filteredExport).toContainText("Smoke A");
  await expect(filteredExport).not.toContainText("Smoke B");
  await page.keyboard.press("Escape");
  await searchNodes.fill("no-results");
  await expect(page.getByRole("button", { name: "测延迟", exact:true })).toBeDisabled();
  await page.getByRole("button", { name: "清除搜索" }).click();
  await smokeB.getByRole("checkbox").check();
  await smokeA.getByRole("checkbox").check();
  await page.getByRole("button", { name: "用所选节点组链" }).click();
  await expect(page.getByRole("combobox", { name: "第一跳" })).toContainText("Smoke B");
  await expect(page.getByRole("combobox", { name: "最终出口" })).toContainText("Smoke A");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "取消选择" }).click();
  const releaseSingleTest = ssh.holdNextBenchmark();
  try {
    await smokeA.click({ button: "right" });
    await page.getByRole("button", { name: "测试真连接延迟", exact: true }).click();
    await expect(smokeA.getByText("测试中…", { exact: true })).toHaveCount(1);
    await expect(smokeB.getByText("测试中…", { exact: true })).toHaveCount(0);
    await expect(page.getByText("测速任务已加入队列", { exact: true })).toHaveCount(0);
  } finally {
    releaseSingleTest();
  }
  await expect(smokeA.getByText("42 ms", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "取消测试" })).toHaveCount(0);
  const releaseBatchTest = ssh.holdNextBenchmark();
  try {
    await page.getByRole("button", { name: "测速", exact:true }).click();
    await expect(page.getByRole("status").filter({ hasText: "已完成 1 / 2" })).toBeVisible();
    await expect(page.getByRole("table").getByText("测试中…", { exact: true })).toHaveCount(2);
    await expect(page.getByRole("table").getByText("3.25 MB/s", { exact: true })).toHaveCount(1);
  } finally {
    releaseBatchTest();
  }
  await expect(page.getByRole("table").getByText("3.25 MB/s", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "取消测试" })).toHaveCount(0);
  await page.getByRole("tab", { name: /链式代理/ }).click();
  await page.getByRole("button", { name: "创建链路" }).click();
  await page.getByLabel("链路名称").fill("Smoke HK → US");
  await choose("第一跳", "Smoke A · AnyTLS");
  await choose("最终出口", "Smoke B · AnyTLS");
  await page.getByRole("button", { name: "保存链路" }).click();
  await expect(
    page.getByRole("cell", { name: "Smoke HK → US 2 跳", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "首选网络服务" })).toHaveCount(0);
  const proxyDiagnostics = page.getByRole("region", { name: "代理诊断" });
  await expect(proxyDiagnostics).toHaveCount(1);
  await expect(proxyDiagnostics.getByRole("heading", { name: "代理诊断" })).toBeVisible();
  await page.getByRole("button",{name:"代理组",exact:true}).click();
  const selectedMember = page.locator(".policy-member").filter({hasText:"Smoke A"});
  await selectedMember.click();
  const probeB = page.getByRole("button", { name: "测试延迟 · Smoke B", exact: true });
  await expect(probeB).toBeEnabled();
  if (process.platform === "darwin" && !process.env.PACKAGED_APP) {
    await probeB.evaluate(button => {
      const observer = new MutationObserver(() => {
        if (button.getAttribute("aria-busy") === "true" && button.disabled) {
          button.dataset.observedBusy = "true";
          observer.disconnect();
        }
      });
      observer.observe(button, { attributes: true });
    });
    await probeB.click();
    await expect(probeB).toHaveAttribute("data-observed-busy", "true");
    await expect(selectedMember).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button",{name:"测试延迟 · Smoke A",exact:true})).toBeEnabled();
    await expect(probeB).toBeEnabled({timeout:30000});
    await expect(probeB).toHaveText(/失败|ms/);
    await expect(selectedMember).toHaveAttribute("aria-pressed","true");
  }
  await page.getByRole("button",{name:"新建代理组"}).click();
  await page.getByLabel("代理组名称").fill("分流测试");
  await page.getByPlaceholder("例如 香港,HK").fill("Smoke B");
  await page.getByRole("button",{name:"创建",exact:true}).click();
  await page.getByRole("button",{name:/分流规则 ·/}).click();
  await page.getByRole("button",{name:"添加规则"}).click();
  await page.getByLabel("域名",{exact:true}).fill("example.com");
  await choose("使用出口","分流测试");
  await page.getByRole("button",{name:"保存规则"}).click();
  await expect(page.getByLabel("启用 中国大陆")).toBeChecked();
  await page.getByLabel("模拟域名").fill("2400:3200::1");
  await expect(page.getByText("命中 · 直连", { exact: true })).toBeVisible();
  await page.getByLabel("模拟域名").fill("www.example.com");
  await expect(page.getByText("命中 · 分流测试")).toBeVisible();
  await expect(page.getByRole("button",{name:"启用方案"})).toHaveCount(0);
  await expect(page.getByText("规则 · 默认 Smoke A",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"代理选择"}).click();
  await expect(page.getByRole("button",{name:"应用更改"})).toHaveCount(0);
  await page.getByRole("button",{name:"编辑 · 分流测试"}).click();
  await page.getByLabel("代理组名称").fill("改名测试");
  await expect(page.getByRole("dialog").getByText("修改自动保存",{exact:true})).toBeVisible();
  await page.getByLabel("代理组名称").fill("分流测试");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button",{name:"编辑 · 分流测试"})).toBeVisible();
  const snap=await page.evaluate(()=>window.gungun.invoke("snapshot"));
  const {id:frontId,name:_name,tagId:_tag,source:_source,...identity}=snap.value.nodes.find(n=>n.name==="Smoke A");
  const fixtureDb=new DatabaseSync(join(dir,"gungun.db"));
  fixtureDb.prepare("INSERT OR REPLACE INTO local_state VALUES(?,?)").run("gateFronts",JSON.stringify([frontId]));
  fixtureDb.prepare("INSERT OR REPLACE INTO local_state VALUES(?,?)").run("gatePool:"+frontId,JSON.stringify({
    revision:createHash("sha256").update(stringifyYaml(identity)).digest("hex"),
    results:{"JP:residential":{testedAt:new Date().toISOString(),scores:[{address:"127.0.0.1:9876",latencyMs:120,speedMBps:null}]}}
  }));
  fixtureDb.close();
  const engineChange=await page.evaluate(async()=>{
    const {value}=await window.gungun.invoke("snapshot");
    return window.gungun.invoke("saveSettings",{...value.settings,localCore:"mihomo"});
  });
  expect(engineChange.ok).toBe(true);
  await page.getByRole("button",{name:"VPN Gate 链式组"}).click();
  await choose("前置节点",/^Smoke A/);
  await choose("节点类型",/疑似住宅节点/);
  await choose("出口国家",/日本/);
  await page.getByRole("button",{name:"创建",exact:true}).click();
  await expect(page.getByRole("region",{name:"VPN Gate · JP"})).toBeVisible();
  const gateRegion=page.getByRole("region",{name:"VPN Gate · JP"});
  await expect(gateRegion.getByRole("button",{name:"设为默认出口"})).toHaveCount(0);
  const endpoint=gateRegion.getByRole("button",{name:"127.0.0.1:9876",exact:true});
  await endpoint.click();
  await expect(endpoint).toHaveAttribute("aria-pressed","true");
  await expect(gateRegion.getByText("手动固定")).toBeVisible();
  const autoChoice=gateRegion.getByRole("button",{name:"自动选择",exact:true});
  const failoverChoice=gateRegion.getByRole("button",{name:"故障转移",exact:true});
  await expect(autoChoice).toContainText("候选 · VPN Gate JP 01");
  await expect(failoverChoice).toContainText("候选 · VPN Gate JP 01");
  const autoProbe=gateRegion.getByRole("button",{name:"测试延迟 · VPN Gate · JP · 自动选择",exact:true});
  await expect(autoProbe).toHaveText("120 ms");
  await autoProbe.click();
  await expect(autoProbe).toHaveText(/失败|超时/,{timeout:20000});
  await expect(endpoint).toHaveAttribute("aria-pressed","true");
  await expect(gateRegion.getByRole("button",{name:"测试延迟 · VPN Gate · JP · 故障转移"})).toHaveText("120 ms");
  await failoverChoice.click();
  await expect(failoverChoice).toHaveAttribute("aria-pressed","true");
  await expect(page.locator("footer.proxy-bar")).toContainText("VPN Gate · JP → 故障转移");
  await autoChoice.click();
  await expect(autoChoice).toHaveAttribute("aria-pressed","true");
  await expect(failoverChoice).toHaveAttribute("aria-pressed","false");
  await expect(page.locator("footer.proxy-bar")).toContainText("VPN Gate · JP → 自动选择");
  await expect(page.locator("footer.proxy-bar")).toContainText("本机代理未启动");
  await expect(endpoint).toHaveAttribute("aria-pressed","false");
  await endpoint.click();
  await expect(endpoint).toHaveAttribute("aria-pressed","true");
  await expect(page.locator("footer.proxy-bar")).toContainText("VPN Gate · JP → 127.0.0.1:9876");
  const afterSave = await page.evaluate(()=>window.gungun.invoke("snapshot"));
  expect(afterSave.value.policy.groups.find(g=>g.name==="VPN Gate · JP").gate).toMatchObject({country:"JP",metric:"latency",pinned:"127.0.0.1:9876"});
  expect(afterSave.value.policyDraft).toBeUndefined();
  expect(afterSave.value.activeProxy.kind).toBe("policy");
  const failedSave = await page.evaluate(async () => {
    const {value:{policy}}=await window.gungun.invoke("snapshot");
    policy.groups[0].selected="node:missing";
    const failure=await window.gungun.invoke("savePolicy",policy);
    const {value}=await window.gungun.invoke("snapshot");
    return [failure.ok,value.policyDraft?.groups[0].selected,value.policy.groups[0].selected];
  });
  expect(failedSave).toEqual([false,undefined,afterSave.value.policy.groups[0].selected]);
  await page.getByRole("button",{name:"全局",exact:true}).click();
  await endpoint.click();
  await expect(page.locator("footer.proxy-bar")).toContainText("全局 · VPN Gate · JP");
  await selectedMember.click();
  await expect(page.locator("footer.proxy-bar")).toContainText("全局 · Smoke A");
  await page.getByRole("button",{name:"直连",exact:true}).click();
  await expect(page.locator("footer.proxy-bar")).toContainText("直连模式");
  await selectedMember.click();
  await expect(page.getByText("规则 · 默认 Smoke A",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"设置",exact:true}).click();
  const proxyBar = page.locator('footer[aria-label="本机代理控制栏"]');
  await expect(proxyBar.getByRole("button", { name: /^(启动|停止)本机代理$/ })).toHaveCount(0);
  const systemProxySwitch = proxyBar.getByRole("switch", { name: "系统代理" });
  await expect(systemProxySwitch).toHaveAttribute("aria-checked", "false");
  await expect(proxyBar.getByRole("button", { name: "核心运行日志" })).toHaveCount(0);
  if (!process.env.PACKAGED_APP) {
    await page.getByRole("button", { name: "节点中心", exact: true }).click();
    await page.getByRole("tab", { name: /链式代理/ }).click();
    await page.getByRole("row", { name: /Smoke HK → US/ }).click({ button: "right" });
    await page.getByRole("button", { name: "设为活动链路" }).click();
    await expect(proxyBar.getByText("Smoke HK → US", { exact: true })).toBeVisible();

    // Never toggle the real host network during a desktop smoke run.
    await expect(systemProxySwitch).toBeEnabled();
    await expect(systemProxySwitch).toHaveAttribute("aria-checked", "false");
    await expect(page.getByText("不能注册特权辅助程序", { exact: false })).toHaveCount(0);
    await page.getByRole("button", { name: "设置", exact: true }).click();
  }
  if (!process.env.PACKAGED_APP) {
    if (process.platform === "darwin") {
      await expect(page.getByText("开发版复用签名版 Gungun.app 的后台助手", { exact: false })).toBeVisible();
      await expect(proxyDiagnostics.getByRole("button", { name: "重新检测" })).toBeVisible();
    }
    await proxyDiagnostics.getByText("高级选项 · 手动配置 HTTP / SOCKS5").click();
    await expect(proxyDiagnostics.getByRole("button", { name: "启动本机监听", exact: true })).toBeEnabled();
  }
  await proxyDiagnostics.getByRole("button", { name: "核心运行日志", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "本机核心日志" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "本机核心日志" })).toBeHidden();
  const concurrency = page.getByLabel("全局最大并发");
  const latencyUrl = page.getByLabel("真连接延迟 URL");
  const localProxyPort = page.getByLabel("本机 mixed 监听端口");
  await expect(localProxyPort).toHaveValue("16666");
  const settingsTab = (name) => page.getByRole("tablist", { name: "设置分类" }).getByRole("tab", { name, exact: true });
  await expect(settingsTab("本机代理")).toHaveAttribute("aria-selected", "true");
  const settingsTabs = page.getByRole("tablist", { name: "设置分类" });
  const proxyPanel = page.getByRole("tabpanel", { name: "本机代理" });
  await proxyPanel.evaluate(el => el.closest(".page-panel").scrollTo(0, 0));
  const tabBounds = await settingsTabs.boundingBox();
  const panelBounds = await proxyPanel.boundingBox();
  expect(panelBounds.y).toBeGreaterThanOrEqual(tabBounds.y + tabBounds.height);
  expect(Math.abs(panelBounds.x - tabBounds.x)).toBeLessThan(2);
  await localProxyPort.fill("16667");
  await settingsTab("测速").click();
  await expect(localProxyPort).toBeHidden();
  await expect(concurrency).toHaveValue("10");
  await expect(latencyUrl).toHaveValue("https://www.google.com/generate_204");
  await concurrency.fill("8");
  await latencyUrl.fill("https://example.test/generate_204");
  await settingsTab("本机代理").click();
  await expect(localProxyPort).toHaveValue("16667");
  await page.getByRole("button", { name: "保存设置" }).click();
  await expect.poll(async () => {
    const { settings } = (await page.evaluate(() => window.gungun.invoke("snapshot"))).value;
    return [settings.concurrency, settings.localProxyPort];
  }).toEqual([8, 16667]);
  await localProxyPort.fill("");
  await settingsTab("测速").click();
  await concurrency.fill("");
  await latencyUrl.fill("");
  await expect(concurrency).toHaveAttribute("placeholder", "10");
  await expect(latencyUrl).toHaveAttribute("placeholder", "https://www.google.com/generate_204");
  await page.getByRole("button", { name: "保存设置" }).click();
  await expect(concurrency).toHaveValue("10");
  await expect(latencyUrl).toHaveValue("https://www.google.com/generate_204");
  await settingsTab("本机代理").click();
  await expect(localProxyPort).toHaveValue("16666");
  await settingsTab("测速").click();
  await page.getByLabel("全局最大并发").fill("7");
  await page.getByRole("button", { name: "保存设置" }).click();
  await mkdir("test-results", { recursive: true });
  await page.emulateMedia({ colorScheme: "light" });
  await settingsTab("外观").click();
  await page.getByText("翡翠绿", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-palette", "emerald");
  await expect(terminal.locator("html")).toHaveAttribute("data-palette", "graphite");
  await choose("应用主题", "深色");
  await page.getByRole("button", { name: "保存设置" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(terminal.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(terminal.locator("html")).toHaveAttribute("data-palette", "emerald");
  await expect(terminalSurface).toHaveCSS(
    "background-color",
    "rgb(23, 25, 28)",
  );
  await expect
    .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
    .toBe("dark");
  await page.locator(".page-content").evaluate((el) => {
    el.scrollTop = 0;
  });
  await page.screenshot({ path: "test-results/settings-dark.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await choose("应用主题", "浅色");
  await page.getByRole("button", { name: "保存设置" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await expect(terminal.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(terminalSurface).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await expect
    .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
    .toBe("light");
  await page.locator(".page-content").evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(terminal.locator(".xterm-viewport")).toHaveCSS("background-color","rgb(255, 255, 255)");
  await terminal.screenshot({path:"test-results/ssh-terminal.png"});
  await page.screenshot({ path: "test-results/settings-light.png" });
  await page.getByText("陶土橙", { exact: true }).click();
  await choose("应用主题", "跟随系统");
  await page.getByRole("button", { name: "保存设置" }).click();
  await expect
    .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
    .toBe("system");
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await page.getByRole("button", { name: "代理组", exact: true }).click();
  await page.screenshot({ path: "test-results/desktop-light.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass(/dark/);
  console.log(
    "Theme smoke passed: persisted system/light/dark, nativeTheme source and live system preference changes.",
  );
  await expect(
    page.getByRole("heading", { name: "代理组", exact: true }),
  ).toBeVisible();
  await mkdir("test-results", { recursive: true });
  await page.screenshot({ path: "test-results/desktop.png" });
  if (process.env.GUNGUN_SCREENSHOT_LOG === "1")
    for (const name of [
      "desktop",
      "desktop-light",
      "settings-dark",
      "settings-light",
    ])
      console.log(
        "GUNGUN_UI_SCREENSHOT_" +
          name +
          ":" +
          (await readFile(`test-results/${name}.png`)).toString("base64"),
      );
  const snapshot = await page.evaluate(() => window.gungun.invoke("snapshot"));
  await terminal.evaluate(() => window.gungun.terminalInput("theme-echo\n"));
  await expect
    .poll(() => terminal.evaluate(() => window.smokeTerminalOutput))
    .toContain("received:theme-echo");
  if (ssh.shells !== 1)
    throw new Error("Theme change recreated the SSH session");
  console.log(
    "Terminal theme passed: actual SSH stream survived appearance changes without reconnecting.",
  );
  if (
    !snapshot.ok ||
    snapshot.value.nodes.length !== 2 ||
    snapshot.value.chains.length !== 1 ||
    snapshot.value.settings.concurrency !== 7 ||
    snapshot.value.settings.theme !== "system"
  )
    throw new Error("Persistent data integration failed");
  const taskMenu = page.getByRole("button", { name: "任务记录", exact: true });
  const execution = page.getByRole("region", { name: "最近任务" });
  const releaseSync = ssh.holdNextExport();
  try {
    await page.getByRole("button", { name: "VPS 管理", exact: true }).click();
    await page.getByRole("button", { name: "手动同步节点", exact: true }).click();
    await taskMenu.click();
    await expect(execution.getByText("执行中", { exact: true })).toBeVisible();
    await expect(execution.getByText("SSH 读取 fq export", { exact: true }).first()).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "任务历史", exact: true }).click();
    await expect(page.getByRole("heading", { name: "手动同步 VPS 节点", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "VPS 管理", exact: true }).click();
    await taskMenu.click();
    await expect(execution.getByText("执行中", { exact: true })).toBeVisible();
  } finally {
    releaseSync();
  }
  await expect(execution.getByRole("button", { name: "重新执行", exact: true }).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "任务历史", exact: true }).click();
  await expect(page.getByRole("heading", { name: "手动同步 VPS 节点", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "重新执行", exact: true })).toHaveCount(0);
  console.log("Task smoke passed: progress is accessible from the task menu and finished tasks appear in read-only history.");
  const template = await page.evaluate(async (tagId) => window.gungun.invoke("saveNode", {
    id: "smoke-edge", name: "Smoke Edge", tagId, protocol: "vless-ws", access: "cdn",
    address: "edge.example.com", port: 443, path: "/ws",
  }), snapshot.value.nodes[0].tagId);
  if (!template.ok) throw new Error(template.error);
  const secondTemplate = await page.evaluate(async (node) => window.gungun.invoke("saveNode", {
    ...node, id: "smoke-edge-2", name: "Second Edge", address: "second.example.com",
  }), template.value);
  if (!secondTemplate.ok) throw new Error(secondTemplate.error);
  await page.getByRole("button", { name: "Cloudflare", exact: true }).click();
  await page.getByRole("button", { name: "入口 IP 优选", exact: true }).click();
  await expect(page.getByRole("heading", { name: "优选 IP", exact: true })).toBeVisible();
  const savedScan = page.getByRole("group", { name: "已保存的扫描配置" });
  await expect(savedScan).toContainText("Cloudflare 官方与 CFST 网段");
  await expect(savedScan).toContainText("https://speed.cloudflare.com/__down?bytes=99999999");
  await expect(page.getByRole("button", { name: "扫描并测速" })).toBeEnabled();
  const progressDB = new DatabaseSync(join(dir, "gungun.db"));
  progressDB.exec("PRAGMA busy_timeout=5000");
  const progressTask = {
    id: "smoke-scan-progress", type: "手动扫描 Cloudflare IP", state: "running", vpsId: null,
    progress: 0, steps: [], error: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const refreshProgress = () => page.evaluate(async (tag) => {
    const result = await window.gungun.invoke("saveTag", tag);
    if (!result.ok) throw new Error(result.error);
  }, snapshot.value.tags.find((tag) => tag.id === template.value.tagId));
  const showProgress = async (detail) => {
    progressDB.prepare("INSERT OR REPLACE INTO objects(kind,id,data) VALUES ('tasks', ?, ?)").run(
      progressTask.id, JSON.stringify({
        ...progressTask, progressDetail: { kind: "cloudflare-ip-scan-progress", ...detail },
      }),
    );
    await refreshProgress();
  };
  try {
    await taskMenu.click();
    const stages = page.getByRole("list", { name: "扫描阶段" });
    await showProgress({ stage: "latency", scanned: 12, total: 100, available: 3, progress: 20 });
    await expect(stages.locator('[aria-current="step"]')).toHaveText("延迟初筛");
    await expect(page.getByRole("progressbar", { name: "已扫描 IP" })).toHaveAttribute("aria-valuenow", "12");
    await showProgress({ stage: "probe", probeCompleted: 8, probeTotal: 24, probeProfiles: 2, probePassedIPs: 3, progress: 52 });
    await expect(stages.locator('[aria-current="step"]')).toHaveText("节点入口验证");
    await expect(page.getByRole("progressbar", { name: "已验证组合" })).toHaveAttribute("aria-valuemax", "24");
    await showProgress({ stage: "download", downloadCompleted: 1, downloadTotal: 4, downloadPhase: "transfer", progress: 80 });
    await expect(stages.locator('[aria-current="step"]')).toHaveText("下载测速");
    await expect(page.getByRole("progressbar", { name: "已测速 IP" })).toHaveAttribute("aria-valuenow", "1");
  } finally {
    await page.keyboard.press("Escape");
    progressDB.prepare("DELETE FROM objects WHERE kind='tasks' AND id=?").run(progressTask.id);
    progressDB.close();
    await refreshProgress();
  }
  await expect(page.getByRole("spinbutton", { name: "保留条数" })).toHaveValue("");
  await page.getByRole("spinbutton", { name: "保留条数" }).fill("7");
  await page.getByRole("spinbutton", { name: "测速时长（秒）" }).fill("6");
  await choose("地址族", "IPv4 + IPv6");
  await expect(page.getByRole("textbox", { name: "目标机房（可选）", exact: true })).toHaveCount(0);
  await page.getByRole("textbox", { name: "下载测速地址", exact: true }).fill("https://speed.example.com/test.bin");
  await page.getByRole("textbox", { name: "自定义 IP 清单", exact: true }).fill(scanAddressV6);
  await page.getByRole("textbox", { name: "自定义 IP 清单链接", exact: true }).fill("https://speed.example.com/ips.txt");
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await expect(page.getByText("扫描设置已保存", { exact: true })).toBeVisible();
  await expect(savedScan).toContainText("IPv4 + IPv6 · 手动清单 + 清单链接");
  await expect(savedScan).toContainText("https://speed.example.com/test.bin");
  await expect(page.getByRole("combobox", { name: "单个应用的目标节点" })).toHaveCount(0);
  await expect(page.getByRole("group", { name: "本轮机房分布" })).toContainText("LAX · 1");
  await expect(page.getByRole("group", { name: "本轮机房分布" })).toContainText("SEA · 1");
  await page.getByRole("checkbox", { name: `选择 ${scanAddressV4}`, exact: true }).check();
  await page.getByRole("button", { name: "增量回填", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("向池中新增 1 个 IP");
  await page.getByRole("button", { name: "确认增量回填", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.getByRole("region", { name: "优选 IP 池" })).toContainText(scanAddressV4);
  await page.getByRole("checkbox", { name: `选择 ${scanAddressV6}`, exact: true }).check();
  await page.getByRole("button", { name: "增量回填", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("向池中新增 1 个 IP");
  await page.getByRole("button", { name: "确认增量回填", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  const poolStatus = await page.evaluate(() => window.gungun.invoke("cloudflareIPStatus"));
  expect(poolStatus.value?.pool.map(({ address, verifiedNodeIds }) => [address, [...verifiedNodeIds].sort()])).toEqual([
    [scanAddressV6, ["smoke-edge"]],
    [scanAddressV4, ["smoke-edge", "smoke-edge-2"]],
  ]);
  await page.getByRole("button", { name: "节点中心", exact: true }).click();
  await page.getByRole("tab", { name: /所有节点/ }).click();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const regularExport = page.getByRole("dialog", { name: "订阅导出预览" });
  await expect(regularExport.getByText("4 个节点")).toBeVisible();
  await expect(regularExport.getByRole("row").filter({ hasText: "Smoke A" })).toContainText("原地址");
  await expect(regularExport.getByRole("row").filter({ hasText: "Smoke B" })).toContainText("原地址");
  await regularExport.getByRole("button", { name: "取消", exact: true }).click();
  const addFromPool = page.getByRole("button", { name: "优选池预览", exact: true });
  await expect(addFromPool).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /优选 IP/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Cloudflare", exact: true }).click();
  await page.getByRole("button", { name: "入口 IP 优选", exact: true }).click();
  await expect(addFromPool).toHaveCount(1);
  await addFromPool.last().click();
  await expect(page.getByRole("spinbutton", { name: "每节点最多下发" })).toHaveValue("1");
  const exportDialog = page.getByRole("dialog", { name: "优选池预览" });
  await expect(exportDialog.getByRole("combobox", { name: "下发来源" })).toHaveCount(0);
  const expectedNames = ["Second Edge · 洛杉矶 · 5.00 MB/s", "Smoke Edge · 西雅图 · 8.00 MB/s"];
  await expect(exportDialog.getByRole("row").filter({ hasText: expectedNames[1] })).toContainText(scanAddressV6);
  await expect(exportDialog.getByRole("row").filter({ hasText: expectedNames[0] })).toContainText(scanAddressV4);
  await expect(exportDialog.getByText("2 个节点")).toBeVisible();
  await expect(exportDialog.getByRole("row").filter({ hasText: /Smoke [AB]/ })).toHaveCount(0);
  await exportDialog.getByRole("spinbutton", { name: "每节点最多下发" }).fill("2");
  await expect(exportDialog.getByText("3 个节点")).toBeVisible();
  await exportDialog.getByRole("spinbutton", { name: "每节点最多下发" }).fill("1");
  await expect(exportDialog.getByText("2 个节点")).toBeVisible();
  await app.evaluate(({ clipboard }) => { clipboard.writeText = (value) => { globalThis.smokeExport = value; }; });
  await choose("导出格式", "V2Ray Base64");
  await exportDialog.getByRole("button", { name: "复制 Base64", exact: true }).click();
  await expect(exportDialog).toBeHidden();
  const copied = await app.evaluate(() => globalThis.smokeExport);
  const exported = Buffer.from(copied, "base64").toString().split("\n").map((link) => new URL(link));
  expect(exported.map((link) => link.hostname).sort()).toEqual([scanAddressV4, `[${scanAddressV6}]`]);
  expect(exported.map((link) => decodeURIComponent(link.hash.slice(1))).sort()).toEqual(expectedNames);
  expect(exported.find((link) => link.hostname === `[${scanAddressV6}]`).searchParams.get("sni")).toBe("edge.example.com");

  const previewRequest = { tagId: "all", options: { source: "pool-only", entriesPerNode: 1 } };
  const oldPreview = await page.evaluate((request) => window.gungun.invoke("previewSubscriptionExport", request), previewRequest);
  expect(oldPreview.ok).toBe(true);
  const exportFile = join(dir, "preferred.yaml");
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, exportFile);
  await addFromPool.first().click();
  await exportDialog.getByRole("button", { name: "导出 Mihomo", exact: true }).click();
  await expect(exportDialog).toBeHidden();
  const yaml = parseYaml(await readFile(exportFile, "utf8"));
  expect(yaml["mixed-port"]).toBe(16666);
  expect(yaml.proxies.map((node) => node.name).sort()).toEqual(expectedNames);
  expect(yaml["proxy-groups"][0].proxies.sort()).toEqual(expectedNames);
  await page.getByRole("button", { name: "Cloudflare", exact: true }).click();
  await page.getByRole("button", { name: "入口 IP 优选", exact: true }).click();
  const v4Checkbox = page.getByRole("checkbox", { name: `选择 ${scanAddressV4}`, exact: true });
  if (await v4Checkbox.isChecked()) await v4Checkbox.uncheck();
  await page.getByRole("checkbox", { name: `选择 ${scanAddressV6}`, exact: true }).check();
  await page.getByRole("button", { name: "覆盖回填", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("用已选的 1 个 IP 替换池中现有的 2 个 IP");
  await page.getByRole("button", { name: "确认覆盖", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();

  const stale = await page.evaluate((request) => window.gungun.invoke("export", request), {
    ...previewRequest, format: "base64", previewRevision: oldPreview.value.revision,
  });
  expect(stale.ok).toBe(false);
  expect(stale.error).toContain("请重新预览");
  const staleImport = await page.evaluate((previewRevision) => window.gungun.invoke("importPreferredIPNodes", {
    tagId: "all", entriesPerNode: 1, previewRevision,
  }), oldPreview.value.revision);
  expect(staleImport.ok).toBe(false);
  expect(staleImport.error).toContain("请重新预览");
  const snapshotAfterFill = await page.evaluate(() => window.gungun.invoke("snapshot"));
  expect(snapshotAfterFill.value?.nodes.filter((node) => node.tagId === "preferred-ips")).toEqual([]);
  expect(snapshotAfterFill.value?.nodes.find((node) => node.id === "smoke-edge").address).toBe("edge.example.com");

  const importFromPool = async () => {
    await page.getByRole("button", { name: "Cloudflare", exact: true }).click();
  await page.getByRole("button", { name: "入口 IP 优选", exact: true }).click();
    await addFromPool.first().click();
    await expect(exportDialog.getByText("1 个节点")).toBeVisible();
    await exportDialog.getByRole("button", { name: "绑定到原节点", exact: true }).click();
    await expect(exportDialog).toBeHidden();
    await expect(page.getByRole("button", { name: "一键自动优选" })).toBeVisible();
    const snapshotAfterImport = await page.evaluate(() => window.gungun.invoke("snapshot"));
    expect(snapshotAfterImport.value.nodes.filter(node=>node.preferredIPSourceId)).toHaveLength(0);
    expect(snapshotAfterImport.value.entries).toMatchObject([{nodeId:"smoke-edge",address:scanAddressV6,mode:"fixed"}]);
    return snapshotAfterImport.value.entries.length;
  };
  await page.getByRole("button", { name: "节点中心", exact: true }).click();
  const importedId = await importFromPool();
  expect(await importFromPool()).toBe(importedId);
  await page.getByRole("button", { name: "Cloudflare", exact: true }).click();
  await page.getByRole("button", { name: "入口 IP 优选", exact: true }).click();
  await page.getByRole("row").filter({ hasText: scanAddressV6 }).getByRole("button", { name: "应用", exact: true }).click();
  await choose("目标节点", /Smoke Edge/);
  await page.getByRole("button", { name: "确认应用", exact: true }).click();
  await expect(page.getByText("已固定当前节点入口，原始地址未修改", { exact: true })).toBeVisible();
  const preferred = await page.evaluate(() => window.gungun.invoke("snapshot"));
  expect(preferred.value.entries).toMatchObject([{nodeId:"smoke-edge",address:scanAddressV6,mode:"fixed"}]);
  expect(preferred.value?.nodes.find((node) => node.id === "smoke-edge")).toMatchObject({
    address: "edge.example.com", path: "/ws",
  });
  await page.getByRole("button", { name: "节点中心", exact: true }).click();
  await page.getByRole("tab", { name: /所有节点/ }).click();
  await page.getByRole("tabpanel", { name: "所有节点" }).getByText("Smoke Edge", { exact: true }).click({ button: "right" });
  await expect(page.locator(".context-menu")).toBeVisible();
  await expect(page.locator(".context-menu").getByText("优选 IP", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  console.log("Preferred IP smoke passed: pool-only backfill, top-per-node preview, matching export and direct apply.");
  await page.evaluate(async ({ firstGroup, edge }) => {
    const changes = [
      ["saveTag", { id: "export-extra", name: "Export Extra", kind: "manual" }],
      ["saveTag", { id: "export-aggregate", name: "Export Aggregate", kind: "aggregate", tagIds: [firstGroup, "export-extra"] }],
      ["saveNode", { ...edge, id: "export-extra-node", name: "Export Extra Node", tagId: "export-extra" }],
    ];
    for (const [operation, input] of changes) {
      const result = await window.gungun.invoke(operation, input);
      if (!result.ok) throw new Error(result.error);
    }
  }, { firstGroup: template.value.tagId, edge: secondTemplate.value });
  await page.getByRole("tab", { name: /Export Extra/ }).click();
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await choose("导出格式", "V2Ray Base64");
  const multiExport = page.getByRole("dialog", { name: "订阅导出预览" });
  await expect(multiExport.getByText("1 个节点", { exact: true })).toBeVisible();
  await choose("导出范围", "选择多个分组");
  const extraGroup = multiExport.getByRole("checkbox", { name: "Export Extra", exact: true });
  await expect(extraGroup).toBeChecked();
  await extraGroup.uncheck();
  await expect(multiExport.getByRole("button", { name: "复制 Base64", exact: true })).toBeDisabled();
  await multiExport.getByRole("checkbox", { name: "Export Aggregate", exact: true }).check();
  await extraGroup.check();
  await choose("下发来源", "使用原节点地址");
  await expect(multiExport.getByText("5 个节点", { exact: true })).toBeVisible();
  await expect(multiExport.getByRole("cell", { name: "Export Extra Node", exact: true })).toHaveCount(1);
  await multiExport.getByRole("button", { name: "复制 Base64", exact: true }).click();
  await expect(multiExport).toBeHidden();
  const groupExport = await app.evaluate(() => globalThis.smokeExport);
  const withoutExportId = (name) => name.replace(/ \[[^\]]+\]$/, "");
  const nodeNames = Buffer.from(groupExport, "base64").toString("utf8").split("\n")
    .map((line) => withoutExportId(decodeURIComponent(new URL(line).hash.slice(1))));
  const expectedGroupNames = ["Export Extra Node", "Second Edge", "Smoke A", "Smoke B", "Smoke Edge"];
  expect(nodeNames.sort()).toEqual(expectedGroupNames);
  const groupsFile = join(dir, "groups.yaml");
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, groupsFile);
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await choose("导出范围", "选择多个分组");
  await multiExport.getByRole("checkbox", { name: "Export Aggregate", exact: true }).check();
  await choose("下发来源", "使用原节点地址");
  await expect(multiExport.getByText("5 个节点", { exact: true })).toBeVisible();
  await multiExport.getByRole("button", { name: "导出 Mihomo", exact: true }).click();
  await expect(multiExport).toBeHidden();
  const groupsYaml = parseYaml(await readFile(groupsFile, "utf8"));
  expect(groupsYaml.proxies.map((node) => withoutExportId(node.name)).sort()).toEqual(expectedGroupNames);
  console.log("Multi-group export smoke passed: preview, Base64 and Mihomo agree on overlapping groups.");
  await page.getByRole("button", { name: "VPS 管理", exact: true }).click();
  await page.getByRole("button", { name: "添加 VPS", exact: true }).click();
  await page.getByLabel("名称", { exact: true }).fill("Smoke Oracle");
  await page.getByLabel("服务器地址", { exact: true }).fill("127.0.0.1");
  await page.getByLabel("SSH 端口", { exact: true }).fill(String(ssh.port));
  await page.getByLabel("SSH 用户", { exact: true }).fill("opc");
  await choose("SSH 认证方式", "指定私钥文件");
  await expect(page.getByLabel("SSH 登录密码", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "测试连接", exact: true })).toBeDisabled();
  await app.evaluate(({ dialog }, path) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [path] };
    };
  }, ssh.instancePrivateKeyPath);
  await page.getByRole("button", { name: "选择文件", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "SSH 私钥文件", exact: true })).toHaveValue(ssh.instancePrivateKeyPath);
  await page.getByRole("button", { name: "测试连接", exact: true }).click();
  await expect(page.getByText("SSH 连接成功", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "保存 VPS", exact: true }).click();
  await page.getByRole("button", { name: "所有主机", exact: true }).click();
  await page.getByRole("button", { name: /Smoke Oracle/ }).click();
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "SSH 认证方式" })).toContainText("指定私钥文件");
  await expect(page.getByRole("textbox", { name: "SSH 私钥文件", exact: true })).toHaveValue(ssh.instancePrivateKeyPath);
  await page.getByRole("button", { name: "取消", exact: true }).click();
  const savedAuth = await page.evaluate(() => window.gungun.invoke("snapshot"));
  expect(savedAuth.value.vps.find((host) => host.name === "Smoke Oracle")).toMatchObject({
    auth: "key", keyPath: ssh.instancePrivateKeyPath, password: "",
  });
  expect(savedAuth.value.settings.sshKeyPath).toBe(generatedKey.value.path);
  console.log("SSH identity smoke passed: connect and save with the instance's RSA private key only.");
  // Verify a saved explicit choice survives a real application restart.
  const saved = await page.evaluate(async () => {
    const current = await window.gungun.invoke("snapshot");
    if (!current.ok) return current;
    return window.gungun.invoke("saveSettings", {
      ...current.value.settings,
      theme: "light",
    });
  });
  if (!saved.ok) throw new Error(saved.error);
  await app.close();
  app = await electron.launch(launchOptions);
  const reopened = await app.firstWindow();
  await expect(
    reopened.getByRole("heading", { name: "代理组", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
    .toBe("light");
  await expect(reopened.locator("html")).toHaveAttribute("data-theme", "light");
  await reopened.getByRole("button",{name:"代理组",exact:true}).click();
  const savedGate = reopened.getByRole("region",{name:"VPN Gate · JP"});
  await expect(savedGate).toBeVisible();
  await expect(savedGate).toContainText("Smoke A");
  await expect(savedGate).toContainText("手动固定");
  await expect(savedGate).toContainText("127.0.0.1:9876");
  await expect(reopened.getByRole("button",{name:/分流规则 · 4/})).toBeVisible();
  console.log("VPN Gate group, front and rules survived restart without a second apply.");
  await reopened.getByRole("button", { name: "Cloudflare", exact: true }).click();
  await reopened.getByRole("button", { name: "入口 IP 优选", exact: true }).click();
  await expect(reopened.getByRole("combobox", { name: "地址族", exact: true })).toContainText("IPv4 + IPv6");
  await expect(reopened.getByRole("spinbutton", { name: "保留条数" })).toHaveValue("7");
  await expect(reopened.getByRole("spinbutton", { name: "测速时长（秒）" })).toHaveValue("6");
  const persistedPool = await reopened.evaluate(() => window.gungun.invoke("cloudflareIPStatus"));
  expect(persistedPool.value?.pool.map(({ address }) => address)).toEqual([scanAddressV6]);
  await expect(reopened.getByRole("textbox", { name: "下载测速地址", exact: true })).toHaveValue("https://speed.example.com/test.bin");
  await expect(reopened.getByRole("textbox", { name: "自定义 IP 清单", exact: true })).toHaveValue(scanAddressV6);
  await expect(reopened.getByRole("textbox", { name: "自定义 IP 清单链接", exact: true })).toHaveValue("https://speed.example.com/ips.txt");
  console.log(
    "Theme restart passed: saved light preference restored before the first application window.",
  );
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(
    "Desktop smoke passed: fresh start, NAT VPS, import, tags, two-hop chain, settings and SQLite.",
  );
} catch (error) {
  const page = await app.firstWindow();
  console.log("RENDERER ERRORS:", errors, (await page.locator("body").innerText()).slice(0, 800));
  console.log(
    "UI FAILURE STATE:",
    await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          '[role="combobox"], [role="option"], [data-slot="select-content"]',
        ),
      ].map((el) => ({
        role: el.getAttribute("role"),
        text: el.textContent,
        expanded: el.getAttribute("aria-expanded"),
        state: el.getAttribute("data-state"),
        rect: el.getBoundingClientRect().toJSON(),
        style: {
          visibility: getComputedStyle(el).visibility,
          display: getComputedStyle(el).display,
        },
      })),
    ),
  );
  if (process.env.GUNGUN_SCREENSHOT_LOG === "1")
    console.log(
      "GUNGUN_UI_SCREENSHOT_failure:" +
        (await page.screenshot()).toString("base64"),
    );
  throw error;
} finally {
  await app.close();
  await ssh.close();
  await rm(dir, { recursive: true, force: true });
}
