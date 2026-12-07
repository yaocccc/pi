package web

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const cookieName = "pi_webui"
const sessionLifetime = 12 * time.Hour
const sessionLimit = 256

// browserSessions maps hashed cookie values to their expiry. The cookie never
// carries the login token: browsers send cookies to every port of a host, and
// a session, unlike the token, expires and is revoked by logout.
type browserSessions struct {
	mu     sync.Mutex
	expiry map[[sha256.Size]byte]time.Time
}

func (b *browserSessions) create() (string, error) {
	id, err := randomID()
	if err != nil {
		return "", err
	}
	now := time.Now()
	b.mu.Lock()
	defer b.mu.Unlock()
	var oldest [sha256.Size]byte
	for key, expires := range b.expiry {
		if !now.Before(expires) {
			delete(b.expiry, key)
		} else if at, ok := b.expiry[oldest]; !ok || expires.Before(at) {
			oldest = key
		}
	}
	if len(b.expiry) >= sessionLimit {
		delete(b.expiry, oldest)
	}
	b.expiry[sha256.Sum256([]byte(id))] = now.Add(sessionLifetime)
	return id, nil
}
func (b *browserSessions) valid(id string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	expires, ok := b.expiry[sha256.Sum256([]byte(id))]
	return ok && time.Now().Before(expires)
}
func (b *browserSessions) revoke(id string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.expiry, sha256.Sum256([]byte(id)))
}

func randomID() (string, error) {
	var value [32]byte
	_, err := rand.Read(value[:])
	return base64.RawURLEncoding.EncodeToString(value[:]), err
}
func (s *Server) authenticated(r *http.Request) bool {
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		return s.validToken(strings.TrimPrefix(h, "Bearer "))
	}
	c, err := r.Cookie(cookieName)
	return err == nil && s.sessions.valid(c.Value)
}
func (s *Server) validToken(value string) bool {
	a, b := sha256.Sum256([]byte(value)), sha256.Sum256([]byte(s.token))
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}
func (s *Server) secure(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.ctx.Err() != nil {
			writeError(w, 503, errors.New("server is shutting down"))
			return
		}
		if !s.authenticated(r) {
			writeError(w, 401, errors.New("authentication required"))
			return
		}
		next.ServeHTTP(w, r)
	})
}
func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		// xterm creates dynamic styles for terminal cell colors and geometry. Script
		// and connection sources remain same-origin; raw terminal output is not HTML.
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
		if r.TLS != nil {
			w.Header().Set("Strict-Transport-Security", "max-age=31536000")
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			u, err := url.Parse(origin)
			scheme := "http"
			if r.TLS != nil {
				scheme = "https"
			}
			if err != nil || u.Scheme != scheme || !strings.EqualFold(u.Host, r.Host) || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
				writeError(w, 403, errors.New("cross-origin requests are forbidden"))
				return
			}
		}
		if site := r.Header.Get("Sec-Fetch-Site"); site == "cross-site" || site == "same-site" {
			// A user may open a QR/login link from another site. Only allow
			// top-level page navigation; API and embedded requests stay strict.
			navigation := r.Method == http.MethodGet && r.URL.Path == "/" && r.Header.Get("Sec-Fetch-Mode") == "navigate" && r.Header.Get("Sec-Fetch-Dest") == "document"
			if !navigation {
				writeError(w, 403, errors.New("cross-origin requests are forbidden"))
				return
			}
		}
		mutating := r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS"
		if (mutating || strings.EqualFold(r.Header.Get("Upgrade"), "websocket")) && r.Header.Get("Origin") == "" && r.Header.Get("Sec-Fetch-Site") != "same-origin" && !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
			if _, err := r.Cookie(cookieName); err == nil {
				writeError(w, 403, errors.New("origin required for cookie-authenticated writes"))
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var body struct {
		Token string `json:"token"`
	}
	if err := decodeBody(w, r, &body); err != nil {
		writeError(w, 400, err)
		return
	}
	if !s.validToken(body.Token) {
		writeError(w, 401, errors.New("invalid token"))
		return
	}
	id, err := s.sessions.create()
	if err != nil {
		writeError(w, 500, err)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: id, Path: "/", HttpOnly: true, Secure: r.TLS != nil, SameSite: http.SameSiteStrictMode, MaxAge: int(sessionLifetime / time.Second)})
	writeJSON(w, 200, map[string]bool{"ok": true})
}
func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(cookieName); err == nil {
		s.sessions.revoke(c.Value)
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: "", Path: "/", HttpOnly: true, Secure: r.TLS != nil, SameSite: http.SameSiteStrictMode, MaxAge: -1})
	writeJSON(w, 200, map[string]bool{"ok": true})
}
