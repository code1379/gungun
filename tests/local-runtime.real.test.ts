import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { createServer as createTLSServer } from "node:https";
import { rootCertificates } from "node:tls";
import { once } from "node:events";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  availablePort,
  LocalRuntime,
  redactLog,
} from "../apps/desktop/src/main/local-runtime";
import { nodeSchema, orderVpnGateExport, parseVpnGate, settingsDefaults, toMihomo, vpnGateConfig, type Chain, type LocalCore } from "../packages/domain/src/index";
import { createCoreReadiness } from "../apps/desktop/src/main/core-readiness";
import { coreCommand } from "../apps/desktop/src/main/local-core";
import { generateVpnGate } from "../apps/desktop/src/main/vpn-gate-generator";
import { testVpnGateExport } from "../apps/desktop/src/main/vpn-gate-export";
import { Benchmark } from "../apps/desktop/src/main/benchmark";
import type { SSH } from "../apps/desktop/src/main/ssh";
const exec = promisify(execFile);
const core =
  process.env.SING_BOX_BINARY ||
  resolve(
    `resources/bin/sing-box-${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`,
  );
const supervisor = resolve("resources/helpers/core-supervisor.cjs");
const target = createServer((_req, res) => {
  res.end("actual-local-proxy");
});

let dir: string;
let originPort: number;
let serverPort: number;
let listenPort: number;
let server: ReturnType<typeof spawn>;
let probe: Awaited<ReturnType<typeof createCoreReadiness>>;
let runtime: LocalRuntime;
const active = { kind: "node" as const, id: "one" };
function node(id = "one") {
  return nodeSchema.parse({
    id,
    name: `node-${id}`,
    protocol: "snell",
    password: "private-snell-secret",
    address: "127.0.0.1",
    port: serverPort,
    tagId: "manual",
  });
}
async function proxyRequest(port: number, protocol: string) {
  const { stdout } = await exec("/usr/bin/curl", [
    "--silent",
    "--fail",
    "--noproxy",
    "",
    "--proxy",
    `${protocol}://127.0.0.1:${port}`,
    "--max-time",
    "5",
    `http://127.0.0.1:${originPort}/`,
  ]);
  return stdout;
}
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gungun-runtime-integration-"));
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  originPort = (target.address() as import("node:net").AddressInfo).port;
  serverPort = await availablePort();
  listenPort = await availablePort();
  const config = {
    inbounds: [
      {
        type: "snell",
        listen: "127.0.0.1",
        listen_port: serverPort,
        psk: "private-snell-secret",
        version: 6,
        mode: "default",
      },
    ],
    outbounds: [{ type: "direct", tag: "direct" }],
    route: { final: "direct" },
  };
  probe = await createCoreReadiness(config);
  await writeFile(join(dir, "server.json"), JSON.stringify(config));
  server = spawn(core, ["run", "-c", join(dir, "server.json")], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let runtimeLog = "";
  server.stderr?.on("data", (b: Buffer) => {
    runtimeLog += b.toString();
  });
  let failed = false;
  server.once("error", () => (failed = true));
  server.once("exit", () => (failed = true));
  await probe
    .wait(() => failed)
    .catch((e) => {
      throw new Error(String(e) + runtimeLog);
    });
  runtime = new LocalRuntime(
    async () => core,
    join(dir, "runtime"),
    () => {},
    supervisor,
    () => `http://127.0.0.1:${originPort}/`,
  );
});
afterAll(async () => {
  await runtime?.stop();
  server?.kill();
  await probe?.close();
  await new Promise<void>((r) => target.close(() => r()));
  await rm(dir, { recursive: true, force: true });
});
describe("本机 sing-box 1.14.4 真实进程", () => {
  it("启动后同一 mixed inbound 支持真实 HTTP 和 SOCKS，配置权限严格", async () => {
    await runtime.start(active, [node()], undefined, listenPort);
    expect(runtime.snapshot().state).toBe("running");
    expect(await proxyRequest(listenPort, "http")).toBe("actual-local-proxy");
    expect(await proxyRequest(listenPort, "socks5h")).toBe(
      "actual-local-proxy",
    );
    const files = await readdir(join(dir, "runtime"));
    expect(files).toHaveLength(1);
    const path = join(dir, "runtime", files[0], "config.json");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, "utf8")).toContain('"listen":"127.0.0.1"');
  });
  it("能力校验错误、配置检查错误和端口占用不会破坏当前代理", async () => {
    const invalid = node("invalid");
    invalid.publicKey = "";
    invalid.protocol = "vless-reality";
    invalid.uuid = "uuid";
    await expect(
      runtime.start(
        { kind: "node", id: "invalid" },
        [invalid],
        undefined,
        listenPort,
      ),
    ).rejects.toThrow("公钥");
    const badConfig = node("bad-config");
    badConfig.protocol = "vless-reality";
    badConfig.uuid = "43756003-c175-4ba4-97f7-11537146b95b";
    badConfig.publicKey = "invalid-reality-public-key";
    await expect(
      runtime.start(
        { kind: "node", id: "bad-config" },
        [badConfig],
        undefined,
        listenPort,
      ),
    ).rejects.toThrow();
    expect(await proxyRequest(listenPort, "socks5h")).toBe(
      "actual-local-proxy",
    );
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    try {
      await expect(
        runtime.start(
          active,
          [node()],
          undefined,
          (blocker.address() as import("node:net").AddressInfo).port,
        ),
      ).rejects.toThrow();
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
    expect(runtime.snapshot().active).toEqual(active);
    expect(await proxyRequest(listenPort, "http")).toBe("actual-local-proxy");
  });
  it("节点切换与双跳链路沿用节点 ID 引用，正式端口保持一致", async () => {
    const chain: Chain = {
      id: "chain",
      name: "two hops",
      nodeIds: ["one", "two"],
    };
    await runtime.start(
      { kind: "chain", id: chain.id },
      [node(), node("two")],
      chain,
      listenPort,
    );
    expect(runtime.snapshot().active).toEqual({ kind: "chain", id: "chain" });
    expect(await proxyRequest(listenPort, "socks5h")).toBe(
      "actual-local-proxy",
    );
    await runtime.start(active, [node()], undefined, listenPort);
  });
  it("运行进程异常退出会通知网络恢复并清理配置文件", async () => {
    let recovered = false;
    runtime.onUnexpected = async () => {
      recovered = true;
    };
    const internal = runtime as unknown as {
      running: { child: ReturnType<typeof spawn> };
    };
    internal.running.child.kill("SIGTERM");
    await expect.poll(() => recovered).toBe(true);
    await expect.poll(() => runtime.snapshot().state).toBe("error");
    await expect
      .poll(async () => (await readdir(join(dir, "runtime"))).length)
      .toBe(0);
    await expect(proxyRequest(listenPort, "http")).rejects.toThrow();
  });
  it("重新启动和停止释放端口；日志不暴露凭据", async () => {
    await runtime.start(active, [node()], undefined, listenPort);
    await runtime.stop();
    expect(await availablePort(listenPort)).toBe(listenPort);
    expect(runtime.snapshot().state).toBe("stopped");
    expect(
      redactLog("password=secret uuid=457b2d26-5b0f-4a1f-bb50-0dbe1a699c67", [
        "secret",
      ]),
    ).not.toContain("secret");
    expect(runtime.snapshot().logs.join("")).not.toContain(
      "private-snell-secret",
    );
  });
});

it.skipIf(!process.env.MIHOMO_BINARY)("真实 mihomo 连接现有 sing-box 节点、双跳和本机测速，失败保留当前代理", async () => {
  const mihomo = resolve(process.env.MIHOMO_BINARY!);
  const resolveCore = async (engine: LocalCore) => engine === "mihomo" ? mihomo : core;
  const origin = `http://127.0.0.1:${originPort}/`;
  let engine: LocalCore = "sing-box";
  const runtime = new LocalRuntime(resolveCore, join(dir, "mihomo-runtime"), undefined, supervisor, () => origin, () => engine);
  const chain: Chain = { id: "mihomo-chain", name: "Two hops", nodeIds: ["one", "two"] };
  try {
    await runtime.start(active, [node()], undefined, listenPort);
    engine = "mihomo";
    await expect(runtime.start(active, [{ ...node(), password: "wrong-password" }], undefined, listenPort))
      .rejects.toThrow("验证失败");
    expect(runtime.snapshot().core).toBe("sing-box");
    expect(await proxyRequest(listenPort, "http")).toBe("actual-local-proxy");

    await runtime.start(active, [node()], undefined, listenPort);
    expect(runtime.snapshot()).toMatchObject({ core: "mihomo", version: "1.19.35" });
    expect(await proxyRequest(listenPort, "http")).toBe("actual-local-proxy");
    expect(await proxyRequest(listenPort, "socks5h")).toBe("actual-local-proxy");
    await runtime.start({ kind: "chain", id: chain.id }, [node(), node("two")], chain, listenPort);
    expect(await proxyRequest(listenPort, "socks5h")).toBe("actual-local-proxy");

    const benchmark = new Benchmark(resolveCore, {} as SSH);
    const measured = await benchmark.measure([node()], undefined, null, {
      ...settingsDefaults, localCore: "mihomo", latencyUrl: origin,
    }, false);
    expect(measured.error).toBeNull();
    expect(measured.latencyMs).toBeGreaterThan(0);
  } finally {
    await runtime.stop();
  }
});

it.skipIf(!process.env.MIHOMO_BINARY)("真实 Mihomo 检查 OpenVPN 配置，仅总出口使用可用的前置兜底", async () => {
  const mihomo = resolve(process.env.MIHOMO_BINARY!);
  const deadPort = await availablePort();
  const profile = {
    frontId: "one", updatedAt: "2026-12-15T00:00:00Z",
    candidates: parseVpnGate(JSON.stringify({ proxies: [{
      name: "JP-offline", type: "openvpn", server: "127.0.0.1", port: deadPort,
      proto: "tcp", username: "vpn", password: "vpn", ca: rootCertificates[0],
      cipher: "AES-128-CBC", "data-ciphers": ["AES-128-CBC"], auth: "SHA1",
    }] })),
  };
  const work = await mkdtemp(join(dir, "vpn-gate-"));
  try {
    for (const exit of ["JP", "auto"] as const) {
      const port = await availablePort();
      const config = vpnGateConfig(profile, node(), exit, port);
      for (const group of config["proxy-groups"]) {
        if (group.type === "fallback") Object.assign(group, { url: `http://127.0.0.1:${originPort}/` });
      }
      const readiness = await createCoreReadiness(config, "mihomo");
      const command = coreCommand("mihomo", work);
      let child: ReturnType<typeof spawn> | undefined;
      try {
        await writeFile(command.configPath, JSON.stringify(config), { mode: 0o600 });
        await exec(mihomo, command.check, { env: command.env, timeout: 10000 });
        child = spawn(mihomo, command.start, { env: command.env, stdio: "ignore" });
        await readiness.wait(() => child?.exitCode !== null);
        if (exit === "JP") {
          await expect(proxyRequest(port, "http")).rejects.toThrow();
        } else {
          await expect.poll(() => proxyRequest(port, "http").catch(() => null), { timeout: 8000 }).toBe("actual-local-proxy");
        }
      } finally {
        if (child && child.exitCode === null && !child.signalCode) {
          const exited = once(child, "exit");
          child.kill();
          await exited;
        }
        await readiness.close();
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

it.skipIf(!process.env.MIHOMO_BINARY)("导出经真实 mihomo 实测后把可连通的双跳节点排到超时节点之前", async () => {
  const deadPort = await availablePort();
  const profile = {
    frontId: "one", updatedAt: "2026-12-15T00:00:00Z",
    candidates: parseVpnGate(JSON.stringify({ proxies: [deadPort, serverPort].map((port, index) => ({
      name: `JP-${index + 1}`, type: "openvpn", server: "127.0.0.1", port,
      proto: "tcp", username: "vpn", password: "vpn", ca: rootCertificates[0],
    })) })),
  };
  const config = vpnGateConfig(profile, node(), "JP");
  // Use two Snell exits with the same dialer topology so the fixture needs no public VPN server.
  config.proxies[1] = { ...toMihomo({ ...node(), port: deadPort }, "VPN Gate JP 1"), "dialer-proxy": "VPN Gate 前置" };
  config.proxies[2] = { ...toMihomo(node(), "VPN Gate JP 2"), "dialer-proxy": "VPN Gate 前置" };
  for (const group of config["proxy-groups"]) {
    if (group.type === "fallback") group.url = `http://127.0.0.1:${originPort}/`;
  }
  const reachable = await testVpnGateExport(config, resolve(process.env.MIHOMO_BINARY!), supervisor);
  expect([...reachable]).toEqual(["VPN Gate 前置", "VPN Gate JP 2"]);
  expect(orderVpnGateExport(config, "JP", reachable)["proxy-groups"].find((group) => group.name === "日本家宽 · 自动切换")?.proxies)
    .toEqual(["VPN Gate JP 2", "VPN Gate JP 1", "REJECT"]);
  const manual = vpnGateConfig({ ...profile, manual: { JP: `127.0.0.1:${deadPort}` } }, node(), "JP");
  manual.proxies = config.proxies;
  expect(() => orderVpnGateExport(manual, "JP", reachable)).toThrow("手动指定的节点未通过测速");
  const automatic = orderVpnGateExport(config, "JP", reachable);
  const frontOnly = structuredClone(automatic);
  const selector = frontOnly["proxy-groups"].find((group) => group.name === "日韩出口选择");
  if (selector?.type !== "select") throw new Error("缺少日韩出口选择器");
  expect(selector.proxies).toContain("VPN Gate 前置");
  selector["default-selected"] = "VPN Gate 前置";
  frontOnly.proxies[2].port = deadPort;
  const work = await mkdtemp(join(dir, "vpn-gate-manual-"));
  try {
    for (const candidate of [manual, automatic, frontOnly]) {
      const port = await availablePort();
      candidate["mixed-port"] = port;
      for (const group of candidate["proxy-groups"]) {
        if (group.type === "fallback") group.url = `http://127.0.0.1:${originPort}/`;
      }
      const readiness = await createCoreReadiness(candidate, "mihomo");
      const command = coreCommand("mihomo", work);
      let child: ReturnType<typeof spawn> | undefined;
      try {
        await writeFile(command.configPath, JSON.stringify(candidate), { mode: 0o600 });
        child = spawn(resolve(process.env.MIHOMO_BINARY!), command.start, { env: command.env, stdio: "ignore" });
        await readiness.wait(() => child?.exitCode !== null);
        if (candidate === manual) await expect(proxyRequest(port, "http")).rejects.toThrow();
        else await expect(proxyRequest(port, "http")).resolves.toBe("actual-local-proxy");
      } finally {
        if (child && child.exitCode === null && !child.signalCode) {
          const stopped = once(child, "exit");
          child.kill();
          await stopped;
        }
        await readiness.close();
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

it.skipIf(!process.env.MIHOMO_BINARY)("通过指定前置拉取 HTTPS 清单并由真实生成器产出日韩 TCP 池", async () => {
  const key = join(dir, "generator-test.key");
  const certificate = join(dir, "generator-test.pem");
  const requestConfig = join(dir, "generator-test.cnf");
  await writeFile(requestConfig, [
    "[req]", "distinguished_name=subject", "prompt=no", "[subject]", "CN=127.0.0.1",
    "[extensions]", "subjectAltName=IP:127.0.0.1", "basicConstraints=CA:TRUE",
  ].join("\n"));
  await exec("/usr/bin/openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", certificate,
    "-days", "1", "-config", requestConfig, "-extensions", "extensions",
  ]);
  const row = (country: string, lastOctet: number, transport: string, speed: number, sessions: number) => {
    const ip = `203.0.113.${lastOctet}`;
    const ovpn = `proto ${transport}\nremote ${ip} 443\ncipher AES-128-CBC\nauth SHA1\n<ca>\n${rootCertificates[0]}\n</ca>\n`;
    return `vpn-${country}-${lastOctet},${ip},${country},100,${speed},${sessions},${Buffer.from(ovpn).toString("base64")}`;
  };
  const csv = [
    "*vpn_servers", "#HostName,IP,CountryShort,Score,Speed,NumVpnSessions,OpenVPN_ConfigData_Base64",
    row("JP", 1, "tcp-client", 300000000, 2), row("KR", 2, "tcp", 180000000, 1),
    row("JP", 3, "udp", 999000000, 0), "*", "",
  ].join("\n");
  let requests = 0;
  const index = createTLSServer({ key: await readFile(key), cert: await readFile(certificate) }, (_req, res) => {
    requests++;
    res.end(csv);
  });
  await new Promise<void>((ready) => index.listen(0, "127.0.0.1", ready));
  const oldBundle = process.env.CURL_CA_BUNDLE;
  const oldNoProxy = process.env.NO_PROXY;
  process.env.CURL_CA_BUNDLE = certificate;
  process.env.NO_PROXY = "*";
  try {
    const url = `https://127.0.0.1:${(index.address() as import("node:net").AddressInfo).port}/api/iphone/`;
    const corePath = async () => resolve(process.env.MIHOMO_BINARY!);
    const helpers = resolve("resources/helpers");
    const result = await generateVpnGate(node(), corePath, helpers, url);
    expect(result.map(({ country, proxy, stats }) => [country, proxy.proto, stats?.speed_mbps, stats?.sessions]))
      .toEqual([["JP", "tcp", 300, 2], ["KR", "tcp", 180, 1]]);
    expect(requests).toBe(1);
    await expect(generateVpnGate({ ...node(), port: await availablePort() }, corePath, helpers, url))
      .rejects.toThrow("获取 VPN Gate 清单失败");
    expect(requests).toBe(1);
  } finally {
    if (oldBundle === undefined) delete process.env.CURL_CA_BUNDLE;
    else process.env.CURL_CA_BUNDLE = oldBundle;
    if (oldNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = oldNoProxy;
    await new Promise<void>((done) => index.close(() => done()));
  }
});

it.skipIf(!process.env.MIHOMO_BINARY || process.platform !== "darwin" || process.arch !== "arm64")(
  "TUN 助手失败后恢复真实 Mihomo 本机监听和流量",
  async () => {
    const client = new LocalRuntime(async () => process.env.MIHOMO_BINARY!,
      join(dir, "tun-rollback"), undefined, supervisor, undefined, () => "mihomo");
    const helper = join(dir, "unavailable-helper");
    await writeFile(helper, "#!/bin/sh\necho 'TUN: 测试助手不可用' >&2\nexit 1\n", { mode: 0o700 });
    try {
      await client.start(active, [node()], undefined, listenPort);
      await expect(client.setTun(active, [node()], undefined, listenPort, undefined, helper))
        .rejects.toThrow("测试助手不可用");
      expect(client.snapshot()).toMatchObject({ state: "running", tun: false });
      expect(await proxyRequest(listenPort, "http")).toBe("actual-local-proxy");
    } finally {
      await client.stop();
    }
  },
);
