import type { TestResult } from "@gungun/domain";

type Health = NonNullable<TestResult["health"]>;
export function probeFailure(error: unknown) {
  const { code, stderr } = error as { code?: number; stderr?: string };
  if (code === 28) return "连接超时";
  if (code === 5 || code === 6) return "DNS 解析失败";
  if (code === 35 || code === 60) return "TLS 握手或证书异常";
  if (code === 67 || /407|authentication failed/i.test(stderr ?? ""))
    return "代理认证失败";
  return "连接失败，原因未确定";
}

export async function checkHealth(
  url: string,
  timeout: number,
  request: (target: string, ms: number) => Promise<string>,
  now = Date.now,
) {
  const deadline = now() + timeout * 2;
  const backup = "https://cp.cloudflare.com/generate_204";
  const attempts: string[] = [];
  const targets =
    new URL(url).href === backup ? [url, url] : [url, url, backup];
  let responded = false;
  const finish = (state: Health["state"], latencyMs: number | null = null) => ({
    state,
    attempts,
    latencyMs,
    target: new URL(url).hostname,
  });
  for (const [i, target] of targets.entries()) {
    const budget = Math.min(timeout, deadline - now());
    if (budget < 1) return finish("未完成");
    const address = new URL(target);
    try {
      const [status, seconds] = (await request(target, budget))
        .trim()
        .split(/\s+/)
        .map(Number);
      attempts.push(address.hostname + " HTTP " + status);
      if (status >= 100) responded = true;
      if (
        (address.pathname.endsWith("/generate_204")
          ? status === 204
          : status >= 200 && status < 400) &&
        seconds > 0 &&
        Number.isFinite(seconds)
      ) {
        return finish(
          i === 0 ? "正常" : i === 1 ? "波动" : "部分可用",
          seconds * 1000,
        );
      }
    } catch (error) {
      attempts.push(address.hostname + " " + probeFailure(error));
    }
  }
  return finish(responded ? "响应异常" : "疑似离线");
}
