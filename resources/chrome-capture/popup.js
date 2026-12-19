// Runs in Chrome's isolated world in the active tab's main frame.
// Only aggregate host data crosses back into the extension.
function snapshot() {
  if (!/^https?:$/.test(location.protocol)) return null;
  const rows = new Map();
  function add(host, kind) {
    host = host.replace(/\.$/, "");
    if (
      !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(host) ||
      /\.(?:local|localhost|internal|home|lan|arpa|invalid|test|onion)$/.test(
        host,
      )
    )
      return;
    let row = rows.get(host);
    if (!row) {
      row = { host, kinds: [], requests: 0 };
      rows.set(host, row);
    }
    if (!row.kinds.includes(kind)) row.kinds.push(kind);
    row.requests++;
  }
  add(location.hostname, "主站");
  if (!rows.size) return null;
  for (const entry of performance.getEntriesByType("resource")) {
    let url;
    try {
      url = new URL(entry.name);
    } catch {
      continue;
    }
    if (
      !/^https?:$/.test(url.protocol) ||
      url.port ||
      url.username ||
      url.password
    )
      continue;
    const type = entry.initiatorType;
    if (["beacon", "ping"].includes(type)) continue;
    const kind =
      ["audio", "video"].includes(type) ||
      /\.(m3u8|mpd|mp4|m4s|ts|webm|aac)$/i.test(url.pathname)
        ? "媒体资源"
        : ["fetch", "xmlhttprequest"].includes(type)
          ? "接口"
          : type === "iframe"
            ? "嵌入页面"
            : "静态资源";
    add(url.hostname, kind);
  }
  return [...rows.values()];
}

async function prepare() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: snapshot,
  });
  if (!result) throw new Error();
  document.querySelector("#host").textContent = result[0].host;
  const status = document.querySelector("#status");
  status.textContent =
    "共 " +
    result.length +
    " 个域名。仅复制域名、资源类型和次数，不含 Cookie 或完整网址。";
  const button = document.querySelector("button");
  button.disabled = false;
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(
        "gungun-tab-v1:" + JSON.stringify(result),
      );
      status.textContent = "已复制，请粘贴到 Gungun「网站线路诊断」的网址框。";
      button.textContent = "再次复制";
    } catch {
      status.textContent = "无法写入剪贴板，请保持弹窗打开并重试。";
    }
  };
}

prepare().catch(() => {
  document.querySelector("#status").textContent =
    "无法读取此标签，请在普通 HTTP 或 HTTPS 网页上重试。";
});
