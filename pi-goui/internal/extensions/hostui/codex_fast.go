package hostui

import (
	tea "charm.land/bubbletea/v2"
	"context"
	"encoding/json"
	"errors"
	"pi-goui/internal/core/extension"
	"pi-goui/internal/core/session"
	"pi-goui/internal/extensions/codexfast"
	"pi-goui/internal/extensions/internal/protocol"
	"pi-goui/internal/extensions/toolrender/cards"
	rpc "pi-goui/internal/runtime"
	"reflect"
	"time"
)

// Legacy dialog compatibility: these are labels, never persistence rules.
var CodexFastLevels = []string{"normal", "fast", "ultrafast"}

func (h DialogHost) OpenCodexFastSettings(d *Dialog, payload string) bool {
	var request struct {
		Level  string   `json:"level"`
		Levels []string `json:"levels"`
	}
	if json.Unmarshal([]byte(payload), &request) != nil {
		return false
	}
	if len(request.Levels) == 0 {
		request.Levels = CodexFastLevels
	}
	state := codexfast.State{Level: request.Level, Levels: request.Levels}
	if !state.Available() {
		return false
	}
	d.Kind = "select"
	d.Title = "Codex 档位 · 当前 " + request.Level
	d.Message = "回车选择并保存 · Esc 退出"
	d.Editor.SetValue("")
	d.Editor.Area.Placeholder = "搜索档位"
	d.Options = nil
	for _, level := range request.Levels {
		label := level
		if level == request.Level {
			label += " · 当前"
		}
		d.Options = append(d.Options, Option{Label: label, Value: level})
	}
	h.Resize()
	return true
}

type CodexState struct {
	instance    *instanceMode
	prepared    extension.Client
	applied     uint64
	unavailable bool
	State       codexfast.State
	Checked     time.Time
	Pending     bool
	Version     uint64
	client      extension.Client
}
type CodexResult struct {
	instanceRevision uint64
	ID               int
	Version          uint64
	State            codexfast.State
	Setting          bool
	Err              error
	client           extension.Client
}

func (r CodexResult) Backend() extension.Client { return r.client }

func (c *CodexState) Mode(dead bool) string {
	if !dead && c.State.Available() {
		return c.State.Level
	}
	return ""
}
func (c *CodexState) Request(id int, client extension.Client, dead bool, level string, now time.Time) tea.Cmd {
	// Managed writers discover and restore their mode during Prepare. A second
	// polling get could otherwise occupy Pending and swallow the first save.
	if client == nil && !dead && level != "" {
		c.choose(level)
		return nil
	}
	if client == nil || dead || (level == "" && c.instance != nil) {
		return nil
	}
	if reflect.ValueOf(c.client) != reflect.ValueOf(client) {
		c.client, c.Pending, c.Checked = client, false, time.Time{}
		c.Version++
	}
	if c.Pending {
		return nil
	}
	if level == "" && !c.Checked.IsZero() && now.Sub(c.Checked) < 5*time.Second {
		return nil
	}
	c.Checked = now
	c.Pending = true
	version := c.Version
	var revision uint64
	if c.instance != nil {
		revision = c.instance.revision
	}
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var state codexfast.State
		var err error
		if level == "" {
			state, err = codexfast.Get(ctx, client)
		} else {
			state, err = codexfast.Set(ctx, client, level)
		}
		return CodexResult{ID: id, instanceRevision: revision, Version: version, State: state, Setting: level != "", Err: err, client: client}
	}
}
func (c *CodexState) Apply(v CodexResult, dead bool, notify func(string)) {
	if reflect.ValueOf(c.client) != reflect.ValueOf(v.client) {
		return
	}
	c.Pending = false
	if dead {
		return
	}
	if v.Version != c.Version {
		return
	}
	if errors.Is(v.Err, rpc.ErrExtensionUnavailable) {
		c.State = codexfast.State{}
		c.unavailable = true
		if v.Setting {
			notify("Cannot save Codex mode: capability unavailable")
		}
	} else if v.Err != nil {
		if v.Setting {
			notify("Save Codex mode failed: " + v.Err.Error())
		}
	} else {
		c.State = v.State
		c.unavailable = false
		if v.Setting && (c.instance == nil || v.instanceRevision == c.instance.revision) {
			c.saved(v.State.Level)
		}
	}
}
func (c *CodexState) Event(message string, notify func(string)) bool {
	event, handled := protocol.DecodeEvent(message)
	if !handled {
		return false
	}
	if event.Name == "codex.settings-saved" {
		var data struct {
			Level string `json:"level"`
		}
		if json.Unmarshal(event.Data, &data) == nil {
			for _, level := range c.State.Levels {
				if level == data.Level {
					c.State.Level = level
					c.saved(level)
					c.Version++
					break
				}
			}
		}
	}
	if text := protocol.Notice(event); text != "" {
		notify(text)
	}
	return true
}

func (s *Session) Picker(model session.ModelInfo) *extension.PickerSetting {
	if model.Provider != "openai-codex" {
		return nil
	}
	state := s.Codex.displayState()
	if !state.Available() {
		return nil
	}
	setting := &extension.PickerSetting{Label: "Fastmode", Value: state.Level, Editable: !s.Codex.Pending}
	for _, level := range state.Levels {
		suffix := cards.CodexMultiplier(level)
		if suffix == "" {
			return nil
		}
		if level == "normal" {
			suffix = ""
		}
		setting.Options = append(setting.Options, extension.PickerOption{Value: level, Label: cards.CodexModeLabel(level), Suffix: suffix})
	}
	return setting
}
