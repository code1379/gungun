import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cloudflare } from "../apps/desktop/src/main/cloudflare";
import { API } from "../apps/desktop/src/main/api";
import { Store } from "../apps/desktop/src/main/store";

it("新增和编辑都检测 fq，同一身份正常保存，恢复失败原子回滚", async () => {
  const dir = mkdtempSync(join(tmpdir(), "recover-"));
  const store = new Store(join(dir, "test.db"));
  try {
    const api = new API(
      store,
      () => {},
      dir,
      dir,
      () => {},
    );
    const draft = {
      id: randomUUID(),
      name: "new",
      address: "localhost",
      publicAddress: "localhost",
      kind: "public",
      namespace: "abcde",
      auth: "password",
      password: "local",
      username: "root",
    };
    const hostId = randomUUID();
    const config = {
      schemaVersion: 1,
      hostId,
      hostName: "hk",
      namespace: "hk001",
      kind: "nat",
      publicAddress: "example.org",
      zoneName: "example.org",
      services: [{ id: "one", password: "hidden" }],
    };
    const node = {
      id: hostId + ":one:direct",
      name: "hk",
      protocol: "anytls",
      address: "example.org",
      port: 443,
      source: "vps",
      vpsId: hostId,
      serviceId: "one",
      tagId: "vps-" + hostId,
    };
    vi.spyOn(api.ssh, "test").mockResolvedValue({ latencyMs: 1, output: "ok" });
    const probe = vi
      .spyOn(api.ssh, "run")
      .mockResolvedValue(JSON.stringify(config))
      .mockResolvedValueOnce("GUNGUN_NO_FQ");
    const fq = vi
      .spyOn(api.ssh, "fq")
      .mockResolvedValue({ schemaVersion: 1, hostId, nodes: [node] });
    expect(await api.invoke("sshTest", draft)).toMatchObject({
      recovery: null,
    });
    const { recovery } = (await api.invoke("sshTest", draft)) as {
      recovery: unknown;
    };
    expect(recovery).toMatchObject({ name: "hk", hostId, serviceCount: 1 });
    expect(await api.invoke("saveVps", draft)).toEqual({ recovery });
    expect(store.all("vps")).toHaveLength(0);
    probe.mockRejectedValueOnce(new Error("SSH 超时"));
    await expect(api.invoke("saveVps", draft)).rejects.toThrow("SSH 超时");
    probe.mockResolvedValueOnce("null");
    await expect(api.invoke("saveVps", draft)).rejects.toThrow();
    expect(store.all("vps")).toHaveLength(0);
    expect(JSON.stringify(recovery)).not.toContain("hidden");
    expect(fq).not.toHaveBeenCalled();
    const restore = () =>
      api.invoke("recoverVps", { draft, expected: recovery });
    probe.mockResolvedValueOnce(
      JSON.stringify({ ...config, hostId: randomUUID() }),
    );
    await expect(restore()).rejects.toThrow("已变化");
    fq.mockResolvedValueOnce({
      schemaVersion: 1,
      hostId,
      nodes: [{ ...node, tagId: "other" }],
    });
    await expect(restore()).rejects.toThrow("不属于");
    expect(store.all("vps")).toHaveLength(0);
    expect(store.all("tags")).toHaveLength(0);
    store.saveSettings({ cloudflareEmail: "user@example.org", cloudflareKey: "fixture" });
    const zone = { id: "zone", name: "example.org", account: { id: "account", name: "test" } };
    const zones = vi.spyOn(Cloudflare.prototype, "zones").mockResolvedValue([zone]);
    expect(await restore()).toEqual({ id: hostId, count: 1 });
    const saved = store.get("vps", hostId);
    expect(saved).toMatchObject({
      zoneId: "zone",
      zoneName: "example.org",
      accountId: "account",
      name: "hk",
      address: "localhost",
      password: "local",
      kind: "nat",
      namespace: "hk001",
      publicAddress: "example.org",
    });
    expect(store.all("nodes")).toHaveLength(1);
    await expect(restore()).rejects.toThrow("已存在");
    probe.mockClear();
    await expect(api.invoke("sshCheck", hostId)).resolves.toBe(true);
    expect(probe).toHaveBeenCalledExactlyOnceWith(saved, "true", "", 10000);
    probe.mockRejectedValueOnce(new Error("SSH unavailable"));
    await expect(api.invoke("sshCheck", hostId)).rejects.toThrow("SSH unavailable");
    probe.mockClear();
    await api.invoke("sshTest", saved);
    await api.invoke("saveVps", saved);
    expect(probe).toHaveBeenCalledTimes(2);
    probe.mockResolvedValueOnce("GUNGUN_NO_FQ");
    await api.invoke("saveVps", draft);
    expect(store.all("vps")).toHaveLength(2);
    const remote = randomUUID();
    const changed = { ...config, zoneName: "", hostId: remote, namespace: draft.namespace, hostName: "us02" };
    probe.mockResolvedValue(JSON.stringify(changed));
    const preview = await api.invoke("saveVps", draft) as { recovery: unknown };
    expect(preview.recovery).toMatchObject({ hostId: remote });
    expect(await api.invoke("sshTest", draft)).toMatchObject(preview);
    expect(store.get("vps", draft.id)).toBeDefined();
    store.saveVps({ ...draft, id: randomUUID(), namespace: "jump1", jumpId: draft.id });
    const updated = { ...node, host: "anytls-direct.abcde.example.org", id: remote + ":one:direct", vpsId: remote, tagId: "vps-" + remote };
    fq.mockResolvedValueOnce({schemaVersion:1, hostId:remote, nodes:[{...updated,tagId:"wrong"}]})
      .mockResolvedValueOnce({schemaVersion:1, hostId:remote, nodes:[updated]});
    const confirm = () => api.invoke("recoverVps", { draft, expected: preview.recovery });
    await expect(confirm()).rejects.toThrow("不属于");
    expect(store.get("vps", draft.id)).toBeDefined();
    zones.mockRejectedValueOnce(new Error("offline"));
    expect(await confirm()).toEqual({id:remote,count:1});
    expect(store.get("vps", remote)).toMatchObject({ zoneName: "example.org", zoneId: "" });
    zones.mockResolvedValueOnce([zone, { ...zone, id: "other" }]);
    await api.restoreZoneBindings();
    expect(store.get("vps", remote)).toMatchObject({ zoneId: "" });
    await api.invoke("zones", undefined);
    expect(store.get("vps", remote)).toMatchObject({ zoneId: "zone", accountId: "account" });
    await api.invoke("saveVps", { ...store.get<object>("vps", remote), zoneUnbound: true, zoneId: "", zoneName: "", accountId: "" });
    await api.restoreZoneBindings();
    expect(store.get("vps", remote)).toMatchObject({ zoneId: "", zoneName: "" });
    expect(store.all("vps")).toHaveLength(3);
    expect(store.all("vps")).toContainEqual(expect.objectContaining({jumpId:remote}));
    expect(store.get("nodes",updated.id)).toMatchObject({vpsId:remote});
    expect(() => store.get("vps",draft.id)).toThrow();
    expect(fq.mock.calls.every((c) => c[1] === "export")).toBe(true);
  } finally {
    vi.restoreAllMocks();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
