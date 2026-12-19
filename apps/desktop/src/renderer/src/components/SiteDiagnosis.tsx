import { parseChromeCapture } from "./chrome-capture";
import { SitePicker } from "./SitePicker";
import { useState, useEffect, useRef } from "react";
import { Activity } from "lucide-react";
import {
  existingSiteRule,
  siteHost,
  siteKind,
  type ProbeStatus,
  siteBatchRule,
  summarizeSites,
  type CapturedSite,
  siteStats,
  type SiteResult,
  type Policy,
} from "@gungun/domain";
import { useApp } from "../api";
import { Badge, Button, Input, Checkbox } from "./ui";

function connectionReport(samples: number[], status: ProbeStatus[] = []) {
  const tls = status.flatMap((s) => (s.tlsMs === undefined ? [] : [s.tlsMs]));
  const codes = [
    ...new Set(
      status.flatMap((s) =>
        s.code ? ["HTTP " + s.code] : [s.error ?? "未响应"],
      ),
    ),
  ];
  const first = siteStats(samples);
  if (!status.length)
    return first ? first.median + " ms" : "节点启动失败或未完成测试";
  return [
    "本机 TCP " + status.filter((s) => s.tcp).length + "/3",
    tls.length ? "隧道及 TLS " + siteStats(tls)?.median + " ms" : "TLS 未完成",
    first ? "首字节 " + first.median + " ms" : "未收到 HTTP 响应",
    codes.join(" / "),
  ].join(" · ");
}

export function SiteDiagnosis({
  initial,
  plan,
  busy,
  draft,
  save,
}: {
  initial?: string;
  plan: Policy;
  busy: boolean;
  draft: boolean;
  save: (plan: Policy, activate: boolean) => Promise<boolean>;
}) {
  const { call } = useApp();
  const [input, setInput] = useState(initial ?? "");
  const [includeExternal, setIncludeExternal] = useState(false);
  const [active, setActive] = useState<string[]>([]);
  const [pending, setPending] = useState<"list" | "capture" | "test">();
  const [fromChrome, setFromChrome] = useState(false);
  const [captured, setCaptured] = useState<CapturedSite[]>([]);
  const [results, setResults] = useState<SiteResult[]>([]);
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState("");
  const captureId = useRef("");
  const mediaId = useRef("");
  const clearMedia = () => {
    if (mediaId.current)
      void call("clearSiteMedia", mediaId.current).catch(() => {});
    mediaId.current = "";
  };
  const stop = useRef(false);
  const disabled = busy || !!pending;
  const visible = captured.filter((c) => !c.filtered);
  const filtered = captured.filter((c) => c.filtered);
  const selected = captured.filter((c) => c.selected).map((c) => c.host);
  const change = (value: string) => {
    clearMedia();
    setInput(value);
    setFromChrome(false);
    setCaptured([]);
    setResults([]);
    setMessage("");
  };
  useEffect(
    () => () => {
      stop.current = true;
      clearMedia();
      if (captureId.current)
        void call("stopSiteCapture", captureId.current).catch(() => {});
    },
    [call],
  );
  const read = async (op: "list" | "capture" | "test") => {
    if (disabled) return;
    setPending(op);
    setMessage("");
    stop.current = false;
    try {
      if (op === "list") {
        const list = await call<string[]>("activeSites");
        setActive(list);
        if (!list.length) setMessage("当前没有可选的 HTTPS 代理连接。");
        return;
      }
      const host = siteHost(input);
      setResults([]);
      if (op === "capture") {
        clearMedia();
        const url = input.trim();
        setInput(host);
        setFromChrome(false);
        setCaptured([]);
        captureId.current = crypto.randomUUID();
        const sites = await call<CapturedSite[]>("captureSites", {
          url,
          id: captureId.current,
        });
        mediaId.current = captureId.current;
        if (stop.current) clearMedia();
        setCaptured(sites);
        return;
      }
      setInput(host);
      const targets = captured.length ? selected : [host];
      if (!targets.length || targets.length > 500)
        throw new Error("请选择 1 至 500 个域名");
      const batch: SiteResult[] = [];
      const isMedia = (host: string) =>
        captured.some((s) => s.host === host && s.kinds.includes("音视频"));
      if (targets.some(isMedia) && !mediaId.current)
        throw new Error("媒体样本已清除，请重新采集或取消勾选音视频域名");
      // Probe expiring fragments first but preserve the main site as the rule label.
      const queue = [...targets].sort(
        (a, b) => Number(isMedia(b)) - Number(isMedia(a)),
      );
      for (const target of queue) {
        if (stop.current) break;
        setProgress(
          `正在诊断 ${batch.length + 1} / ${targets.length} · ${target}`,
        );
        const result = await call<SiteResult>("diagnoseSite", {
          host: target,
          mediaId: isMedia(target) ? mediaId.current : undefined,
          includeExternal,
        });
        const site = captured.find((c) => c.host === target);
        batch.push({ ...result, kind: site ? siteKind(site) : "page" });
      }
      if (!stop.current)
        setResults(
          batch.sort(
            (a, b) => targets.indexOf(a.host) - targets.indexOf(b.host),
          ),
        );
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      if (op === "test") clearMedia();
      captureId.current = "";
      setPending(undefined);
      setProgress("");
    }
  };
  const domains = results.map((r) => r.host);
  const apply = async (groupId: string, group: string) => {
    if (disabled || draft || !domains.length) return;
    try {
      const next = siteBatchRule(plan, domains, groupId, crypto.randomUUID());
      if (await save(next, true))
        setMessage(`已应用分流规则 · ${domains.length} 个域名 → ${group}`);
    } catch (e) {
      setMessage((e as Error).message);
    }
  };
  const multiple = domains.length > 1;
  const summary = results.length ? summarizeSites(results) : undefined;
  const existing = domains.map((host) => existingSiteRule(plan, host));
  const targets = new Set(existing.flatMap((r) => (r ? [r.target] : [])));
  const best = summary?.best;
  const advice =
    summary?.mediaCount && !draft && !targets.size
      ? !best
        ? "暂无完整的音视频速度样本，不按首页延迟推荐。"
        : summary.recommend
          ? `建议切换至${best.group}组，媒体实测综合速度更高。`
          : best.sameRoute
            ? "当前线路的音视频下载表现最佳。"
            : `${best.group}组音视频表现最佳，暂无充分依据建议切换。`
      : draft
        ? "请先处理未应用的规则草稿。"
        : targets.size
          ? "已匹配的规则会保留。仅可向相同地区补充未覆盖的域名。"
          : !summary?.rows[1]
            ? "暂无可测试的地区节点。"
            : !best
              ? "暂无可推荐的地区组，请查看各域名的网络与 HTTP 状态。"
              : best.sameRoute
                ? `当前${best.group}线路表现最佳，可添加规则固定使用该地区组。`
                : summary.recommend
                  ? `建议切换至${best.group}组，加权耗时和波动综合表现更好。`
                  : `${best.group}组在地区测试中表现最佳，暂无充分依据建议切换。`;
  return (
    <section
      aria-label="网站线路诊断"
      className="mb-5 rounded-lg border bg-card p-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Activity size={16} className="text-primary" />
        <strong className="mr-auto text-sm">网站线路诊断</strong>
        {active.length > 0 && (
          <SitePicker hosts={active} disabled={disabled} choose={change} />
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled}
          loading={pending === "list"}
          onClick={() => void read("list")}
        >
          读取当前连接
        </Button>
      </div>
      <label className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
        <Checkbox
          checked={includeExternal}
          disabled={disabled}
          onCheckedChange={(v) => {
            setIncludeExternal(!!v);
            setResults([]);
            setMessage("");
          }}
        />
        包含订阅和手动节点（这些线路也会收到目标域名）
      </label>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled && input.trim()) void read("test");
        }}
      >
        <Input
          aria-label="诊断网址"
          placeholder="输入网址、域名，或粘贴 Chrome 采集结果"
          onPaste={(event) => {
            try {
              const sites = parseChromeCapture(
                event.clipboardData.getData("text/plain"),
              );
              if (!sites) return;
              event.preventDefault();
              change(sites[0].host);
              setFromChrome(true);
              setCaptured(sites);
            } catch (error) {
              event.preventDefault();
              setMessage((error as Error).message);
            }
          }}
          value={input}
          disabled={disabled}
          autoComplete="off"
          onChange={(e) => change(e.target.value)}
        />
        {pending === "capture" ? (
          <Button
            type="button"
            onClick={() => void call("stopSiteCapture", captureId.current)}
          >
            完成采集
          </Button>
        ) : (
          <Button
            type="button"
            disabled={disabled || !input.trim()}
            onClick={() => void read("capture")}
          >
            {captured.length ? "独立窗口重新采集" : "采集关联域名"}
          </Button>
        )}
        {!captured.length && pending !== "capture" && (
          <Button
            variant="default"
            type="submit"
            disabled={disabled || !input.trim() || plan.mode !== "rule"}
            loading={pending === "test"}
          >
            分析线路
          </Button>
        )}
      </form>
      <details className="mt-2 text-xs leading-relaxed">
        <summary className="cursor-pointer text-primary">
          从已登录的 Chrome 标签页采集
        </summary>
        <div className="mt-2 space-y-1 rounded-md border p-3 text-muted-foreground">
          <p>
            首次使用时，在 Chrome 打开 <code>chrome://extensions</code>
            ，开启开发者模式，点击「加载已解压的扩展程序」，选择 chrome-capture
            文件夹。
          </p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() =>
              void call("showChromeCapture").catch((e) => setMessage(e.message))
            }
          >
            显示扩展文件夹
          </Button>
          <p>
            在目标标签页打开内容或播放视频，点击「Gungun
            标签页采集」扩展，复制后粘贴到上方网址框。
          </p>
          <p>
            使用 Chrome
            原有登录状态和网络设置。只获取当前页面保留的资源域名、类型和次数，可能遗漏早期请求和嵌入页面内部资源。仅做域名线路诊断，不复制登录凭据或媒体链接。
          </p>
        </div>
      </details>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        {pending === "capture"
          ? "请在独立窗口中完成验证、点击播放。关闭该窗口即可结束采集。"
          : "独立窗口通过 Gungun 当前代理打开网址，沿用分流规则。音视频测速会通过所选线路请求原始分片（可能含临时签名），不复制 Cookie 或 Authorization。媒体链接及必要请求头仅暂存于内存，分析结束、清除采集或关闭采集窗口 10 分钟后删除。"}
      </p>
      {captured.length > 0 && (
        <div className="mt-4 rounded-md border p-3 text-xs">
          <div className="flex items-center gap-2">
            <strong className="mr-auto">
              确认关联域名 · 已选 {selected.length} / {visible.length}
            </strong>
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => change(input)}
            >
              清除采集
            </Button>
          </div>
          <p className="my-2 text-muted-foreground">
            {fromChrome
              ? "Chrome 标签页快照 · 仅诊断域名，不下载媒体分片。"
              : "已预选主站、接口、音视频和静态资源。"}
            已知广告和统计服务默认排除。
          </p>
          <div className="max-h-60 overflow-auto">
            {visible.map((site) => (
              <label
                key={site.host}
                className="flex cursor-pointer items-center gap-3 border-t py-2"
              >
                <Checkbox
                  aria-label={site.host}
                  checked={site.selected}
                  disabled={disabled}
                  onCheckedChange={(checked) => {
                    setCaptured(
                      captured.map((s) =>
                        s === site ? { ...s, selected: !!checked } : s,
                      ),
                    );
                    setResults([]);
                    setMessage("");
                  }}
                />
                <span className="min-w-0 flex-1 break-all">{site.host}</span>
                {existingSiteRule(plan, site.host) && <Badge>已有规则</Badge>}
                <span className="text-muted-foreground">
                  {site.kinds.join(" · ")}
                </span>
                <span className="w-20 text-right tabular-nums">
                  {site.requests} 次请求
                </span>
              </label>
            ))}
          </div>
          {filtered.length > 0 && (
            <details className="mt-2 text-xs text-muted-foreground">
              <summary className="cursor-pointer">
                已过滤 {filtered.length} 个广告或统计域名
              </summary>
              {filtered.map((site) => (
                <div
                  key={site.host}
                  className="flex items-center justify-between gap-2 py-1"
                >
                  <span className="break-all">{site.host}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => {
                      setCaptured(
                        captured.map((s) =>
                          s === site
                            ? { ...s, filtered: false, selected: true }
                            : s,
                        ),
                      );
                      setResults([]);
                      setMessage("");
                    }}
                  >
                    恢复
                  </Button>
                </div>
              ))}
            </details>
          )}
          {visible.some((s) => s.selected && s.kinds.includes("音视频")) && (
            <p className="mt-2 text-xs text-muted-foreground">
              {mediaId.current
                ? "每个音视频域名对每条线路限量下载同一分片 3 次，每次取样最多 1 MiB。"
                : "媒体样本已清除，如需再次测下载速度，请重新采集。"}
            </p>
          )}
          <div className="mt-3 flex items-center justify-end gap-2">
            {plan.mode !== "rule" && <span>请切换至规则模式</span>}
            <Button
              variant="default"
              loading={pending === "test"}
              disabled={disabled || !selected.length || plan.mode !== "rule"}
              onClick={() => void read("test")}
            >
              分析所选域名线路（{selected.length}）
            </Button>
          </div>
        </div>
      )}
      {progress && (
        <div role="status" className="mt-2 flex items-center gap-2 text-xs">
          {progress}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              stop.current = true;
              clearMedia();
              setProgress("当前域名测试完成后停止");
            }}
          >
            停止
          </Button>
        </div>
      )}
      {message && (
        <p role="status" className="mt-3 text-sm">
          {message}
        </p>
      )}
      {summary && (
        <>
          <table className="mt-4 w-full text-left text-xs tabular-nums">
            <thead className="text-muted-foreground">
              <tr>
                {[
                  "地区组 / 采样节点",
                  ...(summary.mediaCount ? ["音视频下载 · MB/s"] : []),
                  multiple ? "加权首字节耗时" : "首字节中位数",
                  multiple ? "最大响应波动" : "响应波动",
                  "收到响应",
                  "HTTP 4xx / 5xx",
                  "",
                ].map((label) => (
                  <th key={label} className="pb-2 font-medium">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {summary.rows.map((row) => {
                const applied = existing.every(
                  (r) => r?.target === row.groupId,
                );
                const conflict =
                  targets.size &&
                  (targets.size > 1 || !targets.has(row.groupId));
                return (
                  <tr key={row.groupId} className="border-t">
                    <td className="py-2">
                      <strong>{row.group}</strong>{" "}
                      {row === best && <Badge tone="good">最佳</Badge>}
                      <div className="mt-1 text-muted-foreground">
                        {row.node}
                        {row.sameRoute ? " · 与当前相同" : ""}
                      </div>
                    </td>
                    {summary.mediaCount > 0 && (
                      <td className="py-2">
                        <strong>
                          {row.speed === undefined
                            ? "无法测速"
                            : row.speed.toFixed(2)}
                        </strong>
                        <div className="text-muted-foreground">
                          {row.speed !== undefined
                            ? row.speedMin?.toFixed(2) +
                              "–" +
                              row.speedMax?.toFixed(2)
                            : row.mediaError || "无有效分片"}{" "}
                          · {row.downloads}/{summary.mediaCount * 3}
                        </div>
                      </td>
                    )}
                    <td>
                      {row.latency === undefined
                        ? "无有效响应"
                        : row.latency + " ms"}
                    </td>
                    <td>
                      {row.spread === undefined ? "—" : row.spread + " ms"}
                    </td>
                    <td>
                      {row.successes} / {domains.length * 3}
                    </td>
                    <td className={row.restricted ? "text-amber-600" : ""}>
                      {row.restricted || "—"}
                    </td>
                    <td className="text-right">
                      {row.groupId &&
                        (applied ? (
                          <Badge tone="good">已添加</Badge>
                        ) : (
                          !conflict &&
                          (row.successes > 0 || row.downloads > 0) && (
                            <Button
                              size="sm"
                              variant={row === best ? "default" : "secondary"}
                              disabled={
                                disabled || draft || plan.mode !== "rule"
                              }
                              onClick={() => void apply(row.groupId, row.group)}
                            >
                              {targets.size ? "补充" : "添加"}
                              {row.group}规则
                            </Button>
                          )
                        ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <details className="mt-3 text-xs">
            <summary className="cursor-pointer">
              查看各域名测速结果（{domains.length}）
            </summary>
            <p className="mt-2 text-muted-foreground">
              HTTP 403 表示拒绝访问，404 表示路径不存在，405
              表示方法不受支持。收到响应代表网络可达，不保证实际资源可用。
            </p>
            {results.map((r) => (
              <div key={r.host} className="mt-2 border-t py-2">
                <strong>{r.host}</strong>{" "}
                {r.kind === "video" && <Badge tone="blue">音视频</Badge>}
                {[
                  {
                    group: "当前",
                    groupId: "",
                    samples: r.current,
                    status: r.currentStatus,
                    media: r.currentMedia,
                  },
                  ...r.candidates,
                ].map((c) => (
                  <div
                    className="mt-1 flex gap-3 text-muted-foreground"
                    key={c.groupId}
                  >
                    <span className="w-16 shrink-0">{c.group}</span>
                    <span>
                      {c.media && (
                        <strong className="mr-2">
                          {c.media.speeds.map((s) => s.toFixed(2)).join(" / ")}
                          {c.media.speeds.length ? " MB/s " : ""}
                          {c.media.reason}
                        </strong>
                      )}
                      {connectionReport(c.samples, c.status)}（
                      {c.samples.length}/3）
                    </span>
                  </div>
                ))}
              </div>
            ))}
          </details>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            <strong className="text-foreground">{advice}</strong>
            仅为 {multiple ? domains.length + " 个已选域名" : domains[0]}{" "}
            添加精确匹配规则，保存后立即生效。响应时间无法代表视频下载速度。
          </p>
          <details className="mt-2 text-xs text-muted-foreground">
            <summary className="cursor-pointer">推荐依据</summary>
            <p className="mt-1">
              {summary.mediaCount > 0 && (
                <>
                  音视频优先比较实际下载成功次数，再比较中位速度和最低速度的均值。测速含首字节等待时间，多个媒体域名取最慢的中位速度。全部下载成功才标为最佳，较当前提高至少
                  20% 才建议切换。下方响应时间评分仅用于没有选中音视频的诊断。
                </>
              )}
              每条线路对每个域名的 HTTPS 首页请求 3 次，TCP
              指本机代理端口，隧道及 TLS
              耗时包含远端连接。响应波动取同一域名最大与最小耗时之差。先比较响应覆盖率和次数，再按首字节中位数加一半波动计分，越低越好。音视频、接口、主站和静态资源权重为
              60、20、15、5，同类均分，缺失类别按比例重分。4xx 和 5xx
              计入响应；仅当双方一致返回 404 或 405
              时才允许这类错误参与推荐。当前每个域名至少收到 2
              次响应，候选全部响应且综合耗时至少降低 25% 和 100
              ms、视频中位数没有变慢时才建议切换。
            </p>
          </details>
        </>
      )}
    </section>
  );
}
