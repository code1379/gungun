import { useEffect, useState } from "react";
import { type SubscriptionExportOptions, type SubscriptionExportPreview } from "@gungun/domain";
import { useApp } from "../api";
import {
  Button, Checkbox, Field, Input, Modal, Select, Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "./ui";

export interface SubscriptionExportRequest {
  tagId: string;
  subjectIds?: string[];
  format: "mihomo" | "base64";
  groupName: string;
  poolOnly?: boolean;
}

export function SubscriptionExport({ request, close, onImported }: {
  request: SubscriptionExportRequest;
  close: () => void;
  onImported: () => void;
}) {
  const { call, data, run } = useApp();
  const [source, setSource] = useState<SubscriptionExportOptions["source"]>(
    request.tagId === "chains" ? "original" : "preferred",
  );
  const [limit, setLimit] = useState("1");
  const [format, setFormat] = useState(request.format);
  const [scope, setScope] = useState<"current" | "groups">("current");
  const [groupIds, setGroupIds] = useState(() =>
    request.tagId === "all" ? [] : [request.tagId],
  );
  const [revision, setRevision] = useState(0);
  const [previewResult, setPreviewResult] = useState<{ key: string; preview?: SubscriptionExportPreview; error?: string }>();
  const [submitting, setSubmitting] = useState<"export" | "import" | null>(null);
  const { tagId, subjectIds, groupName, poolOnly } = request;
  const exportSource = poolOnly ? "pool-only" : source;
  const entriesPerNode = exportSource === "original" ? 1 : Number(limit);
  const validLimit = Number.isInteger(entriesPerNode) && entriesPerNode >= 1 && entriesPerNode <= 30;
  const isChain = tagId === "chains";
  const groupScope = !poolOnly && !isChain && scope === "groups";
  const selectedGroups = groupScope ? groupIds : undefined;
  const selectedSubjects = groupScope ? undefined : subjectIds;
  const needsGroups = groupScope && groupIds.length === 0;
  const key = JSON.stringify([exportSource, entriesPerNode, revision, selectedGroups]);
  const current = previewResult?.key === key ? previewResult : undefined;
  const preview = current?.preview;
  const count = (preview?.entries.length ?? 0) + (preview?.chainNames.length ?? 0);

  useEffect(() => {
    if (!validLimit || needsGroups) return;
    let cancelled = false;
    void call<SubscriptionExportPreview>("previewSubscriptionExport", {
      tagId, tagIds: selectedGroups, subjectIds: selectedSubjects,
      options: { source: exportSource, entriesPerNode },
    }).then((result) => {
      if (!cancelled) setPreviewResult({ key, preview: result });
    }).catch((error: unknown) => {
      if (!cancelled) setPreviewResult({ key, error: error instanceof Error ? error.message : String(error) });
    });
    return () => { cancelled = true; };
  }, [call, tagId, selectedGroups, selectedSubjects, exportSource, entriesPerNode, key, validLimit, needsGroups]);

  const submit = (action: "export" | "import") => {
    if (!preview || !count || submitting) return;
    setSubmitting(action);
    void run(async () => {
      try {
        if (action === "import") {
          await call("importPreferredIPNodes", { tagId, subjectIds, entriesPerNode, previewRevision: preview.revision });
          onImported();
          return;
        }
        const result = await call("export", {
          tagId, tagIds: selectedGroups, subjectIds: selectedSubjects,
          format, options: { source: exportSource, entriesPerNode }, previewRevision: preview.revision,
        });
        if (result) close();
      } catch (error) {
        setRevision((value) => value + 1);
        throw error;
      } finally {
        setSubmitting(null);
      }
    }, action === "import" ? "已绑定到原始节点，未生成副本" :
      format === "base64" ? "已复制 V2Ray Base64 订阅到剪贴板" : "");
  };

  return (
    <Modal open title={poolOnly ? "优选池预览" : "订阅导出预览"} description={groupScope ? undefined : groupName} onClose={() => { if (!submitting) close(); }}
      footer={<>
        <Button disabled={!!submitting} onClick={close}>取消</Button>
        {poolOnly && <Button disabled={!count || !!submitting || entriesPerNode!==1} loading={submitting === "import"} onClick={() => submit("import")}>
          绑定到原节点
        </Button>}
        <Button variant="default" loading={submitting === "export"} disabled={!count || !!submitting} onClick={() => submit("export")}>
          {format === "mihomo" ? "导出 Mihomo" : "复制 Base64"}
        </Button>
      </>}>
      {poolOnly && <p className="hint">绑定将替换预览中每个节点的入口偏好，保留原始地址。每节点多个入口仅支持导出。</p>}
      {!poolOnly && !isChain && (
        <div className="mb-4 grid gap-2">
          <Field label="导出范围">
            <Select value={scope} disabled={!!submitting} onValueChange={(value) => setScope(value as typeof scope)}>
              <option value="current">当前范围</option>
              <option value="groups">选择多个分组</option>
            </Select>
          </Field>
          {groupScope && (
            <fieldset className="min-w-0 rounded-md border px-3 pb-2">
              <legend className="px-1 text-xs text-muted-foreground">导出分组</legend>
              <div className="grid max-h-32 gap-x-3 gap-y-1 overflow-auto sm:grid-cols-2">
                {data?.tags.map((tag) => (
                  <label key={tag.id} className="checkbox compact min-w-0">
                    <Checkbox checked={groupIds.includes(tag.id)} disabled={!!submitting}
                      onCheckedChange={(checked) => setGroupIds((current) =>
                        checked ? [...current, tag.id] : current.filter((id) => id !== tag.id))} />
                    <span className="truncate" title={tag.name}>{tag.name}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
        </div>
      )}
      {!isChain && (
        <div className="mb-4 grid gap-3 sm:grid-cols-[2fr_1fr]">
          {poolOnly ? <p className="muted self-center text-sm">预览所有原节点中通过验证的优选 IP 入口。</p> :
            <Field label="下发来源">
              <Select value={source} disabled={!!submitting} onValueChange={(value) => setSource(value as typeof source)}>
                <option value="preferred">优选 IP 优先，缺少匹配时用原地址</option>
                <option value="pool-only">仅使用优选 IP 池</option>
                <option value="original">使用原节点地址</option>
              </Select>
            </Field>}
          {exportSource !== "original" && (
            <Field label="每节点最多下发">
              <Input type="number" min={1} max={30} value={limit} disabled={!!submitting}
                onChange={(event) => setLimit(event.target.value)} />
            </Field>
          )}
        </div>
      )}
      <Field label="导出格式">
        <Select value={format} disabled={isChain || !!submitting} onValueChange={(value) => setFormat(value as typeof format)}>
          <option value="mihomo">Mihomo YAML</option>
          {!isChain && <option value="base64">V2Ray Base64</option>}
        </Select>
      </Field>
      <div className="mt-4 grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <strong className="text-sm">下发预览</strong>
          {preview && <span className="muted text-xs">{count} {isChain ? "条链路" : "个节点"}</span>}
        </div>
        {needsGroups ? <p className="muted">请至少选择一个分组。</p> :
          !validLimit ? <p className="error-text">请输入 1 到 30 之间的整数。</p> :
          current?.error ? <p className="error-text">{current.error}</p> :
          !preview ? <p role="status" className="muted">正在生成预览…</p> :
          count === 0 ? <p className="muted">{poolOnly ? "当前范围没有可下发的已验证优选入口。" : "当前来源没有可下发的节点。"}</p> :
          isChain ? <ul className="grid gap-1 text-sm">{preview.chainNames.map((name, index) =>
            <li key={index}>{name}</li>)}</ul> : (
            <div className="max-h-64 overflow-auto rounded-md border">
              <Table>
                <TableHeader className="sticky top-0 bg-background">
                  <TableRow><TableHead>节点</TableHead><TableHead>下发地址</TableHead><TableHead>来源</TableHead></TableRow>
                </TableHeader>
                <TableBody>
                  {preview.entries.map((entry, index) => (
                    <TableRow key={index}>
                      <TableCell>{entry.name}</TableCell>
                      <TableCell className="font-mono">{entry.address.includes(":") ? `[${entry.address}]` : entry.address}:{entry.port}</TableCell>
                      <TableCell>{entry.speedMBps === undefined ? "原地址" : "优选 IP 池"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
      </div>
    </Modal>
  );
}
