export const dnsPresets = [
  ["标准 IPv6 · Cloudflare", "2606:4700:4700::1111, 2606:4700:4700::1001"],
  ["标准 IPv6 · Google", "2001:4860:4860::8888, 2001:4860:4860::8844"],
  ["DNS64 · ZTVI 美国", "2602:fc59:b0:9e::64"],
  ["DNS64 · ZTVI 美国备用", "2602:fc59:11:1::64"],
  ["DNS64 · nat64.net 美国", "2a01:4ff:f0:9876::1"],
  ["DNS64 · level66 德国主", "2001:67c:2960::64"],
  ["DNS64 · level66 德国备", "2001:67c:2960::6464"],
  ["DNS64 · nat64.net 英国", "2a00:1098:2c::1"],
  ["DNS64 · nat64.net 荷兰", "2a00:1098:2b::1"],
  ["DNS64 · nat64.net 德国", "2a01:4f8:c2c:123f::1"],
  ["DNS64 · nat64.net 芬兰", "2a01:4f9:c010:3f02::1"],
  ["DNS64 · Trex 芬兰", "2001:67c:2b0::4, 2001:67c:2b0::6"],
] as const;

// Keep the .conf draft authoritative even while other fields are incomplete.
export function dnsEditor(config: string) {
  const newline = config.includes("\r\n") ? "\r\n" : "\n";
  const lines = config.split(/\r?\n/);
  const entries = new Map<number, string>();
  let start = -1;
  for (const [i, line] of lines.entries()) {
    const code = line.split(/[;#]/, 1)[0];
    if (code.trim().startsWith("[")) {
      if (start >= 0) break;
      if (/^\[interface\]$/i.test(code.trim())) start = i;
    } else if (start >= 0 && /^\s*dns\s*=/i.test(code)) {
      entries.set(i, code.replace(/^\s*dns\s*= ?/i, ""));
    }
  }
  const value = [...entries.values()].join(", ");
  const normalized = value
    .split(",")
    .map((s) => s.trim())
    .join(", ");
  return {
    value,
    disabled: start < 0,
    preset:
      dnsPresets.find(([, addresses]) => addresses === normalized)?.[1] ??
      (value ? "custom" : ""),
    update(input: string) {
      if (start < 0) return config;
      const addresses = input.replaceAll("，", ",");
      const field = addresses ? ["DNS = " + addresses] : [];
      const first = entries.keys().next().value;
      return lines
        .flatMap((line, i) => {
          if (!entries.has(i))
            return i === start && first === undefined
              ? [line, ...field]
              : [line];
          const comment = line.match(/[;#].*$/)?.[0];
          return [...(comment ? [comment] : []), ...(i === first ? field : [])];
        })
        .join(newline);
    },
  };
}
