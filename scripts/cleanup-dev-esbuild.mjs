import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const prefix = fileURLToPath(new URL("../node_modules/.pnpm/", import.meta.url));
const service = /^@esbuild\+darwin-(arm64|x64)@(\d+\.\d+\.\d+)\/node_modules\/@esbuild\/darwin-\1\/bin\/esbuild --service=\2 --ping$/;

export function orphanServices(output, uid) {
  const found = new Map();
  for (const line of output.split("\n")) {
    const row = line.match(/^\s*(\d+)\s+(\d+)\s+1\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+)$/);
    if (!row) continue;
    const [, owner, pid, days, hours, minutes, seconds, command] = row;
    if (+owner !== uid || +pid <= 1 || !command.startsWith(prefix)) continue;
    if (!days && !Number(hours) && !Number(minutes) && +seconds < 30) continue;
    if (service.test(command.slice(prefix.length))) found.set(+pid, command);
  }
  return found;
}

function snapshot() {
  const output = execFileSync("/bin/ps", ["-axww", "-o", "uid=,pid=,ppid=,etime=,command="],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 3000 });
  return orphanServices(output, process.getuid());
}

async function cleanup() {
  const candidates = snapshot();
  if (!candidates.size) return;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const current = snapshot();
    for (const [pid, command] of candidates) {
      if (current.get(pid) !== command) {
        candidates.delete(pid);
        continue;
      }
      try {
        process.kill(pid, signal);
        console.log(`[dev] 残留 esbuild PID ${pid} 已发送 ${signal}`);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        candidates.delete(pid);
      }
    }
    if (!candidates.size || signal === "SIGKILL") return;
    await delay(1000);
  }
}

if (process.platform === "darwin" && process.argv[1] === fileURLToPath(import.meta.url)) {
  cleanup().catch(error => console.warn("[dev] 未能清理残留 esbuild，继续启动", error.message));
}
