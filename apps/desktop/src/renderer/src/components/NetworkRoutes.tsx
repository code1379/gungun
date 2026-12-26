import type { Settings } from "@gungun/domain";
import { useState } from "react";
import { useApp } from "../api";
import { Button, Field, Select, Textarea } from "./ui";

const configurable = {
  subscription: "订阅更新",
  cloudflare: "Cloudflare API",
  github: "GitHub 下载",
  gate: "VPN Gate 清单",
} as const;
const features = [
  [
    "ur.io",
    "管理接口强制物理直连",
    "额度、远端代理、地区、候选、申请和释放均使用网卡 DNS。失败时停止。",
  ],
  [
    "本机检测",
    "独立内核",
    "经过被测节点或链路。Gungun TUN 开启时，Mihomo 绑定默认出口网卡。",
  ],
  [
    "IP 优选",
    "候选扫描强制物理直连",
    "地址探测和下载均绑定网卡。GitHub 公共清单可经本机代理获取。",
  ],
] as const;

export function RouteHint({ name }: { name: (typeof features)[number][0] }) {
  const { data } = useApp();
  const item = features.find(([key]) => key === name)!;
  const last = data?.egress?.find((row) => row.feature.startsWith(name));
  return (
    <span className="text-xs text-muted-foreground" title={item[2]}>
      {name} · {item[1]}
      {last && "　最近 · " + last.route + " · " + last.result}
    </span>
  );
}

const local = [
  "localhost",
  "*.local",
  "*.lan",
  "127.0.0.0/8",
  "::1",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16",
  "fc00::/7",
  "fe80::/10",
];

export default function NetworkRoutes({
  routes,
  setRoutes,
  entries,
  change,
}: {
  routes: Settings["requestRoutes"];
  setRoutes: (routes: Settings["requestRoutes"]) => void;
  entries: string[];
  change: (next: string[]) => void;
}) {
  const { data } = useApp();
  const [filter, setFilter] = useState("");
  const [failed, setFailed] = useState(false);
  const events = (data?.egress ?? []).filter(
    (row) =>
      row.feature.startsWith(filter) &&
      (!failed || /失败|超时/.test(row.result)),
  );
  return (
    <div className="grid min-w-0 gap-4">
      <section className="settings-card settings-section">
        <h2>内部请求</h2>
        <p>各类管理与探测请求的出口绑定策略。</p>
        <div className="settings-card-list">
        {features.map(([name, , detail]) => (
          <div key={name} className="settings-card-row">
            <RouteHint name={name} />
            <p className="mt-1 text-xs text-muted-foreground">{detail}</p>
          </div>
        ))}
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          网卡名表示请求使用的绑定配置，无法确认时单独标记。这里不检测公网 IP。
        </p>
      </section>
      <section className="settings-card settings-section">
        <h2>联网策略</h2>
        <p>
          自动模式下优先物理直连。仅在读取请求连接失败且本机代理运行时改走代理。写入请求不会自动切换出口。
        </p>
        <div className="grid grid-cols-2 gap-4">
          {(Object.keys(configurable) as (keyof typeof configurable)[]).map(
            (key) => {
              const last = data?.egress?.find(
                (row) => row.feature === configurable[key],
              );
              return (
                <Field
                  key={key}
                  label={configurable[key]}
                  hint={
                    last
                      ? "最近 · " + last.route + " · " + last.result
                      : "暂无记录"
                  }
                >
                  <Select
                    value={routes[key]}
                    onValueChange={(value) =>
                      setRoutes({ ...routes, [key]: value })
                    }
                  >
                    <option value="auto">自动</option>
                    <option value="direct">强制直连</option>
                    <option value="proxy">当前代理</option>
                  </Select>
                </Field>
              );
            },
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          GitHub 下载指内核发布信息及安装包。VPN Gate
          指未指定前置节点的清单请求，已指定的前置节点优先。
        </p>
      </section>
      <section className="settings-card settings-section">
        <h2>代理核心直连规则</h2>
        <p>
          适用于系统代理和
          TUN，包括全局模式。匹配后由核心直连，流量仍会进入核心。不会修改 macOS
          的代理例外。
        </p>
        <p className="text-xs text-muted-foreground">
          TUN 内置直连包括 WARP 传输程序和服务器首跳 SSH
          端口。仅 TUN 支持进程名和目标端口，例如 process:Safari、tcp:22 和 udp:123。下方规则不影响独立测速。
        </p>
        <Field
          label="直连规则（域名、IP 或 CIDR）"
          hint="每行一项。*.example.com 包含根域及所有子域。IP 规则仅匹配已知地址。停止本机代理后保存。"
        >
          <Textarea
            rows={5}
            placeholder={"example.com\n*.example.org\n192.168.0.0/16"}
            value={entries.join("\n")}
            onChange={(e) => change(e.target.value.split("\n"))}
          />
        </Field>
        <div>
          <Button
            type="button"
            onClick={() =>
              change([...new Set([...entries.filter(Boolean), ...local])])
            }
          >
            添加本机与局域网规则
          </Button>
        </div>
      </section>
      <section className="settings-card settings-section">
        <h2>请求记录</h2>
        <div className="flex flex-wrap items-center gap-3">
          <Select
            aria-label="筛选请求功能"
            value={filter}
            onValueChange={setFilter}
          >
            <option value="">全部功能</option>
            {Object.values(configurable).map((label) => (
              <option key={label} value={label}>
                {label}
              </option>
            ))}
            {features.map(([key]) => (
              <option key={key} value={key}>
                {key}
              </option>
            ))}
          </Select>
          <Button
            type="button"
            aria-pressed={failed}
            onClick={() => setFailed(!failed)}
          >
            {failed ? "显示全部结果" : "仅看失败"}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          仅保留本次运行最近 100 条记录，退出后清空。
        </p>
        {!events.length && <p>暂无匹配的请求记录</p>}
        {events.map((row, index) => (
          <div
            key={index}
            className="grid grid-cols-[auto_1fr_1fr_1fr_auto] items-center gap-3 border-t border-border py-2 text-xs"
          >
            <time>
              {new Date(row.at).toLocaleTimeString("zh-CN", { hour12: false })}
            </time>
            <span>{row.feature}</span>
            <span>{row.route}</span>
            <span>{row.result}</span>
            <span>{row.ms} ms</span>
          </div>
        ))}
      </section>
    </div>
  );
}
