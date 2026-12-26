// Package api serves the HTTP API and the web UI. The contract is docs/SPEC.md.
package api

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/Vulcanite/keepwire/server/backend/internal/backup"
	"github.com/Vulcanite/keepwire/server/backend/internal/check"
	"github.com/Vulcanite/keepwire/server/backend/internal/store"
)

const (
	smallBody = 16 << 10
	itemBody  = 512 << 10
	batchBody = 16 << 20
	rekeyBody = 32 << 20 // the whole vault at once
	maxBatch  = 500

	rekeyTimeout  = 5 * time.Minute // the client waits as long
	backupTimeout = 10 * time.Minute
)

type Backup interface {
	Run(context.Context) error
	Status() backup.Status
}

type Options struct {
	Version string
	Hosts   []string
	Store   *store.Store
	Backup  Backup
	Cert    *Cert // nil without TLS
	UI      fs.FS // the built web UI, with index.html at the top
	Log     *slog.Logger
}

type Server struct {
	version string
	// A new name for every start. A client that sees another one compares its whole copy again, because
	// someone may have put back an older database in between.
	run     string
	hosts   map[string]bool
	store   *store.Store
	backup  Backup
	cert    *Cert
	ui      fs.FS
	log     *slog.Logger
	limiter *limiter
}

func New(o Options) http.Handler {
	s := &Server{
		version: o.Version,
		run:     rand.Text(),
		hosts:   map[string]bool{},
		store:   o.Store,
		backup:  o.Backup,
		cert:    o.Cert,
		ui:      o.UI,
		log:     o.Log,
		limiter: newLimiter(o.Store.Now),
	}
	for _, h := range o.Hosts {
		s.hosts[h] = true
	}

	mux := http.NewServeMux()
	public := func(pattern string, h func(http.ResponseWriter, *http.Request) error) {
		mux.Handle(pattern, s.handler(h))
	}
	authed := func(pattern string, h func(http.ResponseWriter, *http.Request, store.Session) error) {
		mux.Handle(pattern, s.handler(s.withSession(h)))
	}
	public("GET /api/v1/status", s.status)
	public("GET /api/v1/prelogin", s.prelogin)
	public("POST /api/v1/setup", s.setup)
	public("POST /api/v1/login", s.login)
	authed("POST /api/v1/logout", s.logout)
	authed("GET /api/v1/items", s.listItems)
	authed("PUT /api/v1/items/{id}", s.putItem)
	authed("POST /api/v1/items/batch", s.putItems)
	authed("POST /api/v1/password", s.changePassword)
	authed("POST /api/v1/rekey", s.rekey)
	authed("GET /api/v1/sessions", s.listSessions)
	authed("DELETE /api/v1/sessions/{id}", s.endSession)
	authed("GET /api/v1/system", s.system)
	authed("POST /api/v1/backup/run", s.runBackup)
	public("/api/", func(http.ResponseWriter, *http.Request) error { return errNotFound })
	public("GET /assets/", s.asset)
	public("/", s.page)
	return s.guard(mux)
}

func (s *Server) withSession(h func(http.ResponseWriter, *http.Request, store.Session) error) func(http.ResponseWriter, *http.Request) error {
	return func(w http.ResponseWriter, r *http.Request) error {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			return errUnauthorized
		}
		sess, err := s.store.Authenticate(r.Context(), token)
		if err != nil {
			return err
		}
		return h(w, r, sess)
	}
}

func (s *Server) status(w http.ResponseWriter, r *http.Request) error {
	_, err := s.store.Vault(r.Context())
	if err != nil && !errors.Is(err, store.ErrNotInitialized) {
		return err
	}
	return writeJSON(w, http.StatusOK, struct {
		Version     string `json:"version"`
		Initialized bool   `json:"initialized"`
	}{s.version, err == nil})
}

func (s *Server) prelogin(w http.ResponseWriter, r *http.Request) error {
	v, err := s.store.Vault(r.Context())
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, struct {
		VaultID string    `json:"vaultId"`
		Kdf     store.Kdf `json:"kdf"`
	}{v.ID, v.Kdf})
}

type loginResponse struct {
	Token           string         `json:"token"`
	ExpiresAt       string         `json:"expiresAt"`
	VaultID         string         `json:"vaultId"`
	Kdf             store.Kdf      `json:"kdf"`
	WrappedVaultKey store.Envelope `json:"wrappedVaultKey"`
}

func newLoginResponse(l store.Login) loginResponse {
	return loginResponse{l.Token, l.ExpiresAt, l.Vault.ID, l.Vault.Kdf, l.Vault.WrappedVaultKey}
}

func (s *Server) setup(w http.ResponseWriter, r *http.Request) error {
	var req struct {
		SetupToken      string         `json:"setupToken"`
		VaultID         string         `json:"vaultId"`
		Kdf             store.Kdf      `json:"kdf"`
		AuthKey         string         `json:"authKey"`
		WrappedVaultKey store.Envelope `json:"wrappedVaultKey"`
		DeviceName      string         `json:"deviceName"`
	}
	if err := readJSON(w, r, smallBody, &req); err != nil {
		return err
	}
	if err := invalid(check.UUID("vaultId", req.VaultID)); err != nil {
		return err
	}
	if err := invalid(check.Kdf(req.Kdf)); err != nil {
		return err
	}
	authKey, err := parseAuthKey(req.AuthKey)
	if err != nil {
		return err
	}
	if err := invalid(check.WrappedKey(req.WrappedVaultKey)); err != nil {
		return err
	}
	device, err := cleanDeviceName(req.DeviceName)
	if err != nil {
		return err
	}
	login, err := s.store.Setup(r.Context(), req.SetupToken, store.NewVault{
		ID: req.VaultID, Kdf: req.Kdf, AuthKey: authKey, WrappedVaultKey: req.WrappedVaultKey,
	}, device)
	if err != nil {
		return err
	}
	s.log.Info("vault set up", "client", clientAddr(r), "device", device)
	return writeJSON(w, http.StatusCreated, newLoginResponse(login))
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) error {
	var req struct {
		AuthKey    string `json:"authKey"`
		DeviceName string `json:"deviceName"`
	}
	if err := readJSON(w, r, smallBody, &req); err != nil {
		return err
	}
	authKey, err := parseAuthKey(req.AuthKey)
	if err != nil {
		return err
	}
	device, err := cleanDeviceName(req.DeviceName)
	if err != nil {
		return err
	}
	var login store.Login
	err = s.limited(w, r, func() (err error) {
		login, err = s.store.Login(r.Context(), authKey, device)
		return err
	})
	if err != nil {
		return err
	}
	s.log.Info("logged in", "client", clientAddr(r), "device", device)
	return writeJSON(w, http.StatusOK, newLoginResponse(login))
}

// limited runs a credential check under the rate limit.
func (s *Server) limited(w http.ResponseWriter, r *http.Request, check func() error) error {
	addr := clientAddr(r)
	if wait := s.limiter.try(addr); wait > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(wait.Seconds()))))
		return errRateLimited
	}
	err := check()
	if err == nil {
		s.limiter.succeeded(addr)
	} else if errors.Is(err, store.ErrBadCredentials) {
		s.log.Warn("wrong credentials", "client", addr, "route", r.Pattern)
	} else if _, conflict := errors.AsType[*store.ConflictError](err); conflict || errors.Is(err, store.ErrVaultChanged) {
		s.limiter.succeeded(addr) // the store looks at these only after the credentials
	}
	return err
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request, sess store.Session) error {
	if err := s.store.EndSession(r.Context(), sess.ID); err != nil && !errors.Is(err, store.ErrNotFound) {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) listItems(w http.ResponseWriter, r *http.Request, _ store.Session) error {
	since, err := parseCount("since", r.URL.Query().Get("since"))
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json")
	out := bufio.NewWriterSize(w, 64<<10)
	out.WriteString(`{"items":[`)
	first := true
	seq, err := s.store.EachItem(r.Context(), since, func(rec store.ItemRecord) error {
		if !first {
			out.WriteByte(',')
		}
		first = false
		b, err := json.Marshal(rec)
		if err != nil {
			return err
		}
		_, err = out.Write(b)
		return err
	})
	if err != nil && first {
		return err // nothing is sent yet
	}
	if err != nil {
		// Part of the list may be sent. Cut the connection so it cannot pass for the whole one.
		if r.Context().Err() == nil {
			s.log.Error("sync failed", "err", err)
		}
		panic(http.ErrAbortHandler)
	}
	out.WriteString(`],"seq":` + strconv.FormatInt(seq, 10) + `,"run":"` + s.run + `"}`)
	out.Flush()
	return nil
}

type syncResponse struct {
	Seq   int64              `json:"seq"`
	Items []store.ItemRecord `json:"items"`
}

type itemWrite struct {
	ID           string         `json:"id"`
	BaseRevision *int64         `json:"baseRevision"`
	Deleted      bool           `json:"deleted"`
	Envelope     store.Envelope `json:"envelope"`
}

func (i itemWrite) parse() (store.ItemWrite, error) {
	w := store.ItemWrite{ID: i.ID, Deleted: i.Deleted, Envelope: i.Envelope}
	if err := invalid(check.UUID("item id", i.ID)); err != nil {
		return w, err
	}
	if i.BaseRevision == nil || *i.BaseRevision < 0 {
		return w, badRequest("baseRevision must be a whole number, 0 or more")
	}
	w.BaseRevision = *i.BaseRevision
	if !i.Deleted {
		return w, invalid(check.Envelope(i.Envelope))
	}
	if w.BaseRevision == 0 {
		return w, badRequest("only an existing item can be deleted")
	}
	return w, invalid(check.Deletion(i.Envelope))
}

func parseWrites(items []itemWrite) ([]store.ItemWrite, error) {
	writes := make([]store.ItemWrite, 0, len(items))
	seen := map[string]bool{}
	for _, it := range items {
		write, err := it.parse()
		if err != nil {
			return nil, err
		}
		if seen[it.ID] {
			return nil, badRequest("an item id is in the list twice")
		}
		seen[it.ID] = true
		writes = append(writes, write)
	}
	return writes, nil
}

func (s *Server) putItem(w http.ResponseWriter, r *http.Request, sess store.Session) error {
	var req struct {
		BaseRevision *int64         `json:"baseRevision"`
		Deleted      bool           `json:"deleted"`
		Envelope     store.Envelope `json:"envelope"`
	}
	if err := readJSON(w, r, itemBody, &req); err != nil {
		return err
	}
	write, err := itemWrite{r.PathValue("id"), req.BaseRevision, req.Deleted, req.Envelope}.parse()
	if err != nil {
		return err
	}
	_, records, err := s.store.WriteItems(r.Context(), sess.ID, []store.ItemWrite{write})
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, records[0])
}

func (s *Server) putItems(w http.ResponseWriter, r *http.Request, sess store.Session) error {
	var req struct {
		Items []itemWrite `json:"items"`
	}
	if err := readJSON(w, r, batchBody, &req); err != nil {
		return err
	}
	if len(req.Items) == 0 || len(req.Items) > maxBatch {
		return badRequest("items must hold 1 to 500 writes")
	}
	writes, err := parseWrites(req.Items)
	if err != nil {
		return err
	}
	seq, records, err := s.store.WriteItems(r.Context(), sess.ID, writes)
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, syncResponse{seq, records})
}

type keyChange struct {
	CurrentAuthKey  string         `json:"currentAuthKey"`
	Kdf             store.Kdf      `json:"kdf"`
	AuthKey         string         `json:"authKey"`
	WrappedVaultKey store.Envelope `json:"wrappedVaultKey"`
}

func (k keyChange) parse() (store.KeyChange, error) {
	c := store.KeyChange{Kdf: k.Kdf, WrappedVaultKey: k.WrappedVaultKey}
	var err error
	if c.Current, err = parseAuthKey(k.CurrentAuthKey); err != nil {
		return c, err
	}
	if c.AuthKey, err = parseAuthKey(k.AuthKey); err != nil {
		return c, err
	}
	if err := invalid(check.Kdf(k.Kdf)); err != nil {
		return c, err
	}
	return c, invalid(check.WrappedKey(k.WrappedVaultKey))
}

func (s *Server) changePassword(w http.ResponseWriter, r *http.Request, sess store.Session) error {
	var req keyChange
	if err := readJSON(w, r, smallBody, &req); err != nil {
		return err
	}
	change, err := req.parse()
	if err != nil {
		return err
	}
	err = s.limited(w, r, func() error { return s.store.ChangePassword(r.Context(), sess.ID, change) })
	if err != nil {
		return err
	}
	s.log.Info("master password changed", "client", clientAddr(r), "device", sess.DeviceName)
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) rekey(w http.ResponseWriter, r *http.Request, sess store.Session) error {
	// A large vault on a slow connection takes longer than other requests.
	conn, deadline := http.NewResponseController(w), time.Now().Add(rekeyTimeout)
	conn.SetReadDeadline(deadline)
	conn.SetWriteDeadline(deadline.Add(time.Minute))

	var req struct {
		keyChange
		Seq   *int64      `json:"seq"`
		Items []itemWrite `json:"items"`
	}
	if err := readJSON(w, r, rekeyBody, &req); err != nil {
		return err
	}
	if req.Seq == nil {
		return badRequest("seq is missing")
	}
	change, err := req.parse()
	if err != nil {
		return err
	}
	writes, err := parseWrites(req.Items)
	if err != nil {
		return err
	}
	res := syncResponse{}
	err = s.limited(w, r, func() (err error) {
		res.Seq, res.Items, err = s.store.Rekey(r.Context(), sess.ID, change, *req.Seq, writes)
		return err
	})
	if err != nil {
		return err
	}
	s.log.Info("secret key replaced", "client", clientAddr(r), "device", sess.DeviceName, "items", len(writes))
	return writeJSON(w, http.StatusOK, res)
}

func (s *Server) listSessions(w http.ResponseWriter, r *http.Request, current store.Session) error {
	type info struct {
		ID         string `json:"id"`
		DeviceName string `json:"deviceName"`
		CreatedAt  string `json:"createdAt"`
		LastSeenAt string `json:"lastSeenAt"`
		ExpiresAt  string `json:"expiresAt"`
		Current    bool   `json:"current"`
	}
	sessions, err := s.store.Sessions(r.Context())
	if err != nil {
		return err
	}
	out := make([]info, 0, len(sessions))
	for _, x := range sessions {
		out = append(out, info{x.ID, x.DeviceName, x.CreatedAt, x.LastSeenAt, x.ExpiresAt, x.ID == current.ID})
	}
	return writeJSON(w, http.StatusOK, map[string]any{"sessions": out})
}

func (s *Server) endSession(w http.ResponseWriter, r *http.Request, _ store.Session) error {
	if err := s.store.EndSession(r.Context(), r.PathValue("id")); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) system(w http.ResponseWriter, _ *http.Request, _ store.Session) error {
	return writeJSON(w, http.StatusOK, struct {
		Version       string        `json:"version"`
		CertExpiresAt *time.Time    `json:"certExpiresAt"`
		Backup        backup.Status `json:"backup"`
	}{s.version, s.cert.expiresAt(), s.backup.Status()})
}

func (s *Server) runBackup(w http.ResponseWriter, r *http.Request, sess store.Session) error {
	// Clients give up after 15 seconds. The backup should still finish.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), backupTimeout)
	defer cancel()
	http.NewResponseController(w).SetWriteDeadline(time.Now().Add(backupTimeout + time.Minute))
	err := s.backup.Run(ctx)
	if errors.Is(err, backup.ErrNotConfigured) || errors.Is(err, backup.ErrRunning) {
		return err
	}
	if err != nil {
		s.log.Error("backup failed", "err", err)
		return errBackupFailed
	}
	return s.system(w, r, sess)
}
