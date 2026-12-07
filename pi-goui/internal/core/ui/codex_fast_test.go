package ui

import (
	"pi-goui/internal/extensions/hostui"

	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
	"pi-goui/internal/extensions/codexfast"
	rpc "pi-goui/internal/runtime"
)

func TestCodexExtensionProcess(t *testing.T) {
	mode := os.Getenv("GOUI_CODEX_EXTENSION_CHILD")
	if mode == "" {
		return
	}
	wire, _ := os.OpenFile(os.Getenv("GOUI_CODEX_EXTENSION_WIRE"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	defer wire.Close()
	level := "normal"
	scanner := bufio.NewScanner(os.Stdin)
	emit := func(v any) { _ = json.NewEncoder(os.Stdout).Encode(v) }
	for scanner.Scan() {
		var request map[string]any
		_ = json.Unmarshal(scanner.Bytes(), &request)
		_, _ = fmt.Fprintln(wire, scanner.Text())
		data := any(map[string]any{})
		switch request["type"] {
		case "get_commands":
			commands := []map[string]string{}
			if mode != "absent" {
				commands = append(commands, map[string]string{"name": "pi-ui-rpc", "source": "extension"})
			}
			data = map[string]any{"commands": commands}
		case "prompt":
			if mode == "absent" {
				os.Exit(5)
			}
			var call struct {
				ID, Method string
				Params     struct{ Level string }
			}
			_ = json.Unmarshal([]byte(strings.TrimPrefix(request["message"].(string), "/pi-ui-rpc ")), &call)
			response := map[string]any{"id": call.ID}
			if mode == "missing" {
				response["error"] = map[string]string{"code": "unavailable", "message": "capability absent"}
			} else if mode == "readonly" && call.Method == "codex-fast.set" {
				response["error"] = map[string]string{"code": "save-failed", "message": "disk readonly"}
			} else {
				if call.Method == "codex-fast.set" || call.Method == "codex-fast.apply" {
					level = call.Params.Level
				}
				response["result"] = map[string]any{"level": level, "levels": hostui.CodexFastLevels}
			}
			raw, _ := json.Marshal(response)
			emit(map[string]any{"type": "extension_ui_request", "method": "notify", "message": "pi-ui:rpc:v1:" + string(raw)})
			data = map[string]string{"disposition": "handled"}
		}
		emit(map[string]any{"type": "response", "id": request["id"], "success": true, "data": data})
	}
	os.Exit(0)
}
func codexClient(t *testing.T, mode string) (*rpc.Client, string) {
	t.Helper()
	root := t.TempDir()
	wire := filepath.Join(root, "wire")
	t.Setenv("GOUI_CODEX_EXTENSION_CHILD", mode)
	t.Setenv("GOUI_CODEX_EXTENSION_WIRE", wire)
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	client, err := rpc.Start(rpc.Config{Bin: executable, Args: []string{"-test.run=^TestCodexExtensionProcess$", "--"}, AgentDir: root})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client, wire
}
func codexState(level string) codexfast.State {
	return codexfast.State{Level: level, Levels: append([]string{}, hostui.CodexFastLevels...)}
}

// The level the picker offers for a Codex model; empty when it is hidden.
func codexLevel(m *Model) string {
	if s := m.current().extensions[0].(*hostui.Session).Picker(session.ModelInfo{Provider: "openai-codex"}); s != nil {
		return s.Value
	}
	return ""
}
func loadCodexState(t *testing.T, m *Model) {
	t.Helper()
	tab := m.current()
	if cmd := m.pollExtensions(time.Now()); cmd != nil {
		t.Fatal("managed writer polled Mode before preparation")
	}
	prepare := tab.extensions.Prepare(tab.client)
	if prepare == nil {
		t.Fatal("missing writer preparation")
	}
	commit, err := prepare(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	commit()
}

func TestCodexFastAbsentAndIndependentUserDirectory(t *testing.T) {
	for _, mode := range []string{"absent", "missing", "normal"} {
		t.Run(mode, func(t *testing.T) {
			m := testModel(t, "")
			m.cfg.AgentDir = t.TempDir()
			// Replacing the file after Model construction must not change its snapshot.
			path := filepath.Join(m.cfg.AgentDir, "codex-fast.json")
			const untouched = "not JSON; frontend must not parse this"
			if err := os.WriteFile(path, []byte(untouched), 0600); err != nil {
				t.Fatal(err)
			}
			client, wire := codexClient(t, mode)
			m.current().client = client
			if m.current().extensions[0].(*hostui.Session).Codex.Mode(m.current().dead) != "" || codexLevel(m) != "normal" {
				t.Fatal("missing default mode before discovery")
			}
			loadCodexState(t, m)
			expected := ""
			if mode == "normal" {
				expected = "normal"
			}
			if m.current().extensions[0].(*hostui.Session).Codex.Mode(m.current().dead) != expected {
				t.Fatalf("mode = %q", m.current().extensions[0].(*hostui.Session).Codex.Mode(m.current().dead))
			}
			if codexLevel(m) != expected {
				t.Fatal("missing default mode after discovery")
			}
			m.current().state.Model.Provider = "openai-codex"
			if (pickerControl(m.current()).PickerSetting != nil) != (mode == "normal") {
				t.Fatal("picker did not follow capability discovery")
			}
			if mode != "normal" && m.current().extensions[0].(*hostui.Session).Codex.State.Available() {
				t.Fatal("default label enabled absent capability")
			}
			raw, _ := os.ReadFile(path)
			if string(raw) != untouched {
				t.Fatal("frontend touched extension config")
			}
			raw, _ = os.ReadFile(wire)
			if mode == "absent" && strings.Contains(string(raw), `"prompt"`) {
				t.Fatal("unknown command could start model")
			}
		})
	}
}

func TestCodexModeDoesNotAnnotateModelName(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 160, Height: 40})
	tab := m.current()
	tab.state.Model.ID = "fast-model-ultrafast"
	tab.state.Thinking = "high"
	before := ansi.Strip(m.inputFooter(tab).text)
	for _, level := range hostui.CodexFastLevels {
		tab.extensions[0].(*hostui.Session).Codex.State = codexState(level)
		if got := ansi.Strip(m.inputFooter(tab).text); got != before {
			t.Fatal("mode altered model label")
		}
	}
}

func TestCodexPickerSpeed(t *testing.T) {
	m := testModel(t, `{"tui.editor.cursorWordRight":["ctrl+y"],"tui.editor.cursorWordLeft":[]}`)
	m.cfg.AgentDir = t.TempDir()
	tab := m.current()
	tab.state.Model.Provider, tab.state.Model.ID = "openai-codex", "fixture"
	tab.state.Thinking = "high"
	client, wire := codexClient(t, "normal")
	tab.client = client
	loadCodexState(t, m)
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
	tab.footerPinned = true
	tab.footerHover = footerHoverState{kind: "model", options: []option{{Label: "fixture", Value: "fixture"}}, settings: footerSettings{ready: true, model: footerModelID(tab), levels: []option{{Value: "low", Label: "low"}, {Value: "high", Label: "high"}}}}
	row := m.settingRect(tab, true)
	if row.y != m.settingRect(tab, false).y+pickerExtraRows || row.width <= 2 {
		t.Fatal("missing extra row")
	}
	if got := ansi.Strip(m.inputFooter(tab).text); !strings.HasSuffix(got, "fixture(high)") {
		t.Fatal(got)
	}
	if cmd := m.key(tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModAlt}); cmd != nil {
		t.Fatal("physical key ignored remapping")
	}
	cmd := m.key(tea.KeyPressMsg{Code: 'y', Mod: tea.ModCtrl})
	if cmd == nil {
		t.Fatal("remapped step did not set")
	}
	if next := m.stepFooterSetting(tab, 1, true); next != nil || pickerControl(tab).Editable {
		t.Fatal("pending save accepted another step")
	}
	if !strings.HasSuffix(ansi.Strip(m.inputFooter(tab).text), "fixture(high)") {
		t.Fatal("optimistic change")
	}
	m.Update(cmd())
	if !strings.HasSuffix(ansi.Strip(m.inputFooter(tab).text), "fixture(high x2.5)") {
		t.Fatal("missing fast footer")
	}
	if cmd := m.key(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModAlt}); cmd != nil {
		t.Fatal("disabled left consumed")
	}
	// The dropdown lists every level; choosing one saves it.
	click(m, row.x, row.y)
	menu, open := m.settingMenu(tab)
	if !open || !menu.extra || menu.count != 3 {
		t.Fatalf("speed dropdown %+v", menu)
	}
	lines := strings.Split(ansi.Strip(m.View().Content), "\n")
	if got := ansi.Cut(lines[row.y], row.x, row.x+row.width); !strings.HasPrefix(got, "Fastmode") || !strings.HasSuffix(got, "fast x2.5 ▾") {
		t.Fatal(got)
	}
	for i, label := range []string{"normal x1", "> fast x2.5", "ultrafast x8"} {
		if !strings.Contains(ansi.Cut(lines[menu.y+1+i], menu.x, menu.x+menu.width), label) {
			t.Fatal(lines[menu.y+1+i])
		}
	}
	if cmd = click(m, menu.x+2, menu.y+3); cmd == nil {
		t.Fatal("missing speed save")
	}
	m.Update(cmd())
	click(m, row.x, row.y)
	if click(m, menu.x+2, menu.y+3) != nil {
		t.Fatal("unchanged choice saved")
	}
	// The wheel over the row steps one level at a time.
	m.sidebarHistory.pointerX, m.sidebarHistory.pointerY = row.x, row.y
	if cmd, _ = m.wheelFooterSetting(tab, 1); cmd != nil {
		t.Fatal("wheel stepped past the last level")
	}
	if cmd, _ = m.wheelFooterSetting(tab, -1); cmd == nil {
		t.Fatal("wheel did not step")
	}
	m.Update(cmd())
	if got := ansi.Strip(m.inputFooter(tab).text); !strings.HasSuffix(got, "fixture(high x2.5)") {
		t.Fatal(got)
	}
	if cmd, _ = m.wheelFooterSetting(tab, 1); cmd == nil {
		t.Fatal("wheel did not step back")
	}
	m.Update(cmd())
	raw, _ := os.ReadFile(wire)
	if n := strings.Count(string(raw), "codex-fast.set"); n != 4 {
		t.Fatalf("%d saves, want keyboard, dropdown and two wheel steps", n)
	}
	if got := ansi.Strip(m.inputFooter(tab).text); !strings.HasSuffix(got, "fixture(high x8)") {
		t.Fatal(got)
	}
	box, _, _ := m.footerPopup(tab, "model")
	for _, line := range strings.Split(ansi.Strip(m.View().Content), "\n")[box.y : box.y+box.height] {
		t.Log(ansi.Cut(line, box.x, box.x+box.width))
	}
	tab.state.Thinking = ""
	if got := ansi.Strip(m.inputFooter(tab).text); !strings.HasSuffix(got, "fixture(— x8)") {
		t.Fatal(got)
	}
	m.Update(tea.WindowSizeMsg{Width: 22, Height: 36})
	f := m.inputFooter(tab)
	if f.model.x+f.model.width > m.width || ansi.StringWidth(f.text) > m.width {
		t.Fatal("narrow footer overflow")
	}
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
	tab.state.Model.Provider = "other"
	if pickerControl(tab).PickerSetting != nil || m.settingRect(tab, true).width != 0 || strings.Contains(ansi.Strip(m.inputFooter(tab).text), "x8") {
		t.Fatal("non-Codex model displayed speed")
	}
	files, _ := os.ReadDir(m.cfg.AgentDir)
	if len(files) != 0 {
		t.Fatal("frontend persisted config")
	}
}
func TestCodexFastFailedSaveAndSharedTabDisplay(t *testing.T) {
	m := testModel(t, "")
	client, _ := codexClient(t, "readonly")
	first := m.current()
	first.client = client
	loadCodexState(t, m)
	first.state.Model.Provider = "openai-codex"
	cmd := pickerControl(first).Request(first.id, first.client, first.dead, "fast", time.Now())
	m.Update(cmd())
	if first.extensions[0].(*hostui.Session).Codex.State.Level != "normal" || !strings.Contains(first.toast.text, "failed") {
		t.Fatal("failed save changed state")
	}
	m.addTab("")
	if m.current().extensions[0].(*hostui.Session).Codex.Mode(m.current().dead) != "" {
		t.Fatal("new backend inherited another tab's state")
	}
	working, _ := codexClient(t, "normal")
	first.client = working
	request := first.extensions[0].(*hostui.Session).Request(first.id, working, false, "ultrafast", time.Now())
	m.Update(request())
	if m.current() == first || m.current().extensions[0].(*hostui.Session).Codex.Mode(m.current().dead) != "" || first.extensions[0].(*hostui.Session).Codex.State.Level != "ultrafast" {
		t.Fatal("response applied to wrong writer")
	}
	cold := m.current()
	cold.state.Model.Provider, cold.state.Model.ID = "openai-codex", "cold"
	cold.footerPinned = true
	if !strings.HasSuffix(ansi.Strip(m.inputFooter(cold).text), "cold(— x8)") {
		t.Fatal("cold tab did not follow the instance speed")
	}
	// An unsent draft changes this TUI's speed in memory and starts no writer.
	if !cold.draftOnly() || m.stepFooterSetting(cold, -1, true) != nil || cold.client != nil || cold.cycle.intent != nil || cold.cycle.phase != cycleIdle {
		t.Fatal("unsent draft started a writer to change speed")
	}
	if got := ansi.Strip(m.inputFooter(cold).text); !strings.HasSuffix(got, "cold(— x2.5)") {
		t.Fatalf("draft speed choice not shown: %q", got)
	}
	// A saved session without a writer starts one for the explicit choice,
	// as the sidebar menu did; nothing changes before the backend confirms.
	saved := m.addTab(actionFile(t, "saved"))
	saved.state.Model.Provider, saved.state.Model.ID = "openai-codex", "cold"
	saved.footerPinned = true
	if saved != m.current() || saved.client != nil || saved.draftOnly() {
		t.Fatal("fixture is not a saved session without a writer")
	}
	if m.stepFooterSetting(saved, -1, true) == nil || saved.cycle.intent == nil || saved.cycle.intent.run == nil {
		t.Fatal("saved cold session could not change speed")
	}
	if got := codexLevel(m); got != "fast" {
		t.Fatalf("speed changed before the backend confirmed it: %q", got)
	}
	// Writers run at the chosen speed. A failed save does not block them; the
	// next writer saves once, and later writers only restore.
	sets := func(mode string) (int, int) {
		t.Helper()
		client, wire := codexClient(t, mode)
		prepare := cold.extensions.Prepare(client)
		if prepare == nil {
			t.Fatal("writer skipped the draft's speed choice")
		}
		commit, err := prepare(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		commit()
		if got := cold.extensions[0].(*hostui.Session).Codex.State.Level; got != "fast" {
			t.Fatalf("%s writer runs at %q", mode, got)
		}
		raw, _ := os.ReadFile(wire)
		return strings.Count(string(raw), "codex-fast.set"), strings.Count(string(raw), "codex-fast.apply")
	}
	if set, apply := sets("readonly"); set != 1 || apply != 1 {
		t.Fatalf("failed save: %d set, %d apply", set, apply)
	}
	if set, apply := sets("normal"); set != 1 || apply != 0 {
		t.Fatalf("pending save: %d set, %d apply", set, apply)
	}
	if set, apply := sets("normal"); set != 0 || apply != 1 {
		t.Fatalf("after save: %d set, %d apply", set, apply)
	}
}

func TestCodexSettingsRequestUsesLocalMenuAndBackendSave(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 100, Height: 35})
	tab := m.current()
	client, wire := fakeClient(t)
	tab.client = client
	raw := json.RawMessage(`{"type":"extension_ui_request","id":"codex-1","method":"input","title":"pi-goui:codex-fast:v1","placeholder":"{\"level\":\"normal\"}"}`)
	m.extension(tab, raw)
	if len(tab.dialogs) != 1 {
		t.Fatal("missing settings dialog")
	}
	d := tab.dialogs[0]
	if d.kind != "select" || !strings.Contains(d.title, "Codex 档位") || len(d.options) != 3 {
		t.Fatal("Go menu not initialized")
	}
	d.selected = 1
	commandResult(m.confirmDialog(tab, d))
	records := wireRecords(t, wire, 1)
	if records[0]["id"] != "codex-1" || records[0]["value"] != "fast" {
		t.Fatal("incorrect settings response")
	}
	if _, err := os.Stat(filepath.Join(m.cfg.AgentDir, "codex-fast.json")); !os.IsNotExist(err) {
		t.Fatal("RPC dialog must leave persistence to backend")
	}
}

func TestCodexSettingsCancellationAndMalformedPayload(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	m.extension(tab, json.RawMessage(`{"method":"input","title":"pi-goui:codex-fast:v1","placeholder":"{\"level\":\"fast\"}"}`))
	m.dialogKey(tab, tea.KeyPressMsg{Code: tea.KeyEsc}, "esc")
	if len(tab.dialogs) != 0 {
		t.Fatal("cancel kept settings open")
	}
	m.extension(tab, json.RawMessage(`{"method":"input","title":"pi-goui:codex-fast:v1","placeholder":"{\"level\":\"invalid\"}"}`))
	if len(tab.dialogs) != 0 {
		t.Fatal("invalid protocol became editable raw JSON")
	}
}
