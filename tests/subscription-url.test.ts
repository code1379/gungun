import { expect, it } from "vitest";
import { subscriptionURL } from "../apps/desktop/src/renderer/src/pages/subscription-url";

const url = "https://example.com/api/v1/feed?token=sample%2Btest&mode=1";
it("识别明文和换行、无填充的 Base64 订阅地址，保留查询参数", () => {
  const b64 = Buffer.from(url).toString("base64");
  for (const text of [url, b64, b64.slice(0, 20) + "\n" + b64.slice(20), Buffer.from(url).toString("base64url")])
    expect(subscriptionURL(text)?.href).toBe(url);
});
it("节点列表、配置和其他协议不会触发订阅请求", () => {
  for (const text of ["vmess://abc", "proxies: []", "file:///test", url + "\n" + url, "anytls://secret@example.com:443", "https://user:pass@example.com/"]) {
    expect(subscriptionURL(text)).toBeUndefined();
    expect(subscriptionURL(btoa(text))).toBeUndefined();
  }
});
