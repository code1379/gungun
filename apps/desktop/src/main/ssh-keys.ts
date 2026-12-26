import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { SafeStorage } from "electron";
import ssh2 from "ssh2";
import type { Store } from "./store";

type Protection = Pick<
  SafeStorage,
  "isEncryptionAvailable" | "encryptString" | "decryptString"
>;

async function inspect(path: string) {
  const info = await stat(path);
  if (!info.isFile() || info.size > 1024 * 1024)
    throw new Error("请选择有效的 SSH 私钥文件");
  const bytes = await readFile(path);
  const parsed = ssh2.utils.parseKey(bytes);
  if (!(parsed instanceof Error) && parsed.isPrivateKey())
    return { bytes, id: null };
  if (parsed instanceof Error && /no passphrase given/i.test(parsed.message))
    return {
      bytes,
      id: "sshPassphrase:" + createHash("sha256").update(bytes).digest("hex"),
    };
  throw new Error("无法识别 SSH 私钥，请检查文件格式");
}

function validate(bytes: Buffer, password: string) {
  const key = ssh2.utils.parseKey(bytes, password);
  if (key instanceof Error || !key.isPrivateKey())
    throw new Error("私钥密码错误或密钥已损坏");
}

export class SSHKeys {
  private session = new Map<string, string>();
  protection?: Protection;
  constructor(private store: Store) {}

  async status(path: string) {
    const { id } = await inspect(path);
    if (!id) return "plain";
    if (this.store.local<string>(id)) return "saved";
    return this.session.has(id) ? "session" : "locked";
  }

  async save(path: string, password: string, remember: boolean) {
    const { bytes, id } = await inspect(path);
    if (!id) throw new Error("当前私钥无需密码");
    validate(bytes, password);
    if (remember) {
      const protector = this.protection;
      if (!protector?.isEncryptionAvailable())
        throw new Error("钥匙串不可用，请取消记住密码后重试");
      const encrypted = protector.encryptString(
        JSON.stringify({ id, password }),
      );
      this.store.saveLocal(id, encrypted.toString("base64"));
    } else {
      this.store.removeLocal(id);
    }
    this.session.set(id, password);
    return remember ? "saved" : "session";
  }

  async forget(path: string) {
    const { id } = await inspect(path);
    if (id) {
      this.store.removeLocal(id);
      this.session.delete(id);
    }
    return id ? "locked" : "plain";
  }

  async load(path: string) {
    const { bytes, id } = await inspect(path);
    if (!id) return { privateKey: bytes };
    const cached = this.session.get(id);
    if (cached) return { privateKey: bytes, passphrase: cached };
    const saved = this.store.local<string>(id);
    if (!saved)
      throw new Error("请在 VPS 编辑页或远程管理设置中解锁 SSH 私钥：" + path);
    try {
      const clear = this.protection?.decryptString(
        Buffer.from(saved, "base64"),
      );
      const record = JSON.parse(clear || "");
      if (record.id !== id) throw new Error();
      validate(bytes, record.password);
      this.session.set(id, record.password);
      return { privateKey: bytes, passphrase: record.password as string };
    } catch {
      throw new Error("无法解锁私钥，请忘记已保存的密码后重新输入：" + path);
    }
  }
}
