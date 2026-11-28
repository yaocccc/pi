package worker

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"

	"pi-goui/internal/core/session"
)

// HistoryUsage reads the final per-task execution report already saved in the
// parent transcript. Live task.usage is cumulative (and can be estimated);
// neither progress snapshots, payload copies nor private replay logs are added.
func HistoryUsage(tool, callID string, details json.RawMessage) []session.ToolActivity {
	if tool != "worker" {
		return nil
	}
	var d struct {
		Kind, BatchID, OriginToolCallID string
		FinishedAt                      int64
		Tasks                           []struct {
			Index           *int
			Status, ModelID string
			Usage           json.RawMessage
			FinishedAt      int64
			Result          struct {
				Execution struct {
					Model string `json:"actual_model_id"`
					Usage json.RawMessage
				}
			}
		}
	}
	if json.Unmarshal(details, &d) != nil || d.Kind != "worker-ui" {
		return nil
	}
	id := d.BatchID
	if id == "" {
		id = d.OriginToolCallID
	}
	if id == "" {
		id = callID
	} // older one-call batches
	if id == "" {
		return nil
	}
	var tasks []session.ToolActivity
	for _, t := range d.Tasks {
		if t.Index == nil || *t.Index < 0 {
			continue
		}
		switch t.Status {
		case "completed", "failed", "blocked", "cancelled":
		default:
			continue
		}
		u := t.Result.Execution.Usage
		fallback := len(u) == 0 || string(u) == "null"
		if fallback {
			u = t.Usage
		}
		var stats struct {
			Turns                                int32
			Input, Output, CacheRead, CacheWrite int64
		}
		if len(u) == 0 || u[0] != '{' || json.Unmarshal(u, &stats) != nil || stats.Turns < 0 {
			continue
		}
		if fallback && stats.Turns == 0 && max(stats.Input, stats.Output, stats.CacheRead, stats.CacheWrite) <= 0 {
			continue
		} // preflight initialized an empty progress counter
		at := t.FinishedAt
		if at <= 0 {
			at = d.FinishedAt
		}
		// A standalone legacy result can use its entry time. A resumable batch
		// needs a stable completion time across repeated result messages.
		var finished time.Time
		if at > 0 {
			finished = time.UnixMilli(at)
		} else if d.BatchID != "" || d.OriginToolCallID != "" {
			continue
		}
		model := t.Result.Execution.Model
		if model == "" {
			model = t.ModelID
		}
		if _, name, ok := strings.Cut(model, "/"); ok {
			model = name
		} // native history uses message.model without its provider
		tasks = append(tasks, session.ToolActivity{ID: id + ":" + strconv.Itoa(*t.Index), At: finished, Model: model, Turns: int(stats.Turns), Usage: u})
	}
	return tasks
}
