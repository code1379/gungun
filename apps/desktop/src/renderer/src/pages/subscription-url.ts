// Only a single HTTP(S) address is a subscription source. Leave encoded
// node lists and configs untouched for the regular import parser.
function singleAddress(input: string) {
  if (!input || input.length > 65536) return;
  let text = input.trim();
  try {
    if (!/^(?:https?|socks5):\/\//i.test(text)) {
      const encoded = text
        .replace(/\s/g, "")
        .replaceAll("-", "+")
        .replaceAll("_", "/");
      const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
    }
    if (!/^(?:https?|socks5):\/\//i.test(text) || /\s/.test(text)) return;
    const url = new URL(text);
    return { text, url };
  } catch {
    return;
  }
}

export function subscriptionURL(input: string): URL | undefined {
  const url = singleAddress(input)?.url;
  if (!url || url.protocol === "socks5:" || url.username || url.password)
    return;
  url.hash = "";
  return url;
}

// Classify locally. Never send a trial request or proxy credentials while typing.
export function detectImport(
  input: string,
  override?: "proxy" | "subscription",
) {
  const address = singleAddress(input);
  if (!address) return;
  const { text, url } = address;
  const proxyOnly =
    url.protocol === "socks5:" || !!url.username || !!url.password;
  const ambiguous = !proxyOnly && url.pathname === "/" && !url.search;
  const explicitPort = /:\d+\/?$/.test(text.split("#")[0]);
  const proxy =
    proxyOnly ||
    (ambiguous && (override ? override === "proxy" : explicitPort));
  url.hash = "";
  return { text, url, proxy, ambiguous };
}
