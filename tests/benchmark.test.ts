import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import {
  buildCloudflareEdgeProbeArgs,
  parseCloudflareEdgeProbeOutput,
  parseCurlLatencySamples,
  probeTcpEndpoint,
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
