import * as os from "node:os";
import * as dgram from "node:dgram";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { tunConfig, verifyTun } from "../apps/desktop/src/main/tun";
vi.mock("node:os", () => ({ networkInterfaces: vi.fn() }));
vi.mock("node:dgram", () => ({ createSocket: vi.fn() }));

it("TUN 使用助手提供的网卡，保留规则和独立 DNS 出口且不污染普通配置", () => {
  const routed = ["https://1.1.1.1/dns-query#HK"];
  const base = {
    rules: ["MATCH,HK"],
    dns: {
      nameserver: routed,
      "nameserver-policy": { "a.test": ["system"], "b.test": routed },
    },
  };
  const config = tunConfig(base);
  expect(config.tun).toMatchObject({
    enable: true,
    "file-descriptor": 99,
    "auto-route": false,
  });
  expect(config).toHaveProperty("rules", base.rules);
  expect(config.dns.nameserver).toEqual(routed);
  expect(config.dns["nameserver-policy"]["b.test"]).toEqual(routed);
  expect(JSON.stringify(config.dns)).not.toContain("system");
  expect(base).not.toHaveProperty("tun");
  expect(base.dns["nameserver-policy"]["a.test"]).toEqual(["system"]);
});

it("只有虚拟对端返回匹配的 Fake-IP 应答才通过验证", async () => {
  const close = vi.fn();
  const socket = new EventEmitter();
  const send = vi.fn();
  vi.mocked(os.networkInterfaces).mockReturnValue({
    utun8: [{ address: "198.18.0.1" } as os.NetworkInterfaceInfo],
  });
  vi.mocked(dgram.createSocket).mockReturnValue(
    Object.assign(socket, { close, send }) as unknown as dgram.Socket,
  );
  try {
    const validation = verifyTun();
    const question = Buffer.from(send.mock.calls[0][0]);
    question.writeUInt16BE(0x8180, 2);
    question.writeUInt16BE(1, 6);
    const answer = Buffer.concat([
      question,
      Buffer.from("c00c000100010000003c0004c6120005", "hex"),
    ]);
    socket.emit("message", answer, { address: "127.0.0.1", port: 53 });
    expect(close).not.toHaveBeenCalled();
    socket.emit("message", answer, { address: "198.18.0.2", port: 53 });
    await validation;
    expect(close).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
  }
});
