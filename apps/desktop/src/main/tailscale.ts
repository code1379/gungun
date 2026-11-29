import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface TailscaleCLILocation {
  path: string | null;
  installed: boolean;
}

export function tailscaleCLIPaths(
  platform: NodeJS.Platform = process.platform,
  pathValue = process.env.PATH ?? "",
  home = homedir(),
) {
  const executable = platform === "win32" ? "tailscale.exe" : "tailscale";
  const candidates = pathValue
    .split(delimiter)
    .filter(Boolean)
    .map((directory) => join(directory, executable));

  if (platform === "darwin") {
    candidates.push(
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
      "/opt/local/bin/tailscale",
      join(home, "Applications", "Tailscale.app", "Contents", "MacOS", "Tailscale"),
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    );
  }

  return [...new Set(candidates)];
}

export function tailscaleAppBundlePaths(home = homedir()) {
  return [
    join(home, "Applications", "Tailscale.app"),
    "/Applications/Tailscale.app",
  ];
}

export async function locateTailscaleCLI(
  platform: NodeJS.Platform = process.platform,
  pathValue = process.env.PATH ?? "",
  home = homedir(),
): Promise<TailscaleCLILocation> {
  for (const candidate of tailscaleCLIPaths(platform, pathValue, home)) {
    try {
      await access(candidate, constants.X_OK);
      return { path: candidate, installed: true };
    } catch {
      // Continue through the known CLI locations.
    }
  }

  if (platform === "darwin") {
    for (const appPath of tailscaleAppBundlePaths(home)) {
      try {
        await access(appPath);
        return { path: null, installed: true };
      } catch {
        // The app bundle is not installed at this location.
      }
    }
  }

  return { path: null, installed: false };
}
