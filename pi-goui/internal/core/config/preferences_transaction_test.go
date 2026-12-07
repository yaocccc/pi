package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestPreferenceSaveDoesNotCreateLock(t *testing.T) {
	dir := t.TempDir()
	if err := SaveSidebarPosition(dir, "left"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "goui.json.lock")); !os.IsNotExist(err) {
		t.Fatalf("unexpected lock file: %v", err)
	}
}

func TestThinkingSaveHonorsNativeLock(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	put(t, path, `{"native":9007199254740993}`)
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path+".lock", 0700); err != nil {
		t.Fatal(err)
	}
	if err := SaveDefaultThinkingLevel(dir, "high"); err == nil {
		t.Fatal("wrote settings despite native lock")
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != `{"native":9007199254740993}` {
		t.Fatal("changed locked settings", err)
	}
	if err := os.Remove(path + ".lock"); err != nil {
		t.Fatal(err)
	}
	if err := SaveDefaultThinkingLevel(dir, "high"); err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := readJSON(path, &fields); err != nil {
		t.Fatal(err)
	}
	if string(fields["native"]) != "9007199254740993" || string(fields["defaultThinkingLevel"]) != `"high"` {
		t.Fatal(fields)
	}
	after, err := os.Stat(path)
	if err != nil || before.Mode().Perm() != after.Mode().Perm() {
		t.Fatal("wrong mode", err)
	}
}

func TestThinkingSaveAcceptsSettingsBOM(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	put(t, path, "\ufeff{\"native\":9007199254740993,\"nested\":{\"keep\":true}}")
	if err := SaveDefaultThinkingLevel(dir, "low"); err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := readJSON(path, &fields); err != nil {
		t.Fatal(err)
	}
	var nested struct{ Keep bool }
	if err := json.Unmarshal(fields["nested"], &nested); err != nil || !nested.Keep {
		t.Fatal(fields, err)
	}
	if string(fields["native"]) != "9007199254740993" || string(fields["defaultThinkingLevel"]) != `"low"` {
		t.Fatal(fields)
	}
}
