package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestDashboardLayoutNormalization(t *testing.T) {
	var zero DashboardLayout
	defaults := zero.Normalized()
	ids := []string{"activity", "today", "worktree", "model-usage", "token-usage", "project-activity", "weekly-activity", "plan-usage", "keyboard-shortcuts"}
	if len(defaults) != len(ids) {
		t.Fatalf("default layout: %+v", defaults)
	}
	for i, id := range ids {
		if defaults[i] != (DashboardWidget{ID: id}) || !zero.Enabled(id) || DashboardWidgetName(id) == "" {
			t.Fatalf("default widget %d: %+v", i, defaults[i])
		}
	}
	if DashboardWidgetName("keyboard-shortcuts") != "Shortcuts" || zero.Enabled("unknown") {
		t.Fatal("unexpected name or visibility for known/unknown ID")
	}

	layout := DashboardLayout{{ID: "weekly-activity", Hidden: true}, {ID: "unknown"}, {ID: "today"}, {ID: "weekly-activity"}}
	want := append(DashboardLayout{layout[0], layout[2]}, defaults[0], defaults[2], defaults[3], defaults[4], defaults[5], defaults[7], defaults[8])
	got := layout.Normalized()
	if !slices.Equal(got, want) || layout.Enabled("weekly-activity") || !layout.Enabled("activity") {
		t.Fatalf("layout not normalized: %+v", got)
	}
	got[0].Hidden = false
	defaults[0].Hidden = true
	if !layout[0].Hidden || zero.Normalized()[0].Hidden {
		t.Fatal("normalization shared storage with the input or defaults")
	}
}

func TestSaveDashboardLayoutRoundTrip(t *testing.T) {
	dir, cwd := t.TempDir(), t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", dir)
	path := filepath.Join(dir, "goui.json")
	put(t, path, `{"theme":"nord","sidebarPosition":"left","resumeLastSession":true,"other":{"n":9007199254740993}}`)
	native := filepath.Join(dir, "settings.json")
	const nativeData = `{"native":"unchanged"}`
	put(t, native, nativeData)

	layout := DashboardLayout{{ID: "token-usage", Hidden: true}, {ID: "today"}}
	allHidden := layout.Normalized()
	for i := range allHidden {
		allHidden[i].Hidden = true
	}
	for _, input := range []DashboardLayout{layout, allHidden, nil} {
		if err := SaveDashboardLayout(dir, input); err != nil {
			t.Fatal(err)
		}
		cfg, err := Load(cwd)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(cfg.Dashboard, input.Normalized()) {
			t.Fatalf("dashboard after reload: %+v; input: %+v", cfg.Dashboard, input)
		}
		if cfg.ThemeName != "gradient-frost" || cfg.SidebarPosition != "left" || !cfg.ResumeLastSession {
			t.Fatal("saving dashboard changed other frontend preferences")
		}
	}
	var raw map[string]json.RawMessage
	if err := readJSON(path, &raw); err != nil || string(raw["theme"]) != `"nord"` {
		t.Fatalf("other preferences did not survive: %s, %v", raw["theme"], err)
	}
	var other map[string]json.RawMessage
	if err := json.Unmarshal(raw["other"], &other); err != nil || string(other["n"]) != "9007199254740993" {
		t.Fatalf("unknown field was dropped or changed: %s, %v", raw["other"], err)
	}
	if b, err := os.ReadFile(native); err != nil || string(b) != nativeData {
		t.Fatalf("native settings changed: %s, %v", b, err)
	}
}

func TestLoadDashboardLayoutFallback(t *testing.T) {
	dir, cwd := t.TempDir(), t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", dir)
	for _, field := range []string{"", `,"dashboard":null`, `,"dashboard":[]`, `,"dashboard":42`, `,"dashboard":[{"id":"today","hidden":"bad"}]`} {
		put(t, filepath.Join(dir, "goui.json"), `{"theme":"nord","sidebarPosition":"left","resumeLastSession":true`+field+`}`)
		cfg, err := Load(cwd)
		if err != nil {
			t.Fatalf("optional dashboard field %q prevented preference load: %v", field, err)
		}
		if cfg.SidebarPosition != "left" || !cfg.ResumeLastSession || cfg.ThemeName != "gradient-frost" {
			t.Fatalf("optional dashboard field %q reset other preferences", field)
		}
		if !slices.Equal(cfg.Dashboard, DashboardLayout(nil).Normalized()) {
			t.Fatalf("optional dashboard field %q didn't fall back: %+v", field, cfg.Dashboard)
		}
	}
}
