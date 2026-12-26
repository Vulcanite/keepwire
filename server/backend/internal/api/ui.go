package api

import (
	"io/fs"
	"mime"
	"net/http"
	"strings"
)

func init() {
	// Not in Go's built-in table, and a small server may have no /etc/mime.types.
	mime.AddExtensionType(".webmanifest", "application/manifest+json")
}

// asset serves files whose name holds a hash of the content.
func (s *Server) asset(w http.ResponseWriter, r *http.Request) error {
	name := strings.TrimPrefix(r.URL.Path, "/")
	if !isFile(s.ui, name) {
		return errNotFound
	}
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	http.ServeFileFS(w, r, s.ui, name)
	return nil
}

// page serves the other files, and index.html for every path the web UI handles itself.
func (s *Server) page(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return errNotFound
	}
	if name := strings.TrimPrefix(r.URL.Path, "/"); name != "index.html" && isFile(s.ui, name) {
		http.ServeFileFS(w, r, s.ui, name)
		return nil
	}
	index, err := fs.ReadFile(s.ui, "index.html")
	if err != nil {
		http.Error(w, "The web UI is not built into this binary. Run `make frontend` and build again.", http.StatusServiceUnavailable)
		return nil
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Write(index)
	return nil
}

func isFile(fsys fs.FS, name string) bool {
	info, err := fs.Stat(fsys, name)
	return err == nil && info.Mode().IsRegular()
}
