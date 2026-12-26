import { useEffect, useState } from "react";
import { invoke } from "../api";
import { Button, Checkbox, Field, Input } from "./ui";

type Status = "plain" | "saved" | "session" | "locked";

export function KeyPassword({ path }: { path: string }) {
  return path ? <PasswordControl key={path} path={path} /> : null;
}

function PasswordControl({ path }: { path: string }) {
  const [status, setStatus] = useState<Status>();
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => {
      void invoke<Status>("sshKeyProtection", { path })
        .then(setStatus)
        .catch((e) => {
          if (!String(e).includes("ENOENT")) setError(e.message);
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [path]);

  async function apply() {
    setBusy(true);
    setError("");
    try {
      setStatus(
        await (status === "locked"
          ? invoke<Status>("unlockSSHKey", { path, password, remember })
          : invoke<Status>("forgetSSHKey", { path })),
      );
      setPassword("");
      setRemember(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!status || status === "plain")
    return error ? <p role="alert">{error}</p> : null;
  return (
    <Field
      label="SSH 私钥密码"
      hint="操作立即生效，适用于使用这把私钥的所有 VPS。"
    >
      {status === "locked" ? (
        <>
          <div className="input-action">
            <Input
              type="password"
              aria-label="SSH 私钥密码"
              autoComplete="off"
              value={password}
              disabled={busy}
              placeholder="输入私钥密码后解锁"
              maxLength={4096}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (password && !busy) void apply();
                }
              }}
            />
            <Button
              type="button"
              disabled={!password || busy}
              loading={busy}
              onClick={apply}
            >
              解锁
            </Button>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={remember}
              disabled={busy}
              onCheckedChange={(v) => setRemember(v === true)}
            />
            记住密码（使用 macOS 钥匙串保护）
          </label>
        </>
      ) : (
        <div className="flex items-center gap-2 text-sm">
          {status === "saved" ? "已记住密码" : "已解锁，退出应用后失效"}
          <Button type="button" disabled={busy} loading={busy} onClick={apply}>
            {status === "saved" ? "忘记密码" : "锁定"}
          </Button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </Field>
  );
}
