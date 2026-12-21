import { useState } from "react";
import {
  Cloud,
  Activity,
  Server,
  Rocket,
  Network as NetworkIcon,
  Layers,
  Route,
  Radar,
  ListTodo,
  Settings as SettingsIcon,
  CircleHelp,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import mascotLogo from "./assets/gungun-mascot.png";
import "./brand.css";
import { useApp } from "./api";
import { Feedback, Button, LoadingSkeleton } from "./components/ui";
import Vps from "./pages/Vps";
import Deploy from "./pages/Deploy";
import Network from "./pages/Network";
import Proxies from "./pages/Proxies";
import Nodes from "./pages/Nodes";
import PreferredIP from "./pages/PreferredIP";
import Tasks from "./pages/Tasks";
import Settings from "./pages/Settings";
import Help from "./pages/Help";
import WorkWindow from "./pages/WorkWindow";
import Cloudflare from "./pages/Cloudflare";
import ProxyBar from "./components/ProxyBar";
const navigation = [
  { id: "proxies", label: "代理组", icon: Route },
  { id: "nodes", label: "节点中心", icon: Layers },
  { id: "vps", label: "VPS 管理", icon: Server },
  { id: "cloudflare", label: "Cloudflare", icon: Cloud },
  { id: "network", label: "网络服务", icon: NetworkIcon },
  { id: "tasks", label: "任务历史", icon: ListTodo },
  { id: "settings", label: "设置", icon: SettingsIcon },
  { id: "help", label: "帮助与文档", icon: CircleHelp },
];
const pages = [
  ...navigation,
  { id: "deploy", label: "部署配置", icon: Rocket },
  { id: "preferred-ip", label: "入口 IP 优选", icon: Radar },
];
export default function App() {
  const [visit, setVisit] = useState<{ tag: string }>();
  const [ipNode, setIPNode] = useState("");
  const [host, setHost] = useState<{ id: string }>();
  const [page, setPage] = useState("proxies");
  const [settingsTab, setSettingsTab] = useState("proxy");
  const [visitedPages, setVisitedPages] = useState<Set<string>>(
    () => new Set(["proxies"]),
  );
  const navigate = (id: string) => {
    setVisitedPages((current) => new Set(current).add(id));
    setPage(id);
  };
  const section =
    page === "deploy" ? "vps" : page === "preferred-ip" ? "cloudflare" : page;
  const openNodes = (id: string) => {
    setVisit({ tag: "vps-" + id });
    navigate("nodes");
  };
  const deploy = (id: string) => {
    setHost({ id });
    navigate("deploy");
  };
  const [collapsed, setCollapsed] = useState(false);
  const { data, error } = useApp();
  const params = new URLSearchParams(window.location.search);
  const view = params.get("view");
  if (view && view !== "main")
    return (
      <>
        <WorkWindow type={view} id={params.get("id") || ""} />
        <Feedback />
      </>
    );
  const running =
    data?.tasks.filter((t) =>
      ["queued", "running", "cancelling"].includes(t.state),
    ).length || 0;
  return (
    <div className={collapsed ? "shell collapsed" : "shell"}>
      <aside className="sidebar">
        <div className="window-drag" />
        <div className="brand">
          <div className="brand-mark">
            <img src={mascotLogo} alt="" aria-hidden="true" />
          </div>
          {!collapsed && (
            <div>
              <strong>Gungun</strong>
              <small>本地网络工作台</small>
            </div>
          )}
        </div>
        <nav aria-label="主导航">
          {(
            [
              ["日常使用", navigation.slice(0, 2)],
              ["基础设施", navigation.slice(2, 5)],
              ["系统", navigation.slice(5)],
            ] as const
          ).map(([label, items]) => (
            <div
              className="nav-group"
              key={label}
              role="group"
              aria-label={label}
            >
              {!collapsed && <div className="nav-label">{label}</div>}
              {items.map((item) => (
                <Button
                  variant="ghost"
                  key={item.id}
                  title={collapsed ? item.label : undefined}
                  aria-label={item.label}
                  aria-current={section === item.id ? "page" : undefined}
                  className={
                    collapsed
                      ? "nav-item h-auto justify-center border-0 px-0"
                      : "nav-item h-auto justify-start gap-3 border-0 px-3"
                  }
                  onClick={() => navigate(item.id)}
                >
                  <item.icon size={16} />
                  {!collapsed && <span>{item.label}</span>}
                </Button>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          {!collapsed && (
            <div className="local-status">
              <span className={data ? "status-dot" : "status-dot pending"} />
              <span>本机工作区</span>
              <small>{data ? "已就绪" : "载入中"}</small>
            </div>
          )}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setCollapsed(!collapsed)}
            aria-label={collapsed ? "展开菜单" : "折叠菜单"}
          >
            {collapsed ? (
              <PanelLeftOpen size={16} />
            ) : (
              <PanelLeftClose size={16} />
            )}
          </Button>
        </div>
      </aside>
      <main className="workspace">
        <div className="topbar window-drag">
          {section === "vps" || section === "cloudflare" ? (
            <div className="workspace-switch">
              {(section === "vps"
                ? [
                    ["vps", "主机管理"],
                    ["deploy", "部署配置"],
                  ]
                : [
                    ["cloudflare", "Cloudflare 资源"],
                    ["preferred-ip", "入口 IP 优选"],
                  ]
              ).map(([id, label]) => (
                <Button
                  key={id}
                  size="sm"
                  variant="ghost"
                  aria-pressed={page === id}
                  onClick={() => navigate(id)}
                >
                  {label}
                </Button>
              ))}
            </div>
          ) : (
            <span>{navigation.find((n) => n.id === page)?.label}</span>
          )}
          <span className="grow" />
          <Button
            size="sm"
            variant="ghost"
            className="topbar-status"
            onClick={() => navigate("tasks")}
          >
            <Activity size={16} />
            {running ? `${running} 个任务进行中` : "任务记录"}
            {data?.tasks.at(-1)?.state === "failed" && (
              <span className="error-text">最近任务失败</span>
            )}
          </Button>
        </div>
        <div className="page-content">
          {pages.map((item) => {
            if (!visitedPages.has(item.id)) return null;
            const content =
              item.id === "vps" ? (
                <Vps
                  deploy={deploy}
                  openNodes={openNodes}
                  visible={page === "vps"}
                />
              ) : item.id === "deploy" ? (
                <Deploy
                  host={host}
                  openNodes={openNodes}
                  visible={page === "deploy"}
                />
              ) : item.id === "cloudflare" ? (
                <Cloudflare />
              ) : item.id === "network" ? (
                <Network />
              ) : item.id === "proxies" ? (
                <Proxies navigate={navigate} visible={page === "proxies"} />
              ) : item.id === "nodes" ? (
                <Nodes
                  visit={visit}
                  deploy={deploy}
                  visible={page === "nodes"}
                  openIPs={(id) => {
                    setIPNode(id);
                    navigate("preferred-ip");
                  }}
                />
              ) : item.id === "preferred-ip" ? (
                <PreferredIP node={ipNode} clearNode={() => setIPNode("")} />
              ) : item.id === "tasks" ? (
                <Tasks />
              ) : item.id === "settings" ? (
                <Settings visible={page === "settings"} tab={settingsTab} onTabChange={setSettingsTab} />
              ) : (
                <Help />
              );
            return (
              <section
                key={item.id}
                className="page-panel"
                hidden={page !== item.id}
              >
                {content}
                {!data && !error && <LoadingSkeleton />}
              </section>
            );
          })}
        </div>
        <ProxyBar
          openRoutes={() => { setSettingsTab("routes"); navigate("settings"); }}
          openSettings={() => {
            setSettingsTab("proxy");
            navigate("settings");
          }}
        />
      </main>
      <Feedback />
    </div>
  );
}
