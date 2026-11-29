import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { locateTailscaleCLI, tailscaleCLIPaths } from "../apps/desktop/src/main/tailscale";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Tailscale CLI discovery", () => {
  it("finds the CLI from PATH even when running with a custom app environment", async () => {
    const root = await mkdtemp(join(tmpdir(), "gungun-tailscale-"));
    roots.push(root);
    const binary = join(root, "tailscale");
    await writeFile(binary, "#!/bin/sh\nexit 0\n");
    await chmod(binary, 0o755);

    await expect(locateTailscaleCLI("darwin", root, root)).resolves.toEqual({
      path: binary,
      installed: true,
    });
  });

  it("checks common macOS CLI and app-bundle locations", () => {
    const paths = tailscaleCLIPaths("darwin", "", "/Users/test");
    expect(paths).toContain("/opt/homebrew/bin/tailscale");
    expect(paths).toContain("/usr/local/bin/tailscale");
    expect(paths).toContain("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    expect(paths).toContain("/Users/test/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  });

  it("reports an installed app bundle separately when its CLI is not executable", async () => {
    const root = await mkdtemp(join(tmpdir(), "gungun-tailscale-home-"));
    roots.push(root);
    await mkdir(join(root, "Applications", "Tailscale.app", "Contents"), { recursive: true });

    await expect(locateTailscaleCLI("darwin", "", root, false)).resolves.toEqual({
      path: null,
      installed: true,
    });
  });

  it("reports not installed when neither CLI nor app bundle exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "gungun-tailscale-empty-"));
    roots.push(root);

    await expect(locateTailscaleCLI("darwin", "", root, false)).resolves.toEqual({
      path: null,
      installed: false,
    });
  });
});
