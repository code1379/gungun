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
import type { Warp as Manager } from "../../../main/warp";

type State = ReturnType<Manager["list"]>;
type Row = State["rows"][number];
const modes = ["免费注册", "导入配置", "Zero Trust"];
export default function Warp({ visible }: { visible: boolean }) {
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
  const [tag, setTag] = useState("");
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
      if (action === "diagnose") note(host + " · " + result);
      if (action === "publish")
        note("已加入节点与订阅，可在代理组和分流规则中选择该线路。");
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
      {message && <p className="text-sm text-primary">{message}</p>}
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
                导出含私钥的配置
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
                <Select value={tag} onValueChange={setTag}>
                  <option value="">WARP 专用分组</option>
                  {data?.tags
                    .filter((t) => t.kind === "manual" && t.id !== "warp")
                    .map((t) => (
                      <option value={t.id} key={t.id}>
                        {t.name}
                      </option>
                    ))}
                </Select>
                <Button
                  disabled={busy}
                  onClick={() => void perform("publish", { tag })}
                >
                  加入节点
                </Button>
              </div>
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
                  注册设备并绑定公钥。注册后将测试默认端点，不会切换系统代理。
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
  const [defaults, setDefaults] = useState<string[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let disposed = false;
    setDefaults([]);
    setError("");
    void call<{ ip: string; port: number }[]>("warp", {
      action: "endpoints",
      id: row.id,
      mode,
    })
      .then((list) => {
        if (!disposed)
          setDefaults(
            list.map(
              (e) =>
                (e.ip.includes(":") ? "[" + e.ip + "]" : e.ip) + ":" + e.port,
            ),
          );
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
  const dirty = mode !== row.mode || input !== row.custom || (manual && !input);
  return (
    <section className="space-y-4 rounded-xl border bg-card p-5">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">MASQUE 端点优选</h2>
        {row.active ? (
          <Button disabled={busy} onClick={() => void perform("stop")}>
            停止线路
          </Button>
        ) : (
          <Button
            variant="default"
            disabled={busy || (manual ? !input : !defaults.length)}
            onClick={() =>
              void perform("scan", { mode, custom: input, download })
            }
          >
            <Gauge />
            测试端点
          </Button>
        )}
      </div>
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
        <label className="flex items-center gap-3 rounded-lg border p-3 text-sm">
          <input
            type="radio"
            checked={!manual}
            disabled={locked}
            onChange={() => setManual(false)}
          />
          <span>
            默认端点
            <span className="mt-1 block text-xs text-muted-foreground">
              {error || defaults.join(" · ") || "正在读取…"}
            </span>
          </span>
        </label>
        <label className="flex items-center gap-3 rounded-lg border p-3 text-sm">
          <input
            type="radio"
            checked={manual}
            disabled={locked}
            onChange={() => setManual(true)}
          />
          自定义端点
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
      <div className="flex items-center gap-2 text-sm">
        <Checkbox
          disabled={locked}
          checked={download}
          onCheckedChange={measure}
        />
        测下载速度（每条可用线路约 1 MB）
      </div>
      {dirty && !!row.results.length && (
        <p className="text-sm text-muted-foreground">
          参数已修改，请重新测试。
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
                {["端点", "协议", "请求", "下载", "出口", ""].map((h) => (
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
                  </td>
                  <td>{r.protocol}</td>
                  {r.error ? (
                    <td colSpan={4} className="text-muted-foreground">
                      {r.error}
                    </td>
                  ) : (
                    <>
                      <td>{r.ms} ms</td>
                      <td>{r.speed === undefined ? "—" : r.speed + " KB/s"}</td>
                      <td>
                        {r.country} {r.exit}
                      </td>
                      <td>
                        <Button
                          disabled={locked || dirty}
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
