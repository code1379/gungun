import { failedProxyJob, installedHelperPid, predatesInstallation } from "../apps/desktop/src/main/system-proxy";
import { describe, expect, it, vi } from "vitest";
import { readMacProxyServiceStatus, registerMacProxyService } from "../apps/desktop/src/main/macos-registration";

const helper =
  "/Applications/Gungun 测试.app/Contents/MacOS/gungun-proxy-helper";
const result = {
  status: "enabled",
  bundlePath: "/Applications/Gungun 测试.app",
  plistPath:
    "/Applications/Gungun 测试.app/Contents/Library/LaunchDaemons/io.gungun.proxy-helper.plist",
};
describe("主进程系统代理注册边界（原生接口为模拟，非 macOS 授权验收）", () => {
  it.each(["notRegistered", "requiresApproval", "enabled", "notFound", "unknown"])(
    "只读返回当前辅助程序状态 %s",
    (status) => {
      const registerService = vi.fn();
      const readServiceStatus = vi.fn(() => status);
      expect(readMacProxyServiceStatus(helper, "darwin", () => ({ readServiceStatus, registerService }))).toBe(status);
      expect(registerService).not.toHaveBeenCalled();
    },
  );
  it("直接加载 app 外置的 Node-API 模块并调用，支持空格与中文路径", () => {
    const registerService = vi.fn(() => JSON.stringify(result));
    const load = vi.fn(() => ({ registerService }));
    expect(registerMacProxyService(helper, "darwin", load)).toEqual(result);
    expect(load).toHaveBeenCalledWith(
      "/Applications/Gungun 测试.app/Contents/Resources/native/gungun-service-registration.node",
    );
    expect(registerService).toHaveBeenCalledExactlyOnceWith();
  });
  it("待系统批准不误报已授权", () => {
    expect(
      registerMacProxyService(helper, "darwin", () => ({
        registerService: () =>
          JSON.stringify({ ...result, status: "requiresApproval" }),
      })),
    ).toEqual({ ...result, status: "requiresApproval" });
  });
  it("仅在明确请求修复时向原生模块传递修复标记", () => {
    const registerService = vi.fn(() => JSON.stringify(result));
    expect(registerMacProxyService(helper, "darwin", () => ({ registerService }), true)).toEqual(result);
    expect(registerService).toHaveBeenCalledExactlyOnceWith(true);
  });
  it("非 macOS 或开发模式不会加载注册模块", () => {
    const load = vi.fn();
    expect(() => registerMacProxyService(helper, "linux", load)).toThrow(
      "macOS",
    );
    expect(() => registerMacProxyService(undefined, "darwin", load)).toThrow(
      "开发模式",
    );
    expect(load).not.toHaveBeenCalled();
  });
  it("缺失或无法加载的 native 模块报告实际文件和原错误", () => {
    expect(() =>
      registerMacProxyService(helper, "darwin", () => {
        throw new Error("code signature invalid");
      }),
    ).toThrow(/gungun-service-registration\.node；code signature invalid/);
  });
  it("保留原生错误域、错误码和 Bundle 诊断，不改写为文件缺失", () => {
    const message =
      "注册失败 (SMAppServiceErrorDomain:108)；Bundle：/Applications/Gungun.app";
    expect(() =>
      registerMacProxyService(helper, "darwin", () => ({
        registerService: () => {
          throw new Error(message);
        },
      })),
    ).toThrow(message);
  });
  it("未知状态与不完整原生响应不能当作授权成功", () => {
    for (const status of ["notFound", "notRegistered", "unknown", ""]) {
      expect(() =>
        registerMacProxyService(helper, "darwin", () => ({
          registerService: () => JSON.stringify({ ...result, status }),
        })),
      ).toThrow();
    }
    for (const reply of [undefined, "not-json", "{}", '{"status":"enabled"}']) {
      expect(() =>
        registerMacProxyService(helper, "darwin", () => ({
          registerService: () => reply,
        })),
      ).toThrow();
    }
  });
  it("无效模块接口停止流程", () => {
    for (const native of [null, {}, { registerService: "no" }]) {
      expect(() =>
        registerMacProxyService(helper, "darwin", () => native),
      ).toThrow("接口无效");
    }
  });
});

describe("后台助手启动失败的登记修复", () => {
  const local = "/Applications/Gungun.app/Contents/MacOS/gungun-proxy-helper";
  const external = "/Volumes/space-x/Projects/gungun/release/mac-arm64" + local.slice("/Applications".length);
  const failed = `state = spawn scheduled
    last exit code = 78: EX_CONFIG
    "Executable" => "${external}"
    job state = spawn failed`;
  it("识别磁盘挂载前已登记但无法启动的同一助手，支持迁移到应用目录", () => {
    expect(failedProxyJob(failed, external)).toBe(true);
    expect(failedProxyJob(failed, local)).toBe(true);
  });
  it("不移除运行中的服务、其他路径的副本或未知错误的登记", () => {
    expect(failedProxyJob(failed + "\n pid = 123", local)).toBe(false);
    expect(failedProxyJob(failed.replace(external, "/other/app"), local)).toBe(false);
    expect(failedProxyJob(failed.replace("78:", "1:"), local)).toBe(false);
    expect(failedProxyJob(failed.replace("spawn failed", "running"), local)).toBe(false);
  });
});

it("只识别安装目录下属于 Gungun 且早于本次安装启动的后台助手", () => {
  const binary = "/Applications/Gungun.app/Contents/MacOS/gungun-proxy-helper";
  const job = `state = running
    program identifier = Contents/MacOS/gungun-proxy-helper (mode: 2)
    parent bundle identifier = io.gungun.desktop
    pid = 57695`;
  expect(installedHelperPid(job, binary)).toBe("57695");
  expect(installedHelperPid(job, "/tmp" + binary)).toBeUndefined();
  expect(installedHelperPid(job.replace("desktop", "other"), binary)).toBeUndefined();
  const start = "Thu Dec 17 13:40:40 2026";
  const row = start + "     gungun-proxy-helper";
  expect(predatesInstallation(row, Date.parse(start) + 5000)).toBe(true);
  expect(predatesInstallation(row, Date.parse(start) + 999)).toBe(false);
  expect(predatesInstallation(start + " other", Date.now())).toBe(false);
});
