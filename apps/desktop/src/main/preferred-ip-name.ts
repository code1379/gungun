import type { CloudflareIPCandidate } from "@gungun/domain";

// Cloudflare ingress codes for commonly used cities.
// https://developers.cloudflare.com/network-interconnect/locations/
export const cityNames: Readonly<Record<string, string>> = {
  AKL: "奥克兰",
  AMS: "阿姆斯特丹",
  ARN: "斯德哥尔摩",
  ATL: "亚特兰大",
  BKK: "曼谷",
  BOM: "孟买",
  BOS: "波士顿",
  CDG: "巴黎",
  DFW: "达拉斯",
  DUB: "都柏林",
  DXB: "迪拜",
  EWR: "纽瓦克",
  FRA: "法兰克福",
  GRU: "圣保罗",
  HKG: "香港",
  HNL: "檀香山",
  IAD: "阿什本",
  ICN: "首尔",
  IST: "伊斯坦布尔",
  JNB: "约翰内斯堡",
  KIX: "大阪",
  KUL: "吉隆坡",
  LAX: "洛杉矶",
  LHR: "伦敦",
  MAD: "马德里",
  MEL: "墨尔本",
  MIA: "迈阿密",
  MRS: "马赛",
  MXP: "米兰",
  NRT: "东京",
  ORD: "芝加哥",
  SEA: "西雅图",
  SFO: "旧金山",
  SIN: "新加坡",
  SJC: "圣何塞",
  SYD: "悉尼",
  TPE: "台北",
  VIE: "维也纳",
  WAW: "华沙",
  YYZ: "多伦多",
  ZRH: "苏黎世",
};

export function preferredIPName(nodeName: string, ip: CloudflareIPCandidate, duplicate?: number) {
  const colo = ip.colo.trim().toUpperCase();
  const city = /^[A-Z]{3}$/.test(colo) ? cityNames[colo] ?? `未知机房（${colo}）` : "未知机房";
  const suffix = ` · ${city} · ${ip.speedMBps.toFixed(2)} MB/s${duplicate ? ` (${duplicate})` : ""}`;
  const prefix = nodeName.slice(0, 120 - suffix.length).replace(/[\uD800-\uDBFF]$/, "");
  return prefix + suffix;
}
