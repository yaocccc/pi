package ui

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"time"

	"pi-goui/internal/core/session"
)

const (
	activityCacheDir   = "dashboard-v1"
	activityCacheLimit = 256 << 10
)

// Persist only aggregates, not the session file list, message IDs or content.
func activityDiskPath(root string) string {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) || root == "" {
		return ""
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".pi", "cache", "pi-goui", activityCacheDir, fmt.Sprintf("%x.json", sha256.Sum256([]byte(abs))))
}

type storedActivity struct {
	Day           string                  `json:"day"`
	Counts        []int                   `json:"counts"`
	AsOf          time.Time               `json:"asOf,omitzero"`
	Zone          string                  `json:"zone,omitempty"`
	Stats         *session.DashboardStats `json:"stats,omitempty"`
	TokenCoverage bool                    `json:"tokenCoverage,omitempty"` // older snapshots conflated absent fields with measured zero
	ModelDays     int                     `json:"modelDays,omitempty"`
	TokenDays     int                     `json:"tokenDays,omitempty"` // Older snapshots held 16-week token totals.
}

func loadActivityWindow(path string, now time.Time) *session.ActivityWindow {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) && filepath.Base(filepath.Dir(path)) == activityCacheDir {
		path = filepath.Join(filepath.Dir(filepath.Dir(path)), "activity-v1", filepath.Base(path))
		info, err = os.Lstat(path)
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > activityCacheLimit {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(f, activityCacheLimit+1))
	if err != nil || len(raw) > activityCacheLimit {
		return nil
	}
	var s storedActivity
	if json.Unmarshal(raw, &s) != nil || len(s.Counts) != session.ActivityDays {
		return nil
	}
	date, err := time.ParseInLocation(time.DateOnly, s.Day, now.Location())
	if err != nil || s.Day > now.Format(time.DateOnly) {
		return nil
	}
	window := session.NewActivityWindow(date)
	total := 0
	for i, n := range s.Counts {
		if n < 0 || n > math.MaxInt-total || (i > window.TodayIndex && n != 0) {
			return nil
		}
		total += n
		window.Counts[i] = n
	}
	if !s.AsOf.IsZero() {
		if s.AsOf.After(now) || s.Day != s.AsOf.Format(time.DateOnly) {
			return nil
		}
		window.AsOf = s.AsOf.In(now.Location())
		_, offset := s.AsOf.Zone()
		_, localOffset := window.AsOf.Zone()
		if s.Zone == now.Location().String() && offset == localOffset && sameActivityDate(window.AsOf, now) && s.TokenDays == session.TokenUsageDays && s.Stats != nil && validActivityStats(s.Stats) {
			if s.ModelDays != session.TokenUsageDays {
				s.Stats.Models = nil // A previous 16-week distribution is not a 7-day result.
			}
			if !s.TokenCoverage {
				// Keep other widgets warm, but never use unverifiable token inputs.
				s.Stats.Input, s.Stats.Output, s.Stats.CacheRead, s.Stats.CacheWrite = 0, 0, 0, 0
				s.Stats.TokenKnown, s.Stats.UsageRecorded, s.Stats.CacheHit = 0, false, nil
			}
			window.Stats = s.Stats
		}
	}
	return &window
}

func validActivityStats(s *session.DashboardStats) bool {
	if len(s.ByWeeks) != 0 && len(s.ByWeeks) != session.ActivityWeeks {
		return false
	}
	for _, totals := range s.ByWeeks {
		if totals.Sessions < 0 || totals.Projects < 0 {
			return false
		}
	}
	if totals := s.ActivityTotals; totals != nil && (totals.Sessions < 0 || totals.Projects < 0) {
		return false
	}
	if r := s.CacheHit; r != nil && (math.IsNaN(*r) || *r < 0 || *r > 1) {
		return false
	}
	if s.TokenKnown&^session.AllTokenFields != 0 || (s.TokenKnown != 0 && !s.UsageRecorded) {
		return false
	}
	if s.TodaySessions < 0 || s.TodayTurns < 0 || s.TodayProjects < 0 || s.TodayTools < 0 ||
		s.Input < 0 || s.Output < 0 || s.CacheRead < 0 || s.CacheWrite < 0 {
		return false
	}
	nameBudget := activityCacheLimit
	for _, list := range [][]session.ActivityCount{s.Models, s.Projects} {
		total := 0
		for _, entry := range list {
			nameBudget -= len(entry.Name) + 1
			if nameBudget < 0 || entry.Name == "" || entry.Count <= 0 || entry.Count > math.MaxInt-total {
				return false
			}
			total += entry.Count
		}
	}
	return true
}

func saveActivityWindow(path string, w session.ActivityWindow) error {
	data := storedActivity{
		Day: w.Start.AddDate(0, 0, w.TodayIndex).Format(time.DateOnly), Counts: w.Counts[:], AsOf: w.AsOf,
	}
	if w.Stats != nil && !w.AsOf.IsZero() && validActivityStats(w.Stats) {
		data.Zone = w.AsOf.Location().String()
		data.Stats = w.Stats
		data.TokenDays = session.TokenUsageDays
		data.ModelDays = session.TokenUsageDays
		data.TokenCoverage = true
	}
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	if len(raw) > activityCacheLimit {
		// Keep the heatmap useful even if the project/model list is too large.
		data.Stats = nil
		raw, err = json.Marshal(data)
		if err != nil {
			return err
		}
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".activity-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(raw)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}
