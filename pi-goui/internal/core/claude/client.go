package claude

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const usageURL = "https://api.anthropic.com/api/oauth/usage"
const maxBody = 1 << 20
const cacheLimit = 16 << 10

var errUnavailable = errors.New("Claude quota unavailable")

type Client struct {
	agentDir string
	http     *http.Client
	ctx      context.Context
	cancel   context.CancelFunc
	mu       sync.Mutex
	pending  sync.WaitGroup
}

func New(agentDir string) *Client {
	ctx, cancel := context.WithCancel(context.Background())
	return &Client{agentDir: agentDir, ctx: ctx, cancel: cancel, http: &http.Client{Transport: &http.Transport{Proxy: nil, ForceAttemptHTTP2: true, IdleConnTimeout: 90 * time.Second}, Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}
func (c *Client) Close() {
	c.mu.Lock()
	c.cancel()
	c.mu.Unlock()
	c.pending.Wait()
	c.http.CloseIdleConnections()
}

func readJSON(path string, limit int64, private bool, dst any) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > limit || (private && !privateMode(info.Mode())) {
		return errUnavailable
	}
	f, err := os.Open(path)
	if err != nil {
		return errUnavailable
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return errUnavailable
	}
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) > limit || json.Unmarshal(data, dst) != nil {
		return errUnavailable
	}
	return nil
}

type login struct {
	Type, Access string
	Expires      json.RawMessage
}

func (c *Client) credentials() (login, bool, error) {
	if c.agentDir == "" {
		return login{}, false, errUnavailable
	}
	var settings struct{ UsageDisplay *struct{ Show *bool } }
	if err := readJSON(filepath.Join(c.agentDir, "settings.json"), maxBody, false, &settings); err != nil && !errors.Is(err, os.ErrNotExist) {
		return login{}, false, errUnavailable
	}
	if d := settings.UsageDisplay; d != nil && d.Show != nil && !*d.Show {
		return login{}, false, nil
	}
	var a struct{ Anthropic login }
	if err := readJSON(filepath.Join(c.agentDir, "auth.json"), maxBody, false, &a); err != nil {
		return login{}, false, nil
	}
	r := a.Anthropic
	if r.Type != "oauth" || strings.TrimSpace(r.Access) == "" {
		return login{}, false, nil
	}
	if strings.ContainsAny(r.Access, "\r\n") {
		return r, true, errUnavailable
	}
	if len(r.Expires) > 0 && string(r.Expires) != "null" {
		var expiry int64
		if json.Unmarshal(r.Expires, &expiry) != nil || expiry <= time.Now().UnixMilli() {
			return r, true, errUnavailable
		}
	}
	return r, true, nil
}
func (c *Client) cachePath(r login) string {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return ""
	}
	agent, err := filepath.Abs(c.agentDir)
	if err != nil {
		return ""
	}
	key := sha256.Sum256([]byte(agent + "\x00" + r.Access))
	return filepath.Join(home, ".pi", "cache", "pi-goui", "claude-quota-v1", fmt.Sprintf("%x.json", key))
}
func privateMode(m os.FileMode) bool { return runtime.GOOS == "windows" || m.Perm()&0077 == 0 }
func privateDir(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir() && privateMode(info.Mode())
}
func fresh(s Snapshot, now time.Time) bool {
	if !s.LoggedIn || s.FetchedAt.After(now) || now.Sub(s.FetchedAt) >= 24*time.Hour || len(s.Models) > 4 {
		return false
	}
	for _, w := range append([]Window{s.Weekly}, s.Models...) {
		if w.RemainingPercent != nil && (*w.RemainingPercent < 0 || *w.RemainingPercent > 100 || !w.ResetAt.After(now)) {
			return false
		}
		if !w.ResetAt.IsZero() && !w.ResetAt.After(now) {
			return false
		}
	}
	return true
}
func (c *Client) LoadCached() Snapshot {
	r, in, err := c.credentials()
	empty := Snapshot{LoggedIn: in}
	if !in || err != nil {
		return empty
	}
	path := c.cachePath(r)
	var s Snapshot
	if path != "" && privateDir(filepath.Dir(path)) && readJSON(path, cacheLimit, true, &s) == nil && fresh(s, time.Now()) {
		return s
	}
	return empty
}
func save(path string, s Snapshot) {
	if path == "" {
		return
	}
	dir := filepath.Dir(path)
	if os.MkdirAll(dir, 0700) != nil || !privateDir(dir) {
		return
	}
	f, err := os.CreateTemp(dir, ".quota-*.tmp")
	if err != nil {
		return
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(s)
	if closeErr := f.Close(); err == nil && closeErr == nil {
		_ = os.Rename(f.Name(), path)
	}
}

// Fetch uses only the fixed endpoint, and never exposes raw HTTP/JSON errors
// (which may contain credentials). The UI serializes refreshes per provider.
func (c *Client) Fetch() (Snapshot, error) {
	c.mu.Lock()
	if c.ctx.Err() != nil {
		c.mu.Unlock()
		return Snapshot{}, errUnavailable
	}
	c.pending.Add(1)
	c.mu.Unlock()
	defer c.pending.Done()
	r, in, err := c.credentials()
	empty := Snapshot{LoggedIn: in}
	if !in || err != nil {
		return empty, err
	}
	req, err := http.NewRequestWithContext(c.ctx, http.MethodGet, usageURL, nil)
	if err != nil {
		return empty, errUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+r.Access)
	req.Header.Set("anthropic-beta", "oauth-2025-04-20")
	req.Header.Set("Accept", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return empty, errUnavailable
	}
	defer res.Body.Close()
	path := c.cachePath(r)
	if res.StatusCode != http.StatusOK {
		if (res.StatusCode == 401 || res.StatusCode == 403) && path != "" && privateDir(filepath.Dir(path)) {
			_ = os.Remove(path)
		}
		return empty, errUnavailable
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	if err != nil || len(body) > maxBody {
		return empty, errUnavailable
	}
	s, err := decode(body, time.Now())
	if err != nil {
		return empty, err
	}
	if c.ctx.Err() != nil {
		return empty, errUnavailable
	}
	save(path, s)
	return s, nil
}
