import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseVpnGate, vpnGateMaxBytes, type ProxyNode } from "@gungun/domain";
import { availablePort, LocalRuntime } from "./local-runtime";

const exec = promisify(execFile);
const listSource = "https://www.vpngate.net/api/iphone/";
const maxListBytes = 16 * 1024 * 1024;

async function findPython() {
  if (process.platform !== "darwin") return "python3";
  const { stdout } = await exec("/usr/bin/xcode-select", ["-p"], { timeout: 5000 }).catch(() => ({ stdout: "" }));
  const developerTools = stdout.trim() || "/Library/Developer/CommandLineTools";
  // Avoid the /usr/bin/python3 installer shim on Macs without developer tools.
  for (const path of ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", join(developerTools, "usr/bin/python3")]) {
    if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
  }
  throw new Error("生成日韩家宽需要 Python 3。可使用已安装的 Homebrew Python 或 Apple 开发者工具中的 Python。");
}

export async function generateVpnGate(front: ProxyNode, loadCore: () => Promise<string>, helpers: string, source = listSource) {
  const python = await findPython();
  const core = await loadCore();
  const work = await mkdtemp(join(tmpdir(), "gungun-vpngate-"));
  const runtime = new LocalRuntime(
    async () => core, join(work, "proxy"), undefined, join(helpers, "core-supervisor.cjs"), undefined, () => "mihomo",
  );
  try {
    const port = await availablePort();
    const csv = join(work, "vpngate.csv");
    try {
      await runtime.start({ kind: "node", id: front.id }, [front], undefined, port);
      const { stdout } = await exec("/usr/bin/curl", [
        "--disable", "--silent", "--show-error", "--fail", "--proto", "=https",
        "--proxy", `socks5h://127.0.0.1:${port}`, "--noproxy", "",
        "--connect-timeout", "10", "--max-time", "25", "--max-filesize", String(maxListBytes),
        "--user-agent", "Mozilla/5.0", "--", source,
      ], { encoding: "buffer", maxBuffer: maxListBytes, timeout: 27000 }).catch((error: NodeJS.ErrnoException) => {
        throw new Error(`通过「${front.name}」获取 VPN Gate 清单失败${typeof error.code === "number" ? `（curl ${error.code}）` : ""}`);
      });
      await writeFile(csv, stdout, { mode: 0o600 });
    } finally {
      await runtime.stop();
    }

    const output = join(work, "vpngate-jp-kr.yaml");
    // Unmodified upstream generator at erick-hj010/vpngate-auto-sub@389459a989b88833c107774815bc1dc923b56984.
    // Feed the proxied CSV offline. No separate reputation or fallback service is contacted.
    const script = join(helpers, "vpngate-auto-sub", "build_clash.py");
    const { stderr } = await exec(python, [
      "-I", "-S", "-X", "utf8", script, "--csv", csv, "--country", "JP,KR",
      "--tcp-only", "--no-ur", "--out", output,
    ], { cwd: work, env: { VPNGATE_IP_CHECK: "0" }, maxBuffer: vpnGateMaxBytes, timeout: 15000 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new Error("找不到 Python 3，无法运行 VPN Gate 生成器");
      throw new Error("VPN Gate 返回的清单无法生成可用的日韩 TCP 节点，当前节点池未更新");
    });
    return parseVpnGate(await readFile(output, "utf8"), stderr);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
