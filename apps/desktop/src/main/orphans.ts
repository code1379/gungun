import { execFileSync } from "node:child_process";
import { join } from "node:path";

// macOS reparents abandoned supervisors to launchd. Match both sides of
// the parent-child relationship, including the complete core command.
export function abandonedSupervisors(snapshot: string, data: string) {
  const rows = snapshot.split("\n").flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), cmd: m[3] }] : [];
  });
  const prefix = join(data, "core") + "/";
  return rows.filter(s => s.parent === 1 && s.pid > 1 &&
    rows.some(c => c.parent === s.pid && c.cmd.startsWith(prefix) &&
      /^(mihomo|sing-box)(-[\w.-]+)? /.test(c.cmd.slice(prefix.length)) &&
      s.cmd.endsWith("/core-supervisor.cjs " + c.cmd)));
}

export function cleanAbandonedSupervisors(data: string) {
  if (process.platform !== "darwin" || !process.getuid) return;
  const uid = String(process.getuid());
  const read = () => abandonedSupervisors(execFileSync("/bin/ps",
    ["-ww", "-U", uid, "-o", "pid=,ppid=,command="],
    { encoding: "utf8", timeout: 1500, maxBuffer: 8388608 }), data);
  try {
    for (const old of read()) {
      if (read().some(s => s.pid === old.pid && s.cmd === old.cmd))
        process.kill(old.pid, "SIGTERM");
    }
  } catch {
    console.warn("无法完成孤立内核检查");
  }
}
