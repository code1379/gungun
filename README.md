# Gungun

macOS VPS 与代理节点管理端，以及 Linux 远程管理程序 fq。Electron / React / TypeScript / SQLite + Go Monorepo。

> 当前从源码运行，暂停 DMG 生成和临时 Actions Artifact 上传。macOS 面向 Apple Silicon arm64，适用于 M1 Pro 等 M 系列芯片；fq 提供 Linux amd64 / arm64。后续正式安装包须完成独立打包验收后发布。

## 开发

需要 Node.js 24、pnpm 12.23.0。**不要求预先安装 Go**：首次准备时会将 Go 1.25.4 下载到项目私有的 `.tools/go` 目录，使用 Go 官方下载元数据校验 SHA256，再交叉编译 Linux amd64 / arm64 的 fq；不会修改 macOS 全局环境。

```sh
pnpm setup:install
pnpm prepare:dev
pnpm dev
```

`pnpm setup:install` 会自动读取 HTTP_PROXY / HTTPS_PROXY 并传递给 Electron 下载器；`pnpm prepare:dev` 的 Go 与 sing-box 下载同样支持代理、进度显示和失败重试。`pnpm prepare:dev` 面向 macOS Apple Silicon，自动准备项目私有 Go、构建 Linux 双架构 fq，并下载及校验 macOS arm64 sing-box。修改 fq 源码后运行 `pnpm fq:build`；`pnpm test:go` 也会自动使用项目内 Go 工具链。

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm test:go
pnpm test:integration
pnpm build
pnpm test:desktop
```

当前开发阶段暂不生成 DMG。最终交付时再由 Apple Silicon macOS 环境执行正式打包、安装和启动验收。核心下载验证官方 Release 的 SHA256 digest，缺失校验值时拒绝安装。


完整的日常开发、测试、Go / fq 构建、macOS 原生检查和本地 .app 重建命令见[本地开发、测试与 macOS 打包命令](docs/开发文档.md)。依赖安装与锁文件同步优先使用 `pnpm setup:install --no-frozen-lockfile`，它会保留项目安装脚本中的代理处理。
## 功能

- 公网 / NAT VPS、密码首次登录后安装 SSH 主密钥、跳板机与 Tailscale 地址；独立 SSH config。
- VMess 客户端支持 TCP、WebSocket、gRPC 和可选 TLS，跟随本机选择的 Mihomo 或 sing-box。可导入导出 VMess v2 分享链接、Base64 订阅和 Mihomo YAML。外部订阅更新会汇总跳过的未知协议，没有可用节点时保留原分组。
- fq 管理 sing-box 六协议，协议独立 DIRECT / WARP 出站；Caddy 网站反向代理。
- Cloudflare Global API Key 留在 Mac；部署时选择 Zone，管理 DNS、CDN 回源端口与每 VPS 固定 Tunnel。
- VPS 保留证书私钥，Mac 处理 Let's Encrypt DNS-01、部署和续期。
- VPS SSH 手动同步、外部订阅、手动节点、动态 Tag 聚合。
- 按原节点 ID 引用的多跳链式代理、逐跳诊断、完整链路测速与 Mihomo 导出。
- 当前 Tag 的多主机真实延迟 / 速度测试；优选 IP 绑定到具体节点的本机入口，保留原始地址。
- 持久化任务、远程配置备份 / 预检查 / 应用 / 验证 / 失败回滚。
- 字段级帮助、官方文档快捷入口与应用内帮助中心。

## 说明与验证

- [使用说明](docs/使用说明.md)
- [开发文档](docs/开发文档.md)
- [测试报告与完整验收表](docs/测试报告.md)
- [GitHub Actions](https://github.com/code1379/gungun/actions)

Cloudflare、真实 VPS、NAT 映射、Apple 签名与公证等外部条件及验证状态见测试报告。`package:mac:dir` 明确使用本地 ad-hoc 签名并校验最终应用；它不是 Developer ID 签名或 Apple 公证。正式发布仍需要配置相应凭据。


## 第一阶段：Cloudflare 与本机代理

本轮以 `unified-singbox-ui` 的 `7ec4fe9` 为基线开发。新增功能已经接入桌面应用；**用户已在 Apple Silicon Mac 确认系统代理授权、开启、重复开关和关闭恢复可用；真实 Cloudflare 及异常恢复等边界场景仍待验收，目前不标记为最终交付完成**。

- 一级 Cloudflare 导航：账号 / Zone、DNS 查询与增删改、固定 Tunnel 与 VPS 映射和路由管理、Edge 证书查询 / 覆盖检查、Origin Rules 增删改、启停及排序。外部资源修改需要额外确认，陈旧快照拒绝覆盖；部署和资源页面共用规则与写入队列。
- 底栏显示活动节点或链路，并提供系统代理开关。开启时按需启动 sing-box，默认监听 `127.0.0.1:16666`。核心日志位于「设置 → 本机代理 → 代理诊断」。
- macOS 系统代理：SMAppService 特权辅助程序、受代码签名及代码哈希校验的 XPC、完整网络代理快照、写前恢复日志、心跳看护和外部修改冲突保护。开发模式复用已签名的 Gungun.app 后台助手。首次使用前运行 `pnpm package:mac:dir`，将 `release/mac-arm64/Gungun.app` 复制到内置磁盘的 `~/Applications`，避免外接盘未挂载或重新打包时后台助手无法启动，在开发版中开启系统代理并按提示允许后台运行。之后切换和重启均复用已批准的助手。旧版遗留的代理恢复记录仍由原 Swift 进程处理，可能需要一次网络授权。打包版使用已签名的应用中的辅助程序，需在 macOS 后台项目中获准运行。用户已确认基本授权、开启、重复开关及关闭恢复通过，异常退出 / 重启 / 多网络服务 / PAC 场景仍待专项验证。

新增检查命令：

```sh
pnpm test                    # 无需核心二进制的逻辑 / 模拟进程回归
pnpm cores:download
pnpm test:local-configs      # 官方 sing-box check：六协议与四种链路配置
pnpm test:local-runtime      # 真实进程和 HTTP/SOCKS，当前 Linux 容器受 netlink 限制
pnpm test:macos-helper       # 必须在 Apple Silicon macOS 原生编译检查
pnpm test:macos-bundle       # 在 Mac 检查最终 .app 与原生产物签名，不注册或改网络
```

可用 `pnpm package:mac:dir` 自动完成生产构建、资源完整性检查、本地 ad-hoc 签名及最终应用签名校验；此命令不生成 DMG、不上传资产，不提交 Apple 公证。若本机 pnpm 提示包管理器记录过期，运行 `pnpm setup:install --no-frozen-lockfile` 同步锁文件（保留安装脚本的代理处理）。`test:macos-helper` 同时检查 Swift 助手和 Objective-C++ 注册模块；注册由 Electron 主进程调用 SMAppService，打包时把模块、助手和 LaunchDaemon 放入同一个 app 并纳入签名。用户已在 Mac 本地构建应用并确认注册 / 批准和系统代理基本流程可用；未生成 DMG 或启动 GitHub Actions。完整实测状态、真机步骤和已知限制见[测试报告](docs/测试报告.md)。

本地 `.app` 重建前先用 ⌘Q 退出旧实例；`pnpm dev` 的输出不等于完整生产构建。`pnpm test:desktop-build` 可独立检查打包前资源，Mac 实际启动仍需单独验收。

## 参考项目与致谢

| 项目（GitHub 地址） | 参考内容 | 当前状态 |
| --- | --- | --- |
| [byJoey/dun](https://github.com/byJoey/dun) | Go 远程管理、多协议部署、伪装网站、证书管理 | 早期主要参考 |
| [yonggekkk/argosbx](https://github.com/yonggekkk/argosbx) | sing-box 部署、Argo Tunnel、Cloudflare CDN、WARP 出站 | 早期主要参考 |
| [XIU2/CloudflareSpeedTest](https://github.com/XIU2/CloudflareSpeedTest) | Cloudflare 优选 IP 地址清单 | 仅使用候选网段，测速由本机直连工具完成 |
| [xmwengxing/CFPilot](https://github.com/xmwengxing/CFPilot) | Cloudflare 真连接优选、WebSocket 握手验证与测速方案 | 优选 IP 设计参考 |
| [KJGX66F/HomeGuardian](https://github.com/KJGX66F/HomeGuardian) | VPN Gate 多源清单、按主机名推测节点类型、并发验证并优先提供首个可用出口 | 已在 VPN Gate 链式组中参考实现 |

VPN Gate 的清单回退和候选验证分别参考 HomeGuardian 的 [core.go](https://github.com/KJGX66F/HomeGuardian/blob/f42794a224eba0d156fd7eb843db13355ba05125/core.go#L21-L108) 和 [guardian.go](https://github.com/KJGX66F/HomeGuardian/blob/f42794a224eba0d156fd7eb843db13355ba05125/guardian.go#L1941-L2030)。备用数据来自 [GeorgeXie2333/vpngate-list-mirror](https://github.com/GeorgeXie2333/vpngate-list-mirror)，本地清单转换脚本改编自 [erick-hj010/vpngate-auto-sub](https://github.com/erick-hj010/vpngate-auto-sub/tree/389459a989b88833c107774815bc1dc923b56984)。详见[链式组使用说明](docs/使用说明.md#vpn-gate-链式组)和[优选 IP 设计对照](docs/代理组与智能分流设计方案.md#611-与-cfpilot-的对照)。
