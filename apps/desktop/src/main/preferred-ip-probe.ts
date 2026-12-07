import { createHash, randomBytes } from "node:crypto";
import { request as requestHTTP } from "node:http";
import { request as requestHTTPS } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import { preferredIPConnection, type ProxyNode } from "@gungun/domain";

type Connection = NonNullable<ReturnType<typeof preferredIPConnection>>;

export function withPreferredAddress(node: ProxyNode, address: string): ProxyNode {
  if (node.protocol !== "vless-ws" || node.access === "direct")
    throw new Error("优选 IP 仅可用于 CDN 或 Argo 的 VLESS + WS 节点");
  const sni = node.sni || node.host || node.address;
  return { ...node, sni, host: node.host || sni, address };
}

export function preferredIPProbeProfile(node: ProxyNode) {
  const connection = preferredIPConnection(node);
  if (!connection) return null;
  const key = createHash("sha256").update(JSON.stringify(connection)).digest("hex");
  return { key, connection };
}

export async function probePreferredIP(
  address: string, connection: Connection, signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  try {
    return await new Promise<boolean>((resolve) => {
      const key = randomBytes(16).toString("base64");
      const expected = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      const options = {
        hostname: address,
        port: connection.port,
        path: connection.path,
        agent: false as const,
        signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
        headers: {
          Host: connection.host,
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": key,
          "Sec-WebSocket-Version": "13",
        },
      };
      const request = connection.tls
        ? requestHTTPS({
          ...options,
          servername: isIP(connection.sni) ? "" : connection.sni,
          checkServerIdentity: (_host, certificate) => checkServerIdentity(connection.sni, certificate),
          rejectUnauthorized: !connection.insecure,
        })
        : requestHTTP(options);
      request.once("upgrade", (response, socket) => {
        socket.destroy();
        resolve(response.statusCode === 101 &&
          response.headers.upgrade?.toLowerCase() === "websocket" &&
          response.headers["sec-websocket-accept"] === expected);
      });
      request.once("response", (response) => {
        response.destroy();
        resolve(false);
      });
      request.once("error", () => resolve(false));
      request.end();
    });
  } catch {
    // An invalid node path or header cannot complete a WebSocket handshake.
    return false;
  }
}
