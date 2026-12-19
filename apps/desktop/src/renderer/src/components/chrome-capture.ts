import { isSiteTracker, siteHost, type CapturedSite } from "@gungun/domain";
import { z } from "zod";

const prefix = "gungun-tab-v1:";
const rows = z
  .array(
    z
      .object({
        host: z.string().max(253),
        kinds: z
          .array(z.enum(["主站", "接口", "媒体资源", "嵌入页面", "静态资源"]))
          .min(1)
          .max(5),
        requests: z.number().int().positive().max(10000000),
      })
      .strict(),
  )
  .min(1)
  .max(500);

export function parseChromeCapture(text: string): CapturedSite[] | undefined {
  if (!text.startsWith(prefix)) return;
  try {
    if (text.length > 200000) throw new Error();
    const seen = new Set<string>();
    return rows
      .parse(JSON.parse(text.slice(prefix.length)))
      .map((row, index) => {
        const { host, kinds } = row;
        if (
          siteHost(host) !== host ||
          seen.has(host) ||
          kinds.includes("主站") !== (index === 0)
        )
          throw new Error();
        seen.add(host);
        const filtered = index !== 0 && isSiteTracker(host);
        return { ...row, filtered, selected: !filtered };
      });
  } catch {
    throw new Error(
      "Chrome 采集内容无效或超过 500 个域名，请从普通网页重新复制。",
    );
  }
}
