import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isIP } from "node:net";
import type { VPS } from "@gungun/domain";
import { networkInterfaces } from "node:os";
import { createSocket } from "node:dgram";
import { randomBytes } from "node:crypto";

export type TunSSHHost = Pick<VPS, "address" | "sshPort" | "jumpId">;

function sshDirectRules(hosts: TunSSHHost[]) {
  const rules = new Set<string>();
  for (const { address, sshPort, jumpId } of hosts) {
    // Only the first hop is dialed locally. Keep other ports on the same IP routed.
    if (jumpId) continue;
    const family = isIP(address);
    const destination = family
      ? `IP-CIDR${family === 6 ? "6" : ""},${address}/${family === 6 ? 128 : 32},no-resolve`
      : `DOMAIN,${address}`;
    rules.add(`AND,((NETWORK,TCP),(DST-PORT,${sshPort}),(${destination})),DIRECT`);
  }
  return [...rules];
}

const upstream = ["https://1.1.1.1/dns-query", "https://223.5.5.5/dns-query"];
const exec = promisify(execFile);

// ProxyHelper installs more specific routes but leaves the default route intact.
// A destination lookup or system DNS would send the test back through the active proxy.
export async function probeEgress(tun: boolean) {
  if (!tun) return undefined;
  const { stdout } = await exec("/sbin/route", ["-n", "get", "default"], { timeout: 3000 });
  return probeEgressConfig(stdout);
}

export function probeEgressConfig(route: string) {
  const name = /^\s*interface:\s*([\w.-]+)\s*$/m.exec(route)?.[1];
  if (!name || /^(utun|lo)\d+$/.test(name))
    throw new Error("TUN 测速无法确定默认出口网卡，请检查网络或其他 VPN");
  return {
    "interface-name": name,
    dns: {
      enable: true,
      "enhanced-mode": "redir-host",
      nameserver: upstream,
      "proxy-server-nameserver": upstream,
    },
  };
}

// The signed macOS helper owns interface configuration. Mihomo only receives
// the open descriptor, never elevated privileges or persistent access.
export function tunConfig(base: Record<string, unknown>, hosts: TunSSHHost[] = [], warpBinaries: string[] = []) {
  const prior = (base.dns ?? {}) as Record<string, unknown>;
  // system would point back at the tunnel's own supplemental resolver.
  const resolvers = (input: unknown) =>
    Array.isArray(input) && input.length
      ? input.flatMap((server) => (server === "system" ? upstream : [server]))
      : upstream;
  const policy = Object.fromEntries(
    Object.entries(prior["nameserver-policy"] ?? {}).map(
      ([domain, servers]) => [domain, resolvers(servers)],
    ),
  );
  return {
    ...base,
    // Keep the MASQUE transport and its upstream bridge outside their own tunnel.
    rules: [
      ...warpBinaries.map(path => {
        if (/[,\r\n]/.test(path)) throw new Error("TUN 助手路径含不支持的字符");
        return `PROCESS-PATH,${path},DIRECT`;
      }),
      ...sshDirectRules(hosts),
      ...(Array.isArray(base.rules) ? base.rules : []),
    ],
    ipv6: true,
    // Cached browser addresses and encrypted DNS can bypass Fake-IP.
    // Recover the hostname for both rule matching and the upstream dial.
    sniffer: {
      enable: true,
      "parse-pure-ip": true,
      "override-destination": true,
      sniff: { TLS: { ports: [443] }, QUIC: { ports: [443] } },
      "skip-dst-address": [
        "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
        "169.254.0.0/16", "::1/128", "fc00::/7", "fe80::/10",
      ],
    },
    tun: {
      enable: true,
      stack: "gvisor",
      "file-descriptor": 99,
      "auto-route": false,
      "auto-detect-interface": true,
      mtu: 1500,
      "inet6-address": ["fdfe:dcba:9876::1/126"],
      "dns-hijack": ["any:53", "tcp://any:53"],
    },
    dns: {
      ...prior,
      enable: true,
      ipv6: true,
      "enhanced-mode": "fake-ip",
      "fake-ip-range": "198.18.0.1/16",
      // Keep synthetic AAAA answers inside the helper’s 2000::/3 route.
      "fake-ip-range6": "2001:2::1/64",
      "fake-ip-filter": ["+.lan", "+.local", "localhost"],
      nameserver: resolvers(prior.nameserver),
      "nameserver-policy": policy,
      "proxy-server-nameserver": resolvers(prior["proxy-server-nameserver"]),
      "direct-nameserver": resolvers(prior["direct-nameserver"]),
    },
  };
}

// A working mixed-port does not guarantee that the TUN listener started.
// Query the virtual peer directly; an ordinary DNS answer cannot pass.
export function verifyTun() {
  const id = randomBytes(2);
  const label = randomBytes(8).toString("hex");
  const packet = Buffer.concat([
    id,
    Buffer.from("01000001000000000000", "hex"),
    Buffer.from(
      "\x10" + label + "\x07example\x03com\x00\x00\x01\x00\x01",
      "ascii",
    ),
  ]);
  return new Promise<void>((resolve, reject) => {
    const socket = createSocket("udp4");
    let finished = false;
    const send = () => {
      if (
        !finished &&
        Object.entries(networkInterfaces()).some(
          ([name, addresses]) =>
            /^utun\d+$/.test(name) &&
            addresses?.some((a) => a.address === "198.18.0.1"),
        )
      )
        socket.send(packet, 53, "198.18.0.2");
    };
    const retry = setInterval(send, 250);
    const timeout = setTimeout(
      () =>
        finish(
          new Error("TUN 虚拟网卡 DNS 验证失败，请检查其他 VPN 和后台助手"),
        ),
      3000,
    );
    function finish(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearInterval(retry);
      socket.close();
      if (error) reject(error);
      else resolve();
    }
    socket.once("error", finish);
    socket.on("message", (answer, from) => {
      if (
        from.address !== "198.18.0.2" ||
        from.port !== 53 ||
        answer.length < packet.length + 16
      )
        return;
      if (
        answer.subarray(0, 2).equals(id) &&
        answer[2] & 128 &&
        answer.readUInt16BE(6) > 0 &&
        answer.subarray(12, packet.length).equals(packet.subarray(12)) &&
        answer.includes(Buffer.from([0, 4, 198, 18]), packet.length)
      )
        finish();
    });
    send();
  });
}
