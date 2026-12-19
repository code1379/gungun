import { execFile, spawn, type ExecException } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { type vpnGateConfig } from "@gungun/domain";
import { probeEgress } from "./tun";
import { coreCommand } from "./local-core";

const exec = promisify(execFile);

export async function testVpnGateExport(config: ReturnType<typeof vpnGateConfig>, core: string, supervisor: string, tun = false) {
  const directory = await mkdtemp("/tmp/gungun-vg-check-");
  const command = coreCommand("mihomo", directory);
  const socket = join(directory, "check.sock");
  const checkGroup = "gungun-export-check";
  const names = config.proxies.map((proxy) => String(proxy.name));
  const health = config["proxy-groups"].find((group) => group.type === "fallback")!;
  const path = `/group/${checkGroup}`;
  const query = new URLSearchParams({ url: health.url, timeout: String(health.timeout), expected: String(health["expected-status"]) });
  const api = async (target: string, timeout: number) => exec("/usr/bin/curl", [
    "--disable", "--silent", "--fail", "--unix-socket", socket, "--noproxy", "*", `http://localhost${target}`,
  ], { timeout, maxBuffer: 128 * 1024 });
  try {
    await writeFile(command.configPath, JSON.stringify({
      ...await probeEgress(tun),
      "external-controller-unix": socket,
      proxies: config.proxies,
      "proxy-groups": [{ name: checkGroup, type: "select", proxies: names }],
    }), { mode: 0o600 });
    const child = spawn(process.execPath, [supervisor, core, ...command.start], {
      stdio: ["pipe", "ignore", "ignore"], env: { ...command.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    let exited = false;
    const stopped = new Promise<void>((resolve) => {
      const done = () => { exited = true; resolve(); };
      child.once("error", done);
      child.once("close", done);
    });
    try {
      const deadline = Date.now() + 5000;
      while (!exited && Date.now() < deadline) {
        if (await api(path, 500).then(() => true, () => false)) {
          const result = await api(`${path}/delay?${query}`, health.timeout + 5000).catch((error: ExecException) => {
            // Mihomo uses an HTTP error when every member fails the check.
            if (error.code === 22) return { stdout: "{}" };
            throw new Error("日韩家宽出口测速未完成，请重试导出");
          });
          const times = JSON.parse(result.stdout) as Record<string, unknown>;
          return new Set(names.filter((name) => typeof times[name] === "number" && times[name] > 0));
        }
        await delay(50);
      }
      throw new Error("无法启动 mihomo 出口测速，请检查本机核心");
    } finally {
      child.stdin?.end();
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 2500);
      await stopped;
      clearTimeout(timer);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
