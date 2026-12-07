package codex

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const quotaCacheTTL = 24 * time.Hour
const quotaCacheLimit = 4096

func (c *Client) quotaCachePath(record oauthRecord) string {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return ""
	}
	agent, err := filepath.Abs(c.agentDir)
	if err != nil {
		return ""
	}
	// Prefer the stable account across OAuth refreshes. When no account ID is
	// available, fail closed across token changes. Only the digest is persisted.
	scope := "account\x00" + record.AccountID
	if strings.TrimSpace(record.AccountID) == "" {
		scope = "access\x00" + record.Access
	}
	key := sha256.Sum256([]byte(agent + "\x00" + scope))
	return filepath.Join(home, ".pi", "cache", "pi-goui", "quota-v1", fmt.Sprintf("%x.json", key))
}

func cacheFresh(s Snapshot, now time.Time) bool {
	if !s.LoggedIn || s.FetchedAt.IsZero() || s.FetchedAt.After(now) || now.Sub(s.FetchedAt) >= quotaCacheTTL {
		return false
	}
	if s.RemainingPercent != nil {
		if *s.RemainingPercent < 0 || *s.RemainingPercent > 100 || !s.ResetAt.After(now) {
			return false
		}
	} else if !s.ResetAt.IsZero() {
		return false
	}
	if s.Credits != nil && (*s.Credits < 0 || s.UnlimitedCredits) {
		return false
	}
	return s.RemainingPercent != nil || s.Credits != nil || s.UnlimitedCredits
}

// StartupIdentity resolves the effective origin without starting a backend.
// For an unknown model, refuse if any possible Codex override is unofficial.
func (c *Client) StartupIdentity(provider, model string) (Identity, bool) {
	if provider != "" && provider != "openai-codex" {
		return Identity{}, false
	}
	id := Identity{Provider: "openai-codex", BaseURL: "https://chatgpt.com/backend-api"}
	obj, err := readObject(filepath.Join(c.agentDir, "models.json"))
	if err != nil {
		return Identity{}, false
	}
	type endpoint struct{ ID, BaseURL string }
	var providers map[string]struct {
		BaseURL        string
		Models         []endpoint
		ModelOverrides map[string]endpoint
	}
	if raw := obj["providers"]; len(raw) > 0 && json.Unmarshal(raw, &providers) != nil {
		return Identity{}, false
	}
	p := providers[id.Provider]
	if p.BaseURL != "" {
		id.BaseURL = p.BaseURL
	}
	if !officialOrigin(id.BaseURL) {
		return Identity{}, false
	}
	apply := func(name, base string) bool {
		if base == "" || (model != "" && name != model) {
			return true
		}
		if !officialOrigin(base) {
			return false
		}
		if model != "" {
			id.BaseURL = base
		}
		return true
	}
	for _, m := range p.Models {
		if !apply(m.ID, m.BaseURL) {
			return Identity{}, false
		}
	}
	for name, m := range p.ModelOverrides {
		if !apply(name, m.BaseURL) {
			return Identity{}, false
		}
	}
	return id, true
}

// LoadCached reads only a local snapshot for the current eligible OAuth login.
// A cache miss is silent; the returned snapshot still reports login status.
func (c *Client) LoadCached(identity Identity) (Snapshot, bool) {
	if ok, err := c.configured(identity); !ok || err != nil {
		return Snapshot{}, false
	}
	now := c.now()
	record, loggedIn, err := c.credentials(now)
	empty := Snapshot{LoggedIn: loggedIn}
	if !loggedIn || err != nil {
		return empty, false
	}
	path := c.quotaCachePath(record)
	if path == "" || !privateQuotaDir(filepath.Dir(path)) {
		return empty, false
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !privateQuotaMode(info.Mode()) || info.Size() > quotaCacheLimit {
		return empty, false
	}
	f, err := os.Open(path)
	if err != nil {
		return empty, false
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !os.SameFile(info, opened) {
		return empty, false
	}
	data, err := io.ReadAll(io.LimitReader(f, quotaCacheLimit+1))
	var s Snapshot
	if err != nil || len(data) > quotaCacheLimit || json.Unmarshal(data, &s) != nil || !cacheFresh(s, now) {
		return empty, false
	}
	return s, true
}

func privateQuotaMode(mode os.FileMode) bool {
	// Windows uses the user profile's ACL, not POSIX permission bits.
	return runtime.GOOS == "windows" || mode.Perm()&0077 == 0
}

func privateQuotaDir(dir string) bool {
	info, err := os.Lstat(dir)
	return err == nil && info.IsDir() && privateQuotaMode(info.Mode())
}

// Only the latest live request can publish or invalidate its own account's
// cache. Disk errors do not change the result of the live request.
func (c *Client) updateQuotaCache(ctx context.Context, generation uint64, path string, s Snapshot) {
	if path == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || generation != c.generation || ctx.Err() != nil {
		return
	}
	dir := filepath.Dir(path)
	if !cacheFresh(s, c.now()) {
		if privateQuotaDir(dir) {
			_ = os.Remove(path)
		}
		return
	}
	if os.MkdirAll(dir, 0700) != nil || !privateQuotaDir(dir) {
		return
	}
	f, err := os.CreateTemp(dir, ".quota-*.tmp")
	if err != nil {
		return
	}
	defer os.Remove(f.Name())
	encodeErr := json.NewEncoder(f).Encode(s)
	if closeErr := f.Close(); encodeErr == nil && closeErr == nil && ctx.Err() == nil {
		_ = os.Rename(f.Name(), path)
	}
}
