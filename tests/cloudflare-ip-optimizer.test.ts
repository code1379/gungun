import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { nodeSchema } from "../packages/domain/src/model";
import { preferredIPProbeProfile, probePreferredIP } from "../apps/desktop/src/main/preferred-ip-probe";
import {
  collapseIPv4CIDRs,
  parseCFSTCSV,
  createCFSTProgressReader,
  parseIPv4CIDRs,
  validateCFSTContentLength,
  normalizeCFSTDownloadUrl,
  parseCandidateSource,
  sampleCandidateRanges,
  selectCFSTDownloadCandidates,
  selectVerifiedDownloadCandidates,
  verifiedCandidatesForNode,
} from "../apps/desktop/src/main/cloudflare-ip-optimizer";

describe("Cloudflare IP optimizer", () => {
  const node = nodeSchema.parse({
    id: "edge", name: "Edge", tagId: "manual", address: "edge.example.com",
    protocol: "vless-ws", access: "cdn", port: 443, path: "/ws?tenant=one",
  });

  it("shares results for identical profiles and invalidates them after endpoint changes", () => {
    const first = preferredIPProbeProfile(node)!;
    const second = { ...node, id: "second", name: "Second", address: "104.16.0.2", sni: "edge.example.com" };
    expect(preferredIPProbeProfile(second)?.key).toBe(first.key);
    expect(preferredIPProbeProfile({ ...node, port: 8443 })?.key).not.toBe(first.key);
    const candidates = parseCFSTCSV("IP 地址,已发送,已接收,丢包率,平均延迟,下载速度(MB/s),地区码\n104.16.0.1,4,4,0,80,8.5,HKG");
    const scan = {
      nodeVerification: {
        checkedIPs: 1, eligibleIPs: 1,
        profiles: { edge: first.key, second: first.key },
        passedByIP: { "104.16.0.1": [first.key] },
      },
    };
    expect(verifiedCandidatesForNode(scan, candidates, node)).toEqual(candidates);
    expect(verifiedCandidatesForNode(scan, candidates, second)).toEqual(candidates);
    expect(verifiedCandidatesForNode(scan, candidates, { ...node, path: "/other" })).toEqual([]);
    expect(verifiedCandidatesForNode({ ...scan, nodeVerification: undefined }, candidates, node)).toEqual([]);
  });

  it("measures a shared IP once and reserves capacity for unique passing profiles", () => {
    const candidates = parseCFSTCSV([
      "IP 地址,已发送,已接收,丢包率,平均延迟,下载速度(MB/s),地区码",
      "104.16.0.1,4,4,0,10,0,",
      "104.16.0.2,4,4,0,20,0,",
      "104.24.0.1,4,4,0,100,0,",
    ].join("\n"));
    const selected = selectVerifiedDownloadCandidates(candidates, {
      "104.16.0.1": ["one", "two"], "104.16.0.2": ["one"], "104.24.0.1": ["three"],
    }, 2);
    expect(selected.map(({ address }) => address)).toEqual(["104.16.0.1", "104.24.0.1"]);
  });

  it("dials the candidate IP using the stored port, host and path and requires a valid WS upgrade", async () => {
    const server = createServer((_request, response) => response.writeHead(403).end());
    server.on("upgrade", (request, socket) => {
      if (request.headers.host !== "edge.example.com" || request.url !== "/ws?tenant=one") {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
      }
      const accept = createHash("sha1").update(request.headers["sec-websocket-key"] +
        "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Sec-WebSocket-Accept: " + accept + "\r\n\r\n");
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const port = (server.address() as import("node:net").AddressInfo).port;
      const { connection } = preferredIPProbeProfile({ ...node, tls: false, port })!;
      const signal = new AbortController().signal;
      expect(await probePreferredIP("127.0.0.1", connection, signal)).toBe(true);
      expect(await probePreferredIP("127.0.0.1", { ...connection, path: "/wrong" }, signal)).toBe(false);
      expect(await probePreferredIP("127.0.0.1", { ...connection, host: "other.example.com" }, signal)).toBe(false);
    } finally {
      server.close();
    }
  });
  it("parses and de-duplicates official and CFST IPv4 CIDR lists", () => {
    expect(parseIPv4CIDRs("104.16.0.0/12\n104.16.0.0/12\n172.64.0.0/13")).toEqual([
      "104.16.0.0/12",
      "172.64.0.0/13",
    ]);
  });

  it("rejects invalid IPv4 CIDRs", () => {
    expect(() => parseIPv4CIDRs("300.1.1.1/24")).toThrow("无效 IPv4 CIDR");
    expect(() => parseIPv4CIDRs("104.16.0.0/33")).toThrow("无效 IPv4 前缀长度");
  });

  it("collapses overlapping and adjacent ranges without duplicating addresses", () => {
    expect(collapseIPv4CIDRs(["104.16.0.0/16", "104.16.0.0/17", "104.17.0.0/16"])).toEqual([
      "104.16.0.0/15",
    ]);
  });

  it("parses CFST CSV and sorts candidates by download speed", () => {
    const csv = [
      "IP 地址,已发送,已接收,丢包率,平均延迟,下载速度(MB/s),地区码",
      "104.16.0.1,4,4,0,80,8.5,HKG",
      "104.16.0.2,4,3,0.25,60,3.2,LAX",
      "104.16.0.3,4,4,0,90,12.1,NRT",
    ].join("\n");
    const result = parseCFSTCSV(csv);
    expect(result.map((item) => item.address)).toEqual(["104.16.0.3", "104.16.0.1", "104.16.0.2"]);
    expect(result[0].colo).toBe("NRT");
  });

  it("reads CFST progress frames without line breaks, including split chunks", () => {
    const read = createCFSTProgressReader();
    expect(read("321 / 5955 [---↖__] 可用: 3")).toEqual([]);
    expect(read("0  322 / 5955 [---↙__] 可用: 31  ")).toEqual([
      { completed: 321, total: 5955, available: 30 },
      { completed: 322, total: 5955, available: 31 },
    ]);
    expect(read("开始下载测速（下限：0.00 MB/s, 数量：19, 队列：19）\n")).toEqual([
      { completed: 0, total: 19 },
    ]);
    expect(read("1 / 19 [--↘__]          2 / 19 [---___]          ")).toEqual([
      { completed: 1, total: 19, available: undefined },
      { completed: 2, total: 19, available: undefined },
    ]);
  });

  it("samples a mixed custom list and preserves literal IPv6 addresses", () => {
    const ranges = parseCandidateSource("104.16.0.1 # v4\n2606:4700:0:0::1\n2606:4700::1\n2606:4700::9/126");
    expect(sampleCandidateRanges(ranges, 4)).toEqual(["104.16.0.1"]);
    expect(sampleCandidateRanges(ranges, 6)).toEqual([
      "2606:4700::1", "2606:4700::8", "2606:4700::9", "2606:4700::a", "2606:4700::b",
    ]);
    expect(sampleCandidateRanges(parseCandidateSource("2606:4700::/32"), 6)).toHaveLength(64);
    expect(() => parseCandidateSource("2606:4700::/129")).toThrow("无效的 IP 网段");
  });

  it("accepts IPv6 CSV and deduplicates equivalent addresses in rank order", () => {
    const csv = [
      "IP 地址,已发送,已接收,丢包率,平均延迟,下载速度(MB/s),地区码",
      "2606:4700:0:0:0:0:0:1,4,4,0,80,8.5,HKG",
      "2606:4700::1,4,3,0.25,60,3.2,LAX",
      "104.16.0.3,4,4,0,90,12.1,NRT",
    ].join("\n");
    expect(parseCFSTCSV(csv).map((item) => item.address)).toEqual(["104.16.0.3", "2606:4700::1"]);
  });

  it("balances the 30 download slots across families and rotates through subnets", () => {
    const csv = [
      "IP 地址,已发送,已接收,丢包率,平均延迟,下载速度(MB/s),地区码",
      ...Array.from({ length: 20 }, (_, index) => `104.16.0.${index + 1},4,4,0,${30 + index},0,`),
      "104.24.0.1,4,4,0,150,0,",
      ...Array.from({ length: 20 }, (_, index) => `2606:4700:10::${(index + 1).toString(16)},4,4,0,${50 + index},0,`),
      "2606:4700:20::1,4,4,0,170,0,",
    ].join("\n");
    const eligible = parseCFSTCSV(csv, Infinity);
    expect(eligible).toHaveLength(42);
    const selected = selectCFSTDownloadCandidates(eligible).map((item) => item.address);
    expect(selected).toHaveLength(30);
    expect(selected.filter((address) => address.includes(":"))).toHaveLength(15);
    expect(selected.slice(0, 6)).toEqual([
      "104.16.0.1", "2606:4700:10::1", "104.24.0.1", "2606:4700:20::1",
      "104.16.0.2", "2606:4700:10::2",
    ]);
  });

  it("fills spare slots with the available family", () => {
    const csv = [
      "IP 地址,已发送,已接收,丢包率,平均延迟,下载速度(MB/s),地区码",
      ...Array.from({ length: 35 }, (_, index) => `104.16.0.${index + 1},4,4,0,${30 + index},0,`),
      "2606:4700:20::1,4,4,0,90,0,",
    ].join("\n");
    const eligible = parseCFSTCSV(csv, Infinity);
    const selected = selectCFSTDownloadCandidates(eligible);
    expect(selected).toHaveLength(30);
    expect(selected.filter((item) => item.address.includes(":")).map((item) => item.address)).toEqual(["2606:4700:20::1"]);
    expect(selectCFSTDownloadCandidates(eligible.filter((item) => !item.address.includes(":")))).toHaveLength(30);
  });

  it("short-tests up to 120 candidates, then ranks measured speed within the balanced fine-test pool", () => {
    const csv = [
      "IP 地址,已发送,已接收,丢包率,平均延迟,下载速度(MB/s),地区码",
      ...Array.from({ length: 75 }, (_, index) => `104.16.0.${index + 1},4,4,0,${20 + index},0,`),
      ...Array.from({ length: 75 }, (_, index) => `2606:4700:10::${(index + 1).toString(16)},4,4,0,${40 + index},0,`),
      "104.24.0.1,4,4,0,150,0,",
      "2606:4700:20::1,4,4,0,170,0,",
    ].join("\n");
    const ranked = parseCFSTCSV(csv, Infinity);
    const coarse = selectCFSTDownloadCandidates(ranked, 120);
    expect(coarse).toHaveLength(120);
    const measured = new Map([["104.16.0.21", 9], ["2606:4700:10::25", 8], ["104.24.0.1", 1]]);
    const fine = selectCFSTDownloadCandidates(coarse, 30, measured);
    expect(fine.slice(0, 4).map((item) => item.address)).toEqual([
      "104.16.0.21", "2606:4700:10::25", "104.24.0.1", "2606:4700:20::1",
    ]);
    expect(fine).toHaveLength(30);
    expect(fine.filter((item) => item.address.includes(":"))).toHaveLength(15);
    expect(fine.every((item) => item.speedMBps === 0)).toBe(true);
  });
});


describe("CFST download URL validation", () => {
  it("allows an empty value to keep the upstream default", () => {
    expect(normalizeCFSTDownloadUrl("  ")).toBe("");
  });

  it("normalizes a public HTTPS static-file URL", () => {
    expect(normalizeCFSTDownloadUrl("https://speed.example.com/100mb.bin")).toBe("https://speed.example.com/100mb.bin");
  });

  it("rejects HTTP, embedded credentials, localhost and IP literals", () => {
    expect(() => normalizeCFSTDownloadUrl("http://speed.example.com/file.bin")).toThrow("HTTPS");
    expect(() => normalizeCFSTDownloadUrl("https://user:pass@speed.example.com/file.bin")).toThrow("用户名或密码");
    expect(() => normalizeCFSTDownloadUrl("https://localhost/file.bin")).toThrow("公开域名");
    expect(() => normalizeCFSTDownloadUrl("https://1.1.1.1/file.bin")).toThrow("公开域名");
  });
});


describe("CFST download file size validation", () => {
  it("accepts the built-in Cloudflare Speed Test file size", () => {
    expect(validateCFSTContentLength("99999999", false)).toBe(99999999);
  });

  it("accepts custom HTTPS files from 1 MiB", () => {
    expect(validateCFSTContentLength(String(1024 * 1024), true)).toBe(1024 * 1024);
    expect(() => validateCFSTContentLength("65536", true)).toThrow("至少 1 MiB");
  });

  it("rejects missing or invalid Content-Length", () => {
    expect(() => validateCFSTContentLength(null, false)).toThrow("Content-Length");
    expect(() => validateCFSTContentLength("chunked", false)).toThrow("Content-Length");
  });
});
