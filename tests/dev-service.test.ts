import { expect, it, vi } from "vitest";
import { DevelopmentService } from "../apps/desktop/src/main/dev-service";
import { ProxyHelperUnavailable, type ProxyAdapter } from "../apps/desktop/src/main/system-proxy";

function setup() {
  let journal = false;
  let loaded = true;
  const legacy = vi.fn(async () => ({ conflict: true }));
  const request = vi.fn(async () => {
    if (!loaded) throw new ProxyHelperUnavailable("unavailable");
    return true;
  });
  const validate = vi.fn(async () => {});
  const enroll = vi.fn(async () => ({
    status: "requiresApproval" as const, bundlePath: "/app", plistPath: "/plist",
  }));
  const service = () => new DevelopmentService(
    () => ["/app"],
    { pending: () => journal, adapter: { request: legacy } as unknown as ProxyAdapter },
    validate, () => ({ request } as unknown as ProxyAdapter), enroll, async () => false,
  );
  return { service, request, validate, enroll, legacy,
    journal: (value: boolean) => { journal = value; },
    loaded: (value: boolean) => { loaded = value; },
  };
}

it("重复开关和开发版重启复用已签名助手", async () => {
  const env = setup();
  for (const service of [env.service(), env.service()]) {
    for (const action of ["status", "enable", "disable", "enable", "disable"])
      await service.request(action);
    expect(service.state).toBe("enabled");
  }
  expect(env.validate).toHaveBeenCalledTimes(2);
  expect(env.enroll).not.toHaveBeenCalled();
  expect(env.legacy).not.toHaveBeenCalled();
});

it("仅读取状态不触发登记，首次批准后重试连接", async () => {
  const env = setup();
  const service = env.service();
  env.loaded(false);
  await expect(service.request("status")).rejects.toThrow(ProxyHelperUnavailable);
  expect(env.enroll).not.toHaveBeenCalled();
  expect((await service.authorize()).status).toBe("requiresApproval");
  env.loaded(true);
  await service.request("status");
  expect(service.state).toBe("enabled");
  expect(env.enroll).toHaveBeenCalledTimes(1);
});

it("签名检查失败时禁止调用助手，不回退到临时授权", async () => {
  const env = setup();
  env.validate.mockRejectedValue(new Error("invalid"));
  await expect(env.service().request("enable")).rejects.toThrow("签名");
  expect(env.request).not.toHaveBeenCalled();
  expect(env.legacy).not.toHaveBeenCalled();
});

it("旧记录处理完成之前只允许原进程恢复，不允许新开关", async () => {
  const env = setup();
  const service = env.service();
  env.journal(true);
  await service.request("status");
  await expect(service.request("enable")).rejects.toThrow("恢复");
  expect(env.request).not.toHaveBeenCalled();
  await service.request("acknowledgeConflict", { confirm: true });
  env.journal(false);
  await service.request("enable");
  expect(env.legacy).toHaveBeenCalledTimes(2);
  expect(env.request).toHaveBeenLastCalledWith("enable", {});
});

it("已连接后从签名助手读取活动网络服务", async () => {
  const env = setup();
  const service = env.service();
  await service.request("status");
  await service.request("services");
  expect(env.request).toHaveBeenLastCalledWith("services");
  expect(env.enroll).not.toHaveBeenCalled();
});

it.runIf(process.env.GUNGUN_CHECK_ACTIVE_SERVICE === "1")("本机已登记助手只读识别主网络", async () => {
  const { developmentService } = await import("../apps/desktop/src/main/dev-service");
  const { resolve } = await import("node:path");
  const { readMacNetworkServices } = await import("../apps/desktop/src/main/network-services");
  const service = developmentService(resolve("native/macos/ProxyHelper.swift"), "/dev/null");
  try {
    await service.request("status");
    expect(service.state).toBe("enabled");
    const list = await service.request<Array<{ active: boolean; id: string }>>("services");
    const active = list.filter(s => s.active);
    expect(active.length).toBe(1);
    expect((await readMacNetworkServices()).some(s => s.active && s.id === active[0].id)).toBe(true);
  } finally {
    service.close();
  }
});

it("升级常驻助手后重新发现匹配的签名客户端，并用它判断 TUN 能力", async () => {
  let upgraded = false;
  const enroll = vi.fn();
  const service = new DevelopmentService(
    () => ["/old", "/new"],
    { pending: () => false, adapter: {} as ProxyAdapter },
    async () => {},
    bundle => ({
      tunBinary: () => bundle + "/helper",
      request: async <T>(action: string) => {
        if (upgraded !== (bundle === "/new")) throw new ProxyHelperUnavailable();
        return (action === "status" || upgraded) as T;
      },
      authorize: enroll,
    }), enroll, async () => false,
  );
  await service.request("status");
  expect(service.tunBinary()).toBe("/old/helper");
  upgraded = true;
  await service.request("status");
  expect(await service.request("tunSupport")).toBe(true);
  expect(service.tunBinary()).toBe("/new/helper");
  expect(enroll).not.toHaveBeenCalled();
});

it.runIf(process.env.GUNGUN_CHECK_TUN_SERVICE === "1")("开发版通过已登记的签名客户端读取 TUN 能力", async () => {
  const { developmentService } = await import("../apps/desktop/src/main/dev-service");
  const { resolve } = await import("node:path");
  const service = developmentService(resolve("native/macos/ProxyHelper.swift"), "/dev/null");
  try {
    await service.request("status");
    expect(await service.request("tunSupport")).toBe(true);
    expect(service.tunBinary()).toMatch(/\/Contents\/MacOS\/gungun-proxy-helper$/);
  } finally {
    service.close();
  }
});
