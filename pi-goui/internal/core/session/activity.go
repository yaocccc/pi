package session

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"time"
)

const ActivityWeeks = 26
const ActivityDays = 7 * ActivityWeeks

// ActivityWindow counts distinct user prompts and reported delegated turns by local calendar day,
// oldest first, ending with today.
type ActivityWindow struct {
	Start      time.Time // Monday of the oldest week
	TodayIndex int       // later cells in the current week remain blank
	Counts     [ActivityDays]int
	Stats      *DashboardStats // nil if no current statistics are available
	AsOf       time.Time       // local time used for the scan; zero for legacy snapshots
}

// ActivityCache is an immutable, in-memory snapshot; its zero value is ready
// to use. It retains no transcript content or prompts outside the window.
type ActivityCache struct {
	ToolActivity ToolActivityReader
	files        map[string]activityFile
	zone         *time.Location
	start, today int
}

// ToolActivityReader projects final, non-overlapping work recorded by an optional tool.
type ToolActivityReader func(tool, callID string, details json.RawMessage) []ToolActivity

type ToolActivity struct {
	ID, Model string
	At        time.Time
	Turns     int
	Usage     json.RawMessage // same normalized token fields as a Pi assistant message
}

type activityKey struct {
	stamp  time.Time // normalized to UTC for comparisons across timestamp formats
	digest [sha256.Size]byte
	legacy bool
}

type activityPrompt struct {
	key     activityKey
	content [sha256.Size]byte // fallback fingerprint for copies migrated from v1
	day     int
}

type activityFile struct {
	info            os.FileInfo
	parent, id, cwd string
	messages        []dashboardMessage // assistant metadata and today's other message activity
	prompts         []activityPrompt
	futureDay       int // earliest omitted future day, or math.MaxInt
}

func activityDay(t time.Time) int {
	y, m, d := t.Date()
	return int(time.Date(y, m, d, 0, 0, 0, 0, time.UTC).Unix() / 86400)
}

func NewActivityWindow(now time.Time) ActivityWindow {
	zone, today := now.Location(), activityDay(now)
	todayIndex := (ActivityWeeks-1)*7 + (int(now.Weekday())+6)%7
	start := today - todayIndex
	date := time.Unix(int64(start)*86400, 0).UTC()
	y, m, d := date.Date()
	window := ActivityWindow{TodayIndex: todayIndex, Start: time.Date(y, m, d, 0, 0, 0, 0, zone)}
	if activityDay(window.Start) < start {
		// A transition at midnight can normalize 00:00 into the previous day.
		// Use the transition instant instead (when this date first exists).
		_, window.Start = window.Start.ZoneBounds()
	}
	return window
}

// Refresh scans the agent's normal sessions tree without a CWD filter. An
// unsuccessful or cancelled scan returns the original cache, not partial data.
func (c ActivityCache) Refresh(ctx context.Context, root string, now time.Time) (ActivityWindow, ActivityCache, error) {
	window := NewActivityWindow(now)
	next, err := c.scan(ctx, root, now, window, nil)
	if err == nil {
		err = next.countActivity(ctx, &window, now)
	}
	if err != nil {
		return ActivityWindow{}, c, err
	}
	window.AsOf = now
	return window, next, nil
}

func (c ActivityCache) scan(ctx context.Context, root string, now time.Time, window ActivityWindow, receipts *activityReceipts) (ActivityCache, error) {
	if err := ctx.Err(); err != nil {
		return c, err
	}
	zone, today, start := now.Location(), activityDay(now), activityDay(window.Start)
	dir, err := filepath.Abs(filepath.Join(root, "sessions"))
	if err != nil {
		return c, err
	}
	next := ActivityCache{ToolActivity: c.ToolActivity, zone: zone, start: start, today: today, files: make(map[string]activityFile)}
	err = walkSessionFiles(dir, func(path string, f *os.File, opened os.FileInfo) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if receipts != nil {
			key := activityFingerprint(path)
			sig, err := sourceSignature(f, opened)
			if err != nil {
				return err
			}
			if prior, ok := receipts.previous[key]; ok && prior.Sig == sig && prior.Zone == zone.String() && today >= prior.Day && today < prior.Future {
				receipts.current[key] = prior
				return nil // This version's events are already durable.
			}
			defer func() {
				if data, ok := next.files[path]; ok {
					receipts.current[key] = sourceReceipt{Sig: sig, Zone: zone.String(), Day: today, Future: data.futureDay}
				}
			}()
		}
		old := c.files[path]
		if receipts == nil && old.info != nil && c.zone == zone && start >= c.start && today >= c.today && today < old.futureDay &&
			sameSessionFileVersion(old.info, opened) && checkSessionFileVersion(path, opened) == nil {
			if start > c.start {
				var kept []activityPrompt
				for _, p := range old.prompts {
					if p.day >= start {
						kept = append(kept, p)
					}
				}
				old.prompts = kept
			}
			if today > c.today {
				var kept []dashboardMessage
				for _, msg := range old.messages {
					if msg.keep(start, today) {
						kept = append(kept, msg)
					}
				}
				old.messages = kept
			}
			next.files[path] = old
			return nil
		}
		// Read only the version opened above, even if Pi appends during the scan.
		data, err := readActivityFile(ctx, io.LimitReader(f, opened.Size()), zone, start, today, c.ToolActivity)
		if err != nil {
			return err
		}
		if err := checkSessionFileIdentity(path, opened); err != nil {
			return err
		}
		data.info = opened
		if data.parent != "" {
			if !filepath.IsAbs(data.parent) {
				data.parent = filepath.Join(filepath.Dir(path), data.parent)
			}
			data.parent = filepath.Clean(data.parent)
		}
		next.files[path] = data
		return nil
	})
	if err != nil {
		return c, err
	}
	return next, nil
}

func (c ActivityCache) countActivity(ctx context.Context, window *ActivityWindow, now time.Time) error {
	// Native v2+ forks/copies retain entry IDs. A v1 source has no IDs;
	// match its migrated fork by timestamp and content only for a locally
	// scanned parent. Never open or trust extra paths from session headers.
	legacy := make(map[string]map[activityKey]struct{})
	for path, f := range c.files {
		if err := ctx.Err(); err != nil {
			return err
		}
		for _, p := range f.prompts {
			if !p.key.legacy {
				continue
			}
			if legacy[path] == nil {
				legacy[path] = make(map[activityKey]struct{})
			}
			legacy[path][p.key] = struct{}{}
		}
	}
	aliases := make(map[activityKey]activityKey)
	for _, f := range c.files {
		if err := ctx.Err(); err != nil {
			return err
		}
		if parent := legacy[f.parent]; parent != nil {
			for _, p := range f.prompts {
				key := activityKey{stamp: p.key.stamp, digest: p.content, legacy: true}
				if _, inherited := parent[key]; inherited && !p.key.legacy {
					aliases[p.key] = key
				}
			}
		}
	}
	seen := make(map[activityKey]struct{})
	stats := newDashboardCounts(now, c.start, window)
	for _, path := range dashboardFileOrder(c.files) {
		f := c.files[path]
		if err := ctx.Err(); err != nil {
			return err
		}
		for _, p := range f.prompts {
			key := p.key
			if alias, ok := aliases[key]; ok {
				key = alias
			}
			if _, exists := seen[key]; !exists {
				seen[key] = struct{}{}
				stats.turns(f, path, p.day, 1)
			}
		}
		for _, msg := range f.messages {
			stats.message(f, path, msg)
		}
	}
	window.Stats = stats.finish()
	return ctx.Err()
}

type activityRecord struct {
	Type, ID  string
	Timestamp activityJSON
	Message   struct {
		Role, Model, ToolName, ToolCallID string
		Details                           activityJSON
		Timestamp                         activityJSON
		Content, Usage                    activityJSON
	}
}

func activityTimestamp(raw []byte) time.Time {
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return time.Time{}
	}
	if raw[0] == '"' {
		var stamp time.Time
		if json.Unmarshal(raw, &stamp) == nil {
			return stamp
		}
	} else {
		var millis int64
		if json.Unmarshal(raw, &millis) == nil {
			return time.UnixMilli(millis)
		}
	}
	return time.Time{}
}

// Check cancellation between chunks of a record as well as between records.
type activityReader struct {
	ctx context.Context
	r   io.Reader
}

func (r activityReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func readActivityFile(ctx context.Context, r io.Reader, zone *time.Location, start, today int, toolActivity ToolActivityReader) (activityFile, error) {
	data := activityFile{futureDay: math.MaxInt}
	reader := bufio.NewReaderSize(activityReader{ctx: ctx, r: r}, 32*1024)
	raw, err := readScanRecord(reader, nil)
	if err != nil && !errors.Is(err, io.EOF) {
		return data, err
	}
	var header struct{ Type, ParentSession, ID, CWD string }
	if json.Unmarshal(raw, &header) != nil || header.Type != "session" {
		return data, nil
	}
	data.parent, data.id, data.cwd = header.ParentSession, header.ID, header.CWD
	var compact bytes.Buffer
	for !errors.Is(err, io.EOF) {
		if err := ctx.Err(); err != nil {
			return data, err
		}
		raw, err = readScanRecord(reader, raw[:0])
		if err != nil && !errors.Is(err, io.EOF) {
			return data, err
		}
		var e activityRecord
		if json.Unmarshal(raw, &e) != nil || e.Type != "message" {
			continue
		}
		stamp := activityTimestamp(e.Timestamp)
		if stamp.IsZero() {
			// Older/native records can carry time only inside the message.
			stamp = activityTimestamp(e.Message.Timestamp)
		}
		if stamp.IsZero() {
			continue
		}
		day := activityDay(stamp.In(zone))
		if day < start || day > today {
			if day > today {
				data.futureDay = min(data.futureDay, day)
			}
			continue
		}
		if e.Message.Role == "toolResult" && toolActivity != nil && len(e.Message.Details) > 0 {
			for _, task := range toolActivity(e.Message.ToolName, e.Message.ToolCallID, json.RawMessage(e.Message.Details)) {
				at := task.At
				if at.IsZero() {
					at = stamp
				}
				taskDay := activityDay(at.In(zone))
				if taskDay > today {
					data.futureDay = min(data.futureDay, taskDay)
				}
				if task.ID == "" || taskDay < start || taskDay > today || task.Turns < 0 {
					continue
				}
				n := task.Turns
				m := dashboardMessage{day: taskDay, assistant: true, model: task.Model, delegatedTurns: &n,
					key: activityKey{stamp: at.UTC(), digest: sha256.Sum256([]byte("tool-activity\x00" + e.Message.ToolName + "\x00" + task.ID))}}
				if taskDay > today-TokenUsageDays {
					m.usage = parseDashboardUsage(task.Usage)
				}
				data.messages = append(data.messages, m)
			}
		}
		if e.Message.Role != "user" {
			data.addDashboardMessage(e, raw, stamp, day, start, today)
			continue
		}
		p := activityPrompt{key: activityKey{stamp: stamp.UTC(), legacy: e.ID == ""}, day: day}
		if p.key.legacy || data.parent != "" {
			// Only legacy records and potential descendants need a content
			// fingerprint. Discard the body before storing the cache entry.
			compact.Reset()
			if len(e.Message.Content) != 0 {
				_ = json.Compact(&compact, e.Message.Content)
			}
			p.content = sha256.Sum256(compact.Bytes())
		}
		if p.key.legacy {
			p.key.digest = p.content
		} else {
			p.key.digest = sha256.Sum256([]byte(e.ID))
		}
		data.prompts = append(data.prompts, p)
	}
	return data, nil
}
