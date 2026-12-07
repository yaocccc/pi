package render

import (
	"math"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

func mockQuota() *PlanQuota {
	remaining, credits := 80.2, 82334.0
	now := time.Date(2026, 11, 9, 12, 0, 0, 0, time.UTC)
	return &PlanQuota{RemainingPercent: &remaining, ResetAt: now.Add(49 * time.Hour), Credits: &credits, Now: now}
}
func TestMockSidebarOptionalSectionsAndHitGeometry(t *testing.T) {
	for _, withGit := range []bool{false, true} {
		ctx := SidebarContext{Directory: "/project"}
		if withGit {
			ctx.Git = &GitStatus{Branch: "main"}
		}
		ctx.History = []string{"1"}
		ctx.HistoryTabs = map[int]int{0: 0}
		layout := SidebarGeometry(36, ctx)
		rows := strings.Split(Sidebar(session.State{Name: "Session A"}, []SessionRow{{ID: "1", Name: "", Status: "idle"}}, testTheme(), 36, 36, ctx), "\n")
		plain := make([]string, len(rows))
		for i, row := range rows {
			plain[i] = ansi.Strip(row)
			if ansi.StringWidth(row) != 36 {
				t.Fatalf("row %d wrong width: %q", i, row)
			}
		}
		for _, row := range plain {
			if !strings.HasPrefix(row, "│") || !strings.HasSuffix(row, " ") {
				t.Fatalf("unexpected sidebar edges: %q", row)
			}
		}
		if strings.ContainsAny(plain[0]+plain[len(plain)-1], "┌┐└┘╭╮╰╯") || layout.ProjectRow != 0 {
			t.Fatal("sidebar must not have a top or bottom border or padding")
		}
		if !strings.Contains(plain[layout.ProjectRow], "⌄") || strings.Contains(plain[layout.HistoryRow], "RECENTS") {
			t.Fatal("missing project selector or RECENTS header")
		}
		if !strings.Contains(plain[layout.NewRow], "+ New") || strings.Contains(plain[layout.HistoryStart], "… ") {
			t.Fatal("geometry does not match actions")
		}
		if strings.TrimSpace(strings.Trim(plain[layout.HistoryStart+1], "│")) != "" {
			t.Fatal("blank session name was invented")
		}
		all := strings.Join(plain, "\n")
		if strings.Contains(all, "SESSIONS") || strings.Contains(all, "TOTAL") || strings.Contains(all, "Weekly") || strings.Contains(all, "Mode") {
			t.Fatal("removed heading/row remains")
		}
		if layout.Capacity != 10 {
			t.Fatal("incorrect complete card capacity")
		}
	}
}
func TestMockPlanQuotaUnknownAndFormatting(t *testing.T) {
	q := mockQuota()
	for _, tc := range []struct {
		duration time.Duration
		want     string
	}{{80 * time.Hour, "3d8h"}, {61 * time.Minute, "1h1m"}, {time.Second, "1m"}, {-time.Second, "0m"}} {
		q.ResetAt = q.Now.Add(tc.duration)
		if got := quotaCountdown(q); got != tc.want {
			t.Fatalf("countdown %v: %s", tc.duration, got)
		}
	}
	q.Now = time.Time{}
	if quotaCountdown(q) != "—" {
		t.Fatal("render must not use global clock")
	}
	q.Credits = nil
	if quotaCredits(q) != "—" {
		t.Fatal("unknown credits")
	}
	q.UnlimitedCredits = true
	if quotaCredits(q) != "unlimited" {
		t.Fatal("unlimited credits")
	}
	q.UnlimitedCredits = false
	v := 82334.25
	q.Credits = &v
	if quotaCredits(q) != "82334" {
		t.Fatal("credits must be displayed as an integer")
	}
	for _, bad := range []float64{math.NaN(), math.Inf(1), -1} {
		q.Credits = &bad
		if quotaCredits(q) != "—" {
			t.Fatal("invalid credits shown")
		}
	}
	if quotaPercent(nil) != "—" {
		t.Fatal("unknown percentage")
	}
	bad := math.NaN()
	if quotaPercent(&bad) != "—" {
		t.Fatal("NaN percentage")
	}
	low, high := -10.0, 110.0
	if quotaPercent(&low) != "0%" || quotaPercent(&high) != "100%" {
		t.Fatal("quota percentage not bounded")
	}
}
func TestMockSidebarWidthsClippingAndStatsColumns(t *testing.T) {
	ctx := SidebarContext{Directory: "目录/" + strings.Repeat("x", 200), Git: &GitStatus{Branch: "分支/" + strings.Repeat("y", 200)}}
	state := session.State{Name: "长会话 👩‍💻", Stats: session.Stats{Input: 13200000, Output: 123000, CacheRead: 100000, HasCost: true, Cost: 12.2}}
	sessions := []SessionRow{{ID: "1", Name: "first"}, {ID: "2", Name: "second"}}
	for _, width := range []int{1, 2, 3, 4, 8, 16, 28, 36, 80} {
		for height := 1; height <= 36; height++ {
			text := Sidebar(state, sessions, testTheme(), width, height, ctx)
			lines := strings.Split(text, "\n")
			if len(lines) != height {
				t.Fatalf("height %d got %d", height, len(lines))
			}
			for _, line := range lines {
				if ansi.StringWidth(line) != width {
					t.Fatalf("size %dx%d bad row %q", width, height, line)
				}
			}
			layout := SidebarGeometry(height, ctx)
			if layout.Capacity == 0 && strings.Contains(ansi.Strip(text), "first") {
				t.Fatal("partial session card was rendered")
			}
		}
	}
	ctx = SidebarContext{}
	rows := strings.Split(ansi.Strip(Sidebar(state, nil, testTheme(), 36, 30, ctx)), "\n")
	layout := SidebarGeometry(30, ctx)
	if layout.ProjectRow != 0 || !strings.Contains(rows[layout.ProjectRow], "Select") || ContextLabel(state) != "" {
		t.Fatal("an empty sidebar header or unknown context left a placeholder row")
	}
}
