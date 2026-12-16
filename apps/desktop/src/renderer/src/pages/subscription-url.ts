// Only a single HTTP(S) address is a subscription source. Leave encoded
// node lists and configs untouched for the regular import parser.
export function subscriptionURL(input: string): URL | undefined {
  if (!input || input.length > 65536) return;
  let text = input.trim();
  try {
    if (!/^https?:\/\//i.test(text)) {
      const encoded = text.replace(/\s/g, "").replaceAll("-", "+").replaceAll("_", "/");
      const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
    }
    if (!/^https?:\/\//i.test(text) || /\s/.test(text)) return;
    const url = new URL(text);
    if (url.username || url.password) return;
    url.hash = "";
    return url;
  } catch {
    return;
  }
}
