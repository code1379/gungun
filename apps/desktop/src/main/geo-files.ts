import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { net } from "electron";
import {
  builtinChina,
  type ChinaRules,
  type GeoFilesStatus,
} from "@gungun/domain";
import type { Store } from "./store";

const base =
  "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo";
const storageKey = "geoFilesCN";
type Saved = { rules: ChinaRules; updatedAt: string; digest: string };

function describe(rules: ChinaRules, updatedAt: string | null): GeoFilesStatus {
  const ipv6 = rules.cidrs.filter((c) => c.includes(":")).length;
  return {
    digest: createHash("sha256").update(JSON.stringify(rules)).digest("hex"),
    domains: rules.domains.length,
    ipv4: rules.cidrs.length - ipv6,
    ipv6,
    updatedAt,
  };
}

function validCidr(value: string) {
  const parts = value.split("/");
  const family = isIP(parts[0]);
  return (
    parts.length === 2 &&
    family !== 0 &&
    !value.includes("%") &&
    /^[1-9]\d{0,2}$/.test(parts[1]) &&
    Number(parts[1]) >= 8 &&
    Number(parts[1]) <= (family === 4 ? 32 : 128)
  );
}

function validate(rules: ChinaRules) {
  const { domains, cidrs } = rules;
  if (
    !Array.isArray(domains) ||
    domains.length < 50000 ||
    domains.length > 300000 ||
    !domains.includes("+.cn") ||
    new Set(domains).size !== domains.length ||
    !domains.every(
      (d) =>
        typeof d === "string" &&
        d.length <= 255 &&
        /^\+\.[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(d),
    )
  )
    throw new Error("GeoSite 域名清单格式错误或不完整");
  if (
    !Array.isArray(cidrs) ||
    cidrs.length > 50000 ||
    new Set(cidrs).size !== cidrs.length ||
    !cidrs.every((c) => typeof c === "string" && validCidr(c)) ||
    cidrs.filter((c) => c.includes(":")).length < 500 ||
    cidrs.filter((c) => !c.includes(":")).length < 2000
  )
    throw new Error("GeoIP 清单格式错误或缺少完整的 IPv4、IPv6 网段");
}

async function readList(kind: "geosite" | "geoip", signal: AbortSignal) {
  const url = base + "/" + kind + "/cn.list";
  const options = { signal, redirect: "error", cache: "no-store" } as const;
  const response = await (net?.fetch
    ? net.fetch(url, options).catch((error) => {
        if (signal.aborted) throw error;
        return fetch(url, options);
      })
    : fetch(url, options));
  if (response.status !== 200 || !response.body)
    throw new Error(kind + " 下载失败，HTTP " + response.status);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > (kind === "geosite" ? 6 : 1) * 1024 * 1024)
        throw new Error(kind + " 文件过大");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8").trim().split(/\r?\n/);
}

export class GeoFiles {
  rules = builtinChina;
  status = describe(builtinChina, null);
  private busy = false;

  constructor(private store: Store) {
    try {
      const saved = store.local<Saved>(storageKey);
      if (!saved) return;
      validate(saved.rules);
      const status = describe(saved.rules, saved.updatedAt);
      if (
        saved.digest !== status.digest ||
        !Number.isFinite(Date.parse(saved.updatedAt))
      )
        return;
      this.rules = saved.rules;
      this.status = status;
    } catch {
      // A damaged cache must not prevent offline startup.
    }
  }

  async update(
    install: boolean,
    publish: (next: ChinaRules, save: () => void) => Promise<void>,
  ) {
    if (this.busy) throw new Error("GeoFiles 正在检查更新");
    this.busy = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const [domains, cidrs] = await Promise.all([
        readList("geosite", controller.signal),
        readList("geoip", controller.signal),
      ]);
      clearTimeout(timer);
      const rules = { domains, cidrs };
      validate(rules);
      const next = describe(rules, new Date().toISOString());
      if (next.digest === this.status.digest) return "GeoFiles 已是最新版本";
      if (!install) return "GeoFiles 有可用更新，点击「检查并更新」即可应用";
      await publish(rules, () => {
        this.store.saveLocal(storageKey, {
          rules,
          digest: next.digest,
          updatedAt: next.updatedAt,
        });
        this.rules = rules;
        this.status = next;
      });
      return "GeoFiles 已更新";
    } catch (error) {
      const detail = controller.signal.aborted
        ? "下载超时"
        : error instanceof Error
          ? error.message
          : String(error);
      throw new Error("GeoFiles 更新失败，" + detail);
    } finally {
      clearTimeout(timer);
      controller.abort();
      this.busy = false;
    }
  }
}
