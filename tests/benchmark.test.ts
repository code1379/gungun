import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  Benchmark,
  buildCloudflareEdgeProbeArgs,
  parseCloudflareEdgeProbeOutput,
  parseCurlLatencySamples,
  probeTcpEndpoint,
  wireGuardLatency,
} from "../apps/desktop/src/main/benchmark";

describe("curl real-delay output parser", () => {
  it("parses two successful HTTP samples separated by newlines", () => {
    expect(parseCurlLatencySamples("204 0.120\n204 0.040\n")).toEqual([120, 40]);
  });

  it("supports CRLF and ignores invalid or unsuccessful responses", () => {
    expect(
      parseCurlLatencySamples("500 0.900\r\n204 0.075\r\ninvalid\r\n"),
    ).toEqual([75]);
  });

  it("returns no samples for empty output", () => {
    expect(parseCurlLatencySamples("")).toEqual([]);
  });
});


describe("WireGuard latency sampling", () => {
  it("reopens a failed core only once and keeps the download settings", async () => {
    const bench = new Benchmark("", {} as ConstructorParameters<typeof Benchmark>[1]);
    const measure = vi.spyOn(bench, "measure").mockImplementation(async () => {
      await wireGuardLatency(1000, async () => { throw failure; }, Date.now() + 500);
      throw new Error("unexpected success");
    });
    const node = { protocol: "wireguard", id: "test" } as Parameters<Benchmark["measure"]>[0][number];
    const settings = { timeoutMs: 20000 } as Parameters<Benchmark["measure"]>[3];
    const result = await bench.test(node, [node], null, settings, true);
    expect(measure).toHaveBeenCalledTimes(2);
    expect(measure.mock.calls[1][3]).toBe(settings);
    expect(measure.mock.calls[1][8]).toBeGreaterThan(Date.now());
    expect(result.error).toContain("SSL_connect");
    expect(result.latencyMs).toBeNull();
  });
  const failure = Object.assign(new Error("SSL_connect"), { code: 35, stdout: "000 4.92\n000 0.05\n" });
  it("allows the same tunnel to recover without resetting the timeout", async () => {
    vi.useFakeTimers();
    try {
      const request = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue("204 0.391\n");
      const result = wireGuardLatency(20000, request);
      await vi.advanceTimersByTimeAsync(750);
      expect(await result).toBe("204 0.391\n");
      expect(request.mock.calls).toEqual([[40000], [39250]]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps a valid first response if the second transfer fails", async () => {
    const stdout = "204 0.391\n000 0.01\n";
    const request = vi.fn().mockRejectedValue({ ...failure, stdout });
    expect(await wireGuardLatency(20000, request)).toBe(stdout);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("reports persistent failures and does not retry certificate errors", async () => {
    const request = vi.fn().mockRejectedValue(failure);
    await expect(wireGuardLatency(20000, request)).rejects.toThrow("SSL_connect");
    expect(request).toHaveBeenCalledTimes(2);
    request.mockClear().mockRejectedValue({ code: 60 });
    await expect(wireGuardLatency(20000, request)).rejects.toMatchObject({ code: 60 });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("Snell TCP preflight", () => {
  it("accepts a reachable TCP listener", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test server address");
    try {
      await expect(probeTcpEndpoint("127.0.0.1", address.port)).resolves.toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve()),
      );
    }
  });

  it("reports a closed TCP port", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test server address");
    const port = address.port;
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    );
    await expect(probeTcpEndpoint("127.0.0.1", port, 1000)).rejects.toThrow();
  });
});


describe("Cloudflare Edge HTTP probe", () => {
  const node = {
    address: "cdn.example.com",
    port: 2053,
    sni: "cdn.example.com",
    host: "cdn.example.com",
    tls: true,
    insecure: false,
  } as Parameters<typeof buildCloudflareEdgeProbeArgs>[0];

  it("pins the candidate IP while preserving SNI and Host", () => {
    const args = buildCloudflareEdgeProbeArgs(node, "104.16.1.2", 20000, "probe-123");
    const resolveIndex = args.indexOf("--resolve");
    const proxyIndex = args.indexOf("--proxy");
    expect(args[resolveIndex + 1]).toBe("cdn.example.com:2053:104.16.1.2");
    expect(args).toContain("Host: cdn.example.com");
    expect(args[args.length - 1]).toBe("https://cdn.example.com:2053/?gungun_probe=probe-123");
    expect(args.slice(proxyIndex, proxyIndex + 2)).toEqual(["--proxy", ""]);
    expect(args).toContain("--noproxy");
    expect(args).not.toContain("--location");
  });

  it("parses TCP, TLS and first-byte timings", () => {
    expect(parseCloudflareEdgeProbeOutput("200 0.020 0.050 0.120 0.130")).toEqual({
      httpStatus: 200,
      tcpMs: 20,
      tlsMs: 30,
      ttfbMs: 120,
      totalMs: 130,
    });
  });

  it("preserves non-200 HTTP status for partial reachability", () => {
    expect(parseCloudflareEdgeProbeOutput("429 0.025 0.060 0.090 0.091")?.httpStatus).toBe(429);
  });

  it("preserves SNI and Host for an IPv6 edge", () => {
    const args = buildCloudflareEdgeProbeArgs(node, "2001:db8::9", 5000, "probe");
    expect(args[args.indexOf("--resolve") + 1]).toBe("cdn.example.com:2053:[2001:db8::9]");
    expect(args).toContain("Host: cdn.example.com");
  });

  it("rejects malformed curl timing output and non-IP candidates", () => {
    expect(parseCloudflareEdgeProbeOutput("curl failed")).toBeNull();
    expect(() => buildCloudflareEdgeProbeArgs(node, "example.com", 20000, "probe")).toThrow("IPv4");
  });

  it("uses plain HTTP for non-TLS Argo endpoints", () => {
    const httpNode = { ...node, port: 80, tls: false };
    const args = buildCloudflareEdgeProbeArgs(httpNode, "104.16.1.2", 10000, "probe-http");
    expect(args[args.length - 1]).toBe("http://cdn.example.com/?gungun_probe=probe-http");
    expect(args[args.indexOf("--resolve") + 1]).toBe("cdn.example.com:80:104.16.1.2");
  });
});
