import { internalRequest } from "./internal-request";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  mihomoConfig,
  type Candidate,
  parseVpnGate,
  vpnGateMaxBytes,
  type ProxyNode,
} from "@gungun/domain";
import { probeEgress } from "./tun";
import { availablePort, LocalRuntime } from "./local-runtime";

const exec = promisify(execFile);
const listSource = "https://www.vpngate.net/api/iphone/";
const maxListBytes = 16 * 1024 * 1024;

async function findPython() {
  if (process.platform !== "darwin") return "python3";
  const { stdout } = await exec("/usr/bin/xcode-select", ["-p"], {
    timeout: 5000,
  }).catch(() => ({ stdout: "" }));
  const developerTools = stdout.trim() || "/Library/Developer/CommandLineTools";
  // Avoid the /usr/bin/python3 installer shim on Macs without developer tools.
  for (const path of [
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    join(developerTools, "usr/bin/python3"),
  ]) {
    if (
      await access(path, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return path;
  }
  throw new Error(
    "生成 VPN Gate 清单需要 Python 3。可使用已安装的 Homebrew Python 或 Apple 开发者工具中的 Python。",
  );
}

export function listCountries(csv: string) {
  const regions = new Set<string>();
  const rows = csv.split(/\r?\n/);
  const column =
    rows
      .find((line) => line.startsWith("#HostName,"))
      ?.split(",")
      .indexOf("CountryShort") ?? -1;
  if (column < 0) return [];
  for (const row of rows) {
    const country = row.split(",", column + 1)[column]?.trim();
    if (country && /^[A-Z]{2}$/.test(country)) regions.add(country);
  }
  return [...regions].sort();
}

// Source fallback inspired by KJGX66F/HomeGuardian (core.go). Only HTTPS
// sources are used. Renderer input cannot choose a URL or inject curl flags.
type GateSource = { url: string; name: string; viaFront: boolean };
const mirrors = ["fastly", "gcore", "testingcf", "quantil", "cdn"].map(
  (host) => ({
    name: host + ".jsdelivr.net",
    url:
      "https://" +
      host +
      ".jsdelivr.net/gh/GeorgeXie2333/vpngate-list-mirror@latest/data/vpngate.csv",
    viaFront: false,
  }),
);
export async function loadGateCatalog(
  front: ProxyNode | undefined,
  core: () => Promise<string>,
  helpers: string,
  load: typeof generateVpnGate = generateVpnGate,
  tun = false,
) {
  const sources: GateSource[] = [
    ...(front
      ? [{ url: listSource, name: "VPN Gate 官方 · 经前置", viaFront: true }]
      : []),
    { url: listSource, name: "VPN Gate 官方 · 清单策略", viaFront: false },
    ...mirrors,
    {
      name: "GitHub Raw",
      url: "https://raw.githubusercontent.com/GeorgeXie2333/vpngate-list-mirror/main/data/vpngate.csv",
      viaFront: false,
    },
  ];
  const errors: string[] = [];
  for (const source of sources) {
    try {
      const candidates = await load(
        source.viaFront ? front : undefined,
        core,
        helpers,
        source.url,
        true,
        tun,
      );
      if (!candidates.length) throw new Error("无兼容出口");
      return { candidates, source: source.name };
    } catch (error) {
      errors.push(
        source.name +
          "：" +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  throw new Error(
    "所有 VPN Gate 来源均不可用，未更新清单。" +
      errors[0] +
      "。" +
      errors.at(-1),
  );
}

export async function generateVpnGate(
  front: ProxyNode | undefined,
  loadCore: () => Promise<string>,
  helpers: string,
  source = listSource,
  worldwide = false,
  tun = false,
): Promise<Candidate[]> {
  const python = await findPython();
  const work = await mkdtemp(join(tmpdir(), "gungun-vpngate-"));
  try {
    const csv = join(work, "vpngate.csv");
    let countries = ["JP", "KR"];
    const runtime = front
      ? new LocalRuntime(
          loadCore,
          join(work, "proxy"),
          undefined,
          join(helpers, "core-supervisor.cjs"),
          () => "mihomo",
        )
      : undefined;
    try {
      let proxy = "";
      if (front && runtime) {
        const port = await availablePort();
        const egress = await probeEgress(tun);
        await runtime.start(
          { kind: "node", id: front.id },
          [front],
          undefined,
          port,
          egress ? { build: p => ({ ...mihomoConfig([front], undefined, p), ...egress }) } : undefined,
        );
        proxy = "socks5h://127.0.0.1:" + port;
      }
      const { stdout } = !front ? { stdout: await internalRequest("gate",source,{ signal: AbortSignal.timeout(16000) }).then(async response=>{
        if (!response.ok) throw new Error("VPN Gate 清单 HTTP " + response.status);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > maxListBytes) throw new Error("VPN Gate 清单过大");
        return bytes;
      }) } : await exec(
        "/usr/bin/curl",
        [
          "--disable",
          "--silent",
          "--show-error",
          "--fail",
          "--proto",
          "=https",
          "--proxy",
          proxy,
          "--noproxy",
          proxy ? "" : "*",
          "--connect-timeout",
          front ? "10" : "4",
          "--max-time",
          front ? "25" : "8",
          "--max-filesize",
          String(maxListBytes),
          "--user-agent",
          "Mozilla/5.0",
          "--",
          source,
        ],
        {
          encoding: "buffer",
          maxBuffer: maxListBytes,
          timeout: front ? 27000 : 10000,
        },
      ).catch((error: NodeJS.ErrnoException) => {
        throw new Error(
          (front ? "通过「" + front.name + "」" : "直连") +
            "获取 VPN Gate 清单失败" +
            (typeof error.code === "number"
              ? "（curl " + error.code + "）"
              : ""),
        );
      });
      if (worldwide) {
        countries = listCountries(stdout.toString("utf8"));
        if (!countries.length) throw new Error("VPN Gate 清单没有国家信息");
      }
      await writeFile(csv, stdout, { mode: 0o600 });
    } finally {
      await runtime?.stop();
    }

    const output = join(work, "vpngate-jp-kr.yaml");
    // Generator adapted from erick-hj010/vpngate-auto-sub@389459a989b88833c107774815bc1dc923b56984.
    // Parse the downloaded CSV offline. No separate reputation or fallback service is contacted.
    const script = join(helpers, "vpngate-auto-sub", "build_clash.py");
    const { stderr } = await exec(
      python,
      [
        "-I",
        "-S",
        "-X",
        "utf8",
        script,
        "--csv",
        csv,
        "--country",
        countries.join(","),
        ...(worldwide ? ["--all-compatible"] : ["--top-n", "8"]),
        ...(source !== listSource && !front ? ["--public-only"] : []),
        "--tcp-only",
        "--no-ur",
        "--out",
        output,
      ],
      {
        cwd: work,
        env: { VPNGATE_IP_CHECK: "0" },
        maxBuffer: vpnGateMaxBytes,
        timeout: 15000,
      },
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT")
        throw new Error("找不到 Python 3，无法运行 VPN Gate 生成器");
      throw new Error(
        "VPN Gate 返回的清单无法生成可用的 TCP 节点，当前节点池未更新",
      );
    });
    return parseVpnGate(
      await readFile(output, "utf8"),
      stderr,
      countries,
      worldwide ? 4096 : 256,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
