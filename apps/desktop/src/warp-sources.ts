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
  ports: [443],
};

export const dnsOptions = {
  "Cloudflare + Google": ["1.1.1.1", "8.8.8.8"],
  "Cloudflare 双栈": ["1.1.1.1", "2606:4700:4700::1111"],
  Cloudflare: ["1.1.1.1"],
  Google: ["8.8.8.8"],
  Quad9: ["9.9.9.9"],
};
export const sniOptions = [
  "账户默认",
  "随机组合",
  "www.cloudflare.com",
  "www.cloudflareaccess.com",
  "speed.cloudflare.com",
] as const;
export const testUrls = [
  "https://cp.cloudflare.com/generate_204",
  "https://www.google.com/generate_204",
  "https://cloudflare.com/cdn-cgi/trace",
] as const;
export type ExportSettings = {
  dns: keyof typeof dnsOptions;
  sni: (typeof sniOptions)[number];
  url: (typeof testUrls)[number];
  rule: "全部代理" | "中国大陆直连";
  resolution: "fake-ip" | "redir-host";
  cc: "bbr" | "cubic" | "reno";
  interval: number;
  tolerance: number;
};
export const exportDefaults: ExportSettings = {
  dns: "Cloudflare + Google",
  sni: "账户默认",
  url: testUrls[0],
  rule: "全部代理",
  resolution: "fake-ip",
  cc: "bbr",
  interval: 300,
  tolerance: 30,
};
