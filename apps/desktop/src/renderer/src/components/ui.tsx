import {
  useState,
  useId,
  isValidElement,
  cloneElement,
  type ReactNode,
  type ComponentProps,
} from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "./ui/dialog";
import { Label } from "./ui/label";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { Checkbox } from "./ui/checkbox";
import { SelectField as Select } from "./select-field";
import { Badge as BadgePrimitive } from "./ui/badge";
import { cn } from "../lib/utils";
import { X, AlertTriangle, Check, Server, CircleHelp, ExternalLink, LoaderCircle } from "lucide-react";
import { errorText, useApp } from "../api";
import { Button as StyledButton } from "./ui/button";
export { Input, Textarea, Checkbox, Select };
export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
} from "./ui/table";
export { Progress } from "./ui/progress";
export function Button({
  variant = "secondary",
  className,
  size,
  loading = false,
  disabled,
  children,
  ...props
}: Omit<ComponentProps<typeof StyledButton>, "variant"> & {
  variant?: ComponentProps<typeof StyledButton>["variant"] | "danger";
  loading?: boolean;
}) {
  return (
    <StyledButton
      {...props}
      disabled={disabled || loading}
      aria-busy={loading}
      variant={variant === "danger" ? "destructive" : variant}
      className={className}
      size={
        size ||
        (typeof className === "string" && className.includes("icon-only")
          ? "icon"
          : "default")
      }
    >
      {loading && <LoaderCircle size={14} className="mr-1 shrink-0 animate-spin" />}
      {children}
    </StyledButton>
  );
}
export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  wide = false,
  compact = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  compact?: boolean;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        className={cn(
          "flex max-h-[min(85vh,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[540px]",
          wide && "sm:max-w-[820px]",
          compact && "max-w-[min(400px,calc(100%-4rem))] sm:max-w-[400px]",
        )}
      >
        <DialogHeader className={cn("shrink-0 px-5 py-4 pr-12", children != null && "border-b border-border")}>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        {children != null && (
          <div
            data-slot="modal-scroll-body"
            className="modal-scroll-body min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4"
          >
            {children}
          </div>
        )}
        {footer !== undefined && footer !== null ? (
          <div
            data-slot="modal-footer"
            className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/40 px-5 py-3"
          >
            {footer}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function Field({
  label,
  hint,
  help,
  children,
}: {
  label: string;
  hint?: string;
  help?: {
    title: string;
    description: string;
    steps?: string[];
    url?: string;
    linkLabel?: string;
  };
  children: ReactNode;
}) {
  const id = useId();
  const [helpOpen, setHelpOpen] = useState(false);
  const { call, run } = useApp();
  const direct =
    isValidElement<{ id?: string; "aria-describedby"?: string }>(children) &&
    ((typeof children.type === "string" &&
      ["input", "select", "textarea"].includes(children.type)) ||
      [Input, Textarea, Select, Checkbox].includes(
        children.type as typeof Input,
      ));
  return (
    <div className="field mb-4 grid min-w-0 gap-2">
      <div className="flex items-center gap-2">
        {direct ? <Label htmlFor={id}>{label}</Label> : <span className="text-sm font-medium">{label}</span>}
        {help && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-5 rounded-lg p-0 text-muted-foreground hover:text-foreground"
            aria-label={`${label} 帮助`}
            onClick={() => setHelpOpen(true)}
          >
            <CircleHelp size={16} />
          </Button>
        )}
      </div>
      {direct
        ? cloneElement(children, {
            id,
            "aria-describedby": hint ? `${id}-hint` : undefined,
          })
        : children}
      {hint && (
        <small id={`${id}-hint`} className="text-xs leading-5 text-muted-foreground">
          {hint}
        </small>
      )}
      {help && (
        <Modal
          open={helpOpen}
          onClose={() => setHelpOpen(false)}
          title={help.title}
          description={help.description}
          footer={help.url ? (
            <Button type="button" variant="default" onClick={() => {
              void run(() => call("openExternal", help.url), "已在默认浏览器中打开官方页面");
            }}>
              <ExternalLink size={14} />
              {help.linkLabel || "打开官方页面"}
            </Button>
          ) : undefined}
        >
          {help.steps?.length ? (
            <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed">
              {help.steps.map((step, index) => <li key={index}>{step}</li>)}
            </ol>
          ) : null}
        </Modal>
      )}
    </div>
  );
}
export function HelpTip({
  label = "操作说明",
  title,
  description,
  steps,
}: {
  label?: string;
  title: string;
  description: string;
  steps?: string[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-5 rounded-lg p-0 text-muted-foreground hover:text-foreground"
        aria-label={label}
        onClick={() => setOpen(true)}
      >
        <CircleHelp size={16} />
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title={title} description={description}>
        {steps?.length ? (
          <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed">
            {steps.map((step, index) => <li key={index}>{step}</li>)}
          </ol>
        ) : null}
      </Modal>
    </>
  );
}
export function LoadingSkeleton() {
  return (
    <div className="loading-skeleton" role="status" aria-label="正在加载">
      <div aria-hidden="true" />
      <div aria-hidden="true" />
      <div aria-hidden="true" />
    </div>
  );
}

export function Empty({
  title,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state flex min-h-48 flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card px-6 py-6 text-center">
      <div className="flex size-10 items-center justify-center rounded-xl bg-accent text-accent-foreground">
        <Server size={20} />
      </div>
      <h2 className="text-lg font-semibold leading-5">{title}</h2>
      <p className="max-w-[48ch] text-sm leading-5 text-muted-foreground">
        {children}
      </p>
      {action}
    </div>
  );
}
export function PageHeader({
  title,
  description,
  leading,
  actions,
}: {
  title: string;
  description?: string;
  leading?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {leading}
        <div className="min-w-0">
          <h1 className="text-xl font-semibold leading-7 tracking-tight text-foreground">
            {title}
          </h1>
          {description && (
            <p className="mt-0.5 max-w-[76ch] text-xs leading-5 text-muted-foreground">
              {description}
            </p>
          )}
        </div>
      </div>
      {actions && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
      )}
    </header>
  );
}
export function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "good" | "bad" | "blue";
}) {
  return (
    <BadgePrimitive
      variant="secondary"
      className={cn(
        "border border-transparent font-medium",
        tone === "neutral" &&
          "border-border bg-muted text-muted-foreground",
        tone === "good" &&
          "border-[var(--success-border)] bg-[var(--success-bg)] text-[color:var(--success-text)]",
        tone === "bad" &&
          "border-[var(--error-border)] bg-[var(--error-bg)] text-[color:var(--error-text)]",
        tone === "blue" &&
          "border-[color-mix(in_srgb,var(--primary)_24%,transparent)] bg-accent text-accent-foreground",
      )}
    >
      {children}
    </BadgePrimitive>
  );
}
export function Confirm({
  children,
  onConfirm,
  title,
  description,
}: {
  children: ReactNode;
  onConfirm: () => Promise<unknown>;
  title: string;
  description: string;
}) {
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const { run } = useApp();
  return (
    <>
      <Button variant="danger" onClick={() => setOpen(true)}>
        {children}
      </Button>
      <Modal
        compact
        open={open}
        onClose={() => { if (!submitting) setOpen(false); }}
        title={title}
        description={description}
        footer={
          <>
            <Button disabled={submitting} onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="danger"
              loading={submitting}
              disabled={submitting}
              onClick={() => {
                if (submitting) return;
                void run(async () => {
                  setSubmitting(true);
                  try {
                    await onConfirm();
                    setOpen(false);
                  } finally {
                    setSubmitting(false);
                  }
                }, "操作已提交");
              }}
            >
              {submitting ? "正在执行…" : "确认删除"}
            </Button>
          </>
        }
      />
    </>
  );
}
export function ErrorView({ error }: { error: string }) {
  const { call, run } = useApp();
  let host: { address: string; fingerprint: string; code: string } | null =
    null;
  try {
    const start = error.indexOf("{");
    host = JSON.parse(error.slice(start, error.lastIndexOf("}") + 1));
    if (!host?.code?.startsWith("HOST_KEY")) host = null;
  } catch {
    /* 普通错误 */
  }
  const h = host;
  const [trusting, setTrusting] = useState(false);
  return (
    <div className="error-view">
      <AlertTriangle size={16} />
      <div>
        <p>{errorText(error)}</p>
        {h && (
          <>
            <p className="mono">
              {h.address}
              <br />
              {h.fingerprint}
            </p>
            <p>请通过服务商控制台或可信渠道核验 SHA256 指纹。</p>
            <Button
              variant="danger"
              loading={trusting}
              disabled={trusting}
              onClick={() => {
                if (trusting) return;
                void run(async () => {
                  setTrusting(true);
                  try {
                    await call("trustHost", {
                      address: h.address,
                      fingerprint: h.fingerprint,
                    });
                  } finally {
                    setTrusting(false);
                  }
                }, "已更新主机信任，请重新连接");
              }}
            >
              {trusting ? "正在更新信任…" : "已独立核验，信任此指纹"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
export function Feedback() {
  const { message, error, clear } = useApp();
  if (!message && !error) return null;
  return (
    <div
      className={`feedback ${error ? "feedback-error" : ""}`}
      role={error ? "alert" : "status"}
    >
      {error ? (
        <ErrorView error={error} />
      ) : (
        <span>
          <Check size={16} />
          {message}
        </span>
      )}
      <Button variant="ghost" size="icon-sm" onClick={clear} aria-label="关闭提示">
        <X size={16} />
      </Button>
    </div>
  );
}
export const protocolLabels: Record<string, string> = {
  hysteria2: "Hysteria2",
  tuic: "TUIC",
  anytls: "AnyTLS",
  snell: "Snell v6",
  "vless-ws": "VLESS + WS",
  "vless-reality": "VLESS + Reality",
};
export function pretty(value: unknown) {
  return JSON.stringify(value, null, 2);
}
