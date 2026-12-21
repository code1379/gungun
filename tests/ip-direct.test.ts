import { expect, it, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API } from "../apps/desktop/src/main/api";
import { Store } from "../apps/desktop/src/main/store";
import * as direct from "../apps/desktop/src/main/ip-direct";
import { nodeSchema, type Task } from "../packages/domain/src";

afterEach(() => { vi.restoreAllMocks(); });

it("accepts only a macOS physical default interface", () => {
  expect(direct.physicalDevice("route to: default\n  interface: en12\n  flags: 0")).toBe("en12");
  for (const nic of ["utun3","lo0","bridge0","en0,fallback",""])
    expect(() => direct.physicalDevice("interface: "+nic)).toThrow("物理出口");
});

it("cannot fall back to the network if the helper is missing or cancelled", async () => {
  const controller = new AbortController();
  const start = () => direct.runDirect("/missing/ip-direct", "en0", {mode:"latency",addresses:["192.0.2.1"]}, controller.signal);
  await expect(start()).rejects.toThrow("ENOENT");
  controller.abort();
  await expect(start()).rejects.toMatchObject({name:"AbortError"});
});

it("runs all stages directly, including for auto entries, and keeps the report on failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ip-direct-"));
  const store = new Store(join(dir, "test.db"));
  try {
    const api = new API(store, () => {}, dir, dir, () => {});
    store.saveTag({ id:"m",kind:"manual",name:"m" });
    store.saveNode(nodeSchema.parse({id:"a",name:"a",protocol:"vless-ws",access:"cdn",port:443,tagId:"m",address:"edge.example.com"}));
    store.saveLocal("nodeEntries", [{nodeId:"a", mode:"auto", address:"192.0.2.3",profile:"test"}]);
    const proxy = vi.spyOn(api.benchmark,"test").mockRejectedValue(new Error("unexpected proxy"));
    const stages:string[]=[];
    const scanner = vi.spyOn(direct,"directScanner").mockResolvedValue({
      device:"en0",
      async run(job,progress) {
        stages.push(job.mode);
        const row = { Index:0, Status:200, Size:100000000, Body:"192.0.2.1/32", Received:job.mode==="preflight"?65536:4, Latency:10, Speed:7, Colo:"TST" };
        progress?.(row,1);
        return [row];
      }
    });
    const id = await api.invoke("scanCloudflareIPs",undefined) as string;
    await vi.waitFor(()=>expect(store.get<Task>("tasks",id).state).toBe("success"));
    expect(stages).toEqual(["preflight","source","source","latency","ws","latency","download"]);
    expect(proxy).not.toHaveBeenCalled();
    const report = store.local<{latest:{sourceLabel:string}}>("cloudflareIPStatus")!.latest;
    expect(report.sourceLabel).toContain("en0");
    scanner.mockRejectedValue(new Error("物理出口不可用"));
    const failed=api.startCloudflareIPScan("自动扫描 Cloudflare IP 候选池");
    await vi.waitFor(()=>expect(store.get<Task>("tasks",failed).state).toBe("failed"));
    expect(store.local<{latest:unknown}>("cloudflareIPStatus")!.latest).toEqual(report);
    expect(proxy).not.toHaveBeenCalled();
  } finally {
    store.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
