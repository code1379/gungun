import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { mihomoConfig, singboxConfig, type LocalCore } from "@gungun/domain";
import singBoxRelease from "../../../../resources/core-release.json";

const exec = promisify(execFile);

export const coreReleases = {
  "sing-box": singBoxRelease,
  mihomo: { repo: "MetaCubeX/mihomo", version: "1.19.35" },
};

export const localCoreConfig = { "sing-box": singboxConfig, mihomo: mihomoConfig };

export function coreCommand(core: LocalCore, directory: string) {
  const configPath = join(directory, core === "mihomo" ? "config.yaml" : "config.json");
  const args = core === "mihomo" ? ["-d", directory, "-f", configPath] : ["-D", directory, "-c", configPath];
  return {
    configPath,
    check: [core === "mihomo" ? "-t" : "check", ...args],
    start: core === "mihomo" ? args : ["run", "--disable-color", ...args],
    // Mihomo accepts environment overrides for configuration, controller and hooks.
    env: core === "mihomo" ? Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("CLASH_")),
    ) : process.env,
  };
}

export async function checkCoreVersion(path: string, core: LocalCore) {
  const { version } = coreReleases[core];
  const { stdout } = await exec(path, [core === "mihomo" ? "-v" : "version"], {
    timeout: 10000,
    maxBuffer: 65536,
  });
  const prefix = core === "mihomo" ? "Mihomo Meta " : "sing-box version ";
  const expected = `${prefix}${core === "mihomo" ? "v" : ""}${version}`;
  if (!stdout.split(/\r?\n/).some((line) => line === expected || line.startsWith(`${expected} `)))
    throw new Error(`本机核心必须为 ${core} ${version}`);
  return version;
}
