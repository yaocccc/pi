package config

import "encoding/json"

// DashboardWidget identifies a widget and its visibility. Missing Hidden means enabled.
type DashboardWidget struct {
	ID     string `json:"id"`
	Hidden bool   `json:"hidden,omitempty"`
}

// DashboardLayout stores widget preferences in display order. Its zero value
// enables all widgets in the default order.
type DashboardLayout []DashboardWidget

var dashboardDefaults = [...]struct{ id, name string }{
	{"activity", "Activity"},
	{"today", "Today"},
	{"worktree", "Worktree"},
	{"model-usage", "Model Usage"},
	{"token-usage", "Token Usage"},
	{"project-activity", "Project Activity"},
	{"weekly-activity", "Weekly Activity"},
	{"plan-usage", "Plan Usage"},
	{"keyboard-shortcuts", "Shortcuts"},
}

// DashboardWidgetName returns the display name for a known widget, or "".
func DashboardWidgetName(id string) string {
	for _, widget := range dashboardDefaults {
		if widget.id == id {
			return widget.name
		}
	}
	return ""
}

// Normalized returns a fresh, complete layout. The first occurrence of a
// known ID wins; missing widgets are appended enabled in default order.
func (l DashboardLayout) Normalized() DashboardLayout {
	out := make(DashboardLayout, 0, len(dashboardDefaults))
	seen := make(map[string]bool, len(dashboardDefaults))
	for _, widget := range l {
		if DashboardWidgetName(widget.ID) != "" && !seen[widget.ID] {
			out = append(out, widget)
			seen[widget.ID] = true
		}
	}
	for _, widget := range dashboardDefaults {
		if !seen[widget.id] {
			out = append(out, DashboardWidget{ID: widget.id})
		}
	}
	return out
}

// Enabled reports whether a known widget is visible, without allocating a
// normalized copy. Known widgets absent from the layout are enabled.
func (l DashboardLayout) Enabled(id string) bool {
	if DashboardWidgetName(id) == "" {
		return false
	}
	for _, widget := range l {
		if widget.ID == id {
			return !widget.Hidden
		}
	}
	return true
}

func loadDashboardLayout(raw json.RawMessage) DashboardLayout {
	var layout DashboardLayout
	// Decode separately so a bad optional field doesn't prevent loading
	// the rest of the frontend preferences (including on /reload).
	if len(raw) != 0 && json.Unmarshal(raw, &layout) != nil {
		layout = nil
	}
	return layout.Normalized()
}

// SaveDashboardLayout patches only the dashboard field in goui.json. Pass nil
// to restore the default order and enable all widgets.
func SaveDashboardLayout(agentDir string, layout DashboardLayout) error {
	return savePreference(agentDir, "dashboard", layout.Normalized())
}
