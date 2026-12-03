package server

import (
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"tuxee/internal/files"
	"tuxee/internal/i18n"
)

type wallpaperItem struct {
	Name     string    `json:"name"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}

// wallpapers lists, serves and stores the signed-in account's own images in
// its Tuxee state folder; built-in wallpapers are ordinary hashed frontend assets.
func (s *Server) wallpapers(w http.ResponseWriter, r *http.Request, session *login) {
	switch {
	case r.URL.Path == "/api/wallpapers" && r.Method == http.MethodGet:
		response, err := files.Run(r.Context(), session.user, files.Request{Operation: "wallpaper-list"})
		if err != nil {
			failure(w, 400, err)
			return
		}
		items := make([]wallpaperItem, 0, len(response.Entries))
		for _, entry := range response.Entries {
			items = append(items, wallpaperItem{entry.Name, entry.Size, entry.Modified})
		}
		jsonResponse(w, 200, map[string]any{"path": response.Path, "wallpapers": items})
	case r.URL.Path == "/api/wallpapers" && r.Method == http.MethodPost:
		size, err := strconv.ParseInt(r.Header.Get("X-Tuxee-Size"), 10, 64)
		if err != nil || size < 0 || size > files.MaxWallpaperBytes {
			failure(w, 400, i18n.New("backend.files.wallpaperTooLarge", i18n.Vars{"maxMiB": files.MaxWallpaperBytes >> 20}))
			return
		}
		if !s.fileSlot(w) {
			return
		}
		defer func() { <-s.fileSlots }()
		r.Body = http.MaxBytesReader(w, r.Body, size+1)
		process, err := files.Start(r.Context(), session.user, files.Request{Operation: "wallpaper-upload", Name: r.URL.Query().Get("name"), Size: size}, r.Body)
		if err != nil {
			failure(w, 400, err)
			return
		}
		defer process.Cancel()
		if err = process.Wait(); err != nil {
			failure(w, 400, err)
			return
		}
		jsonResponse(w, 200, map[string]string{"name": filepath.Base(process.Response.Path)})
	case r.URL.Path == "/api/wallpapers/file" && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		name := r.URL.Query().Get("name")
		contentType := files.WallpaperTypes[strings.ToLower(filepath.Ext(name))]
		if err := files.WallpaperNameError(name); err != nil {
			failure(w, 400, err)
			return
		}
		if !s.fileSlot(w) {
			return
		}
		defer func() { <-s.fileSlots }()
		process, err := files.Start(r.Context(), session.user, files.Request{Operation: "wallpaper-read", Name: name}, nil)
		if err != nil {
			failure(w, 404, err)
			return
		}
		defer process.Cancel()
		entry := process.Response.Entry
		tag := fmt.Sprintf(`"%x-%x"`, entry.Size, entry.Modified.UnixNano())
		w.Header().Set("ETag", tag)
		w.Header().Set("Vary", "Cookie")
		// Thumbnails add the file's size and modification time, so a replaced image gets a new URL;
		// the applied wallpaper revalidates its ETag instead.
		if r.URL.Query().Get("v") != "" {
			w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "private, no-cache")
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		// Images draw as CSS backgrounds, where SVG never runs scripts; opened
		// directly, the sandbox still keeps an uploaded SVG inert. A 304 carries the
		// same policy, because browsers store its headers over the cached response's.
		w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox")
		if r.Header.Get("If-None-Match") == tag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Content-Length", strconv.FormatInt(entry.Size, 10))
		w.Header().Set("Content-Disposition", "inline")
		if r.Method == http.MethodHead {
			return // The deferred cancellation stops the worker without consuming its body.
		}
		if _, err := io.Copy(w, process.Reader); err == nil {
			_ = process.Wait()
		}
	default:
		failure(w, 404, i18n.New("backend.server.endpointNotFound"))
	}
}
