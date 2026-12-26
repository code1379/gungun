import { TaskMenu } from "./components/PageTasks";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import {
  Cloud,
  Server,
  Layers,
  ListTodo,
  Settings as SettingsIcon,
  CircleHelp,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { defaultPolicy, serviceKeys, syncDefaultSelection } from "@gungun/domain";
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

type PageId =
  | "proxies"
  | "rules"
  | "nodes"
  | "vps"
  | "deploy"
  | "network"
  | "cloudflare"
  | "preferred-ip"
  | "tasks"
  | "settings"
  | "help";

type DomainId = "nodes-domain" | "vps-domain" | "cloudflare-domain";

const domains: Array<{
  id: DomainId;
  label: string;
  icon: typeof Layers;
  defaultPage: PageId;
  tabs: Array<{ id: PageId; label: string }>;
}> = [
  {
    id: "nodes-domain",
    label: "节点",
    icon: Layers,
    defaultPage: "proxies",
    tabs: [
      { id: "proxies", label: "代理组" },
      { id: "nodes", label: "节点中心" },
      { id: "rules", label: "分流规则" },
    ],
  },
  {
    id: "vps-domain",
    label: "VPS",
    icon: Server,
    defaultPage: "vps",
    tabs: [
      { id: "vps", label: "主机管理" },
      { id: "deploy", label: "部署配置" },
      { id: "network", label: "网络服务" },
    ],
  },
  {
    id: "cloudflare-domain",
    label: "Cloudflare",
    icon: Cloud,
    defaultPage: "cloudflare",
    tabs: [
      { id: "cloudflare", label: "资源管理" },
      { id: "preferred-ip", label: "入口优选" },
    ],
  },
];

const utilities: Array<{ id: PageId; label: string; icon: typeof ListTodo }> = [
  { id: "tasks", label: "任务历史", icon: ListTodo },
  { id: "settings", label: "设置", icon: SettingsIcon },
  { id: "help", label: "帮助与文档", icon: CircleHelp },
];

const pageIds: PageId[] = [
  "proxies",
  "nodes",
  "vps",
  "deploy",
  "network",
  "cloudflare",
  "preferred-ip",
  "tasks",
  "settings",
  "help",
];

function domainForPage(page: PageId) {
  return domains.find((domain) => domain.tabs.some((tab) => tab.id === page));
}

export default function App() {
  const [visit, setVisit] = useState<{ tag: string }>();
  const [ipNode, setIPNode] = useState("");
  const [host, setHost] = useState<{ id: string }>();
  const [selectedVpsId, setSelectedVpsId] = useState("");
  const [page, setPage] = useState<PageId>("proxies");
  const [selectedTab, setSelectedTab] = useState<PageId>("proxies");
  const [, startTransition] = useTransition();
  const [settingsTab, setSettingsTab] = useState("proxy");
  const [visitedPages, setVisitedPages] = useState<Set<PageId>>(
    () => new Set(["proxies"]),
  );
  const tabListRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Partial<Record<PageId, HTMLButtonElement | null>>>({});
  const [indicator, setIndicator] = useState<{ x: number; w: number; ready: boolean }>({
    x: 0,
    w: 0,
    ready: false,
  });
  const navigate = (next: string) => {
    const id = next as PageId;
    const mountId = id === "rules" ? "proxies" : id;
    setSelectedTab(id);
    startTransition(() => {
      setVisitedPages((current) =>
        current.has(mountId) ? current : new Set(current).add(mountId),
      );
      setPage(id);
    });
  };
  const activeDomain = domainForPage(selectedTab);
  useLayoutEffect(() => {
    const update = () => {
      const el = tabRefs.current[selectedTab];
      if (!el) return;
      setIndicator((prev) =>
        prev.x === el.offsetLeft && prev.w === el.offsetWidth && prev.ready
          ? prev
          : { x: el.offsetLeft, w: el.offsetWidth, ready: true },
      );
    };
    update();
    const list = tabListRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(list);
    return () => observer.disconnect();
  }, [selectedTab, activeDomain?.id]);
  const openNodes = (id: string) => {
    setSelectedVpsId(id);
    setVisit({ tag: "vps-" + id });
    navigate("nodes");
  };
  const deploy = (id: string) => {
    setSelectedVpsId(id);
    setHost({ id });
    navigate("deploy");
  };
  const [collapsed, setCollapsed] = useState(false);
  const { data, error } = useApp();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key === "1") {
        event.preventDefault();
        navigate("proxies");
      } else if (event.key === "2") {
        event.preventDefault();
        navigate("vps");
      } else if (event.key === "3") {
        event.preventDefault();
        navigate("cloudflare");
      } else if (event.key === ",") {
        event.preventDefault();
        navigate("settings");
      } else if ((event.key === "[" || event.key === "]") && activeDomain) {
        event.preventDefault();
        const idx = activeDomain.tabs.findIndex((t) => t.id === selectedTab);
        const nextIdx =
          (idx + (event.key === "]" ? 1 : -1) + activeDomain.tabs.length) %
          activeDomain.tabs.length;
        navigate(activeDomain.tabs[nextIdx].id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeDomain, selectedTab]);

  const plan = useMemo(
    () =>
      data
        ? syncDefaultSelection(data.policy ?? defaultPolicy(), data.activeProxy, data)
        : null,
    [data],
  );
  const enabledRuleCount = useMemo(
    () =>
      plan
        ? plan.rules.filter((r) => r.enabled !== false).length +
          (plan.presets ? serviceKeys.filter((key) => plan.presets![key].enabled).length : 0)
        : 0,
    [plan],
  );
  const tabCounts: Partial<Record<PageId, number>> = useMemo(
    () =>
      data
        ? {
            proxies: plan?.groups.length ?? 0,
            nodes: data.nodes.length,
            rules: enabledRuleCount,
            vps: data.vps.length,
          }
        : {},
    [data, plan, enabledRuleCount],
  );

  const params = new URLSearchParams(window.location.search);
  const view = params.get("view");
  if (view && view !== "main")
    return (
      <>
        <WorkWindow type={view} id={params.get("id") || ""} />
        <Feedback />
      </>
    );

  const activeUtility = utilities.find((u) => u.id === selectedTab);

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
          <div className="nav-group" role="group" aria-label="工作区">
            {!collapsed && <div className="nav-label">工作区</div>}
            {domains.map((domain, index) => {
              const selected = activeDomain?.id === domain.id;
              return (
                <Button
                  variant="ghost"
                  key={domain.id}
                  title={collapsed ? `${domain.label} (⌘${index + 1})` : `⌘${index + 1}`}
                  aria-label={domain.label}
                  aria-current={selected ? "page" : undefined}
                  className={
                    collapsed
                      ? "nav-item h-auto justify-center border-0 px-0"
                      : "nav-item h-auto justify-start gap-3 border-0 px-3"
                  }
                  onClick={() => navigate(selected ? page : domain.defaultPage)}
                >
                  <domain.icon size={16} />
                  {!collapsed && <span>{domain.label}</span>}
                </Button>
              );
            })}
          </div>
        </nav>
        <div className="sidebar-utilities" role="group" aria-label="系统">
          {utilities.map((item) => {
            const selected = page === item.id;
            return (
              <Button
                variant="ghost"
                key={item.id}
                title={collapsed ? item.label : undefined}
                aria-label={item.label}
                aria-current={selected ? "page" : undefined}
                className={
                  collapsed
                    ? "nav-item nav-item-subtle h-auto justify-center border-0 px-0"
                    : "nav-item nav-item-subtle h-auto justify-start gap-3 border-0 px-3"
                }
                onClick={() => navigate(item.id)}
              >
                <item.icon size={16} />
                {!collapsed && <span>{item.label}</span>}
              </Button>
            );
          })}
        </div>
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
          {activeDomain ? (
            <div
              ref={tabListRef}
              className="topbar-tabs"
              role="tablist"
              aria-label={`${activeDomain.label}视图`}
              onKeyDown={(event) => {
                if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                event.preventDefault();
                const idx = activeDomain.tabs.findIndex((t) => t.id === selectedTab);
                const nextIdx =
                  (idx + (event.key === "ArrowRight" ? 1 : -1) + activeDomain.tabs.length) %
                  activeDomain.tabs.length;
                navigate(activeDomain.tabs[nextIdx].id);
              }}
            >
              {activeDomain.tabs.map((tab) => {
                const count = tabCounts[tab.id];
                const selected = selectedTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    ref={(el) => {
                      tabRefs.current[tab.id] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className="topbar-tab"
                    onClick={() => navigate(tab.id)}
                  >
                    <span>{tab.label}</span>
                    {typeof count === "number" && (
                      <span className="topbar-tab-count">{count}</span>
                    )}
                  </button>
                );
              })}
              {indicator.ready && (
                <span
                  aria-hidden="true"
                  className="topbar-tab-indicator"
                  style={{
                    width: `${indicator.w - 20}px`,
                    transform: `translateX(${indicator.x + 10}px)`,
                  }}
                />
              )}
            </div>
          ) : (
            <span className="topbar-title">{activeUtility?.label}</span>
          )}
          <span className="grow" />
          <div className="topbar-end">
            <TaskMenu history={() => navigate("tasks")} />
          </div>
        </div>
        <div className="page-content">
          {pageIds.map((itemId) => {
            if (!visitedPages.has(itemId)) return null;
            const visible =
              itemId === "proxies"
                ? page === "proxies" || page === "rules"
                : page === itemId;
            const content =
              itemId === "vps" ? (
                <Vps
                  deploy={deploy}
                  openNodes={openNodes}
                  visible={page === "vps"}
                  selectedVpsId={selectedVpsId}
                  onSelectVps={setSelectedVpsId}
                />
              ) : itemId === "deploy" ? (
                <Deploy
                  host={host}
                  openNodes={openNodes}
                  visible={page === "deploy"}
                  selectedVpsId={selectedVpsId}
                  onSelectVps={setSelectedVpsId}
                />
              ) : itemId === "cloudflare" ? (
                <Cloudflare />
              ) : itemId === "network" ? (
                <Network
                  selectedVpsId={selectedVpsId}
                  onSelectVps={setSelectedVpsId}
                />
              ) : itemId === "proxies" ? (
                <Proxies
                  navigate={navigate}
                  visible={visible}
                  activeTab={page === "rules" ? "rules" : "groups"}
                  onTabChange={(next) => navigate(next === "rules" ? "rules" : "proxies")}
                />
              ) : itemId === "nodes" ? (
                <Nodes
                  visit={visit}
                  deploy={deploy}
                  visible={page === "nodes"}
                  openIPs={(id) => {
                    setIPNode(id);
                    navigate("preferred-ip");
                  }}
                />
              ) : itemId === "preferred-ip" ? (
                <PreferredIP node={ipNode} clearNode={() => setIPNode("")} />
              ) : itemId === "tasks" ? (
                <Tasks />
              ) : itemId === "settings" ? (
                <Settings
                  visible={page === "settings"}
                  tab={settingsTab}
                  onTabChange={setSettingsTab}
                />
              ) : (
                <Help />
              );
            return (
              <section
                key={itemId}
                className="page-panel"
                hidden={!visible}
              >
                {content}
                {!data && !error && <LoadingSkeleton />}
              </section>
            );
          })}
        </div>
        <ProxyBar
          openRoutes={() => {
            setSettingsTab("routes");
            navigate("settings");
          }}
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
