import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API } from "../apps/desktop/src/main/api";
import { Store } from "../apps/desktop/src/main/store";
import {
  builtinChina,
  defaultPolicy,
  type Snapshot,
} from "../packages/domain/src";

it("GeoFiles 检查不写入，更新同步预览与运行配置，失败回退且重启保留", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gungun-geo-"));
  const store = new Store(join(dir, "db"));
  try {
    const create = () =>
      new API(
        store,
        () => {},
        dir,
        dir,
        () => {},
      );
    const api = create();
    store.saveSettings({ ...store.settings(), localCore: "mihomo" });
    store.saveTag({ id: "local", kind: "manual", name: "local" });
    store.saveNode({
      id: "jp",
      name: "jp",
      protocol: "anytls",
      port: 8443,
      password: "test",
      address: "127.0.0.1",
      tagId: "local",
    });
    const plan = defaultPolicy();
    plan.groups[0].selected = "node:jp";
    store.saveLocal("policy", plan);
    vi.spyOn(api.proxy.runtime, "snapshot").mockReturnValue({
      ...api.proxy.runtime.snapshot(),
      state: "running",
      active: { kind: "policy", id: "main" },
    });
    const reload = vi.spyOn(api.proxy, "switch").mockResolvedValue(undefined);
    const update = (apply: boolean) => api.invoke("updateGeoFiles", apply);
    const matches = (client: API) =>
      client.invoke("matchGeoFiles", "new.example");
    let domains = builtinChina.domains.join("\n");
    let ips = builtinChina.cidrs.join("\n");
    vi.stubGlobal(
      "fetch",
      async (url: string) =>
        new Response(String(url).includes("/geoip/") ? ips : domains),
    );
    expect(await update(true)).toContain("已是最新");
    domains += "\n+.new.example";
    expect(await update(false)).toContain("可用更新");
    expect(reload).not.toHaveBeenCalled();
    expect(await matches(api)).toBe(false);
    reload.mockRejectedValueOnce(new Error("内核拒绝"));
    await expect(update(true)).rejects.toThrow("内核拒绝");
    expect(await matches(api)).toBe(false);
    expect(await update(true)).toContain("已更新");
    expect(await matches(api)).toBe(true);
    expect(await matches(create())).toBe(true);
    const route = reload.mock.calls.at(-1)![4];
    if (!route || !("build" in route)) throw new Error("缺少配置");
    expect(JSON.stringify(route.build(7890))).toContain("+.new.example");
    const snapshot = (await api.invoke("snapshot", undefined)) as Snapshot;
    expect(snapshot.geoFiles?.domains).toBe(builtinChina.domains.length + 1);
    expect(await update(true)).toContain("已是最新");
    ips = ips
      .split("\n")
      .filter((ip) => !ip.includes(":"))
      .join("\n");
    await expect(update(true)).rejects.toThrow("GeoIP");
    domains = "<html>bad gateway</html>";
    await expect(update(true)).rejects.toThrow("GeoSite");
    expect(reload).toHaveBeenCalledTimes(2);
    expect(await matches(create())).toBe(true);
    store.saveLocal("geoFilesCN", { rules: null });
    expect(await matches(create())).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
