package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestHelpBeforeCommandExecution(t *testing.T) {
	root := filepath.Join(t.TempDir(), "unused")
	t.Setenv("FQ_ROOT", root)
	for _, args := range [][]string{nil, {"help"}, {"--help"}, {"-h"}, {"help", "log"}, {"backup", "list", "--help"}, {"apply", "-h"}, {"uninstall", "--help"}, {"--json", "help", "warp"}} {
		if err := run(args); err != nil {
			t.Errorf("%v: %v", args, err)
		}
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal("help accessed the manager root")
	}
	if err := run([]string{"help", "missing"}); err == nil || !strings.Contains(err.Error(), "fq help") {
		t.Fatal(err)
	}
}

func TestCommandDescriptions(t *testing.T) {
	for _, name := range strings.Fields("help version status list log restart update core warp backup restore export config apply install cert bench uninstall") {
		found := false
		for _, cmd := range commands {
			if strings.Fields(cmd.Usage)[0] == name && cmd.Summary != "" {
				found = true
			}
		}
		if !found {
			t.Errorf("missing help for %s", name)
		}
	}
}
