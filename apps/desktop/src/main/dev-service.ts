import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DevelopmentProxyAdapter } from "./dev-proxy";
import { registrationSchema, type MacProxyServiceStatus } from "./macos-registration";
import { MacProxyAdapter, proxyJobNeedsRepair, ProxyHelperUnavailable, type ProxyAdapter } from "./system-proxy";
import { readMacNetworkServices } from "./network-services";

const exec = promisify(execFile);
const rebuild = "请先运行 pnpm package:mac:dir 构建签名版 Gungun.app，然后重试系统代理。";
const binary = (bundle: string) => join(bundle, "Contents/MacOS/gungun-proxy-helper");

async function verify(bundle: string) {
  for (const path of [bundle, binary(bundle)]) {
    await exec("/usr/bin/codesign", ["--verify", "--strict", path], { timeout: 10000 });
  }
  const { stdout } = await exec("/usr/bin/plutil", [
    "-extract", "CFBundleIdentifier", "raw", join(bundle, "Contents/Info.plist"),
  ]);
  if (stdout.trim() !== "io.gungun.desktop") throw new Error("Gungun.app 标识不匹配");
}

async function register(bundle: string) {
  await verify(bundle);
  const marker = await exec("/usr/bin/plutil", [
    "-extract", "GungunProxyRegistration", "raw", join(bundle, "Contents/Info.plist"),
  ]).catch(() => undefined);
  if (marker?.stdout.trim() !== "1") throw new Error(rebuild);
  const { stdout } = await exec(join(bundle, "Contents/MacOS/Gungun"), ["--register-gungun-proxy"], {
    timeout: 30000, env: { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  });
  const result = registrationSchema.parse(JSON.parse(stdout.trim()));
  if (result.bundlePath !== bundle) throw new Error("辅助程序登记路径不匹配");
  return result;
}

export class DevelopmentService implements ProxyAdapter {
  state: MacProxyServiceStatus = "unknown";
  private active?: ProxyAdapter;
  private selectedBundle?: string;
  private pending?: Promise<ProxyAdapter>;
  private recovery?: ProxyAdapter;
  constructor(
    private bundles: () => string[],
    private legacy: { pending: () => boolean; adapter: ProxyAdapter },
    private validate = verify,
    private create: (bundle: string) => ProxyAdapter = bundle => new MacProxyAdapter(binary(bundle)),
    private enroll = register,
    private needsRepair = proxyJobNeedsRepair,
  ) {}

  // Probe signed clients, never switch backends in the middle of a lease.
  private async connect() {
    const bundles = this.bundles();
    if (!bundles.length) throw new Error(rebuild);
    let valid = false;
    for (const bundle of bundles) {
      try { await this.validate(bundle); } catch { continue; }
      valid = true;
      if (await this.needsRepair(binary(bundle))) {
        this.selectedBundle = bundle;
        break;
      }
      const client = this.create(bundle);
      try {
        await client.request("status");
        this.state = "enabled";
        this.selectedBundle = bundle;
        return client;
      } catch (error) {
        if (!(error instanceof ProxyHelperUnavailable)) throw error;
      }
    }
    if (!valid) throw new Error("未找到签名有效的辅助程序。" + rebuild);
    if (this.state !== "requiresApproval") this.state = "notRegistered";
    throw new ProxyHelperUnavailable("首次开启系统代理时需要批准 Gungun 后台助手");
  }

  tunBinary() { return this.active?.tunBinary?.(); }

  async request<T>(action: string, input: Record<string, unknown> = {}): Promise<T> {
    if (action === "services")
      return this.active ? this.active.request<T>("services") : readMacNetworkServices() as Promise<T>;
    // Only the old user-session helper can safely restore its own snapshot.
    if (this.legacy.pending()) {
      if (!["status", "disable", "acknowledgeConflict"].includes(action))
        throw new Error("请先恢复开发版上次的系统代理设置");
      this.recovery = this.legacy.adapter;
      const result = await this.recovery.request<T>(action, input);
      if (action !== "status" || this.legacy.pending()) return result;
    }
    this.recovery?.close?.();
    this.recovery = undefined;
    // After an upgrade, probe the signed clients again once. Never replay
    // network changes, registration or lease operations.
    let retry = action === "status" && !!this.active;
    for (;;) {
      const connection = this.pending ??= this.connect();
      try {
        this.active = await connection;
        return await this.active.request<T>(action, input);
      } catch (error) {
        const unavailable = error instanceof ProxyHelperUnavailable;
        if (this.pending === connection && (!this.active || unavailable)) {
          if (this.active) {
            this.active.close?.();
            this.selectedBundle = undefined;
          }
          this.pending = undefined;
          this.active = undefined;
        }
        if (!retry || !unavailable) throw error;
        retry = false;
      }
    }
  }

  async authorize() {
    if (this.legacy.pending()) throw new Error("请先恢复开发版上次的系统代理设置");
    const bundle = this.selectedBundle ?? this.bundles()[0];
    if (!bundle) throw new Error(rebuild);
    const result = await this.enroll(bundle);
    this.state = result.status;
    return result;
  }


  close() {
    this.recovery?.close?.();
    this.active?.close?.();
  }
}

export function developmentService(source: string, journal: string) {
  const bundles = () => [
    "/Applications/Gungun.app",
    join(homedir(), "Applications/Gungun.app"),
    join(source, "../../../release/mac-arm64/Gungun.app"),
  ].filter(bundle => existsSync(binary(bundle)));
  return new DevelopmentService(bundles, {
    pending: () => existsSync(join(journal, String(process.getuid!()) + ".json")),
    adapter: new DevelopmentProxyAdapter(source, journal),
  });
}
