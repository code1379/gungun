import { useState } from "react";
import {
  Cloud,
  LayoutDashboard,
  Server,
  Rocket,
  Network as NetworkIcon,
  Layers,
  Route,
  Radar,
  Globe,
  ListTodo,
  Settings as SettingsIcon,
  CircleHelp,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import mascotLogo from "./assets/gungun-mascot.png";
import "./brand.css";
import { useApp } from "./api";
import { Feedback, Button } from "./components/ui";
import Dashboard from "./pages/Dashboard";
import Vps from "./pages/Vps";
import Deploy from "./pages/Deploy";
import Network from "./pages/Network";
import Proxies from "./pages/Proxies";
import Nodes from "./pages/Nodes";
import Warp from "./pages/Warp";
import UrNetwork from "./pages/UrNetwork";
import PreferredIP from "./pages/PreferredIP";
import Tasks from "./pages/Tasks";
import Settings from "./pages/Settings";
import Help from "./pages/Help";
import WorkWindow from "./pages/WorkWindow";
import Cloudflare from "./pages/Cloudflare";
import ProxyBar from "./components/ProxyBar";
const navigation = [
  { id: "dashboard", label: "主控制台", icon: LayoutDashboard },
  { id: "proxies", label: "代理组", icon: Route },
  { id: "vps", label: "VPS 管理", icon: Server },
  { id: "deploy", label: "部署中心", icon: Rocket },
  { id: "cloudflare", label: "Cloudflare", icon: Cloud },
  { id: "network", label: "网络服务", icon: NetworkIcon },
  { id: "nodes", label: "节点与订阅", icon: Layers },
  { id: "warp", label: "WARP", icon: Cloud },
  { id: "ur", label: "ur.io 筛选", icon: Globe },
  { id: "preferred-ip", label: "优选 IP", icon: Radar },
  { id: "tasks", label: "任务历史", icon: ListTodo },
  { id: "settings", label: "设置", icon: SettingsIcon },
  { id: "help", label: "帮助与文档", icon: CircleHelp },
];
export default function App() {
  const [warpVisit, visitWarpNodes] = useState(0);
  const [page, setPage] = useState("dashboard");
  const [settingsTab, setSettingsTab] = useState("proxy");
  const [visitedPages, setVisitedPages] = useState<Set<string>>(() => new Set(["dashboard"]));
  const navigate = (id: string) => {
    setVisitedPages((current) => new Set(current).add(id));
    setPage(id);
  };
  const [collapsed, setCollapsed] = useState(false);
  const { data } = useApp();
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
    data?.tasks.filter((t) => ["queued", "running", "cancelling"].includes(t.state)).length ||
    0;
  return (
    <div
      className={`shell grid h-screen grid-rows-[minmax(0,1fr)] overflow-hidden text-foreground ${collapsed ? "collapsed grid-cols-[72px_1fr]" : "grid-cols-[220px_1fr]"}`}
    >
      <aside className="sidebar flex min-h-0 w-full flex-col overflow-hidden border-r border-border bg-sidebar text-sidebar-foreground">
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
        <nav aria-label="主导航" className="min-h-0 overflow-y-auto [&>button]:shrink-0">
          {navigation.map((item) => (
            <Button
              variant="ghost"
              key={item.id}
              title={collapsed ? item.label : undefined}
              className={`nav-item justify-start ${page === item.id ? "active" : ""}`}
              onClick={() => navigate(item.id)}
            >
              <item.icon size={18} />
              {!collapsed && <span>{item.label}</span>}
            </Button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          {!collapsed && (
            <div className="local-status">
              <span className="status-dot" />
              <span>本机工作区</span>
              <small>{data ? "已就绪" : "载入中"}</small>
            </div>
          )}
          <Button
            variant="ghost"
            onClick={() => setCollapsed(!collapsed)}
            aria-label={collapsed ? "展开菜单" : "折叠菜单"}
          >
            {collapsed ? (
              <PanelLeftOpen size={17} />
            ) : (
              <PanelLeftClose size={17} />
            )}
          </Button>
        </div>
      </aside>
      <main className="workspace flex min-h-0 min-w-0 flex-col bg-background">
        <div className="topbar window-drag">
          <span>{navigation.find((n) => n.id === page)?.label}</span>
          <span className="grow" />
          <span className="topbar-status">
            {running ? `${running} 个任务进行中` : "本地管理 · SSH 同步"}
          </span>
        </div>
        <div className="page-content relative min-h-0 flex-1 overflow-hidden">
          {navigation.map((item) => {
            if (!visitedPages.has(item.id)) return null;
            const content = item.id === "dashboard" ? <Dashboard navigate={navigate} />
              : item.id === "vps" ? <Vps visible={page === "vps"} />
              : item.id === "deploy" ? <Deploy />
              : item.id === "cloudflare" ? <Cloudflare />
              : item.id === "network" ? <Network />
              : item.id === "proxies" ? <Proxies navigate={navigate} visible={page === "proxies"} />
              : item.id === "nodes" ? <Nodes warpVisit={warpVisit} />
              : item.id === "warp" ? <Warp openNodes={()=>{visitWarpNodes(v=>v+1);navigate("nodes")}} visible={page === "warp"} />
              : item.id === "ur" ? <UrNetwork visible={page === "ur"} />
              : item.id === "preferred-ip" ? <PreferredIP />
              : item.id === "tasks" ? <Tasks />
              : item.id === "settings" ? <Settings tab={settingsTab} onTabChange={setSettingsTab} />
              : <Help />;
            return <section key={item.id} className="page-panel absolute inset-0 overflow-auto px-7 py-7" hidden={page !== item.id}>{content}</section>;
          })}
        </div>
        <ProxyBar openSettings={() => {
          setSettingsTab("proxy");
          navigate("settings");
        }} />
      </main>
      <Feedback />
    </div>
  );
}
