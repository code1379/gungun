import { useId, useState } from "react";
import { Search } from "lucide-react";
import { Input } from "./ui";

export function SitePicker({
  hosts,
  disabled,
  choose,
}: {
  hosts: string[];
  disabled: boolean;
  choose: (host: string) => void;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const matches = hosts.filter((h) => h.includes(query.trim().toLowerCase()));
  const close = () => {
    setOpen(false);
    setQuery("");
    setIndex(0);
  };
  const select = (host: string) => {
    choose(host);
    close();
  };
  return (
    <div className="relative w-60">
      <Search
        className="pointer-events-none absolute left-2.5 top-2.5 text-muted-foreground"
        size={13}
      />
      <Input
        className="pl-8"
        type="text"
        role="combobox"
        aria-label="搜索当前连接域名"
        placeholder={`选择域名（${hosts.length}）`}
        disabled={disabled}
        autoComplete="off"
        value={query}
        aria-expanded={open}
        aria-autocomplete="list"
        aria-controls={id}
        aria-activedescendant={
          open && matches[index] ? id + "-" + index : undefined
        }
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={close}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            close();
            return;
          }
          if (e.key === "Enter" && open && matches[index]) {
            e.preventDefault();
            select(matches[index]);
            return;
          }
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          setOpen(true);
          if (!matches.length) return;
          const next = !open
            ? 0
            : (index + (e.key === "ArrowDown" ? 1 : -1) + matches.length) %
              matches.length;
          setIndex(next);
          document
            .getElementById(id + "-" + next)
            ?.scrollIntoView({ block: "nearest" });
        }}
      />
      {open && (
        <div
          className="absolute right-0 top-full z-50 mt-1 w-80 rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
          onMouseDown={(e) => e.preventDefault()}
        >
          <div
            className="px-2 py-1.5 text-xs text-muted-foreground"
            role="status"
          >
            {matches.length
              ? `匹配 ${matches.length} / ${hosts.length} 个域名`
              : "没有匹配的域名"}
          </div>
          <div
            key={query}
            id={id}
            role="listbox"
            aria-label="当前连接域名"
            className="max-h-52 overflow-y-auto"
          >
            {matches.map((host, i) => (
              <div
                key={host}
                id={id + "-" + i}
                role="option"
                aria-selected={index === i}
                className="cursor-pointer break-all rounded-md px-2 py-1.5 text-xs hover:bg-accent aria-selected:bg-accent aria-selected:text-accent-foreground"
                onClick={() => select(host)}
              >
                {host}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
