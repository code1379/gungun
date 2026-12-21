import { useState, useEffect } from "react";
import { Plus, Cloud, Gauge } from "lucide-react";
import {
  Button,
  Input,
  Textarea,
  Select,
  Field,
  PageHeader,
  Modal,
  Checkbox,
} from "../components/ui";
import { useApp } from "../api";
import {
  defaultWarpOptions,
  warpPorts,
  exportDefaults,
  dnsOptions,
  ruleOptions,
  ccOptions,
  usesIPv6,
  sniOptions,
  testUrls,
  type ExportSettings,
  type warpSources,
} from "../../../warp-sources";
import type { Warp as Manager } from "../../../main/warp";

type State = ReturnType<Manager["list"]>;
type Row = State["rows"][number];
const modes = ["免费注册", "导入配置", "Zero Trust"];
export default function Warp({
  visible,
  openNodes,
}: {
  visible: boolean;
  openNodes: (accountId?:string) => void;
}) {
  const { data, call, run } = useApp();
  const [state, set] = useState<State>({ busy: false, status: "", rows: [] });
  const [id, select] = useState("");
  const [modal, show] = useState("");
  const [name, setName] = useState("");
  const [input, raw] = useState("");
  const [team, setTeam] = useState("");
  const [kind, type] = useState("");
  const [consent, agree] = useState(false);
  const [pending, wait] = useState("");
  const [message, note] = useState("");
  const [error, warn] = useState("");

  const [host, site] = useState("www.cloudflare.com");
  const row = state.rows.find((r) => r.id === id) ?? state.rows[0];
  const busy = !!pending || state.busy;
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    const update = () =>
      call<State>("warp", { action: "list" })
        .then((s) => {
          if (!disposed) set(s);
        })
        .catch(() => {
          if (!disposed) warn("读取 WARP 状态失败");
        });
    void update();
    const timer = setInterval(update, 1800);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [visible, call]);
  function open(tab: string) {
    show(tab);
    raw("");
    agree(false);
    type("");
    setName("");
    warn("");
    note("");
  }
  async function perform(action: string, params: object = {}) {
    wait(action);
    warn("");
    note("");
    try {
      const result = await call<string>("warp", {
        action,
        id: row?.id,
        ...params,
      });
      if (action === "register" || action === "import") {
        select(result);
        open("");
      }
      if (action === "generate") {
        const latest = await call<State>("warp", { action: "list" });
        const verified =
          latest.rows
            .find((r) => r.id === row?.id)
            ?.results.filter((r) => r.exit).length ?? 0;
        note(
          "已同步 " +
            result +
            " 个节点到「节点中心 → WARP」，其中 " +
            verified +
            " 个已验证出口。",
        );
      }
      if (action === "saveYaml" && result) note("已保存到 " + result);
      if (action === "diagnose") note(host + " · " + result);

      if (action === "delete") open("");
    } catch (e) {
      if (action === "register") {
        const current = await call<State>("warp", { action: "list" });
        const added = current.rows.find(
          (r) => !state.rows.some((old) => old.id === r.id),
        );
        if (added) {
          select(added.id);
          open("");
        }
      }
      warn(e instanceof Error ? e.message : "操作失败");
    } finally {
      wait("");
      set(await call<State>("warp", { action: "list" }));
    }
  }
  const importing = modal === "导入配置",
    zt = modal === "Zero Trust";
  return (
    <div className="space-y-5">
      <PageHeader
        title="WARP"
        description="在本机管理 Cloudflare WARP 与 Zero Trust。仅在选用线路后影响代理流量。"
        actions={
          <Button
            variant="default"
            disabled={busy}
            onClick={() => open(modes[0])}
          >
            <Plus />
            添加账户
          </Button>
        }
      />
      {!modal && error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center justify-between gap-3">
        {message && <p className="text-sm text-primary">{message}</p>}
        {data?.nodes.some(
          (n) => n.masque?.accountId === row?.id && n.masque,
        ) && <Button onClick={()=>openNodes(row?.id)}>查看 WARP 节点</Button>}
      </div>
      {state.status && (
        <div className="flex items-center justify-between rounded-lg border p-3 text-sm">
          {state.status}
          <Button onClick={() => void call("warp", { action: "cancel" })}>
            取消测试
          </Button>
        </div>
      )}
      {!row ? (
        <section className="flex flex-col items-center gap-4 rounded-xl border bg-card py-16">
          <Cloud className="size-10 text-primary" />
          <h2 className="text-lg font-semibold">添加首个 WARP 账户</h2>
          <p className="text-sm text-muted-foreground">
            免费注册无需邮箱。已有账户可直接导入 JSON，私钥由本机加密保存。
          </p>
          <div className="flex gap-2">
            {modes.map((m) => (
              <Button
                key={m}
                variant={m === modes[0] ? "default" : "secondary"}
                onClick={() => open(m)}
              >
                {m}
              </Button>
            ))}
          </div>
        </section>
      ) : (
        <>
          <section className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4">
            <div className="min-w-52">
              <Select
                value={row.id}
                disabled={busy}
                onValueChange={(v) => {
                  select(v);
                  note("");
                  warn("");
                }}
              >
                {state.rows.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {r.kind}
                  </option>
                ))}
              </Select>
            </div>
            <span className="mr-auto text-sm">
              {row.pending
                ? "待绑定"
                : row.active
                  ? "已连接 · " +
                    row.active.protocol +
                    " · " +
                    row.active.exit +
                    " " +
                    row.active.country
                  : "已保存 · 未连接"}
            </span>
            {row.pending ? (
              <Button disabled={busy} onClick={() => void perform("retry")}>
                重试绑定
              </Button>
            ) : (
              <Button disabled={busy} onClick={() => void perform("export")}>
                备份账户 JSON
              </Button>
            )}
            <Button
              disabled={busy || !!row.active}
              onClick={() => open("删除账户")}
            >
              删除
            </Button>
          </section>
          {row.error && <p className="text-destructive">{row.error}</p>}
          {!row.pending && <Routes key={row.id} {...{ row, busy, perform }} />}
          {row.active && (
            <section className="space-y-4 rounded-xl border bg-card p-5">
              <h2 className="font-semibold">线路使用</h2>
              <div className="flex gap-2">
                <Input
                  value={host}
                  onChange={(e) => site(e.target.value)}
                  placeholder="输入网站域名"
                />
                <Button
                  disabled={busy}
                  onClick={() => void perform("diagnose", { input: host })}
                >
                  网站诊断
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                线路仅供本机使用。退出应用后停止，重启后请先连接
                WARP。作为链路前置时请选择第一跳。
              </p>
            </section>
          )}
        </>
      )}
      <Modal
        open={!!modal}
        onClose={() => {
          if (!busy) open("");
        }}
        title={modal === "删除账户" ? modal : "添加 WARP 账户"}
        footer={
          <>
            <Button disabled={busy} onClick={() => open("")}>
              取消
            </Button>
            {modal === "删除账户" ? (
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => void perform("delete")}
              >
                确认删除
              </Button>
            ) : (
              <Button
                variant="default"
                loading={!!pending}
                disabled={
                  busy ||
                  (!importing && !consent) ||
                  ((importing || zt) && !input.trim())
                }
                onClick={() =>
                  void perform(importing ? "import" : "register", {
                    input,
                    name,
                    consent,
                    kind: importing
                      ? kind || undefined
                      : zt
                        ? "Zero Trust"
                        : "WARP",
                  })
                }
              >
                {importing ? "验证并导入" : zt ? "授权并绑定" : "一键注册"}
              </Button>
            )}
          </>
        }
      >
        {modal === "删除账户" ? (
          <p>
            仅删除「{row?.name}」的本机记录，不撤销 Cloudflare
            设备。删除前请确认已有备份。
          </p>
        ) : (
          <div className="space-y-4">
            <div className="flex gap-2">
              {modes.map((m) => (
                <Button
                  key={m}
                  disabled={busy}
                  variant={modal === m ? "default" : "secondary"}
                  onClick={() => open(m)}
                >
                  {m}
                </Button>
              ))}
            </div>
            <Field label="账户名称">
              <Input
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="可选，留空自动生成"
              />
            </Field>
            {importing ? (
              <>
                <Select value={kind} onValueChange={type}>
                  <option value="">自动识别类型</option>
                  <option value="WARP">WARP</option>
                  <option value="Zero Trust">Zero Trust</option>
                </Select>
                <input
                  type="file"
                  accept=".json"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    if (f && f.size <= 65536) raw(await f.text());
                    else warn("请选择 64 KB 以内的账户文件");
                  }}
                />
                <Textarea
                  value={input}
                  onChange={(e) => raw(e.target.value)}
                  placeholder="粘贴账户 JSON，支持 WARP 和 Zero Trust"
                  spellCheck={false}
                />
              </>
            ) : (
              <>
                {zt && (
                  <>
                    <div className="flex items-center gap-2">
                      <Input
                        placeholder="组织名称（已有 Token 可跳过）"
                        value={team}
                        onChange={(e) => setTeam(e.target.value)}
                      />
                      <Button
                        disabled={!team.trim() || busy}
                        onClick={() => void perform("login", { input: team })}
                      >
                        组织登录
                      </Button>
                    </div>
                    <Field label="组织登录后取得的授权 Token">
                      <Input
                        autoComplete="off"
                        type="password"
                        value={input}
                        onChange={(e) => raw(e.target.value)}
                      />
                    </Field>
                  </>
                )}
                <p className="text-sm">
                  由本机直接向 Cloudflare
                  注册设备并绑定公钥。生成节点时会检测出口，不会切换系统代理。
                </p>
                <div className="flex items-center gap-2">
                  <Checkbox checked={consent} onCheckedChange={agree} />
                  我同意
                  <Button
                    onClick={() =>
                      void run(() =>
                        call(
                          "openExternal",
                          "https://www.cloudflare.com/application/terms/",
                        ),
                      )
                    }
                  >
                    Cloudflare 使用条款
                  </Button>
                </div>
              </>
            )}
            {state.status && <p>{state.status}</p>}
          </div>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
      </Modal>
    </div>
  );
}
function Routes({
  row,
  busy,
  perform,
}: {
  row: Row;
  busy: boolean;
  perform: (action: string, params?: object) => Promise<void>;
}) {
  const { call } = useApp();
  const [mode, protocol] = useState(row.mode);
  const [custom, edit] = useState(row.custom);
  const [manual, setManual] = useState(!!row.custom);
  const [options, configure] = useState(row.options ?? defaultWarpOptions);
  const [settings, change] = useState(row.settings ?? exportDefaults);
  const [defaults, setDefaults] = useState<{ ipv4: string[]; ipv6: string[] }>({
    ipv4: [],
    ipv6: [],
  });
  const [error, setError] = useState("");
  useEffect(() => {
    let disposed = false;
    setError("");
    void call<typeof defaults>("warp", {
      action: "endpoints",
      id: row.id,
      mode,
    })
      .then((list) => {
        if (!disposed) setDefaults(list);
      })
      .catch((e) => {
        if (!disposed) setError(e.message);
      });
    return () => {
      disposed = true;
    };
  }, [row.id, mode, call]);
  const input = manual ? custom.trim() : "";
  const [download, measure] = useState(false);
  const locked = busy || !!row.active;
  const dirty =
    mode !== row.mode ||
    input !== row.custom ||
    (manual && !input) ||
    JSON.stringify(options) !==
      JSON.stringify(row.options ?? defaultWarpOptions) ||
    JSON.stringify(settings) !== JSON.stringify(row.settings ?? exportDefaults);
  const params = { mode, custom: input, options, settings, download };
  const disabled = locked || !defaults.ipv4.length || (manual && !input);
  const addresses = (ips: string[]) =>
    ips
      .map((ip) => (ip.includes(":") ? "[" + ip + "]" : ip))
      .map((ip) =>
        options.ports.length === 1 ? ip + ":" + options.ports[0] : ip,
      )
      .join(" · ");
  const ipv6 =
    options.ipv6 ||
    options.third6 ||
    usesIPv6(
      dnsOptions[settings.dns],
      input
        .split(/[,，\s]+/)
        .filter((x) => x.startsWith("[") || x.split(":").length > 2),
    );
  const labels: Record<string, string> = {
    Cloudflare: "Cloudflare 1.1.1.1",
    Google: "Google 8.8.8.8",
    Quad9: "Quad9 9.9.9.9",
    "Cloudflare 双栈": "Cloudflare IPv4 + IPv6",
    bbr: "性能模式 · BBR",
    cubic: "均衡模式 · CUBIC",

    new_reno: "兼容模式 · New Reno",

    "consumer-masque.cloudflareclient.com":
      "MASQUE 官方 · consumer-masque.cloudflareclient.com",
    "zt-masque.cloudflareclient.com":
      "Zero Trust 官方 · zt-masque.cloudflareclient.com",
  };
  function option(
    key: keyof ExportSettings,
    label: string,
    choices: readonly (number | string)[],
    suffix = "",
  ) {
    return (
      <Field label={label}>
        <Select
          disabled={locked}
          value={String(settings[key])}
          onValueChange={(v) =>
            change({
              ...settings,
              [key]: typeof settings[key] === "number" ? Number(v) : v,
            })
          }
        >
          {choices.map((v) => (
            <option key={v} value={String(v)}>
              {labels[v] ?? v}
              {suffix}
              {exportDefaults[key] === v ? " · 默认" : ""}
            </option>
          ))}
        </Select>
      </Field>
    );
  }
  return (
    <section className="space-y-4 rounded-xl border bg-card p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-semibold">MASQUE 节点配置</h2>
        {row.active ? (
          <Button disabled={busy} onClick={() => void perform("stop")}>
            停止线路
          </Button>
        ) : (
          <Button
            variant="default"
            disabled={disabled}
            onClick={() => void perform("generate", params)}
          >
            生成节点配置
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        生成时逐条检测延迟和出口地区，完成后同步至「节点中心 →
        WARP」。失败的线路仍会保留。
      </p>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">连接协议</legend>
        <div className="grid grid-cols-2 gap-2">
          {(["H3", "H2"] as const).map((m) => (
            <Button
              key={m}
              aria-pressed={mode === m}
              variant={mode === m ? "default" : "secondary"}
              disabled={locked}
              onClick={() => protocol(m)}
            >
              {m === "H3" ? "H3 · QUIC / UDP" : "H2 · HTTP/2 / TCP"}
            </Button>
          ))}
        </div>
        {row.front && (
          <p className="text-xs text-muted-foreground">
            原链路已停用。重新测试将使用本机直连。
          </p>
        )}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">端点来源</legend>
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
          <div className="flex items-start gap-3 rounded-lg border border-primary/60 bg-primary/5 p-3 text-sm">
            <input
              aria-label="官方 IPv4"
              className="mt-1"
              type="checkbox"
              checked
              disabled
            />
            <div>
              <strong>官方 IPv4 · 必选</strong>
              <p className="mt-1 text-xs text-muted-foreground">
                {error || addresses(defaults.ipv4)}
              </p>
            </div>
          </div>
          {(["ipv6", "third4", "third6"] as const).map((k) => (
            <label
              key={k}
              className={
                "flex items-start gap-3 rounded-lg border p-3 text-sm " +
                (options[k] ? "border-primary/60 bg-primary/5" : "")
              }
            >
              <input
                type="checkbox"
                className="mt-1"
                disabled={locked}
                checked={options[k]}
                onChange={(e) =>
                  configure({ ...options, [k]: e.target.checked })
                }
              />
              <span>
                {k === "ipv6"
                  ? "官方 IPv6"
                  : k === "third4"
                    ? "第三方 IPv4 · 订阅"
                    : "第三方 IPv6 · 内置"}
                <span className="mt-1 block text-xs text-muted-foreground">
                  {k === "ipv6"
                    ? addresses(defaults.ipv6)
                    : k === "third4"
                      ? "按来源更新，保留订阅端口"
                      : "美国、芬兰、德国、英国、荷兰、马来西亚"}
                </span>
              </span>
            </label>
          ))}
        </div>
        {(options.third4 || options.third6) && (
          <p className="text-xs text-muted-foreground">
            第三方端点可能带来隐私风险。仅获取公开地址，不上传账户。来源地区未经出口验证。
          </p>
        )}
        {options.third4 && (
          <SourceInfo id={row.id} family={4} locked={locked} />
        )}
        {options.third6 && (
          <SourceInfo id={row.id} family={6} locked={locked} />
        )}
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={manual}
            disabled={locked}
            onChange={(e) => setManual(e.target.checked)}
          />
          追加自定义端点
        </label>
        {manual && (
          <Input
            value={custom}
            disabled={locked}
            onChange={(e) => edit(e.target.value)}
            placeholder="输入 IP:端口 或 [IPv6]:端口，用逗号分隔"
          />
        )}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">端口</legend>
        <div className="flex flex-wrap gap-2">
          {warpPorts.map((port) => {
            const checked = options.ports.includes(port);
            return (
              <label
                key={port}
                className={
                  "flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm " +
                  (checked ? "border-primary/60 bg-primary/5" : "")
                }
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={locked || (checked && options.ports.length === 1)}
                  onChange={() =>
                    configure({
                      ...options,
                      ports: warpPorts.filter((p) =>
                        p === port ? !checked : options.ports.includes(p),
                      ),
                    })
                  }
                />
                {port === 443 ? "443 标准端口" : port}
              </label>
            );
          })}
        </div>
      </fieldset>
      <div className="grid grid-cols-2 gap-3">
        {option("dns", "远程 DNS", Object.keys(dnsOptions))}
        {option("sni", "SNI", [...sniOptions.slice(1), sniOptions[0]])}
        <Field label="IPv6">
          <div className="flex items-center gap-2 rounded-lg border px-3 py-2 text-xs">
            <span
              className={
                "size-2 rounded-full " +
                (ipv6 ? "bg-green-500" : "bg-muted-foreground")
              }
            />
            {ipv6 ? "已开启" : "未开启"} · 随端点和 DNS 自动配置
          </div>
        </Field>
      </div>
      {dnsOptions[settings.dns].some((d) => d.includes("://")) && (
        <p className="text-xs text-muted-foreground">
          DoH / DoT 请在「节点中心」中通过 Mihomo 使用，本页临时隧道仅支持 IP
          DNS。
        </p>
      )}
      <details className="rounded-lg border p-3 text-sm">
        <summary className="cursor-pointer font-medium">
          高级设置 · {mode === "H3" ? "拥塞控制、" : ""}分流与自动优选
        </summary>
        <div className="mt-3 grid grid-cols-2 gap-3">
          {mode === "H3" && option("cc", "拥塞控制（本机 H3 上行）", ccOptions)}
          {option("url", "延迟测试地址", testUrls)}
          {option("rule", "分流规则", ruleOptions)}
          {option("resolution", "解析模式", ["fake-ip", "redir-host"])}

          {option(
            "interval",
            "自动组测试间隔",
            [60, 300, 600, 1800, 3600],
            " 秒",
          )}
          {option(
            "tolerance",
            "自动组切换阈值",
            [0, 10, 30, 50, 100, 200],
            " ms",
          )}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          IPv6 显示配置状态，未检测系统连通性。分流和自动优选只写入 YAML，不改变
          Gungun 的分流规则。
        </p>
      </details>
      {!dirty && !!row.generated?.length && (
        <section className="space-y-2 rounded-lg border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>已生成 {row.generated.length} 个节点</strong>
            <Button disabled={busy} onClick={() => void perform("saveYaml")}>
              保存 Mihomo YAML
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            文件含私钥，请勿公开分享。机房为响应 Trace 请求的数据中心，IP
            归属地单独显示。
          </p>
          <div className="max-h-64 overflow-auto">
            {row.generated.map((e, index) => (
              <div
                key={e.name}
                className="flex items-center justify-between gap-2 border-t py-2 text-sm"
              >
                <span>
                  {e.name}
                  <small className="block text-muted-foreground">
                    {e.source} · {e.ip} · {e.sni}
                  </small>
                </span>
                <Button
                  disabled={locked}
                  onClick={() => void perform("connectGenerated", { index })}
                >
                  连接
                </Button>
              </div>
            ))}
          </div>
        </section>
      )}
      <div className="flex flex-wrap items-center gap-3 border-t pt-4 text-sm">
        {!!row.generated?.length && (
          <Button
            disabled={disabled}
            onClick={() => void perform("generate", params)}
          >
            <Gauge />
            重新生成并测速
          </Button>
        )}
        <Checkbox
          disabled={locked}
          checked={download}
          onCheckedChange={measure}
        />
        测下载速度（每条可用线路约 1 MB）
      </div>
      <p className="text-xs text-muted-foreground">
        通过实际隧道请求 Cloudflare Trace。地区缺失时依次向 Ping0、IP.SB
        查询，服务方会看到该线路的出口 IP。延迟取两次请求中较快的有效结果。
      </p>
      {!dirty && row.results.length > 0 && !row.results.some((r) => r.exit) && (
        <p className="text-destructive text-sm">
          Trace 未确认 WARP 状态。第三方归属地仅供参考。
        </p>
      )}
      {dirty && !!row.results.length && (
        <p className="text-sm text-muted-foreground">
          参数已修改，请重新生成或测试。
        </p>
      )}
      {!dirty && !!row.results.length && (
        <>
          <div className="flex items-center justify-between">
            <span className="text-sm">
              {row.results.filter((e) => e.exit).length +
                " / " +
                row.results.length +
                " 可用 · " +
                (row.fixed === undefined ? "自动优选" : "固定端点")}
            </span>
            <Button
              disabled={locked || dirty || !row.results.some((e) => e.exit)}
              onClick={() => void perform("connect")}
            >
              自动优选并连接
            </Button>
          </div>
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                {["端点", "协议", "请求", "下载", "出口与来源", ""].map((h) => (
                  <th key={h} className="py-2">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {row.results.map((r, index) => (
                <tr key={index} className="border-t">
                  <td className="py-3">
                    {r.ip.includes(":") ? "[" + r.ip + "]" : r.ip}:{r.port}
                    <small className="block text-muted-foreground">
                      {r.source} {r.region}
                    </small>
                  </td>
                  <td>{r.protocol}</td>
                  {r.error ? (
                    <td colSpan={4} className="text-muted-foreground">
                      {r.error}
                    </td>
                  ) : (
                    <>
                      <td>{r.ms?.toFixed(0)} ms</td>
                      <td>{r.speed === undefined ? "—" : r.speed + " KB/s"}</td>
                      <td>
                        {r.geo && (
                          <div>
                            {r.geo.provider} · {r.geo.country} {r.geo.ip}
                          </div>
                        )}
                        {r.exit ? (
                          <div>
                            Trace · {r.country} {r.exit}
                            {r.colo ? " · 响应机房 " + r.colo : ""}
                          </div>
                        ) : r.geo ? (
                          "WARP 状态未核实"
                        ) : (
                          "地区未核实"
                        )}
                      </td>
                      <td>
                        <Button
                          disabled={locked || dirty || !r.exit}
                          onClick={() => void perform("connect", { index })}
                        >
                          固定连接
                        </Button>
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function SourceInfo({
  id,
  family,
  locked,
}: {
  id: string;
  family: 4 | 6;
  locked: boolean;
}) {
  const { call, run } = useApp();
  const [status, setStatus] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [refresh, count] = useState(0);
  useEffect(() => {
    let disposed = false;
    setWaiting(true);
    void call<{
      items: { region: string }[];
      updated: number;
      warning: string;
    }>("warp", { action: "sourceList", id, family, refresh: refresh > 0 })
      .then((r) => {
        if (!disposed)
          setStatus(
            r.items.length +
              " 个 · " +
              [...new Set(r.items.map((e) => e.region).filter(Boolean))].join(
                "、",
              ) +
              " · " +
              (r.updated ? new Date(r.updated).toLocaleString() : "内置列表") +
              " " +
              r.warning,
          );
      })
      .catch((e) => {
        if (!disposed) setStatus(e.message);
      })
      .finally(() => {
        if (!disposed) setWaiting(false);
      });
    return () => {
      disposed = true;
    };
  }, [id, family, refresh, call]);
  function link(key: keyof typeof warpSources, text: string) {
    return (
      <button
        type="button"
        className="text-primary underline"
        onClick={() =>
          void run(() => call("warp", { action: "sourceLink", input: key }))
        }
      >
        {text}
      </button>
    );
  }
  return (
    <div className="space-y-1 rounded-lg bg-muted p-3 text-xs">
      <p>
        IPv{family} · {waiting ? "正在获取列表…" : status}
      </p>
      {family === 4 && <p>北京时间 5、12、17、22 点后首次使用时更新。</p>}
      <div className="flex items-center gap-3">
        端点来源 {link(family === 4 ? "warp4" : "warp6", "WARP")}
        {link(family === 4 ? "zt4" : "zt6", "Zero Trust")}
        {family === 4 ? link("submit", "投稿端点") : link("usque", "Usque")}
        <button
          className="ml-auto text-primary"
          disabled={waiting || locked}
          onClick={() => count(refresh + 1)}
        >
          更新列表
        </button>
      </div>
    </div>
  );
}
