import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API } from "../apps/desktop/src/main/api";
import { Store } from "../apps/desktop/src/main/store";
import { defaultPolicy, type Snapshot } from "../packages/domain/src";

it("旧策略自动获得内置规则，运行中批量增加和删除香港节点各重载一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gungun-sync-"));
  const store = new Store(join(dir, "db"));
  try {
    const api = new API(
      store,
      () => {},
      dir,
      dir,
      () => {},
    );
    store.saveSettings({ ...store.settings(), localCore: "mihomo" });
    store.saveTag({ id: "local", kind: "manual", name: "local" });
    const node = {
      id: "jp",
      name: "jp",
      protocol: "anytls",
      port: 8443,
      password: "test",
      address: "127.0.0.1",
      tagId: "local",
    };
    store.saveNode(node);
    const plan = defaultPolicy();
    plan.groups[0].selected = "node:jp";
    store.saveLocal("policy", plan);
    const view = (await api.invoke("snapshot", undefined)) as Snapshot;
    expect(view.policy?.presets?.youtube.target).toBe("region-HK");
    const running = {
      ...api.proxy.runtime.snapshot(),
      state: "running" as const,
      active: { kind: "policy" as const, id: "main" },
    };
    vi.spyOn(api.proxy.runtime, "snapshot").mockReturnValue(running);
    const reload = vi.spyOn(api.proxy, "switch").mockResolvedValue(undefined);
    store.transaction(() => {
      store.saveTag({ id: "sub", kind: "subscription", name: "机场" });
      for (const id of ["hk01", "hk02"])
        store.saveNode({ ...node, tagId: "sub", id, name: id });
    });
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(reload.mock.calls[0][1].map((n) => n.id)).toEqual([
      "jp",
      "hk01",
      "hk02",
    ]);
    store.remove("tags", "sub", true);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2));
    expect(reload.mock.calls[1][1].map((n) => n.id)).toEqual(["jp"]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
