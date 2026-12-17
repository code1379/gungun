import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API } from "../apps/desktop/src/main/api";
import { Store } from "../apps/desktop/src/main/store";

it("仅新增时检测 fq，确认后原子恢复身份和节点，编辑时仍严格校验", async () => {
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
      .mockResolvedValueOnce("null");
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
    expect(await restore()).toEqual({ id: hostId, count: 1 });
    const saved = store.get("vps", hostId);
    expect(saved).toMatchObject({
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
    await api.invoke("sshTest", saved);
    expect(probe).not.toHaveBeenCalled();
    expect(fq.mock.calls.every((c) => c[1] === "export")).toBe(true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
