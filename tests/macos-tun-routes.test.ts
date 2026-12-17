import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("macOS TUN 覆盖 IPv4 单播，同时保留 Darwin 默认路由查询和回环地址", () => {
  const swift = readFileSync("native/macos/ProxyHelper.swift", "utf8");
  const prefixes = [...swift.matchAll(/"(\d+)\.0\.0\.0\/(\d+)"/g)];
  const coverage = Array<number>(256).fill(0);
  for (const [, start, bits] of prefixes) {
    const size = 2 ** (8 - Number(bits));
    expect(Number(start) % size).toBe(0);
    for (let i = Number(start); i < Number(start) + size; i++) coverage[i]++;
  }
  // An unscoped 0/1 route breaks interface-bound IPv4 sockets even when
  // Fake-IP DNS and IPv6 destinations are reachable through the tunnel.
  expect(coverage).toEqual(Array.from({ length: 256 }, (_, i) =>
    i === 0 || i === 127 || i >= 224 ? 0 : 1,
  ));
});

it("macOS TUN 接管 IPv6 Fake-IP 所在的全球单播网段，保留默认路由查询", () => {
  const swift = readFileSync("native/macos/ProxyHelper.swift", "utf8");
  expect(swift).toContain('"-inet6", "2000::/3", "-interface", device');
  expect(swift).not.toContain('"-inet6", "::/0"');
});
