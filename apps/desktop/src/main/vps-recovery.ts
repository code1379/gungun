import { z } from "zod";
import {
  recoveryZone,
  hostSchema,
  nodeSchema,
  vpsSchema,
  type VPS,
  type ProxyNode,
  type Tag,
} from "@gungun/domain";
import type { SSH } from "./ssh";
import type { Store } from "./store";

const identity = z.object({
  schemaVersion: z.literal(1),
  hostId: z.string().uuid(),
  hostName: z.string().max(80).optional(),
  namespace: vpsSchema.shape.namespace,
  kind: vpsSchema.shape.kind,
  publicAddress: hostSchema,
  zoneName: z.string().max(253).optional(),
  services: z.array(z.unknown()).nullish(),
});

export async function inspectVps(ssh: SSH, draft: VPS) {
  const prefix = draft.username === "root" ? "" : "sudo -n ";
  const output = await ssh.run(
    draft,
    "if [ -e /usr/local/bin/fq ]; then " +
      prefix +
      "/usr/local/bin/fq config --json; else echo GUNGUN_NO_FQ; fi",
    "",
    10000,
    1024 * 1024,
    undefined,
    true,
  );
  if (output.trim() === "GUNGUN_NO_FQ") return null;
  let raw;
  try {
    raw = JSON.parse(output);
  } catch {
    throw new Error("无法解析远端 fq 配置");
  }
  if (
    (raw?.schemaVersion === 1 && raw.hostId === "" && !raw.services?.length && !raw.websites?.length && !raw.namespace && !raw.camouflage)
  )
    return null;
  const config = identity.parse(raw);
  return {
    hostId: config.hostId,
    name: config.hostName || draft.name,
    namespace: config.namespace,
    kind: config.kind,
    publicAddress: config.publicAddress,
    zoneName: config.zoneName ?? "",
    serviceCount: config.services?.length ?? 0,
    hasTunnel: !!raw.camouflage || [raw.services, raw.websites].some(items =>
      Array.isArray(items) && items.some(item => item?.access === "argo"),
    ),
  };
}

export type RecoveryPreview = NonNullable<
  Awaited<ReturnType<typeof inspectVps>>
>;

export async function recoverVps(
  store: Store,
  ssh: SSH,
  draft: VPS,
  expected: RecoveryPreview,
) {
  const previous = store.all<VPS>("vps").find(v => v.id === draft.id);
  const info = await inspectVps(ssh, draft);
  if (
    !info ||
    Object.entries(info).some(
      ([key, value]) => expected?.[key as keyof RecoveryPreview] !== value,
    )
  )
    throw new Error("远端配置已变化，请重新测试连接");
  const id = info.hostId;
  const check = () => {
    if (JSON.stringify(previous) !== JSON.stringify(store.all<VPS>("vps").find(v => v.id === draft.id)))
      throw new Error("本地主机已变化，请刷新后重试");
    if (
      store
        .all<VPS>("vps")
        .some(
          (v) =>
            v.id === id || (v.id !== draft.id && v.namespace === info.namespace),
        ) ||
      store.all<Tag>("tags").some((t) => t.id === "vps-" + id)
    )
      throw new Error("本地已存在该主机或域名空间，请检查 VPS 列表");
  };
  check();
  const exported = z
    .object({
      schemaVersion: z.literal(1),
      hostId: z.literal(id),
      nodes: z.array(nodeSchema),
    })
    .safeParse(await ssh.fq(draft, "export", undefined, 15000));
  if (!exported.success)
    throw new Error("远端节点格式或主机 ID 不匹配，未恢复");
  const nodes = exported.data.nodes;
  const ids = new Set(nodes.map((n) => n.id));
  if (
    ids.size !== nodes.length ||
    nodes.some((n) => !n.id.startsWith(id + ":")) ||
    new Set(nodes.map((n) => n.serviceId)).size !== info.serviceCount
  )
    throw new Error("节点与服务清单不一致，请重新测试连接");
  return store.transaction(() => {
    check();
    if (
      store.all<ProxyNode>("nodes").some((n) => n.vpsId === id || ids.has(n.id))
    )
      throw new Error("本地已存在关联节点，未覆盖");
    if (previous) store.rekeyVps(previous, id);
    store.saveVps({
      ...draft,
      id,
      name: info.name,
      namespace: info.namespace,
      kind: info.kind,
      publicAddress: info.publicAddress,
      zoneUnbound: false,
      zoneName: recoveryZone({ id, namespace: info.namespace, zoneName: info.zoneName, zoneId: "" }, nodes),
      zoneId: "",
      accountId: "",
      tunnelId: "",
    });
    return { id, count: store.sync(id, nodes) };
  });
}
