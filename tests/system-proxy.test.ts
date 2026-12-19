import { describe, expect, it, vi } from "vitest";
import {
  ProxyController,
  ProxyHelperUnavailable,
  type ProxyAdapter,
  type SystemProxyStatus,
} from "../apps/desktop/src/main/system-proxy";
import type {
  LocalRuntime,
  RuntimeStatus,
} from "../apps/desktop/src/main/local-runtime";
function fixture() {
  const calls: string[] = [];
  let state: RuntimeStatus["state"] = "stopped";
  let tun = false;
  const runtime = {
    setTun: vi.fn(async (...args: unknown[]) => { tun = !!args[5]; state = "running"; }),
    initialize: async () => {},
    onUnexpected: async () => {},
    snapshot: () => ({
      state, tun,
      port: 10808,
      active: { kind: "node", id: "node" },
    }),
    start: vi.fn(async () => {
      calls.push("core-start");
      state = "running";
    }),
    stop: vi.fn(async () => {
      tun = false;
      calls.push("core-stop");
      state = "stopped";
    }),
  };
  let status: SystemProxyStatus = {
    enabled: false,
    conflict: false,
    port: 0,
    serviceId: "",
    error: "",
  };
  const adapter: ProxyAdapter = {
    tunBinary: () => "/test/helper",
    authorize: async () => ({ status: "enabled", bundlePath: "/test/Gungun.app", plistPath: "/test/daemon.plist" }),
    request: async <T>(action: string) => {
      calls.push(action);
      if (action === "status") return status as T;
      if (action === "services")
        return [
          { id: "usb", name: "USB LAN", active: false, proxies: {} },
          {
            id: "wifi",
            name: "Wi-Fi",
            active: true,
            proxies: {
              ProxyAutoConfigEnable: 1,
              ProxyAutoConfigURLString: "https://example.com/pac",
              ExceptionsList: ["localhost"],
            },
          },
        ] as T;
      if (action === "enable")
        status = {
          enabled: true,
          conflict: false,
          port: 10808,
          serviceId: "wifi",
          error: "",
        };
      if (action === "disable")
        status = {
          enabled: false,
          conflict: false,
          port: 0,
          serviceId: "",
          error: "",
        };
      return true as T;
    },
  };
  return {
    runtime,
    calls,
    adapter,
    controller: new ProxyController(
      runtime as unknown as LocalRuntime,
      adapter,
    ),
    conflict: () => {
      status.conflict = true;
    },
  };
}
const active = { kind: "node" as const, id: "node" };
describe("系统代理事务编排（模拟辅助程序，不能替代 macOS 实机验收）", () => {
  it("启动时只为失联的旧助手修复一次，等待新进程响应", async () => {
    const f = fixture();
    f.adapter.repairStale = vi.fn().mockResolvedValue(true);
    const request = vi.spyOn(f.adapter, "request");
    request.mockRejectedValueOnce(new ProxyHelperUnavailable("旧版本"))
      .mockRejectedValueOnce(new ProxyHelperUnavailable("启动中"));
    await f.controller.initialize();
    expect(f.controller.snapshot().error).toBe("");
    expect(request).toHaveBeenCalledTimes(3);
    await f.controller.initialize();
    expect(f.adapter.repairStale).toHaveBeenCalledTimes(1);
    expect(f.runtime.start).not.toHaveBeenCalled();
  });
  it("诊断仅检测连接，手动修复后重新验证", async () => {
    const f = fixture();
    const authorize = vi.spyOn(f.adapter, "authorize");
    vi.spyOn(f.adapter, "request").mockRejectedValueOnce(new ProxyHelperUnavailable("无法连接"));
    expect(await f.controller.checkHelper()).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
    await f.controller.authorize();
    expect(authorize).toHaveBeenCalledWith(true, true);
    expect(await f.controller.checkHelper()).toBe(true);
    expect(f.controller.snapshot().error).toBe("");
  });
  it("首次打开会请求辅助程序授权，等待批准时保持关闭，批准后可再次开启", async () => {
    const f = fixture();
    const request = f.adapter.request.bind(f.adapter);
    let approved = false;
    f.adapter.request = async <T>(action: string, input?: Record<string, unknown>) => {
      if (action === "status" && !approved) throw new ProxyHelperUnavailable("无法连接");
      return request<T>(action, input);
    };
    const registration = await f.adapter.authorize();
    const authorize = vi.spyOn(f.adapter, "authorize").mockResolvedValue({ ...registration, status: "requiresApproval" });
    await expect(f.controller.enable(active, [], undefined, 10808)).resolves.toBe("requiresApproval");
    expect(f.controller.snapshot().enabled).toBe(false);
    expect(f.runtime.start).not.toHaveBeenCalled();
    expect(f.calls).not.toContain("enable");

    approved = true;
    await expect(f.controller.enable(active, [], undefined, 10808)).resolves.toBe("enabled");
    expect(authorize).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.controller.snapshot().enabled).toBe(true);
    await f.controller.shutdown();
  });
  it("注册立即生效时一次点击即可开启", async () => {
    const f = fixture();
    vi.spyOn(f.adapter, "request").mockRejectedValueOnce(new ProxyHelperUnavailable("无法连接"));
    const authorize = vi.spyOn(f.adapter, "authorize");
    await expect(f.controller.enable(active, [], undefined, 10808)).resolves.toBe("enabled");
    expect(authorize).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.controller.snapshot().enabled).toBe(true);
    await f.controller.shutdown();
  });
  it("授权后助手仍未加载时不启动核心或写网络设置", async () => {
    const f = fixture();
    vi.spyOn(f.adapter, "request").mockRejectedValue(new ProxyHelperUnavailable("无法连接"));
    const authorize = vi.spyOn(f.adapter, "authorize");
    await expect(f.controller.enable(active, [], undefined, 10808)).rejects.toThrow("macOS 已允许辅助程序，但仍无法连接");
    expect(authorize).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.runtime.start).not.toHaveBeenCalled();
    expect(f.calls).not.toContain("enable");
  });
  it("自动选中主网络服务；先启动核心再设置网络，关闭时先恢复网络", async () => {
    const f = fixture();
    const request = vi.spyOn(f.adapter, "request");
    await f.controller.enable(active, [], undefined, 10808);
    expect(request).toHaveBeenCalledWith("enable", { serviceId: "wifi", port: 10808 });
    expect(f.calls.indexOf("core-start")).toBeLessThan(
      f.calls.indexOf("enable"),
    );
    await f.controller.disable();
    expect(f.calls.indexOf("disable")).toBeLessThan(
      f.calls.indexOf("core-stop"),
    );
    expect(f.controller.snapshot().enabled).toBe(false);
  });
  it("首次查询主网络为空时等到主服务出现再启动", async () => {
    const f = fixture();
    const request = f.adapter.request.bind(f.adapter);
    let attempts = 0;
    f.adapter.request = async <T>(action: string, input?: Record<string, unknown>) => {
      if (action === "services" && ++attempts === 1)
        return [{ id: "usb", name: "USB", active: false, proxies: {} }] as T;
      return request<T>(action, input);
    };
    await expect(f.controller.enable(active, [], undefined, 10808)).resolves.toBe("enabled");
    expect(attempts).toBe(2);
    expect(f.runtime.start).toHaveBeenCalledTimes(1);
    await f.controller.disable();
  });
  it("未找到主网络服务时不启动核心或写入系统代理", async () => {
    const f = fixture();
    const request = f.adapter.request.bind(f.adapter);
    f.adapter.request = async <T>(action: string, input?: Record<string, unknown>) =>
      action === "services" ? [] as T : request<T>(action, input);
    await expect(f.controller.enable(active, [], undefined, 10808)).rejects.toThrow("活动网络服务");
    expect(f.runtime.start).not.toHaveBeenCalled();
    expect(f.calls).not.toContain("enable");
  });
  it("独立运行核心被系统代理复用，关闭系统代理不停止独立核心", async () => {
    const f = fixture();
    await f.controller.start(active, [], undefined, 10808);
    await f.controller.enable(active, [], undefined, 10808, "wifi");
    await f.controller.disable();
    expect(f.runtime.start).toHaveBeenCalledTimes(1);
    expect(f.runtime.stop).not.toHaveBeenCalled();
    await f.controller.shutdown();
  });
  it("核心启动失败不写系统设置", async () => {
    const f = fixture();
    f.runtime.start.mockRejectedValueOnce(new Error("port in use"));
    await expect(
      f.controller.enable(active, [], undefined, 10808, "wifi"),
    ).rejects.toThrow("port in use");
    expect(f.calls).not.toContain("enable");
  });
  it("非活动服务和外部修改冲突不会被覆盖", async () => {
    const f = fixture();
    await expect(
      f.controller.enable(active, [], undefined, 10808, "usb"),
    ).rejects.toThrow("活动");
    expect(f.runtime.start).not.toHaveBeenCalled();
    f.conflict();
    await expect(
      f.controller.enable(active, [], undefined, 10808, "wifi"),
    ).rejects.toThrow("冲突");
    expect(f.calls).not.toContain("enable");
  });
  it("设置一半失败时请求完整恢复；回滚失败明确报告并保留核心", async () => {
    const f = fixture();
    const base = f.adapter.request.bind(f.adapter);
    f.adapter.request = async (action, input) => {
      if (action === "enable") throw new Error("partial write");
      if (action === "disable") throw new Error("PAC restore failed");
      return base(action, input);
    };
    await expect(
      f.controller.enable(active, [], undefined, 10808, "wifi"),
    ).rejects.toThrow(/partial write.*回滚失败.*PAC restore failed/);
    expect(f.runtime.stop).not.toHaveBeenCalled();
    expect(f.controller.snapshot().error).toContain("PAC restore failed");
  });
  it("核心崩溃请求辅助程序恢复，启动时恢复旧应用会话", async () => {
    const f = fixture();
    await f.controller.enable(active, [], undefined, 10808, "wifi");
    await f.runtime.onUnexpected();
    expect(f.controller.snapshot().enabled).toBe(false);
    await f.controller.enable(active, [], undefined, 10808, "wifi");
    await f.controller.initialize();
    expect(f.controller.snapshot().enabled).toBe(false);
    await f.controller.shutdown();
  });
  it("系统代理运行中重启核心先申请切换宽限，完成后恢复监测", async () => {
    const f = fixture();
    await f.controller.enable(active, [], undefined, 10808, "wifi");
    f.calls.splice(0);
    await f.controller.start(active, [], undefined, 10808);
    expect(f.calls).toEqual(["beginSwitch", "core-start", "endSwitch"]);
    await f.controller.shutdown();
  });
  it("辅助程序返回不可读状态时不写入网络设置", async () => {
    const f = fixture();
    f.adapter.request = async <T>() => ({ enabled: true }) as T;
    await expect(
      f.controller.enable(active, [], undefined, 10808, "wifi"),
    ).rejects.toThrow();
    expect(f.runtime.start).not.toHaveBeenCalled();
  });
});

describe("TUN 与系统代理", () => {
  it("互斥，关闭 TUN 时释放随模式启动的核心", async () => {
    const { controller, runtime } = fixture();
    await controller.enableTun(active, [], undefined, 10808);
    expect(runtime.setTun).toHaveBeenCalledWith(active, [], undefined, 10808, undefined, "/test/helper");
    await expect(controller.enable(active, [], undefined, 10808)).rejects.toThrow("请先关闭 TUN");
    await controller.disableTun(() => { throw new Error("无需目标"); });
    expect(runtime.stop).toHaveBeenCalledOnce();
    await controller.enable(active, [], undefined, 10808);
    await expect(controller.enableTun(active, [], undefined, 10808)).rejects.toThrow("请先关闭系统代理");
    await controller.disable();
  });
  it("保留独立监听，目标失效时也能关闭 TUN", async () => {
    const { controller, runtime } = fixture();
    await controller.start(active, [], undefined, 10808);
    await controller.enableTun(active, [], undefined, 10808);
    await controller.disableTun(() => [active, [], undefined, 10808]);
    expect(runtime.snapshot()).toMatchObject({ state: "running", tun: false });
    await controller.enableTun(active, [], undefined, 10808);
    await expect(controller.disableTun(() => { throw new Error("目标已删除"); })).rejects.toThrow("已关闭 TUN");
    expect(runtime.snapshot()).toMatchObject({ state: "stopped", tun: false });
  });
  it("助手过旧或等待批准时不打断已有核心", async () => {
    const { controller, runtime, adapter } = fixture();
    await controller.start(active, [], undefined, 10808);
    adapter.tunBinary = undefined;
    await expect(controller.enableTun(active, [], undefined, 10808)).rejects.toThrow("更新");
    adapter.request = async () => { throw new ProxyHelperUnavailable(); };
    adapter.authorize = async () => ({ status: "requiresApproval", bundlePath: "/test", plistPath: "/test" });
    expect(await controller.enableTun(active, [], undefined, 10808)).toBe("requiresApproval");
    expect(runtime.setTun).not.toHaveBeenCalled();
    expect(runtime.stop).not.toHaveBeenCalled();
  });
});
