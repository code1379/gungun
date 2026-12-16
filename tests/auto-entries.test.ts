import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API } from "../apps/desktop/src/main/api";
import { Store } from "../apps/desktop/src/main/store";
import { preferredIPProbeProfile } from "../apps/desktop/src/main/preferred-ip-probe";
import { nodeSchema, type Task, type Entry } from "../packages/domain/src";

it("一键优选独立选取每个节点延迟最低的入口，跳过固定节点，失败保留原地址", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gungun-entry-"));
  const store = new Store(join(dir, "test.db"));
  try {
    const api = new API(store, () => {}, dir, dir, () => {});
    store.saveTag({id: "m", kind: "manual", name: "m"});
    const verifiedProfiles: Record<string,string> = {};
    for (const id of ["a","b","fixed","failed"]) {
      const node = nodeSchema.parse({id, name:id, protocol:"vless-ws", access:"cdn", port:443, tagId:"m", address:id+".example.com"});
      store.saveNode(node);
      verifiedProfiles[id] = preferredIPProbeProfile(node)!.key;
    }
    const original = {nodeId:"fixed", mode:"fixed", address:"192.0.2.3", profile:verifiedProfiles.fixed};
    store.saveLocal("nodeEntries",[original]);
    store.saveLocal("preferredIPPool",["192.0.2.1","192.0.2.2"].map(address => ({address,verifiedProfiles,speedMBps:5,latencyMs:1,lossRate:0})));
    const mock = vi.spyOn(api.benchmark,"test").mockImplementation(async (subject,[node]) => ({
      kind:"node",subjectId:subject.id,sourceId:"local",testedAt:"",speedMBps:null,
      latencyMs: (node.id === "a") === node.address.endsWith("1") ? 10 : 80, error:node.id === "failed" ? "failed" : null,
    }));
    const task = await api.invoke("autoEntries",undefined) as string;
    await vi.waitFor(() => expect(store.get<Task>("tasks", task).state).toBe("success"));
    expect(mock).toHaveBeenCalledTimes(6);
    const entries = store.local<Entry[]>("nodeEntries")!;
    expect(entries).toHaveLength(3);
    expect(entries).toContainEqual(original);
    expect(entries.find(e => e.nodeId === "a")?.address).toBe("192.0.2.1");
    expect(entries.find(e => e.nodeId === "b")?.address).toBe("192.0.2.2");
    await api.invoke("clearEntry","a");
    expect(store.local<Entry[]>("nodeEntries")?.some(e => e.nodeId === "a")).toBe(false);
    const pool = store.local("preferredIPPool");
    const nodes = store.all("nodes");
    expect(await api.invoke("clearEntries", undefined)).toBe(2);
    expect(store.local("nodeEntries")).toEqual([]);
    expect(store.local("preferredIPPool")).toEqual(pool);
    expect(store.all("nodes")).toEqual(nodes);
    expect(await api.invoke("clearEntries", undefined)).toBe(0);
  } finally {
    store.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
