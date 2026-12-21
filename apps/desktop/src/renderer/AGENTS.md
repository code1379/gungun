# Gungun 桌面界面规范

新增或修改 renderer 页面时，先复用 [共享组件](src/components/ui.tsx) 和 [设计令牌](src/style.css)。沿用 Tailwind、shadcn/ui 和 Lucide，保留项目名、吉祥物及现有图标。纯视觉任务限于样式和布局，不改 main、preload、IPC、状态管理、路由、数据结构或业务逻辑，不增加依赖。

## 颜色与层次

颜色值集中在 `src/style.css` 的 `:root`。页面只用语义变量或对应的 Tailwind 类，如 `bg-card text-foreground border-border`。主题沿用现有 `data-theme` 与 `light-dark()`。新增色值需同时检查浅色与深色。

| 用途 | 令牌 |
| --- | --- |
| 暖白画布、暖炭黑深色画布 | `--background` |
| 正文、辅助文字 | `--foreground`、`--muted-foreground` |
| 侧栏、选中项及其文字 | `--sidebar`、`--sidebar-accent`、`--sidebar-accent-foreground` |
| 陶土橙主操作、焦点环 | `--primary`、`--ring` |
| 卡片、浮层、边框、轻阴影 | `--card`、`--popover`、`--border`、`--card-shadow` |
| 成功、警告、失败 | `--good`、`--warning`、`--danger` |
| 低、中、高延迟 | `--latency-low`、`--latency-medium`、`--latency-high` |

状态同时给出文字或数值。卡片用 1px 边框和极轻阴影。避免蓝灰、渐变、大面积阴影和页面内硬编码颜色。

## 布局与交互

- 间距用 4px 的倍数。展开侧栏 216px，顶栏 52px，表格行高 40px。使用 `--sidebar-width`、`--topbar-height`、`--table-row-height`。
- 控件、卡片、弹窗圆角分别为 8、12、16px，对应 `--radius`、`--card-radius`、`--dialog-radius`。
- 字号仅用 12、13、15、20、28px。正文 13px，辅助文字 12px。Lucide 图标仅用 14、16、20px。
- 可点击项提供 hover、active、focus-visible 三态。焦点环用 `--ring`。页面切换不超过 160ms，尊重 `prefers-reduced-motion`。
- 长节点名使用 `min-w-0` 与 `truncate`，在文本上设置完整 `title`。按钮禁止压缩，工具栏允许换行。
- 表单使用 Field、Input、Textarea、Select 和 Checkbox。弹窗用 Modal 或 Confirm，内容区纵向滚动，标题和操作区保持可见。
- 无数据用 Empty，首次读取用 LoadingSkeleton，操作反馈复用 Feedback 和 ErrorView。复用现有加载、成功、失败状态，不额外请求数据。
- 外框参照 [App.tsx](src/App.tsx) 和 [ProxyBar.tsx](src/components/ProxyBar.tsx)。主控制台、节点与订阅、代理组仍有旧版布局，不把这些局部样式当成新规范。

## 验收

从仓库根目录运行 `pnpm build` 和 `pnpm typecheck`。用隔离数据启动真实 Electron 应用，检查浅色、深色、长节点名、空数据、加载中、任务失败。1024×680 下确认无横向滚动、重叠和按钮截断，检查键盘焦点及弹窗滚动。交付真实截图、构建结果和改动文件清单。
