// Package claude reads the weekly limits for an Anthropic OAuth login. It
// never refreshes credentials or accepts a configurable network endpoint.
package claude

import (
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"
)

type Window struct {
	Name             string    `json:"name,omitempty"`
	RemainingPercent *float64  `json:"remainingPercent,omitempty"`
	ResetAt          time.Time `json:"resetAt"`
}
type Snapshot struct {
	LoggedIn  bool
	FetchedAt time.Time
	Weekly    Window
	Models    []Window
}

func window(name string, precise, rounded json.RawMessage, reset string) Window {
	w := Window{Name: name}
	w.ResetAt, _ = time.Parse(time.RFC3339Nano, reset)
	if len(precise) == 0 || string(precise) == "null" {
		precise = rounded
	}
	var used *float64
	if json.Unmarshal(precise, &used) == nil && used != nil && !math.IsInf(*used, 0) && !math.IsNaN(*used) {
		remaining := max(0., min(100., 100-*used))
		w.RemainingPercent = &remaining
	}
	return w
}
func decode(data []byte, now time.Time) (Snapshot, error) {
	var v *struct {
		SevenDay *struct {
			Used    json.RawMessage `json:"utilization"`
			Precise json.RawMessage `json:"utilization_precise"`
			Reset   string          `json:"resets_at"`
		} `json:"seven_day"`
		Limits []struct {
			Kind    string
			Percent json.RawMessage
			Precise json.RawMessage `json:"percent_precise"`
			Reset   string          `json:"resets_at"`
			Scope   struct {
				Model struct {
					Name string `json:"display_name"`
				}
			}
		} `json:"limits"`
	}
	if json.Unmarshal(data, &v) != nil || v == nil {
		return Snapshot{}, errors.New("invalid Claude usage response")
	}
	s := Snapshot{LoggedIn: true, FetchedAt: now}
	if w := v.SevenDay; w != nil {
		s.Weekly = window("", w.Precise, w.Used, w.Reset)
	}
	for _, l := range v.Limits {
		switch l.Kind {
		case "weekly_all":
			if v.SevenDay == nil {
				s.Weekly = window("", l.Precise, l.Percent, l.Reset)
			}
		case "weekly_scoped":
			if name := strings.TrimSpace(l.Scope.Model.Name); name != "" && len(s.Models) < 4 {
				s.Models = append(s.Models, window(name, l.Precise, l.Percent, l.Reset))
			}
		}
	}
	return s, nil
}
