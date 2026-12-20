export const warpSources = {
  warp4: "https://masque.pages.dev/endpoint/3rd/warp-ipv4.txt",
  zt4: "https://masque.pages.dev/endpoint/3rd/zt-ipv4.txt",
  warp6: "https://masque.pages.dev/endpoint/3rd/warp-ipv6.txt",
  zt6: "https://masque.pages.dev/endpoint/3rd/zt-ipv6.txt",
  usque: "https://github.com/GeorgeXie2333/usque-app",
  submit: "https://masque.pages.dev/#endpoint",
};
export const warpPorts = [443, 4443, 8443, 8095, 500, 1701, 4500];
export type WarpOptions = {
  ipv6: boolean;
  third4: boolean;
  third6: boolean;
  ports: number[];
};
export const defaultWarpOptions: WarpOptions = {
  ipv6: false,
  third4: false,
  third6: false,
  ports: warpPorts.slice(0, 4),
};

export const dnsOptions = {
  "Cloudflare + Google": ["1.1.1.1", "8.8.8.8"],
  "DoH · Cloudflare + Google": [
    "https://1.1.1.1/dns-query",
    "https://8.8.8.8/dns-query",
  ],
  "DoT · Cloudflare + Google": ["tls://1.1.1.1", "tls://8.8.8.8"],
  "Cloudflare + Google IPv4 + IPv6": [
    "1.1.1.1",
    "8.8.8.8",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
  ],
  "Cloudflare 双栈": ["1.1.1.1", "2606:4700:4700::1111"],
  Cloudflare: ["1.1.1.1"],
  Google: ["8.8.8.8"],
  Quad9: ["9.9.9.9"],
  "Cloudflare + Quad9": ["1.1.1.1", "9.9.9.9"],
  "Cloudflare 主用 + 备用": ["1.1.1.1", "1.0.0.1"],
  "Cloudflare + Google + Quad9": ["1.1.1.1", "8.8.8.8", "9.9.9.9"],
  "Cloudflare 1.0.0.1": ["1.0.0.1"],
  "Google 8.8.4.4": ["8.8.4.4"],
  "Quad9 149.112.112.112": ["149.112.112.112"],
  "Cloudflare IPv6": ["2606:4700:4700::1111"],
  "Google IPv6": ["2001:4860:4860::8888"],
};
export const sniOptions = [
  "账户默认",
  "随机组合",
  "www.cloudflare.com",
  "www.cloudflareaccess.com",
  "speed.cloudflare.com",
  "api.cloudflare.com",
  "cdnjs.cloudflare.com",
  "cloudflare.dev",
  "research.cloudflare.com",
  "www.microsoft.com",
  "www.apple.com",
  "www.bing.com",
  "www.oracle.com",
  "cdn.jsdelivr.net",
  "www.speedtest.net",
  "consumer-masque.cloudflareclient.com",
  "zt-masque.cloudflareclient.com",
] as const;
export const randomSni = sniOptions.slice(2, -2);
export const ruleOptions = [
  "Loyalsoldier Geo + MRS 混合",
  "MetaCubeX Geo Lite + MRS 混合",
  "DustinWin Geo + MRS 混合",
  "MetaCubeX Geo 四件套 + MRS 混合",
  "Loyalsoldier Geo GitHub + MRS 混合",
  "全部代理",
  "中国大陆直连",
] as const;
export const ccOptions = ["bbr", "cubic", "reno", "new_reno", "bbr3"] as const;
export function usesIPv6(dns: string[], hosts: string[]) {
  return [...dns, ...hosts].some(
    (host) => host.includes(":") && !host.includes("://"),
  );
}
export const testUrls = [
  "https://cp.cloudflare.com/generate_204",
  "https://www.google.com/generate_204",
  "https://cloudflare.com/cdn-cgi/trace",
] as const;
export type ExportSettings = {
  dns: keyof typeof dnsOptions;
  sni: (typeof sniOptions)[number];
  url: (typeof testUrls)[number];
  rule: (typeof ruleOptions)[number];
  resolution: "fake-ip" | "redir-host";
  cc: (typeof ccOptions)[number];
  interval: number;
  tolerance: number;
};
export const exportDefaults: ExportSettings = {
  dns: "Cloudflare + Google",
  sni: "随机组合",
  url: testUrls[0],
  rule: ruleOptions[0],
  resolution: "fake-ip",
  cc: "bbr",
  interval: 300,
  tolerance: 30,
};
