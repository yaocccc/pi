package ui

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/codex"
)

func TestQuotaCachedFirstFrameAndSilentRefresh(t *testing.T) {
	base := testModel(t, "")
	root := base.cfg.AgentDir
	auth := filepath.Join(root, "auth.json")
	if err := os.WriteFile(auth, []byte(`{"openai-codex":{"type":"oauth","access":"test-token","accountId":"test-account"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, ".pi", "cache", "pi-goui", "quota-v1")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	key := sha256.Sum256([]byte(root + "\x00account\x00test-account"))
	pct := 64.
	now := time.Now()
	data, _ := json.Marshal(codex.Snapshot{LoggedIn: true, RemainingPercent: &pct, FetchedAt: now.Add(-time.Minute), ResetAt: now.Add(49 * time.Hour)})
	if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("%x.json", key)), data, 0600); err != nil {
		t.Fatal(err)
	}
	warm := New(base.opts, base.cfg)
	defer warm.Close()
	// The cached snapshot is on the dashboard before any refresh completes.
	view := ansi.Strip(warm.dashboardDocument(warm.current()).FullText())
	for _, want := range []string{"PLAN USAGE", "Codex", "64%", "2d1h"} {
		if !strings.Contains(view, want) {
			t.Fatalf("first frame missing %s: %s", want, view)
		}
	}
	// No real network: credential removal before executing the background command
	// must clear the account's entire card, without a toast or modal.
	cmd := warm.pollQuota(now)
	if cmd == nil {
		t.Fatal("warm start did not schedule refresh")
	}
	if err := os.Remove(auth); err != nil {
		t.Fatal(err)
	}
	for _, fetch := range cmd().(tea.BatchMsg) {
		warm.Update(fetch())
	}
	view = ansi.Strip(warm.View().Content) + ansi.Strip(warm.dashboardDocument(warm.current()).FullText())
	if len(warm.displayQuota()) != 0 || strings.Contains(view, "64%") || strings.Contains(view, "2d1h") || strings.Contains(view, "Weekly quota unavailable") || len(warm.current().dialogs) != 0 {
		t.Fatalf("quota unavailable not silent: %s", view)
	}
}
