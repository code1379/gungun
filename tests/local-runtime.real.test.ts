import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
import { defaultPolicy,compilePolicy,nodeSchema, orderVpnGateExport, parseVpnGate, settingsDefaults, toMihomo, vpnGateConfig, type Chain, type LocalCore } from "../packages/domain/src/index";
import { createCoreReadiness } from "../apps/desktop/src/main/core-readiness";
import { coreCommand } from "../apps/desktop/src/main/local-core";
import { generateVpnGate } from "../apps/desktop/src/main/vpn-gate-generator";
import { testVpnGateExport } from "../apps/desktop/src/main/vpn-gate-export";
import { Benchmark } from "../apps/desktop/src/main/benchmark";
import * as tun from "../apps/desktop/src/main/tun";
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
const vmessId = "dc9f4d0a-11de-41fe-ba38-53bcec54e991";
const vmessPorts = new Map<string, number>();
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
  for (const net of ["tcp", "ws", "grpc"]) vmessPorts.set(net, await availablePort());
  const config = {
    inbounds: [
      ...Array.from(vmessPorts, ([network, port]) => ({
        type: "vmess", tag: "vmess-" + network, listen: "127.0.0.1",
        listen_port: port, users: [{ uuid: vmessId }],
        transport: network === "tcp" ? undefined : network === "ws"
          ? { type: "ws", path: "/test" } : { type: "grpc", service_name: "test" },
      })),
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

it.skipIf(!process.env.MIHOMO_BINARY)("真实 mihomo 连接现有 sing-box 节点、双跳和本机测速，手选不等待远端认证", async () => {
  const mihomo = resolve(process.env.MIHOMO_BINARY!);
  const resolveCore = async (engine: LocalCore) => engine === "mihomo" ? mihomo : core;
  const origin = `http://127.0.0.1:${originPort}/`;
  let engine: LocalCore = "sing-box";
  const runtime = new LocalRuntime(resolveCore, join(dir, "mihomo-runtime"), undefined, supervisor, () => engine);
  const chain: Chain = { id: "mihomo-chain", name: "Two hops", nodeIds: ["one", "two"] };
  try {
    await runtime.start(active, [node()], undefined, listenPort);
    engine = "mihomo";
    await runtime.start(active, [{ ...node(), password: "wrong-password" }], undefined, listenPort);
    expect(runtime.snapshot()).toMatchObject({state:"running",core:"mihomo"});
    await expect(proxyRequest(listenPort,"http")).rejects.toThrow();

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
    row("DE", 4, "tcp", 120000000, 1), ...Array.from({length:12},(_,i)=>row("FR",i+10,"tcp",1000000,1).replace("vpn-FR","public-vpn-FR")), row("JP", 3, "udp", 999000000, 0), "*", "",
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
    const all=await generateVpnGate(node(),corePath,helpers,url,true);
    expect(all.filter(c=>c.country==="FR")).toHaveLength(12);
    expect(all.filter(c=>c.country!=="FR").map(c=>c.country)).toEqual(["DE","JP","KR"]);
  } finally {
    if (oldBundle === undefined) delete process.env.CURL_CA_BUNDLE;
    else process.env.CURL_CA_BUNDLE = oldBundle;
    if (oldNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = oldNoProxy;
    await new Promise<void>((done) => index.close(() => done()));
  }
});

describe.each(["sing-box","mihomo"] as const)("本机分流 · %s",engine=>{
  it.skipIf(engine==="mihomo"&&!process.env.MIHOMO_BINARY)("同一监听端口，域名拒绝，其他请求经已选代理",async()=>{
    const plan=defaultPolicy();
    plan.groups[0].selected="node:one";
    plan.rules=[{id:"rule1",type:"domain",value:"localhost",target:"REJECT"}];
    const client=new LocalRuntime(async()=>engine==="mihomo"?process.env.MIHOMO_BINARY!:core,join(dir,"client-"+engine),undefined,supervisor,()=>engine);
    const port=await availablePort();
    try {
      await client.start({kind:"policy",id:"main"},[node()],undefined,port,{
        build:p=>compilePolicy(plan,{nodes:[node()],chains:[],tags:[]},engine,p,"https://example.com").config
      });
      expect(await proxyRequest(port,"socks5h")).toBe("actual-local-proxy");
      await expect(exec("/usr/bin/curl",["--disable","--silent","--fail","--noproxy","","--proxy",
        "socks5h://127.0.0.1:"+port,"--max-time","4","http://localhost:"+originPort+"/"])).rejects.toThrow();
    } finally { await client.stop(); }
  });
});

it.skipIf(!process.env.MIHOMO_BINARY)("整链快速探测只请求一次，下载超时仍保留延迟", async () => {
  let checks = 0;
  const server = createServer((req, res) => {
    if (req.url === "/delay") {
      checks++;
      setTimeout(()=>res.writeHead(204).end(),25);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    const base = "http://127.0.0.1:" + addr.port;
    const bench = new Benchmark(resolve(process.env.MIHOMO_BINARY!), {} as SSH);
    const result = await bench.measure([node()], undefined, null, {
      ...settingsDefaults, localCore:"mihomo", latencyUrl:base+"/delay", downloadUrl:base+"/hang",
    }, true, undefined, {
      signal: new AbortController().signal, proxyName:"gungun-outbound", downloadTimeoutMs:500, download:(_,run)=>run(),
    });
    expect(checks).toBe(1);
    expect(result.latencyMs).toBeGreaterThan(0);
    expect(result.error).toMatch(/curl: \(28\)|timed out/i);
    expect(result.speedMBps).toBeNull();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it.skipIf(!process.env.MIHOMO_BINARY)("策略启动和切换各构建一次正式配置，无须临时核心或远端连通", async () => {
  const ports:number[]=[];
  let loads=0;
  const runtime=new LocalRuntime(async()=>{loads++;return process.env.MIHOMO_BINARY!},join(dir,"fast-start"),undefined,supervisor,()=>"mihomo");
  const route={build:(listen:number)=>{
    ports.push(listen);
    return {"mixed-port":listen,"bind-address":"127.0.0.1",mode:"rule",rules:["MATCH,REJECT"]};
  }};
  try{
    for(const n of [1,2]){
      await runtime.start({kind:"policy",id:"main"},[],undefined,listenPort,route);
      expect(runtime.snapshot().state).toBe("running");
      expect(loads).toBe(n);
      expect(ports).toEqual(Array(n).fill(listenPort));
    }
  }finally{await runtime.stop()}
});

it.skipIf(!process.env.MIHOMO_BINARY)("通过独立 Unix socket 读取 Mihomo 策略的实际出口，停止后清空",async()=>{
  const runtime=new LocalRuntime(async()=>process.env.MIHOMO_BINARY!,join(dir,"gate-now"),undefined,supervisor,()=>"mihomo");
  const port=await availablePort();
  const route={build:(listen:number)=>({
    "mixed-port":listen,mode:"rule","bind-address":"127.0.0.1",
    proxies:[{name:"policy-jp-gate-0",type:"openvpn",server:"127.0.0.1",port,proto:"tcp",username:"vpn",password:"vpn",ca:rootCertificates[0],cipher:"AES-128-CBC","data-ciphers":["AES-128-CBC"],auth:"SHA1","dialer-proxy":"DIRECT"}],
    "proxy-groups":["url-test","fallback"].map((type,i)=>({name:"policy-"+i,type,proxies:["policy-jp-gate-0"],url:"http://127.0.0.1:"+originPort+"/",interval:300,lazy:true})),
    rules:["MATCH,policy-0"]
  })};
  try{
    await runtime.start({kind:"policy",id:"main"},[],undefined,listenPort,route);
    await expect.poll(()=>runtime.gateSelections()).toEqual({
      "0":{address:"127.0.0.1:"+port,routing:"url-test"},
      "1":{address:"127.0.0.1:"+port,routing:"fallback"},
    });
  }finally{await runtime.stop()}
  expect(await runtime.gateSelections()).toEqual({});
});

for (const engine of ["sing-box", "mihomo"] as const) {
  it.skipIf(engine === "mihomo" && !process.env.MIHOMO_BINARY)(
    engine + " 实际转发 VMess TCP、WS、gRPC 请求", async () => {
      const client = new LocalRuntime(
        async () => engine === "mihomo" ? process.env.MIHOMO_BINARY! : core,
        join(dir, "vmess-" + engine), undefined, supervisor, () => engine,
      );
      try {
        for (const [network, port] of vmessPorts) {
          const vm = nodeSchema.parse({
            ...node(network), protocol: "vmess", password: "", uuid: vmessId,
            port, tls: false, path: "/test",
            vmess: { network, serviceName: "test", cipher: "auto", alterId: 0 },
          });
          await client.start({ kind: "node", id: vm.id }, [vm], undefined, listenPort);
          expect(await proxyRequest(listenPort, "http"), network).toBe("actual-local-proxy");
        }
      } finally {
        await client.stop();
      }
    },
  );
}

it.skipIf(!process.env.MIHOMO_BINARY)("Mihomo 实时出口区分视频和默认节点，无需 VPN Gate", async () => {
  const local = new LocalRuntime(async () => process.env.MIHOMO_BINARY!, join(dir, "live-exits"), undefined, supervisor, () => "mihomo");
  const upstream = createServer();
  upstream.on("connect", (_, socket) => {
    socket.on("error", () => socket.destroy());
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.resume();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  const route = {
    exitLabels: { "path-0": "美国 · us", "path-1": "香港 · hk" },
    build: (listen: number) => ({
      "mixed-port": listen, mode: "rule", "bind-address": "127.0.0.1",
      proxies: ["path-0", "path-1"].map(name => ({ name, type: "http", server: "127.0.0.1", port })),
      "proxy-groups": [{ name: "policy-region-HK", type: "select", proxies: ["path-1"] }],
      rules: ["DOMAIN-SUFFIX,googlevideo.com,policy-region-HK", "MATCH,path-0"],
    }),
  };
  const { connect } = await import("node:net");
  const clients: import("node:net").Socket[] = [];
  try {
    await local.start({ kind: "policy", id: "main" }, [], undefined, listenPort, route);
    for (const host of ["test.googlevideo.com", "www.youtube.com"]) {
      const client = connect(listenPort, "127.0.0.1");
      clients.push(client);
      client.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
      await once(client, "data");
      client.write("local fixture");
    }
    await expect.poll(() => local.serviceConnections()).toEqual({
      state: "running", video: ["香港 · hk"], youtube: ["美国 · us"], ai: [],
    });
  } finally {
    clients.forEach(client => client.destroy());
    await local.stop();
    upstream.close();
  }
  expect((await local.serviceConnections()).state).toBe("stopped");
});

it.skipIf(!process.env.MIHOMO_BINARY || process.platform !== "darwin" || process.arch !== "arm64")(
  "TUN 助手失败后恢复真实 Mihomo 本机监听和流量",
  async () => {
    const client = new LocalRuntime(async () => process.env.MIHOMO_BINARY!,
      join(dir, "tun-rollback"), undefined, supervisor, () => "mihomo");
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

it.skipIf(!process.env.MIHOMO_BINARY)("TUN 规则从缓存 IP 的 TLS 请求恢复 ChatGPT 域名并命中美国组", async () => {
  const { tunConfig } = await import("../apps/desktop/src/main/tun");
  const runtime = new LocalRuntime(async () => process.env.MIHOMO_BINARY!,
    join(dir, "tun-host"), undefined, supervisor, () => "mihomo");
  const upstream = createServer();
  const targets: string[] = [];
  upstream.on("connect", (req, socket) => {
    targets.push(req.url ?? "");
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  try {
    await runtime.start({ kind: "policy", id: "main" }, [], undefined, listenPort, {
      build: listen => {
        // Feed an IP-only connection via SOCKS5 without changing the host routes.
        const config: Record<string, unknown> = tunConfig({
          "mixed-port": listen, "bind-address": "127.0.0.1", mode: "rule",
          proxies: [{ name: "us", type: "http", server: "127.0.0.1", port }],
          "proxy-groups": [{ name: "policy-region-US", type: "select", proxies: ["us"] }],
          rules: ["DOMAIN-SUFFIX,chatgpt.com,policy-region-US", "MATCH,REJECT"],
        });
        delete config.tun;
        return config;
      },
    });
    await expect(exec("/usr/bin/curl", [
      "--noproxy", "", "--proxy", "socks5://127.0.0.1:" + listenPort,
      "--resolve", "chatgpt.com:443:192.0.2.1", "--max-time", "4", "https://chatgpt.com/",
    ])).rejects.toThrow();
    expect(targets).toContain("chatgpt.com:443");
  } finally {
    await runtime.stop();
    upstream.close();
  }
});

it.skipIf(!process.env.MIHOMO_BINARY)("TUN 的 VPS IPv6 管理端口在默认拒绝规则前直连", async () => {
  const { tunConfig } = await import("../apps/desktop/src/main/tun");
  const runtime = new LocalRuntime(async () => process.env.MIHOMO_BINARY!,
    join(dir, "tun-ssh"), undefined, supervisor, () => "mihomo");
  const dnsPort = await availablePort();
  const endpoint = createServer((_req, res) => res.end("direct-ipv6"));
  endpoint.listen(0, "::1");
  await once(endpoint, "listening");
  const sshPort = (endpoint.address() as import("node:net").AddressInfo).port;
  try {
    await runtime.start({ kind: "policy", id: "main" }, [], undefined, listenPort, {
      build: listen => {
        const config: Record<string, unknown> = tunConfig({
          "mixed-port": listen, "bind-address": "127.0.0.1", mode: "rule",
          rules: ["MATCH,REJECT"],
          dns: { listen: "127.0.0.1:" + dnsPort },
        }, [{ address: "::1", sshPort, jumpId: null }]);
        delete config.tun;
        return config;
      },
    });
    const result = await exec("/usr/bin/curl", [
      "--noproxy", "", "--proxy", "socks5://127.0.0.1:" + listenPort,
      "--max-time", "4", "http://[::1]:" + sshPort + "/",
    ]);
    expect(result.stdout).toBe("direct-ipv6");
    const { Resolver } = await import("node:dns/promises");
    const resolver = new Resolver({ timeout: 1000, tries: 1 });
    resolver.setServers(["127.0.0.1:" + dnsPort]);
    expect((await resolver.resolve6("test.example.org"))[0]).toMatch(/^2001:2::/);
    expect((await resolver.resolve4("test.example.org"))[0]).toMatch(/^198\.18\./);
    await expect(proxyRequest(listenPort, "socks5")).rejects.toThrow();
  } finally {
    await runtime.stop();
    endpoint.close();
  }
});

it.skipIf(!process.env.MIHOMO_BINARY)("Mihomo 中国大陆规则匹配域名和双栈地址，保留自定义优先级", async () => {
  const { chinaProviders } = await import("../packages/domain/src/china");
  const client = new LocalRuntime(async () => process.env.MIHOMO_BINARY!,
    join(dir, "cn-rules"), undefined, supervisor, () => "mihomo");
  const upstream = createServer();
  upstream.on("connect", (_req, socket) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nmatched-cn"));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as import("node:net").AddressInfo).port;
  try {
    await client.start({ kind: "policy", id: "main" }, [], undefined, listenPort, {
      build: listen => ({
        "mixed-port": listen, "bind-address": "127.0.0.1", mode: "rule", ipv6: true,
        proxies: [{ name: "cn", type: "http", server: "127.0.0.1", port }],
        "rule-providers": chinaProviders(),
        rules: ["DOMAIN,override.baidu.com,REJECT", "RULE-SET,cn-domain,cn",
          "RULE-SET,cn-ip,cn,no-resolve", "MATCH,REJECT"],
      }),
    });
    const request = (host: string) => exec("/usr/bin/curl", [
      "--disable", "--silent", "--fail", "--noproxy", "", "--proxy",
      "socks5h://127.0.0.1:" + listenPort, "--max-time", "3", "http://" + host + "/",
    ]);
    for (const host of ["www.baidu.com", "223.5.5.5", "[2400:3200::1]"])
      expect((await request(host)).stdout).toBe("matched-cn");
    for (const host of ["override.baidu.com", "example.org", "8.8.8.8"])
      await expect(request(host)).rejects.toThrow();
  } finally {
    await client.stop();
    upstream.close();
  }
});

it.skipIf(!process.env.MIHOMO_BINARY)("TUN 测速配置能通过指定接口完成真实 Mihomo 节点请求", async () => {
  // Both the proxy and HTTP fixture listen on loopback. Substitute only the egress.
  const egress = vi.spyOn(tun, "probeEgress").mockResolvedValue({
    ...tun.probeEgressConfig("interface: en7"),
    "interface-name": "lo0",
  });
  try {
    const bench = new Benchmark(resolve(process.env.MIHOMO_BINARY!), {} as SSH, () => true);
    const result = await bench.measure([node()], undefined, null, {
      ...settingsDefaults, localCore: "mihomo", latencyUrl: "http://127.0.0.1:" + originPort + "/",
    }, false);
    expect(egress).toHaveBeenCalledWith(true);
    expect(result.error).toBeNull();
    expect(result.latencyMs).toBeGreaterThan(0);
  } finally {
    egress.mockRestore();
  }
});
