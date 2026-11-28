package session

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// Each UTC day owns its observed event identities and original attribution.
// UTC shards keep identities stable when the local calendar or timezone changes.
// Values are immutable after insertion. No paths to transcripts, raw entry IDs,
// prompt bodies, tool names or arguments are persisted.
type observedEvent struct {
	Stamp          time.Time       `json:"t"`
	Session        string          `json:"s"`
	Project        string          `json:"p,omitempty"`
	Prompt         bool            `json:"q,omitempty"`
	Assistant      bool            `json:"a,omitempty"`
	Model          string          `json:"m,omitempty"`
	Calls          int             `json:"c,omitempty"`
	DelegatedTurns *int            `json:"dt,omitempty"`
	Usage          *dashboardUsage `json:"u,omitempty"`
}
type activityShard struct {
	Events   map[string]observedEvent `json:"events"`
	Aliases  map[string]string        `json:"aliases,omitempty"`
	Awaiting map[string]string        `json:"awaiting,omitempty"` // potential v1 parents discovered after their forks
	// Minimum prompt count from a legacy heatmap, on its original local date.
	Legacy int `json:"legacy,omitempty"`
}

const activityShardLimit = 16 << 20

func activityFingerprint(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}
func activityIdentity(k activityKey, kind string) string {
	if k.legacy {
		kind += "-legacy"
	}
	return activityFingerprint(kind + "/" + k.stamp.Format(time.RFC3339Nano) + "/" + string(k.digest[:]))
}
func loadShard(path string) (activityShard, bool, error) {
	empty := activityShard{Events: map[string]observedEvent{}}
	st, e := os.Lstat(path)
	if errors.Is(e, os.ErrNotExist) {
		return empty, false, nil
	}
	if e != nil {
		return empty, false, e
	}
	if !st.Mode().IsRegular() || st.Size() > activityShardLimit {
		return empty, false, fmt.Errorf("invalid activity shard")
	}
	f, e := os.Open(path)
	if e != nil {
		return empty, false, e
	}
	defer f.Close()
	raw, e := io.ReadAll(io.LimitReader(f, activityShardLimit+1))
	if e != nil {
		return empty, false, e
	}
	var s activityShard
	if len(raw) > activityShardLimit || json.Unmarshal(raw, &s) != nil || s.Events == nil || s.Legacy < 0 {
		return empty, false, fmt.Errorf("invalid activity shard")
	}
	return s, true, nil
}
func saveLedgerJSON(path string, value any) error {
	b, e := json.Marshal(value)
	if e != nil {
		return e
	}
	if len(b) > activityShardLimit {
		return fmt.Errorf("activity day exceeds size limit")
	}
	f, e := os.CreateTemp(filepath.Dir(path), ".day-*")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	_, e = f.Write(b)
	if e == nil {
		e = f.Sync()
	}
	cerr := f.Close()
	if e != nil {
		return e
	}
	if cerr != nil {
		return cerr
	}
	return os.Rename(f.Name(), path)
}

type observation struct {
	key, alias, parentAlias string
	e                       observedEvent
}

func (o *observation) captureAliases(key activityKey, content [sha256.Size]byte, path, parent, kind string) {
	if !key.legacy && parent == "" {
		return
	}
	digest := activityIdentity(activityKey{stamp: key.stamp, digest: content}, kind+"-content")
	if key.legacy {
		o.alias = activityFingerprint(path + digest)
	}
	if parent != "" {
		o.parentAlias = activityFingerprint(parent + digest)
	}
}

func (c ActivityCache) observations(ctx context.Context) (map[int][]observation, error) {
	days := map[int][]observation{}
	for _, path := range dashboardFileOrder(c.files) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		f := c.files[path]
		sid := f.id
		if sid == "" {
			sid = path
		}
		sid = activityFingerprint(sid)
		for _, p := range f.prompts {
			key := activityIdentity(p.key, "prompt")
			o := observation{key: key, e: observedEvent{Stamp: p.key.stamp, Session: sid, Project: f.cwd, Prompt: true}}
			// Migrated v1 forks may assign new IDs. Remember aliases rooted in the
			// parent path fingerprint even after that parent is no longer on disk.
			o.captureAliases(p.key, p.content, path, f.parent, "prompt")
			day := activityDay(p.key.stamp)
			days[day] = append(days[day], o)
		}
		for _, m := range f.messages {
			day := activityDay(m.key.stamp)
			o := observation{key: activityIdentity(m.key, "message"), e: observedEvent{Stamp: m.key.stamp, Session: sid, Project: f.cwd, Assistant: m.assistant, Model: m.model, Calls: m.calls, Usage: m.usage, DelegatedTurns: m.delegatedTurns}}
			if m.delegatedTurns == nil {
				o.captureAliases(m.key, m.content, path, f.parent, "message")
			}
			days[day] = append(days[day], o)
		}
	}
	return days, nil
}
func (s *activityShard) merge(o observation) bool {
	key := o.key
	dirty := false
	bind := func(alias, target string) {
		if alias == "" || alias == target || s.Aliases[alias] != "" {
			return
		}
		if s.Aliases == nil {
			s.Aliases = map[string]string{}
		}
		s.Aliases[alias] = target
		dirty = true
	}
	if inherited := s.Aliases[o.parentAlias]; inherited != "" {
		bind(key, inherited)
	} else if o.parentAlias != "" && s.Awaiting[o.parentAlias] == "" {
		// Don't merge independent native IDs just because their text and time
		// coincide. Only a subsequently observed ID-less parent can resolve it.
		if s.Awaiting == nil {
			s.Awaiting = map[string]string{}
		}
		s.Awaiting[o.parentAlias] = key
		dirty = true
	}
	if prior := s.Awaiting[o.alias]; prior != "" {
		bind(key, prior)
		delete(s.Awaiting, o.alias)
		dirty = true
	}
	if known := s.Aliases[key]; known != "" {
		key = known
	}
	bind(o.alias, key)
	stored, exists := s.Events[key]
	if !exists {
		s.Events[key] = o.e
		return true
	}
	// Some previous readers retained an event but not its usage. Fill only
	// never-observed fields: same event, same attribution, no second charge.
	if incoming := o.e.Usage; stored.Assistant && incoming != nil {
		var u dashboardUsage
		if stored.Usage != nil {
			u = *stored.Usage
		}
		missing := incoming.Known &^ u.Known
		if missing != 0 {
			for i := range u.Values {
				if missing&(1<<i) != 0 {
					u.Values[i] = incoming.Values[i]
				}
			}
			u.Known |= missing
			stored.Usage = &u
			s.Events[key] = stored
			dirty = true
		}
	}
	return dirty
}

// RefreshDashboard scans outside the writer lock. Under that lock every process
// merges into the latest shards and derives the snapshot from their union. The
// publish callback runs under the same lock to order first-paint cache writes.
func (c ActivityCache) RefreshDashboard(ctx context.Context, root, dir string, now time.Time, legacy *ActivityWindow, publish func(ActivityWindow) error) (ActivityWindow, ActivityCache, error) {
	fail := func(e error) (ActivityWindow, ActivityCache, error) { return ActivityWindow{}, c, e }
	w := NewActivityWindow(now)
	// Receipts from earlier readers can cover shards without token presence
	// bits. Replay available sources once; never discard an existing shard.
	manifest := filepath.Join(dir, "sources-v2.json")
	if c.ToolActivity != nil {
		// Native-only receipts don't prove that historical tool usage was read.
		manifest = filepath.Join(dir, "sources-v3.json")
	}
	receipts := loadReceipts(manifest)
	next, e := c.scan(ctx, root, now, w, receipts)
	if e != nil {
		return fail(e)
	}
	obs, e := next.observations(ctx)
	if e != nil {
		return fail(e)
	}
	if e = os.MkdirAll(dir, 0700); e != nil {
		return fail(e)
	}
	if st, e := os.Lstat(dir); e != nil || !st.IsDir() {
		return fail(fmt.Errorf("invalid activity ledger directory"))
	}
	unlock, e := activityLock(ctx, filepath.Join(dir, "ledger.lock"))
	if e != nil {
		return fail(e)
	}
	defer unlock()
	entries, e := os.ReadDir(dir)
	if e != nil {
		return fail(e)
	}
	stats := newDashboardCounts(now, next.start, &w)
	// Include one extra UTC day at each boundary for timezone offsets. Legacy
	// floors use local calendar ordinal filenames in the same retained interval.
	days := map[int]bool{}
	for day := range obs {
		days[day] = true
	}
	var expired []string
	for _, entry := range entries {
		var day int
		if _, err := fmt.Sscanf(entry.Name(), "%d.json", &day); err != nil || entry.Name() != strconv.Itoa(day)+".json" {
			continue
		}
		if day < next.start-1 {
			expired = append(expired, filepath.Join(dir, entry.Name()))
			continue
		}
		if day <= next.today+1 {
			days[day] = true
		}
	}
	floors := map[int]int{}
	if legacy != nil {
		for i, n := range legacy.Counts {
			day := activityDay(legacy.Start) + i
			if day >= next.start && day <= next.today && n > 0 {
				days[day] = true
				floors[day] = n
			}
		}
	}
	// Legacy snapshots held counts but not identities. Seed the unattributed
	// excess only on first migration, not on every restart or late replay.
	marker := filepath.Join(dir, "seeded")
	_, err := os.Lstat(marker)
	seed := errors.Is(err, os.ErrNotExist)
	if err != nil && !seed {
		return fail(err)
	}
	var minimum [ActivityDays]int
	for day := range days {
		if e = ctx.Err(); e != nil {
			return fail(e)
		}
		path := filepath.Join(dir, strconv.Itoa(day)+".json")
		s, _, e := loadShard(path)
		if e != nil {
			return fail(e)
		}
		dirty := false
		for _, o := range obs[day] {
			if s.merge(o) {
				dirty = true
			}
		}
		for key, o := range s.Events {
			if len(key) != sha256.Size*2 || len(o.Session) != sha256.Size*2 || o.Stamp.IsZero() || activityDay(o.Stamp) != day || o.Calls < 0 || o.Prompt && o.Assistant || o.DelegatedTurns != nil && (!o.Assistant || *o.DelegatedTurns < 0) {
				return fail(fmt.Errorf("invalid event in activity shard %d", day))
			}
			if u := o.Usage; u != nil && (u.Known & ^AllTokenFields != 0 || u.Values[0] < 0 || u.Values[1] < 0 || u.Values[2] < 0 || u.Values[3] < 0) {
				return fail(fmt.Errorf("invalid token data in activity shard %d", day))
			}
			local := activityDay(o.Stamp.In(now.Location()))
			if local < next.start || local > next.today {
				continue
			}
			f := activityFile{id: o.Session, cwd: o.Project}
			if o.Prompt {
				stats.turns(f, "", local, 1)
				continue
			}
			m := dashboardMessage{day: local, assistant: o.Assistant, model: o.Model, calls: o.Calls, usage: o.Usage, delegatedTurns: o.DelegatedTurns}
			if m.keep(next.start, next.today) {
				stats.addMessage(f, "", m)
			}
		}
		if day >= next.start && day <= next.today {
			minimum[day-next.start] = s.Legacy
		}
		if dirty {
			if e = saveLedgerJSON(path, s); e != nil {
				return fail(e)
			}
		}
	}
	for i, n := range minimum {
		w.Counts[i] = max(w.Counts[i], n)
	}
	if seed {
		for day, n := range floors {
			delta := n - w.Counts[day-next.start]
			if delta <= 0 {
				continue
			}
			path := filepath.Join(dir, strconv.Itoa(day)+".json")
			s, _, e := loadShard(path)
			if e != nil {
				return fail(e)
			}
			s.Legacy = n
			if e = saveLedgerJSON(path, s); e != nil {
				return fail(e)
			}
			w.Counts[day-next.start] += delta
		}
		if e = os.WriteFile(marker, nil, 0600); e != nil {
			return fail(e)
		}
	}
	if e = ctx.Err(); e != nil {
		return fail(e)
	}
	// Commit receipts only after ALL affected shards. A crash before this point
	// makes the next scan replay the files; it never loses or duplicates events.
	if !maps.Equal(receipts.previous, receipts.current) {
		// Best-effort optimization (including very large roots). Never substitute
		// a receipt for a successful ledger write.
		_ = saveLedgerJSON(manifest, receipts.current)
	}
	w.Stats = stats.finish()
	w.AsOf = now
	if publish != nil {
		if e = publish(w); e != nil {
			return fail(e)
		}
	}
	for _, p := range expired {
		if e = os.Remove(p); e != nil && !errors.Is(e, os.ErrNotExist) {
			return fail(e)
		}
	}
	return w, next, nil
}
