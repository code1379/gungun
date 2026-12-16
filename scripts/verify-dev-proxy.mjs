import { DevelopmentProxyAdapter } from "../apps/desktop/src/main/dev-proxy.ts";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

if (
  process.platform !== "darwin" ||
  process.env.GUNGUN_ALLOW_NETWORK_TEST !== "1"
)
  throw new Error(
    "请先确认允许临时切换当前网络代理，设置 GUNGUN_ALLOW_NETWORK_TEST=1",
  );
const dir = mkdtempSync(join(tmpdir(), "gungun-dev-test-"));
const adapter = new DevelopmentProxyAdapter(
  resolve("native/macos/ProxyHelper.swift"),
  join(dir, "journal"),
);
const port = 16666;
const read = () =>
  execFileSync("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8" });
const before = read();
if (/Enable : 1/.test(before)) throw new Error("已有系统代理，停止测试");
const config = join(dir, "config.yaml");
writeFileSync(
  config,
  "mixed-port: 16666\nallow-lan: false\nmode: direct\nlog-level: silent\n",
);
const core = spawn(
  join(
    homedir(),
    "Library/Application Support/Gungun/core/mihomo-darwin-arm64",
  ),
  ["-d", dir, "-f", config],
  { stdio: "ignore" },
);
async function waitFor(check) {
  for (let i = 0; i < 50; i++) {
    if (check()) return;
    await sleep(100);
  }
  throw new Error("代理验证超时");
}
try {
  const active = (await adapter.request("services")).find((s) => s.active);
  assert.ok(active);
  assert.equal((await adapter.request("status")).enabled, false);
  await waitFor(() => {
    try {
      return (
        execFileSync(
          "/usr/sbin/lsof",
          ["-nP", "-iTCP:16666", "-sTCP:LISTEN", "-Fp"],
          { encoding: "utf8" },
        )
          .trim()
          .split("\n")
          .filter((x) => x.startsWith("p"))
          .join() ===
        "p" + core.pid
      );
    } catch {
      return false;
    }
  });
  assert.equal(read(), before);
  console.log("Requesting macOS network authorization");
  try {
    await adapter.request("enable", { serviceId: active.id, port });
    assert.equal((await adapter.request("status")).enabled, true);
    await adapter.request("lease");
    await waitFor(() => {
      const current = read();
      return ["HTTP", "HTTPS", "SOCKS"].every(
        (key) =>
          current.includes(key + "Enable : 1") &&
          current.includes(key + "Proxy : 127.0.0.1") &&
          current.includes(key + "Port : " + port),
      );
    });
    console.log("HTTP, HTTPS and SOCKS verified");
  } finally {
    await adapter.request("disable");
    await waitFor(() => read() === before);
    const restored = (await adapter.request("services")).find(
      (s) => s.id === active.id,
    );
    assert.ok(
      restored &&
        JSON.stringify(restored.proxies) === JSON.stringify(active.proxies),
      "网络配置恢复检查失败",
    );
    console.log("Original proxy state restored");
  }
} finally {
  adapter.close();
  core.kill();
}
