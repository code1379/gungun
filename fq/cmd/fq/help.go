package main

import (
	"fmt"
	"strings"
)

type commandHelp struct {
	Usage   string `json:"usage"`
	Summary string `json:"summary"`
	Detail  string `json:"detail,omitempty"`
}

var commands = []commandHelp{
	{"help [命令]", "查看全部命令或某条命令的用法", "示例：fq help log"},
	{"version", "查看 fq 版本", ""},
	{"status", "查看服务运行状态和可用的 Tailscale 信息", "示例：fq status --json"},
	{"list", "列出服务和网站，隐藏密码和 UUID", ""},
	{"log [服务名]", "查看最近 200 行日志", "默认查看 gungun-sing-box，也支持 gungun-caddy 和 gungun-tunnel。\n示例：fq log gungun-caddy"},
	{"config", "查看脱敏后的当前配置", ""},
	{"export", "导出节点连接信息，含密码等敏感数据", "请妥善保管输出，避免直接分享到公开渠道。"},
	{"backup [list]", "创建备份或列出已有备份", "fq backup 创建备份并返回 ID。fq backup list 列出可恢复的备份 ID。"},
	{"restore BACKUP_ID", "从指定备份恢复配置", "先运行 fq backup list，再将 BACKUP_ID 替换为要恢复的备份 ID。"},
	{"apply", "从标准输入读取 JSON 并应用配置", "配置需包含 schemaVersion=1。\n示例：fq apply < state.json"},
	{"restart", "重新应用已保存的配置并重启相关服务", ""},
	{"install", "安装 Gungun 系统服务", ""},
	{"update vX.Y.Z", "将 fq 自身更新到指定版本", "示例：fq update v1.0.0"},
	{"core update [组件]", "安装或更新指定组件", "默认更新 sing-box，也支持 caddy 和 cloudflared。\n示例：fq core update caddy"},
	{"warp [操作]", "查看状态、安装、连接或断开 WARP", "status 查看状态（默认），install 安装并连接，connect 连接，disconnect 断开。\n示例：fq warp status"},
	{"cert csr|install", "生成证书签名请求或安装证书", "从标准输入读取 JSON。csr 使用 domain 和 domains，install 使用 certificate 和待部署的额外 domains。两者均合并已有 TLS 入口。"},
	{"bench", "从标准输入读取 JSON，测试延迟和可选的下载速度", "示例：fq bench < bench.json"},
	{"uninstall --yes [--purge]", "移除服务，默认保留配置和备份", "必须用 --yes 确认。加上 --purge 会同时删除配置和备份，无法撤销。"},
}

func helpTopic(args []string) (string, bool) {
	if len(args) == 0 {
		return "", true
	}
	switch args[0] {
	case "help", "-h", "--help":
		if len(args) > 1 {
			return args[1], true
		}
		return "", true
	}
	for _, arg := range args[1:] {
		if arg == "-h" || arg == "--help" {
			return args[0], true
		}
	}
	return "", false
}

func printHelp(topic string, asJSON bool) error {
	entries := commands
	if topic != "" {
		entries = nil
		for _, cmd := range commands {
			if strings.Fields(cmd.Usage)[0] == topic {
				entries = []commandHelp{cmd}
				break
			}
		}
		if len(entries) == 0 {
			return fmt.Errorf("未知命令 %q，请运行 fq help 查看可用命令", topic)
		}
	}
	if asJSON {
		data, err := marshal(map[string]any{"version": version, "commands": entries})
		if err != nil {
			return err
		}
		fmt.Println(string(data))
		return nil
	}
	if topic != "" {
		cmd := entries[0]
		fmt.Printf("用法：fq %s\n%s\n", cmd.Usage, cmd.Summary)
		if cmd.Detail != "" {
			fmt.Println(cmd.Detail)
		}
		return nil
	}
	fmt.Printf("fq %s\n用法：fq <命令> [参数] [--json]\n\n", version)
	for _, cmd := range entries {
		fmt.Printf("  %-12s%s\n", strings.Fields(cmd.Usage)[0], cmd.Summary)
	}
	fmt.Println("\n运行 fq help <命令> 查看详细用法，例如 fq help log。加 --json 输出 JSON。")
	return nil
}
