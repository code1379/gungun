import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Check, Copy, QrCode } from "lucide-react";
import { useApp } from "../api";
import { encodeQR, qrSvgPath } from "../lib/qr";
import { Badge, Button, Modal, protocolLabels } from "./ui";

type SharePayload = {
  id: string;
  name: string;
  protocol: string;
  address: string;
  host: string;
  port: number;
  username: string;
  password: string;
  uri: string;
  uriError: string;
  mihomo: string;
  surge: string;
  surgeError: string;
};

type Platform = "uri" | "mihomo" | "surge";

const platforms: Array<{ id: Platform; label: string; hint: string }> = [
  { id: "uri", label: "小火箭 / 通用", hint: "Shadowrocket、v2rayN、v2rayNG、NekoBox、Karing、Streisand 可直接扫码或复制链接导入" },
  { id: "mihomo", label: "Clash / Mihomo", hint: "适用于 Clash Verge Rev、Mihomo Party、FlClash、Stash 等 YAML 配置" },
  { id: "surge", label: "Surge", hint: "适用于 Surge iOS / macOS 单行节点配置" },
];

export function ShareNodeModal({
  nodeId,
  onClose,
}: {
  nodeId: string | null;
  onClose: () => void;
}) {
  const { call, run } = useApp();
  const [payload, setPayload] = useState<SharePayload | null>(null);
  const [error, setError] = useState("");
  const [platform, setPlatform] = useState<Platform>("uri");
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (!nodeId) {
      setPayload(null);
      setError("");
      setCopied(null);
      return;
    }
    let alive = true;
    setPayload(null);
    setError("");
    setCopied(null);
    void call<SharePayload>("shareNode", nodeId)
      .then((res) => {
        if (!alive) return;
        setPayload(res);
        if (!res.uri) setPlatform("mihomo");
        else setPlatform("uri");
      })
      .catch((e: unknown) => {
        if (alive) setError(String(e instanceof Error ? e.message : e));
      });
    return () => {
      alive = false;
    };
  }, [call, nodeId]);

  const isHttpProxy = payload?.protocol === "http" || payload?.protocol === "https";

  const relayUri = useMemo(() => {
    if (!payload || !isHttpProxy) return "";
    const u = new URL("socks5://placeholder");
    u.hostname = payload.host.includes(":") ? `[${payload.host}]` : payload.host;
    u.port = String(payload.port);
    if (payload.username) u.username = payload.username;
    if (payload.password) u.password = payload.password;
    u.hash = payload.name;
    return u.toString();
  }, [payload, isHttpProxy]);

  const qrText = isHttpProxy ? relayUri : payload?.uri || "";

  const qr = useMemo(() => {
    if (!qrText) return null;
    try {
      return { svg: qrSvgPath(encodeQR(qrText), 4), error: "" };
    } catch (e) {
      return { svg: null, error: String(e instanceof Error ? e.message : e) };
    }
  }, [qrText]);

  const currentText =
    platform === "uri" ? payload?.uri : platform === "mihomo" ? payload?.mihomo : payload?.surge;
  const currentError =
    platform === "uri" ? payload?.uriError : platform === "surge" ? payload?.surgeError : "";
  const activeMeta = platforms.find((p) => p.id === platform)!;

  const copyValue = (key: string, text: string, notice: string) => {
    if (!text) return;
    void run(async () => {
      await call("copyText", text);
      setCopied(key);
      window.setTimeout(() => setCopied((prev) => (prev === key ? null : prev)), 1800);
    }, notice);
  };

  const manualFields = payload && isHttpProxy
    ? [
        { key: "type", label: "类型", value: payload.protocol.toUpperCase() },
        { key: "host", label: "服务器", value: payload.host },
        { key: "port", label: "端口", value: String(payload.port) },
        ...(payload.username ? [{ key: "user", label: "用户名", value: payload.username }] : []),
        ...(payload.password ? [{ key: "pass", label: "密码", value: payload.password }] : []),
        { key: "name", label: "备注", value: payload.name },
      ]
    : [];

  return (
    <Modal
      open={!!nodeId}
      onClose={onClose}
      title={payload ? `分享节点 · ${payload.name}` : "分享节点"}
      description={
        payload
          ? `${protocolLabels[payload.protocol] || payload.protocol.toUpperCase()} · ${payload.address}`
          : "正在生成各平台分享格式…"
      }
      footer={
        <>
          <Button variant="outline" onClick={onClose}>关闭</Button>
          <Button
            variant="default"
            disabled={!currentText}
            onClick={() =>
              currentText &&
              copyValue(
                platform,
                currentText,
                platform === "uri" ? "已复制分享链接" : "已复制配置片段",
              )
            }
          >
            {copied === platform ? <Check size={14} /> : <Copy size={14} />}
            {copied === platform
              ? "已复制"
              : platform === "uri"
                ? isHttpProxy
                  ? "复制代理 URL"
                  : "复制链接"
                : "复制配置"}
          </Button>
        </>
      }
    >
      {error ? (
        <p role="alert" className="error-text">{error}</p>
      ) : !payload ? (
        <p className="text-sm text-muted-foreground">正在生成链接与二维码…</p>
      ) : (
        <div className="grid gap-3">
          <div className="inline-flex w-fit items-center gap-0.5 rounded-lg border border-border bg-muted p-0.5">
            {platforms.map((item) => (
              <Button
                key={item.id}
                size="sm"
                type="button"
                variant={platform === item.id ? "secondary" : "ghost"}
                className={platform === item.id ? "bg-card text-foreground shadow-xs" : ""}
                onClick={() => setPlatform(item.id)}
              >
                {item.id === "uri" && <QrCode size={14} />}
                {item.label}
              </Button>
            ))}
          </div>

          <p className="text-xs text-muted-foreground">
            {platform === "uri" && isHttpProxy
              ? `直接扫描 ${payload.protocol}:// 会被小火箭识别为订阅链接，下方二维码已临时封装为 socks5:// 供快速导入。`
              : activeMeta.hint}
          </p>

          {currentError ? (
            <div className="rounded-lg border border-border bg-[var(--subcard)] p-4 text-sm text-muted-foreground">
              {currentError}
            </div>
          ) : (
            <>
              {platform === "uri" && isHttpProxy && (
                <div className="flex items-start gap-2 rounded-lg border border-[color-mix(in_srgb,var(--warning)_35%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,var(--card))] px-3 py-2 text-xs text-foreground">
                  <AlertCircle size={14} className="mt-0.5 shrink-0 text-[var(--warning)]" />
                  <span>
                    <strong>扫码后请手动修改：</strong>小火箭导入完成后，点开该节点，将类型从{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">SOCKS5</code> 改为{" "}
                    <code className="rounded bg-muted px-1 py-0.5 font-mono">{payload.protocol.toUpperCase()}</code>{" "}
                    并保存（地址、端口、账号、密码和备注会自动保留）。
                  </span>
                </div>
              )}
              {platform === "uri" && qr?.svg && (
                <div className="flex flex-col items-center gap-2 rounded-xl border border-border bg-[var(--subcard)] py-4">
                  <div className="rounded-xl border border-border bg-white p-2.5 shadow-xs">
                    <svg
                      viewBox={qr.svg.viewBox}
                      width={184}
                      height={184}
                      shapeRendering="crispEdges"
                      role="img"
                      aria-label={`${payload.name} ${isHttpProxy ? "快捷中转" : "分享"}二维码`}
                    >
                      <rect width="100%" height="100%" fill="#ffffff" />
                      <path d={qr.svg.d} fill="#000000" />
                    </svg>
                  </div>
                  <Badge tone={isHttpProxy ? "blue" : "neutral"}>
                    {isHttpProxy
                      ? `socks5:// 中转码 · 扫完改为 ${payload.protocol.toUpperCase()}`
                      : "Shadowrocket 小火箭扫码"}
                  </Badge>
                </div>
              )}
              {platform === "uri" && qr?.error && (
                <p className="text-xs text-muted-foreground">{qr.error}</p>
              )}
              {platform === "uri" && isHttpProxy && (
                <details className="rounded-lg border border-border bg-[var(--subcard)]">
                  <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground">
                    展开逐项手动复制参数（{manualFields.length} 项）
                  </summary>
                  <div className="flex min-w-0 flex-col divide-y divide-border border-t border-border">
                    {manualFields.map((field) => (
                      <div key={field.key} className="flex min-w-0 items-center gap-3 px-3 py-2">
                        <span className="w-12 shrink-0 text-xs text-muted-foreground">{field.label}</span>
                        <code className="min-w-0 flex-1 truncate text-right font-mono text-xs text-foreground" title={field.value}>
                          {field.value}
                        </code>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          className="shrink-0"
                          aria-label={`复制${field.label}`}
                          onClick={() => copyValue(field.key, field.value, `已复制${field.label}`)}
                        >
                          {copied === field.key ? <Check size={14} className="text-[var(--good)]" /> : <Copy size={14} />}
                        </Button>
                      </div>
                    ))}
                  </div>
                </details>
              )}
              <div className="grid gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {platform === "uri"
                    ? isHttpProxy
                      ? "原始代理 URL（仅适用于支持 HTTP/HTTPS 代理链接的工具）"
                      : "分享链接"
                    : platform === "mihomo"
                      ? "Mihomo YAML"
                      : "Surge 节点行"}
                </span>
                <pre className="output m-0 max-h-40 overflow-auto text-xs">{currentText}</pre>
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
