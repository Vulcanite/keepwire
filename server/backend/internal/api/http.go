package api

import (
	"encoding/json/v2"
	"errors"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"strings"

	"github.com/Vulcanite/keepwire/server/backend/internal/backup"
	"github.com/Vulcanite/keepwire/server/backend/internal/store"
)

type apiError struct {
	status        int
	code, message string
}

func (e *apiError) Error() string { return e.message }

func badRequest(message string) error {
	return &apiError{http.StatusBadRequest, "bad_request", message}
}

var (
	errTooLarge     = &apiError{http.StatusRequestEntityTooLarge, "too_large", "The request is too large"}
	errContentType  = &apiError{http.StatusUnsupportedMediaType, "bad_content_type", "Content-Type must be application/json"}
	errUnauthorized = &apiError{http.StatusUnauthorized, "unauthorized", "Log in again"}
	errRateLimited  = &apiError{http.StatusTooManyRequests, "rate_limited", "Too many failed attempts. Wait and try again"}
	errNotFound     = &apiError{http.StatusNotFound, "not_found", "Not found"}
	errBadHost      = &apiError{http.StatusMisdirectedRequest, "bad_host", "This host name is not in KEEPWIRE_HOSTS"}
	errBadOrigin    = &apiError{http.StatusForbidden, "bad_origin", "Requests from this origin are not allowed"}
	errInternal     = &apiError{http.StatusInternalServerError, "internal", "Something went wrong. The server log has the details"}
	errBackupFailed = &apiError{http.StatusBadGateway, "backup_failed", "The backup failed. The system status has the reason"}
)

var knownErrors = map[error]*apiError{
	store.ErrNotInitialized: {http.StatusConflict, "not_initialized", "The vault is not set up yet"},
	store.ErrInitialized:    {http.StatusConflict, "already_initialized", "The vault is already set up"},
	store.ErrBadSetupToken:  {http.StatusForbidden, "bad_setup_token", "Wrong setup token"},
	store.ErrBadCredentials: {http.StatusUnauthorized, "bad_credentials", "Wrong master password or Secret Key"},
	store.ErrNoSession:      errUnauthorized,
	store.ErrNotFound:       errNotFound,
	store.ErrVaultChanged:   {http.StatusConflict, "vault_changed", "Another device changed the vault. Try again"},
	store.ErrFull:           {http.StatusRequestEntityTooLarge, "too_large", "The vault is full. It holds at most 10,000 items"},
	backup.ErrNotConfigured: {http.StatusConflict, "backup_not_configured", "Backups are not set up on the server"},
	backup.ErrRunning:       {http.StatusConflict, "backup_running", "A backup is already running"},
}

// handler turns an error into the JSON error response.
func (s *Server) handler(h func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := h(w, r); err != nil {
			s.writeError(w, r, err)
		}
	}
}

func (s *Server) writeError(w http.ResponseWriter, r *http.Request, err error) {
	type body struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if conflict, ok := errors.AsType[*store.ConflictError](err); ok {
		writeJSON(w, http.StatusConflict, struct {
			Error   body              `json:"error"`
			Current *store.ItemRecord `json:"current"`
		}{body{"conflict", "The item was changed somewhere else"}, conflict.Current})
		return
	}
	e, ok := errors.AsType[*apiError](err)
	if !ok {
		e = errInternal
		for known, mapped := range knownErrors {
			if errors.Is(err, known) {
				e = mapped
			}
		}
	}
	if e == errInternal {
		s.log.Error("request failed", "route", r.Pattern, "err", err)
	}
	writeJSON(w, e.status, struct {
		Error body `json:"error"`
	}{body{e.code, e.message}})
}

func writeJSON(w http.ResponseWriter, status int, v any) error {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.MarshalWrite(w, v) // fails only if the client has gone
	return nil
}

// readJSON decodes a body strictly: one JSON value, no unknown fields, at most limit bytes. It decodes
// while it reads. Holding a large body in memory as well would be too much for a small server.
func readJSON(w http.ResponseWriter, r *http.Request, limit int64, v any) error {
	if t, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || t != "application/json" {
		return errContentType
	}
	err := json.UnmarshalRead(http.MaxBytesReader(w, r.Body, limit), v, json.RejectUnknownMembers(true))
	if err == nil {
		return nil
	}
	if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
		return errTooLarge
	}
	return badRequest("The body is not the expected JSON")
}

func clientAddr(r *http.Request) netip.Addr {
	ap, _ := netip.ParseAddrPort(r.RemoteAddr)
	return ap.Addr().Unmap()
}

const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
	"font-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

const permissionsPolicy = "accelerometer=(), autoplay=(), camera=(), clipboard-read=(), clipboard-write=(self), " +
	"display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), " +
	"screen-wake-lock=(), serial=(), usb=(), xr-spatial-tracking=()"

// guard sets the security headers on every response, and refuses unknown hosts and foreign origins.
func (s *Server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("Permissions-Policy", permissionsPolicy)
		h.Set("Cache-Control", "no-store")
		if r.TLS != nil {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		switch {
		case !s.hosts[hostName(r.Host)]:
			s.writeError(w, r, errBadHost)
		case !originAllowed(r):
			s.writeError(w, r, errBadOrigin)
		default:
			next.ServeHTTP(w, r)
		}
	})
}

// hostName drops the port and the brackets of an IPv6 address.
func hostName(host string) string {
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return strings.ToLower(strings.TrimSuffix(strings.TrimPrefix(host, "["), "]"))
}

func originAllowed(r *http.Request) bool {
	origins := r.Header.Values("Origin")
	if len(origins) == 0 {
		return true
	}
	if len(origins) > 1 {
		return false
	}
	scheme := "http://"
	if r.TLS != nil {
		scheme = "https://"
	}
	return strings.EqualFold(origins[0], scheme+r.Host) ||
		strings.HasPrefix(origins[0], "chrome-extension://") ||
		strings.HasPrefix(origins[0], "moz-extension://")
}
