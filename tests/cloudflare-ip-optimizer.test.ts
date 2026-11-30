import { describe, expect, it } from "vitest";
import {
  collapseIPv4CIDRs,
  parseCFSTCSV,
  parseCFSTProgress,
  parseIPv4CIDRs,
  validateCFSTContentLength,
  normalizeCFSTDownloadUrl,
} from "../apps/desktop/src/main/cloudflare-ip-optimizer";

describe("Cloudflare IP optimizer", () => {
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

  it("parses CFST progress output", () => {
    expect(parseCFSTProgress("321 / 5955 [====] 可用: 30")).toEqual({
      completed: 321,
      total: 5955,
    });
    expect(parseCFSTProgress("开始下载测速")).toBeNull();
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

  it("requires custom Cloudflare CDN files to be 200-512 MiB", () => {
    expect(validateCFSTContentLength(String(200 * 1024 * 1024), true)).toBe(200 * 1024 * 1024);
    expect(() => validateCFSTContentLength(String(100 * 1024 * 1024), true)).toThrow("至少 200 MiB");
    expect(() => validateCFSTContentLength(String(513 * 1024 * 1024), true)).toThrow("超过 512 MiB");
  });

  it("rejects missing or invalid Content-Length", () => {
    expect(() => validateCFSTContentLength(null, false)).toThrow("Content-Length");
    expect(() => validateCFSTContentLength("chunked", false)).toThrow("Content-Length");
  });
});
