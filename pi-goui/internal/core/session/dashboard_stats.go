package session

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"math"
	"slices"
	"sort"
	"strconv"
	"time"
)

// DashboardStats summarizes recorded history across projects. Models count
// assistant responses; model usage, project turns and token usage cover
// the last seven local calendar days, including today.
type DashboardStats struct {
	// nil on older cached snapshots. Counts distinct contributors to the heatmap.
	ActivityTotals *ActivityTotals  // original 16-week cache; exact only for that width
	ByWeeks        []ActivityTotals `json:"byWeeks,omitempty"` // index 0 = newest week; cumulative, never sums weekly uniques

	TodaySessions, TodayTurns, TodayProjects, TodayTools int
	Models, Projects                                     []ActivityCount
	Input, Output, CacheRead, CacheWrite                 int64
	UsageRecorded                                        bool        // at least one valid token measurement in the window
	TokenKnown                                           TokenFields // fields with at least one valid, non-overflowing measurement
	CacheHit                                             *float64    `json:"cacheHit,omitempty"` // fraction from responses reporting all three input categories
}

type ActivityTotals struct{ Sessions, Projects int }

func (s *DashboardStats) TotalsForWeeks(weeks int) *ActivityTotals {
	if weeks > 0 && weeks <= len(s.ByWeeks) {
		return &s.ByWeeks[weeks-1]
	}
	if weeks == DashboardWeeks {
		return s.ActivityTotals
	}
	return nil
}

type ActivityCount struct {
	Name  string
	Count int
}

const DashboardWeeks = 16
const TokenUsageDays = 7

// Borrow fields only for the lifetime of the current record. Tool results,
// text, image data and arguments are never unmarshaled into the scan cache.
type activityJSON []byte

func (v *activityJSON) UnmarshalJSON(b []byte) error { *v = b; return nil }

type TokenFields uint8

const (
	TokenInput TokenFields = 1 << iota
	TokenOutput
	TokenCacheRead
	TokenCacheWrite
	AllTokenFields = TokenInput | TokenOutput | TokenCacheRead | TokenCacheWrite
)

type dashboardUsage struct {
	Values [4]int64
	Known  TokenFields
}

// Pi normalizes assistant.message.usage into disjoint input, cache read
// and cache write categories. Parse independently: null, absent, negative
// or malformed fields do not invalidate the other measurements.
func parseDashboardUsage(raw []byte) *dashboardUsage {
	var fields struct{ Input, Output, CacheRead, CacheWrite activityJSON }
	if json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	var u dashboardUsage
	for i, f := range [...]activityJSON{fields.Input, fields.Output, fields.CacheRead, fields.CacheWrite} {
		if n, err := strconv.ParseInt(string(f), 10, 64); err == nil && n >= 0 {
			u.Values[i] = n
			u.Known |= 1 << i
		}
	}
	if u.Known == 0 {
		return nil
	}
	return &u
}

// Early shards stored named totals but not field presence. A positive
// measured value is recoverable; a zero needs confirmation from its source.
func (u *dashboardUsage) UnmarshalJSON(raw []byte) error {
	type stored dashboardUsage
	if err := json.Unmarshal(raw, (*stored)(u)); err != nil {
		return err
	}
	if u.Known == 0 {
		if old := parseDashboardUsage(raw); old != nil {
			for i, n := range old.Values {
				if n > 0 {
					u.Values[i] = n
					u.Known |= 1 << i
				}
			}
		}
	}
	return nil
}

type dashboardMessage struct {
	key            activityKey
	content        [sha256.Size]byte // only for matching migrated v1 entries to a parent
	day, calls     int
	assistant      bool
	delegatedTurns *int // nil for an ordinary session message
	model          string
	usage          *dashboardUsage
}

func (m dashboardMessage) keep(start, today int) bool {
	if m.delegatedTurns != nil {
		return m.day >= start
	}
	if !m.assistant {
		return m.day == today
	}
	return m.day >= start+(ActivityWeeks-DashboardWeeks)*7
}

func (f *activityFile) addDashboardMessage(e activityRecord, raw []byte, stamp time.Time, day, start, today int) {
	m := dashboardMessage{day: day, assistant: e.Message.Role == "assistant", model: e.Message.Model}
	if e.Message.Role == "" || !m.keep(start, today) {
		return
	}
	m.key.stamp = stamp.UTC()
	if e.ID != "" {
		m.key.digest = sha256.Sum256([]byte(e.ID))
	} else {
		m.key.legacy = true
		m.key.digest = sha256.Sum256(raw)
	}
	if m.key.legacy || f.parent != "" {
		// Ignore outer entry IDs, parent pointers and JSON whitespace; migration
		// may rewrite these without creating a new assistant response.
		var b bytes.Buffer
		b.WriteString(e.Message.Role)
		b.WriteByte(0)
		b.WriteString(m.model)
		b.WriteByte(0)
		_ = json.Compact(&b, e.Message.Content)
		b.WriteByte(0)
		_ = json.Compact(&b, e.Message.Usage)
		m.content = sha256.Sum256(b.Bytes())
		if m.key.legacy {
			m.key.digest = m.content
		}
	}
	if m.assistant {
		if day > today-TokenUsageDays {
			m.usage = parseDashboardUsage(e.Message.Usage)
		}
		// Count yesterday too: after a timezone change its responses can fall
		// on the new local today, and a ledger event is not counted again.
		// Summaries still add calls only for the current local day.
		if day >= today-1 {
			var parts []struct{ Type string }
			if json.Unmarshal(e.Message.Content, &parts) == nil {
				for _, part := range parts {
					if part.Type == "toolCall" {
						m.calls++
					}
				}
			}
		}
	}
	f.messages = append(f.messages, m)
}

// Give locally present parents priority over inherited fork records. Copies
// without lineage are attributed to the first path in deterministic order.
func dashboardFileOrder(files map[string]activityFile) []string {
	paths := make([]string, 0, len(files))
	for path := range files {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	seen := make(map[string]bool, len(files))
	order := make([]string, 0, len(files))
	for _, path := range paths {
		start := len(order)
		for !seen[path] {
			f, ok := files[path]
			if !ok {
				break
			}
			seen[path] = true
			order = append(order, path)
			path = f.parent
		}
		slices.Reverse(order[start:])
	}
	return order
}

type dashboardCounts struct {
	window                         *ActivityWindow
	stats                          DashboardStats
	today, firstDay                int
	overflow                       TokenFields
	eligibleInput, eligibleReads   float64
	sessions, activeProjects       map[string]bool
	windowSessions, windowProjects map[string]int // newest active week of each distinct contributor
	models, projects               map[string]int
	seen                           map[activityKey]bool
}

func newDashboardCounts(now time.Time, firstDay int, window *ActivityWindow) dashboardCounts {
	return dashboardCounts{window: window,
		today: activityDay(now), firstDay: firstDay,
		windowSessions: map[string]int{}, windowProjects: map[string]int{},
		sessions: map[string]bool{}, activeProjects: map[string]bool{},
		projects: map[string]int{}, models: map[string]int{}, seen: map[activityKey]bool{},
	}
}

func markActive(f activityFile, path string, sessions, projects map[string]bool) {
	id := f.id
	if id == "" {
		id = path
	}
	sessions[id] = true
	if f.cwd != "" {
		projects[f.cwd] = true
	}
}

func (d *dashboardCounts) turns(f activityFile, path string, day, n int) {
	if n <= 0 || day < d.firstDay || day > d.today {
		return
	}
	d.window.Counts[day-d.firstDay] += n
	week := (day - d.firstDay) / 7
	id := f.id
	if id == "" {
		id = path
	}
	d.windowSessions[id] = max(d.windowSessions[id], week)
	if f.cwd != "" {
		d.windowProjects[f.cwd] = max(d.windowProjects[f.cwd], week)
	}
	if day == d.today {
		d.stats.TodayTurns += n
		markActive(f, path, d.sessions, d.activeProjects)
	}
	if day >= d.today-6 && f.cwd != "" {
		d.projects[f.cwd] += n
	}
}

func (d *dashboardCounts) message(f activityFile, path string, m dashboardMessage) {
	if d.seen[m.key] {
		return
	}
	d.seen[m.key] = true
	d.addMessage(f, path, m)
}

// The persistent ledger already deduplicated its observations by fingerprint.
func (d *dashboardCounts) addMessage(f activityFile, path string, m dashboardMessage) {
	responses := 1
	if m.delegatedTurns != nil {
		responses = *m.delegatedTurns
		d.turns(f, path, m.day, responses)
	}
	if m.day == d.today {
		markActive(f, path, d.sessions, d.activeProjects)
		d.stats.TodayTools += m.calls
	}
	// Recheck the shared seven-day window on replay and across local midnight.
	if !m.assistant || m.day <= d.today-TokenUsageDays {
		return
	}
	if m.model != "" && responses > 0 {
		d.models[m.model] += responses
	}
	u := m.usage
	if u == nil || u.Known == 0 {
		return
	} // An unmetered response is not a zero measurement.
	d.stats.UsageRecorded = true
	for i, total := range [...]*int64{&d.stats.Input, &d.stats.Output, &d.stats.CacheRead, &d.stats.CacheWrite} {
		bit := TokenFields(1 << i)
		if u.Known&bit == 0 || d.overflow&bit != 0 {
			continue
		}
		if u.Values[i] > math.MaxInt64-*total {
			d.overflow |= bit
			d.stats.TokenKnown &^= bit
			*total = 0
			continue
		}
		d.stats.TokenKnown |= bit
		*total += u.Values[i]
	}
	// Do not combine a cache-read numerator from one sample with a
	// differently-covered input denominator from other samples.
	const inputs = TokenInput | TokenCacheRead | TokenCacheWrite
	if u.Known&inputs == inputs {
		d.eligibleReads += float64(u.Values[2])
		d.eligibleInput += float64(u.Values[0]) + float64(u.Values[2]) + float64(u.Values[3])
	}
}

func sortedActivityCounts(values map[string]int) []ActivityCount {
	out := make([]ActivityCount, 0, len(values))
	for name, count := range values {
		out = append(out, ActivityCount{name, count})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count == out[j].Count {
			return out[i].Name < out[j].Name
		}
		return out[i].Count > out[j].Count
	})
	return out
}

func (d *dashboardCounts) finish() *DashboardStats {
	if d.eligibleInput > 0 {
		rate := d.eligibleReads / d.eligibleInput
		d.stats.CacheHit = &rate
	}
	d.stats.ByWeeks = make([]ActivityTotals, ActivityWeeks)
	for _, week := range d.windowSessions {
		d.stats.ByWeeks[ActivityWeeks-1-week].Sessions++
	}
	for _, week := range d.windowProjects {
		d.stats.ByWeeks[ActivityWeeks-1-week].Projects++
	}
	for i := 1; i < ActivityWeeks; i++ {
		d.stats.ByWeeks[i].Sessions += d.stats.ByWeeks[i-1].Sessions
		d.stats.ByWeeks[i].Projects += d.stats.ByWeeks[i-1].Projects
	}
	d.stats.ActivityTotals = &d.stats.ByWeeks[DashboardWeeks-1]
	d.stats.TodaySessions = len(d.sessions)
	d.stats.TodayProjects = len(d.activeProjects)
	d.stats.Models = sortedActivityCounts(d.models)
	d.stats.Projects = sortedActivityCounts(d.projects)
	return &d.stats
}
