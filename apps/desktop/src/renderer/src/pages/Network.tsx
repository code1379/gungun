import { recoveryZone } from "@gungun/domain";
import { usePageTasks } from "../components/PageTasks";
import { useEffect, useRef, useState } from "react";
import { Plus, Globe, Shield, RefreshCw, DatabaseBackup } from "lucide-react";
import { RemoteState, Website } from "@gungun/domain";
import { useApp } from "../api";
import { Badge, Button, Confirm, Empty, Field, Modal, PageHeader, pretty, protocolLabels, Select, Input } from "../components/ui";
interface Zone {
  id: string;
  name: string;
  account: { id: string; name: string };
}
export default function Network({
  selectedVpsId,
  onSelectVps,
}: {
  selectedVpsId?: string;
  onSelectVps?: (id: string) => void;
} = {}) {
  const { data, call, run } = useApp();
  const pageTasks = usePageTasks();
  const [vpsId, setVpsId] = useState(selectedVpsId || "");
  const syncedShared = useRef<string>("");
  const [remote, setRemote] = useState<RemoteState | null>(null);
  const [website, setWebsite] = useState<Website | null>(null);
  const [output, setOutput] = useState<unknown>(null);
  const [backups, setBackups] = useState<string[]>([]);
  const [backupId, setBackupId] = useState("");
  const [tab, setTab] = useState("services");
  const [zones, setZones] = useState<Zone[]>([]);
  const [zoneChoice, setZoneChoice] = useState<string>();
  const [pendingRead, setPendingRead] = useState<string | null>(null);
  const [pendingSave, setPendingSave] = useState<string | null>(null);
  const pageRuns = data?.tasks.filter((task) =>
    pageTasks.tasks.includes(task) || (task.type === "自动续期证书" && vpsId && task.vpsId === vpsId)
  ) ?? [];
  const latestSuccessId = pageRuns.findLast((task) => task.vpsId === vpsId && task.state === "success")?.id;
  useEffect(() => {
    if (!data || !selectedVpsId || syncedShared.current === selectedVpsId) return;
    if (!data.vps.some((v) => v.id === selectedVpsId)) return;
    syncedShared.current = selectedVpsId;
    setVpsId(selectedVpsId);
    setZoneChoice(undefined);
    setRemote(null);
    setOutput(null);
    setBackups([]);
    void call<RemoteState>("remoteRead", { vpsId: selectedVpsId, action: "config" }).then(setRemote).catch(() => {});
  }, [call, data, selectedVpsId]);
  useEffect(() => {
    if (!latestSuccessId || !vpsId) return;
    let current = true;
    void call<RemoteState>("remoteRead", { vpsId, action: "config" }).then((state) => {
      if (current) setRemote(state);
    }).catch(() => {});
    return () => { current = false; };
  }, [call, latestSuccessId, vpsId]);
  if (!data) return null;
  const vps = data.vps.find((v) => v.id === vpsId);
  const zoneName = vps ? recoveryZone(vps, data.nodes, remote) : "";
  const zoneId = zoneChoice ?? (vps?.zoneId || "");
  const isActionRunning = (name: string) => data.tasks.some((task) => task.vpsId === vpsId && task.type === name && ["queued", "running", "cancelling"].includes(task.state));
  const isDeployRunning = data.tasks.some((task) => task.vpsId === vpsId && task.type === "部署网站" && ["queued", "running", "cancelling"].includes(task.state));
  const runRead = (id: string, action: () => Promise<unknown>, success = "") => {
    if (pendingRead) return;
    void run(async () => {
      setPendingRead(id);
      try { await action(); } finally { setPendingRead(null); }
    }, success);
  };
  const runSave = (id: string, action: () => Promise<unknown>, success = "") => {
    if (pendingSave) return;
    void run(async () => {
      setPendingSave(id);
      try { await action(); } finally { setPendingSave(null); }
    }, success);
  };
  const load = async (id = vpsId, manual = false) => {
    setRemote(
      await call<RemoteState>("remoteRead", { vpsId: id, action: "config", ...(manual ? { manual: true } : {}) }),
    );
  };
  const action = (name: string) => {
    void run(
      () => pageTasks.submit("remoteAction", { vpsId, action: name }),
    );
  };
  return (
    <>
      <PageHeader
        title="网络服务"
        description="管理远程协议、网站、WARP 与配置备份。"
        actions={
          <>
            <Select
              className="inline-select"
              value={vpsId}
              onValueChange={(value) => {
                const id = value;
                syncedShared.current = id;
                onSelectVps?.(id);
                setVpsId(id);
                setZoneChoice(undefined);
                setRemote(null);
                setOutput(null);
                setBackups([]);
                if (id) void run(() => load(id));
              }}
            >
              <option value="">选择 VPS</option>
              {data.vps.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </Select>
            <Button
              loading={pendingRead === "refresh"}
              disabled={!vpsId || pendingRead !== null}
              onClick={() => {
                runRead("refresh", () => load(vpsId, true));
              }}
            >
              <RefreshCw size={15} />
              刷新
            </Button>
          </>
        }
      />
      {vps ? (
        <>
          <div className="tag-bar">
            {[
              { id: "services", name: "协议服务" },
              { id: "domains", name: "域名管理" },
              { id: "websites", name: "网站与转发" },
              { id: "warp", name: "WARP" },
              { id: "backups", name: "备份与证书" },
            ].map((t) => (
              <button
                key={t.id}
                className={`tag-tab ${tab === t.id ? "active" : ""}`}
                onClick={() => setTab(t.id)}
              >
                {t.name}
              </button>
            ))}
          </div>
          {tab === "services" && (
            <>
              <div className="section-heading">
                <h2>运行配置</h2>
                <Button loading={isActionRunning("restart")} disabled={isActionRunning("restart")} onClick={() => action("restart")}>
                  验证并重启服务
                </Button>
              </div>
              {remote?.services.length ? (
                <div className="host-list">
                  {remote.services.map((s) => (
                    <div className="host-row" key={s.id}>
                      <div className="host-symbol">
                        <Globe size={19} />
                      </div>
                      <div className="grow">
                        <strong>{protocolLabels[s.protocol]}</strong>
                        <p>
                          监听 {s.port} · 公网 {s.publicPort} · Edge{" "}
                          {s.edgePort}
                        </p>
                      </div>
                      <Badge>{s.access.toUpperCase()}</Badge>
                      <Badge tone={s.egress === "WARP" ? "blue" : "neutral"}>
                        {s.egress}
                      </Badge>
                      <Confirm
                        title="删除远程协议服务？"
                        description="fq 将备份配置、预检查、应用并验证；失败会回滚。本机同步时会移除对应节点和受影响链路。"
                        onConfirm={() =>
                          pageTasks.submit("removeRemote", {
                            vpsId,
                            kind: "service",
                            id: s.id,
                          })
                        }
                      >
                        删除
                      </Confirm>
                    </div>
                  ))}
                </div>
              ) : (
                <Empty title="尚未部署协议">
                  在部署配置选择协议并部署，然后刷新查看远程配置。
                </Empty>
              )}
              <div className="toolbar">
                <Button
                  loading={pendingRead === "service-status"}
                  disabled={pendingRead !== null}
                  onClick={() => runRead("service-status", async () => setOutput(await call("remoteRead", { vpsId, action: "status", manual: true })))}
                >
                  检查服务状态
                </Button>
                <Button
                  onClick={() => {
                    void run(() =>
                      call("openWindow", { type: "logs", id: vpsId }),
                    );
                  }}
                >
                  实时日志
                </Button>
                <Button loading={isActionRunning("core update sing-box")} disabled={isActionRunning("core update sing-box")} onClick={() => action("core update sing-box")}>
                  更新 sing-box
                </Button>
              </div>
            </>
          )}
          {tab === "domains" && (
            <section className="section">
              <div className="section-heading">
                <h2>VPS 独立域名空间</h2>
                <Badge>{vps.namespace}</Badge>
              </div>
              <p className="hint">
                独立标识在创建 VPS 时自动生成并固定。选择 Cloudflare Zone 后，Gungun 会自动组合完整域名；添加 VPS 时不需要配置 Cloudflare。
              </p>
              <dl className="details">
                <dt>独立标识</dt>
                <dd>{vps.namespace}</dd>
                <dt>完整域名空间</dt>
                <dd>{zoneName ? `${vps.namespace}.${zoneName}` : "尚未绑定 Cloudflare Zone"}</dd>
                <dt>共享伪装站域名</dt>
                <dd>{remote?.camouflage?.domain || (zoneName ? `web-${vps.namespace}.${zoneName}` : "绑定 Zone 后自动显示")}</dd>
              </dl>
              {zoneName && !vps.zoneId && (
                <p className="hint">
                  已识别原域名空间 {vps.namespace}.{zoneName}，尚未恢复 Cloudflare 绑定。
                  读取 Zone 后会自动恢复唯一匹配的绑定。
                </p>
              )}
              <Field label="Cloudflare Zone" hint="选择由当前 Cloudflare 账户托管、准备分配给这台 VPS 的域名区域。API 凭据在「设置」中配置。">
                <div className="input-action">
                  <Select value={zoneId} onValueChange={setZoneChoice}>
                    <option value="">未绑定</option>
                    {vps.zoneId && !zones.some((z) => z.id === vps.zoneId) && (
                      <option value={vps.zoneId}>{vps.zoneName || vps.zoneId}</option>
                    )}
                    {zones.map((z) => (
                      <option key={z.id} value={z.id}>{z.name}</option>
                    ))}
                  </Select>
                  <Button
                    type="button"
                    loading={pendingRead === "zones"}
                    disabled={pendingRead !== null}
                    onClick={() => runRead("zones", async () => setZones(await call<Zone[]>("zones")))}
                  >
                    读取 Zone
                  </Button>
                </div>
              </Field>
              <div className="toolbar">
                <Button
                  variant="default"
                  loading={pendingSave === "zone"}
                  disabled={pendingSave !== null || (!zoneId && !vps.zoneId)}
                  onClick={() => {
                    runSave("zone", async () => {
                      const selectedZone = zones.find((z) => z.id === zoneId);
                      if (zoneId && !selectedZone && zoneId !== vps.zoneId)
                        throw new Error("请先读取 Cloudflare Zone，再选择要绑定的域名");
                      await call("saveVps", {
                        ...vps,
                        zoneId,
                        zoneUnbound: !zoneId,
                        zoneName: selectedZone?.name || (zoneId === vps.zoneId ? vps.zoneName : ""),
                        accountId: selectedZone?.account.id || (zoneId === vps.zoneId ? vps.accountId : ""),
                      });
                    }, "域名空间配置已保存");
                  }}
                >
                  保存域名配置
                </Button>
              </div>
              <section className="section">
                <div className="section-heading">
                  <h3>共享伪装站</h3>
                  <Badge tone={remote?.camouflage ? "good" : "neutral"}>{remote?.camouflage ? "已部署" : "尚未部署"}</Badge>
                </div>
                <p className="hint">
                  每台 VPS 只部署一份内置静态网站，通过固定 Argo Tunnel 发布，不占用 NAT 公网端口映射。
                </p>
                <dl className="details">
                  <dt>网站域名</dt>
                  <dd>{remote?.camouflage?.domain || (zoneName ? `web-${vps.namespace}.${zoneName}` : "绑定 Cloudflare Zone 后生成")}</dd>
                  <dt>本机监听端口</dt>
                  <dd>{remote?.camouflage?.port ?? "部署时自动分配，仅监听本机"}</dd>
                  <dt>发布方式</dt>
                  <dd>Cloudflare Argo Tunnel</dd>
                </dl>
                <Button
                  variant="default"
                  loading={data.tasks.some((task) => task.vpsId === vpsId && task.type === "部署共享伪装站" && ["queued", "running", "cancelling"].includes(task.state))}
                  disabled={!vps.zoneId || !vps.zoneName || !vps.accountId || data.tasks.some((task) => task.vpsId === vpsId && task.type === "部署共享伪装站" && ["queued", "running", "cancelling"].includes(task.state))}
                  onClick={() => void run(
                    () => pageTasks.submit("deployCamouflage", { vpsId }),
                  )}
                >
                  {remote?.camouflage ? "检查 / 修复共享伪装站" : "部署共享伪装站"}
                </Button>
              </section>
            </section>
          )}
          {tab === "websites" && (
            <>
              <div className="section-heading">
                <h2>网站与端口转发</h2>
                <Button
                  variant="default"
                  onClick={() =>
                    setWebsite({
                      id: `site-${Date.now()}`,
                      domain: vps.zoneName
                        ? `site-${vps.namespace}.${vps.zoneName}`
                        : "",
                      target: "127.0.0.1",
                      targetPort: 3000,
                      upstreamTLS: false,
                      access: "direct",
                      port: 443,
                      publicPort: 443,
                      edgePort: 443,
                    })
                  }
                >
                  <Plus size={15} />
                  添加网站
                </Button>
              </div>
              {remote?.websites.length ? (
                <div className="host-list">
                  {remote.websites.map((w) => (
                    <div key={w.id} className="host-row">
                      <Globe size={20} />
                      <div className="grow">
                        <strong>{w.domain}</strong>
                        <p>
                          {w.upstreamTLS ? "HTTPS" : "HTTP"} → {w.target}:
                          {w.targetPort}
                        </p>
                      </div>
                      <Badge>{w.access.toUpperCase()}</Badge>
                      <Button onClick={() => setWebsite(w)}>编辑</Button>
                      <Confirm
                        title="删除网站？"
                        description="删除远程 Caddy 路由，配置失败时回滚。DNS 记录保留，避免影响外部使用。"
                        onConfirm={() =>
                          pageTasks.submit("removeRemote", {
                            vpsId,
                            kind: "website",
                            id: w.id,
                          })
                        }
                      >
                        删除
                      </Confirm>
                    </div>
                  ))}
                </div>
              ) : (
                <Empty title="把应用连接到域名">
                  目标服务可运行在任意端口。Caddy 负责 HTTPS
                  与反向代理，支持公网、CDN 和 Argo。
                </Empty>
              )}
            </>
          )}
          {tab === "warp" && (
            <section className="section">
              <div className="feature-heading">
                <Shield size={28} />
                <div>
                  <h2>服务器 WARP</h2>
                  <p>
                    通过所选 VPS 上的 SOCKS 代理出站。各协议单独选择 DIRECT 或 WARP。
                  </p>
                </div>
              </div>
              <p className="hint">
                自动安装支持 Debian / Ubuntu。安装会使用 Cloudflare
                官方软件源，连接时接受 WARP 服务条款。
              </p>
              <div className="toolbar wrap">
                <Button
                  variant="default"
                  loading={isActionRunning("warp install")}
                  disabled={isActionRunning("warp install")}
                  onClick={() => action("warp install")}
                >
                  安装并连接 WARP
                </Button>
                <Button loading={isActionRunning("warp connect")} disabled={isActionRunning("warp connect")} onClick={() => action("warp connect")}>连接</Button>
                <Button loading={isActionRunning("warp disconnect")} disabled={isActionRunning("warp disconnect")} onClick={() => action("warp disconnect")}>断开</Button>
                <Button loading={isActionRunning("warp status")} disabled={isActionRunning("warp status")} onClick={() => action("warp status")}>检查状态</Button>
              </div>
            </section>
          )}
          {tab === "backups" && (
            <>
              <section className="section">
                <div className="feature-heading">
                  <DatabaseBackup size={25} />
                  <div>
                    <h2>配置备份</h2>
                    <p>每次配置变更前自动创建备份，也可以手动备份。</p>
                  </div>
                </div>
                <div className="toolbar">
                  <Button loading={isActionRunning("backup")} disabled={isActionRunning("backup")} onClick={() => action("backup")}>创建备份</Button>
                  <Button
                    loading={pendingRead === "backups"}
                    disabled={pendingRead !== null}
                    onClick={() => {
                      runRead("backups", async () => {
                        const result = await call<{ backups: string[] }>(
                          "remoteRead",
                          { vpsId, action: "backups" },
                        );
                        setBackups(result.backups);
                      });
                    }}
                  >
                    读取备份
                  </Button>
                  <Select
                    className="inline-select"
                    value={backupId}
                    onValueChange={(value) => setBackupId(value)}
                  >
                    <option value="">选择备份</option>
                    {backups.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </Select>
                  <Button
                    loading={isActionRunning("restore")}
                    disabled={!backupId || isActionRunning("restore")}
                    onClick={() => {
                      void run(
                        () =>
                          pageTasks.submit("remoteAction", {
                            vpsId,
                            action: "restore",
                            backupId,
                          }),
                      );
                    }}
                  >
                    恢复所选备份
                  </Button>
                </div>
              </section>
              <section className="section">
                <h2>独立泛域名证书</h2>
                <dl className="details">
                  <dt>域名</dt>
                  <dd>
                    *.{vps.namespace}.{vps.zoneName || "尚未配置 Zone"}
                  </dd>
                  <dt>到期时间</dt>
                  <dd>
                    {remote?.certificate
                      ? new Date(remote.certificate.notAfter).toLocaleString()
                      : "尚未申请"}
                  </dd>
                </dl>
                <p className="hint">
                  使用 Let's Encrypt DNS-01。Gungun
                  运行时每日检查，临近到期自动续期；Mac 离线时无法执行 DNS-01。
                </p>
                <Button loading={isActionRunning("renew")} disabled={isActionRunning("renew")} onClick={() => action("renew")}>申请 / 续期证书</Button>
              </section>
            </>
          )}
          {output !== null && <pre className="output">{pretty(output)}</pre>}
        </>
      ) : (
        <Empty title="选择一台 VPS">
          远程服务状态、网站和备份将从 fq 读取。
        </Empty>
      )}
      <Modal
        open={!!website}
        onClose={() => setWebsite(null)}
        title="网站与端口转发"
        description="填写目标地址和端口，自动管理 DNS、Caddy、证书与失败回滚。"
        wide
        footer={<Button form="network-website-form" type="submit" variant="default" loading={isDeployRunning} disabled={isDeployRunning}>部署网站</Button>}
      >
        {website && (
          <form
            id="network-website-form"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await pageTasks.submit("deploy", { vpsId, website });
                setWebsite(null);
              });
            }}
          >
            <div className="form-grid">
              <Field label="网站域名">
                <Input
                  required
                  value={website.domain}
                  onChange={(e) =>
                    setWebsite({ ...website, domain: e.target.value })
                  }
                />
              </Field>
              <Field label="接入方式">
                <Select
                  value={website.access}
                  onValueChange={(value) => {
                    const access = value as Website["access"];
                    setWebsite({
                      ...website,
                      access,
                      port: access === "argo" ? 18800 : 443,
                    });
                  }}
                >
                  <option value="direct">公网 IP / 已有端口映射</option>
                  <option value="cdn">Cloudflare CDN</option>
                  <option value="argo">Argo Tunnel</option>
                </Select>
              </Field>
              <Field label="目标 IP / 主机名">
                <Input
                  required
                  value={website.target}
                  onChange={(e) =>
                    setWebsite({ ...website, target: e.target.value })
                  }
                />
              </Field>
              <Field label="目标端口">
                <Input
                  required
                  type="number"
                  min={1}
                  max={65535}
                  value={website.targetPort}
                  onChange={(e) =>
                    setWebsite({
                      ...website,
                      targetPort: Number(e.target.value),
                    })
                  }
                />
              </Field>
              <Field label="回源协议">
                <Select
                  value={website.upstreamTLS ? "https" : "http"}
                  onValueChange={(value) =>
                    setWebsite({
                      ...website,
                      upstreamTLS: value === "https",
                    })}
                >
                  <option value="http">HTTP</option>
                  <option value="https">HTTPS（验证上游证书）</option>
                </Select>
              </Field>
              <Field label="Caddy 内部监听端口">
                <Input
                  required
                  type="number"
                  min={1}
                  max={65535}
                  value={website.port}
                  onChange={(e) =>
                    setWebsite({ ...website, port: Number(e.target.value) })
                  }
                />
              </Field>
              {website.access !== "argo" && (
                <Field
                  label={vps?.kind === "nat" ? "公网映射端口" : "公网端口"}
                >
                  <Input
                    required
                    type="number"
                    min={1}
                    max={65535}
                    value={website.publicPort}
                    onChange={(e) =>
                      setWebsite({
                        ...website,
                        publicPort: Number(e.target.value),
                      })
                    }
                  />
                </Field>
              )}
              {website.access === "cdn" && (
                <Field label="Edge HTTPS 端口">
                  <Select
                    value={website.edgePort}
                    onValueChange={(value) =>
                      setWebsite({
                        ...website,
                        edgePort: Number(value),
                      })}
                  >
                    {[443, 2053, 2083, 2087, 2096, 8443].map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
            </div>
          </form>
        )}
      </Modal>
    </>
  );
}

