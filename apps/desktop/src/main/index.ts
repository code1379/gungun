import { configureNetwork } from "./internal-request";
import { cleanAbandonedSupervisors } from "./orphans";
import { app, safeStorage, BrowserWindow, ipcMain, nativeTheme, dialog, type IpcMainInvokeEvent } from "electron";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClientChannel } from "ssh2";
import type { VPS } from "@gungun/domain";
import { MacProxyAdapter } from "./system-proxy";
import { Store } from "./store";
import { API } from "./api";
import { loadRenderer } from "./renderer-load";
import { z } from "zod";
const here = fileURLToPath(new URL(".", import.meta.url));
let store: Store;
let api: API;
const sessions = new Map<
  number,
  { stream: ClientChannel; close: () => void }
>();
const windows = new Map<number, { type: string; id: string }>();
function notify() {
  const choice = store.settings().theme;
  if (nativeTheme.themeSource !== choice) nativeTheme.themeSource = choice;
  for (const window of BrowserWindow.getAllWindows())
    window.webContents.send("changed");
}
function openWindow(type = "main", id = "") {
  const win = new BrowserWindow({
    width: type === "main" ? 1280 : 1000,
    height: 820,
    minWidth: type === "main" ? 1200 : 600,
    minHeight: 620,
    title: "Gungun",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#17191c" : "#f7f8fa",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 20, y: 19 },
    webPreferences: {
      preload: join(here, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const contentsId = win.webContents.id;
  windows.set(contentsId, { type, id });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.on("closed", () => {
    const session = sessions.get(contentsId);
    session?.close();
    sessions.delete(contentsId);
    windows.delete(contentsId);
  });
  let reported = false;
  const reportLoadError = (detail: string) => {
    if (reported || win.isDestroyed()) return;
    reported = true;
    dialog.showErrorBox("Gungun 界面加载失败", `${detail}\n\n请退出应用后重新执行 pnpm package:mac:dir，再打开新生成的应用。无需删除本机数据库。`);
  };
  win.webContents.on("did-fail-load", (_event, code, description, url, mainFrame) => {
    if (mainFrame && code !== -3) reportLoadError(`页面加载失败（${code}）：${description}\n${url}`);
  });
  win.webContents.on("preload-error", (_event, path, error) => reportLoadError(`预加载脚本失败：${path}\n${error.message}`));
  win.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason !== "clean-exit") reportLoadError(`界面进程退出：${details.reason}（${details.exitCode}）`);
  });
  void loadRenderer(win, {
    packaged: app.isPackaged,
    mainDirectory: here,
    developmentURL: process.env.ELECTRON_RENDERER_URL,
    type,
    id,
  }).catch((error: unknown) => reportLoadError(error instanceof Error ? error.message : String(error)));
  return win;
}
function trusted(event: IpcMainInvokeEvent) {
  if (
    event.senderFrame !== event.sender.mainFrame ||
    !windows.has(event.sender.id)
  )
    throw new Error("无效 IPC 来源");
}
app.setName("Gungun");
// Only the signed app can register its bundled service. This mode never opens
// the database, starts a core or takes over the running development instance.
if (app.isPackaged && process.platform === "darwin" && process.argv[1] === "--register-gungun-proxy") {
  void app.whenReady().then(async () => {
    try {
      const binary = join(dirname(app.getPath("exe")), "gungun-proxy-helper");
      const result = await new MacProxyAdapter(binary).authorize(true);
      process.stdout.write(JSON.stringify(result) + "\n", () => app.exit(0));
    } catch (error) {
      process.stderr.write(String(error) + "\n", () => app.exit(1));
    }
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win && api) openWindow();
    win?.show();
    win?.focus();
  });
  void app.whenReady().then(() => {
    const data = process.env.GUNGUN_DATA_DIR || app.getPath("userData");
    cleanAbandonedSupervisors(data);
    store = new Store(join(data, "gungun.db"));
    nativeTheme.themeSource = store.settings().theme;
    nativeTheme.on("updated", () => {
      for (const window of BrowserWindow.getAllWindows())
        window.setBackgroundColor(nativeTheme.shouldUseDarkColors ? "#17191c" : "#f7f8fa");
    });
    const resources = app.isPackaged
      ? join(process.resourcesPath, "bin")
      : join(app.getAppPath(), "../../resources/bin");
    api = new API(store, notify, resources, data, openWindow, app.isPackaged && process.platform === "darwin" ? join(dirname(app.getPath("exe")), "gungun-proxy-helper") : undefined,
      !app.isPackaged && process.platform === "darwin" ? join(app.getAppPath(), "../../native/macos/ProxyHelper.swift") : undefined);
    if (process.platform === "darwin") api.ssh.keys.protection = safeStorage;
    if (process.platform === "darwin") configureNetwork({
      binary: join(resources, "ip-direct"),
      routes: () => store.settings().requestRoutes,
      record: api.egress.record,
      port: () => api.proxy.runtime.captureSession()?.port,
    });
    api.pruneEmptyRegions();
    api.restoreRuleSelection();
    void api.restoreZoneBindings().catch(error => console.warn("恢复域名绑定失败", error));
    void api.proxy.initialize();
    api.startCloudflareIPScheduler();
    api.startGateScheduler();
    ipcMain.handle("invoke", async (event, op: unknown, input: unknown) => {
      trusted(event);
      const operation = z.string().max(64).parse(op);
      const role = windows.get(event.sender.id)!;
      if (
        role.type !== "main" &&
        !["snapshot", "remoteRead", "trustHost"].includes(operation)
      )
        throw new Error("该工作窗口不允许此操作");
      if (role.type !== "main" && operation === "trustHost") {
        const q = z.object({ address: z.string() }).passthrough().parse(input);
        let current =
          role.type === "task"
            ? store.get<{ vpsId: string | null }>("tasks", role.id).vpsId
            : role.id;
        const allowed = new Set<string>();
        while (current) {
          const v = store.get<VPS>("vps", current);
          allowed.add(`${v.address}:${v.sshPort}`);
          current = v.jumpId;
        }
        if (!allowed.has(q.address)) throw new Error("工作窗口主机不匹配");
      }
      if (
        role.type === "logs" &&
        operation === "remoteRead" &&
        (!input ||
          typeof input !== "object" ||
          !("vpsId" in input) ||
          input.vpsId !== role.id)
      )
        throw new Error("工作窗口 VPS 不匹配");
      try {
        return { ok: true, value: await api.invoke(operation, input) };
      } catch (e) {
        return { ok: false, error: String(e instanceof Error ? e.message : e) };
      }
    });
    ipcMain.handle("terminal:open", async (event) => {
      trusted(event);
      const role = windows.get(event.sender.id);
      if (role?.type !== "terminal") throw new Error("不是终端窗口");
      sessions.get(event.sender.id)?.close();
      const vps = store.get<VPS>("vps", role.id);
      const connection = await api.ssh.connect(vps);
      try {
        const stream = await new Promise<ClientChannel>((resolve, reject) =>
          connection.client.shell(
            { term: "xterm-256color", cols: 100, rows: 30 },
            (e, s) => (e ? reject(e) : resolve(s)),
          ),
        );
        sessions.set(event.sender.id, {
          stream,
          close: () => {
            stream.close();
            connection.close();
          },
        });
        stream.on(
          "data",
          (b: Buffer) =>
            !event.sender.isDestroyed() &&
            event.sender.send("terminal:data", b.toString()),
        );
        stream.stderr.on(
          "data",
          (b: Buffer) =>
            !event.sender.isDestroyed() &&
            event.sender.send("terminal:data", b.toString()),
        );
        stream.on("close", () => {
          connection.close();
          if (!event.sender.isDestroyed())
            event.sender.send("terminal:data", "\r\n[SSH 连接已关闭]\r\n");
        });
        return true;
      } catch (e) {
        connection.close();
        throw e;
      }
    });
    ipcMain.on("terminal:input", (event, data: unknown) => {
      const role = windows.get(event.sender.id);
      if (
        event.senderFrame !== event.sender.mainFrame ||
        role?.type !== "terminal"
      )
        return;
      const parsed = z.string().max(65536).safeParse(data);
      if (parsed.success)
        sessions.get(event.sender.id)?.stream.write(parsed.data);
    });
    ipcMain.on("terminal:resize", (event, size: unknown) => {
      if (
        event.senderFrame !== event.sender.mainFrame ||
        windows.get(event.sender.id)?.type !== "terminal"
      )
        return;
      const parsed = z
        .object({
          cols: z.number().int().min(10).max(1000),
          rows: z.number().int().min(2).max(1000),
        })
        .safeParse(size);
      if (parsed.success)
        sessions
          .get(event.sender.id)
          ?.stream.setWindow(parsed.data.rows, parsed.data.cols, 0, 0);
    });
    openWindow();
    setTimeout(() => {
      void api.renewDue();
    }, 10000).unref();
    setInterval(
      () => {
        void api.renewDue();
      },
      24 * 60 * 60 * 1000,
    ).unref();
    app.on("activate", () => {
      if (!BrowserWindow.getAllWindows().length) openWindow();
    });
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  let stopping = false;
  let quitting = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => app.quit());
  app.on("before-quit", (event) => {
    if (quitting) return;
    api?.warp.shutdown();
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    for (const s of sessions.values()) {
      try { s.close(); } catch { console.warn("终端会话关闭失败"); }
    }
    if (api) void Promise.all([
      api.ur.shutdown().catch(() => console.error("ur.io 筛选退出清理失败，请检查客户端占用")),
      api.proxy.shutdown().catch((error: unknown) => {
        console.error("系统代理退出恢复失败；保留特权辅助程序恢复记录：", String(error));
      }),
    ]).finally(() => { quitting = true; store?.close(); app.quit(); });
    if (!api) { quitting = true; app.quit(); }
  });
}

