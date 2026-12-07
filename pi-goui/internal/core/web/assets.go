package web

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"net/http"
	"strings"
	"sync"
	"time"
)

//go:embed assets/index.html assets/app.js assets/style.css assets/vendor/xterm.js assets/vendor/xterm.css assets/vendor/addon-fit.js assets/vendor/xterm.LICENSE assets/vendor/addon-fit.LICENSE assets/vendor/addon-unicode-graphemes.js assets/vendor/addon-unicode-graphemes.LICENSE assets/fonts/*
var assets embed.FS

type frontendAsset struct {
	data        []byte
	contentType string
	version     string
}

var frontendAssets = sync.OnceValue(func() map[string]frontendAsset {
	files := make(map[string]frontendAsset)
	var links []string
	add := func(path, contentType string, rewrite bool) {
		data, err := assets.ReadFile("assets" + path)
		if err != nil {
			panic(err) // All paths below are part of the embedded frontend.
		}
		if rewrite {
			data = []byte(strings.NewReplacer(links...).Replace(string(data)))
		}
		sum := sha256.Sum256(data)
		version := hex.EncodeToString(sum[:16])
		files[path] = frontendAsset{data, contentType, version}
		links = append(links, `"`+path+`"`, `"`+path+`?v=`+version+`"`)
	}
	for _, path := range []string{"/fonts/jetbrains-mono-regular.woff2", "/fonts/jetbrains-mono-bold.woff2", "/fonts/jetbrains-mono-italic.woff2", "/fonts/jetbrains-mono-bold-italic.woff2", "/fonts/wqy-microhei-mono.woff2"} {
		add(path, "font/woff2", false)
	}
	for _, path := range []string{"/app.js", "/vendor/xterm.js", "/vendor/addon-fit.js", "/vendor/addon-unicode-graphemes.js"} {
		add(path, "text/javascript; charset=utf-8", false)
	}
	add("/vendor/xterm.css", "text/css; charset=utf-8", false)
	// Hash the CSS after inserting font versions. The uncacheable entry page
	// then points at the versions of the exact JS and CSS it needs.
	add("/style.css", "text/css; charset=utf-8", true)
	add("/index.html", "text/html; charset=utf-8", true)
	return files
})

func frontendHandler() http.Handler {
	files := frontendAssets()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		name := r.URL.Path
		var file frontendAsset
		switch name {
		case "/":
			file = files["/index.html"]
		case "/vendor/xterm.LICENSE", "/vendor/addon-fit.LICENSE", "/vendor/addon-unicode-graphemes.LICENSE", "/fonts/JetBrainsMono-OFL.txt", "/fonts/NerdFonts-LICENSE.txt", "/fonts/WenQuanYi-Apache-2.0.txt", "/fonts/README.md":
			data, err := assets.ReadFile("assets" + name)
			if err != nil {
				http.Error(w, "asset unavailable", http.StatusInternalServerError)
				return
			}
			file = frontendAsset{data: data, contentType: "text/plain; charset=utf-8"}
		default:
			var ok bool
			file, ok = files[name]
			if !ok || name == "/index.html" {
				http.NotFound(w, r)
				return
			}
			if r.URL.RawQuery == "v="+file.version {
				w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
			} else if r.URL.Query().Has("v") {
				http.NotFound(w, r)
				return
			}
		}
		w.Header().Set("Content-Type", file.contentType)
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(file.data))
	})
}
