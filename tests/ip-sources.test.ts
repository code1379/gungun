import { beforeEach, expect, it, vi } from "vitest";
import type { DirectScanner } from "../apps/desktop/src/main/ip-direct";
import { defaultScanAddresses, loadCandidateSource } from "../apps/desktop/src/main/cloudflare-ip-optimizer";

const curl = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: curl,
}));

const settings = { addressFamily: "ipv4", customIPList: "", customIPUrl: "" } as const;
const signal = new AbortController().signal;
const direct = vi.fn<DirectScanner["run"]>();
const scanner = { device: "en7", run: direct };
const row = { Index:0, Status:200, Size:20, Body:"192.0.2.0/24", Received:0, Latency:0, Speed:0, Colo:"" };

beforeEach(() => {
  direct.mockReset().mockResolvedValue([row]);
  curl.mockReset().mockImplementation((_file, _args, _options, cb) =>
    cb(null, { stdout: "198.51.100.0/24\n200" }));
});

it("only proxies the built-in GitHub list through the running Gungun port", async () => {
  const result = await loadCandidateSource(settings, scanner, signal, 16666);
  expect(result.lines).toEqual(["192.0.2.0/24", "198.51.100.0/24"]);
  expect(direct).toHaveBeenCalledExactlyOnceWith({ mode:"source", url:"https://www.cloudflare.com/ips-v4" });
  expect(curl).toHaveBeenCalledTimes(1);
  const args = curl.mock.calls[0][1];
  expect(args).toContain("socks5h://127.0.0.1:16666");
  expect(args.at(-1)).toBe("https://raw.githubusercontent.com/XIU2/CloudflareSpeedTest/master/ip.txt");
  expect(args).not.toContain("--location");
});

it("keeps a valid official list if GitHub is unreachable or invalid", async () => {
  curl.mockImplementationOnce((_f,_a,_o,cb) => cb(new Error("timeout")));
  curl.mockImplementationOnce((_f,_a,_o,cb) => cb(null,{ stdout:"invalid\n200" }));
  for (let i = 0; i < 2; i++) {
    const result = await loadCandidateSource(settings, scanner, signal, 16666);
    expect(result.lines).toEqual(["192.0.2.0/24"]);
    expect(result.skipped).toEqual(["GitHub IPv4"]);
  }
});

it("uses the remaining list without a proxy and reports failure when none are valid", async () => {
  direct.mockRejectedValueOnce(new Error("timeout"));
  expect((await loadCandidateSource(settings, scanner, signal)).cfstCIDRCount).toBe(1);
  direct.mockResolvedValue([{...row,Status:0}]);
  await expect(loadCandidateSource(settings,scanner,signal)).rejects.toThrow("所有候选 IP 清单均不可用");
  expect(curl).not.toHaveBeenCalled();
});

it("never sends a custom URL to the proxy or substitutes default ranges", async () => {
  direct.mockRejectedValue(new Error("unavailable"));
  await expect(loadCandidateSource({...settings,customIPUrl:"https://raw.githubusercontent.com/other/list"}, scanner, signal,16666)).rejects.toThrow("unavailable");
  expect(curl).not.toHaveBeenCalled();
  expect(direct).toHaveBeenCalledTimes(1);
});

it("does not convert cancellation into partial success", async () => {
  const controller = new AbortController();
  direct.mockImplementationOnce(async () => { controller.abort(); return [row]; });
  await expect(loadCandidateSource(settings,scanner,controller.signal,16666)).rejects.toMatchObject({name:"AbortError"});
});

it("preserves default IPv4 subnet coverage and previously sampled IPv6 literals", () => {
  const ips = defaultScanAddresses(["104.16.0.0/16", "192.0.2.128/25", "198.51.100.4/32", "2001:db8::1"]);
  expect(ips).toHaveLength(259);
  for (let i = 0; i < 256; i++) expect(ips[i].startsWith("104.16." + i + ".")).toBe(true);
  expect(Number(ips[256].split(".")[3])).toBeGreaterThanOrEqual(128);
  expect(ips.slice(-2)).toEqual(["198.51.100.4", "2001:db8::1"]);
  expect(() => defaultScanAddresses(["0.0.0.0/0"])).toThrow("清单异常");
});
