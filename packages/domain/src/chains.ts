import type { Chain, ProxyNode } from "./model";
export function validateChain(chain: Chain, nodes: ProxyNode[]): ProxyNode[] {
  if (chain.nodeIds.length < 2) throw new Error("链式代理至少需要两跳");
  if (new Set(chain.nodeIds).size !== chain.nodeIds.length)
    throw new Error("链路存在重复节点");
  const ordered = chain.nodeIds.map((id) => {
    const n = nodes.find((x) => x.id === id);
    if (!n) throw new Error(`链路引用的节点已删除：${id}`);
    return n;
  });
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].masque || (ordered[i].id.startsWith("warp-") && ordered[i].address === "127.0.0.1"))
      throw new Error("本机 WARP 仅支持作为链路第一跳。需要 WARP 出口时，请在 VPS 安装 WARP 并选择协议出站");
    if (["hysteria2", "tuic", "wireguard"].includes(ordered[i].protocol))
      throw new Error(
        `第 ${i + 1} 跳使用 ${ordered[i].protocol}，需要 UDP 拨号；当前链路仅验证 TCP 拨号，请选择 VLESS、AnyTLS 或 Snell 出口`,
      );
    if (
      ["hysteria2", "tuic"].includes(ordered[i - 1].protocol) &&
      ordered[i].protocol.startsWith("vless")
    )
      throw new Error(
        `第 ${i} → ${i + 1} 跳：当前 sing-box 1.14.4 的 ${ordered[i - 1].protocol} → ${ordered[i].protocol} 实测下载不稳定，暂不支持；请改用 AnyTLS / Snell 中间跳，或使用 TCP 第一跳`,
      );
  }
  return ordered;
}
