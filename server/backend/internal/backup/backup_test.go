package backup

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Vulcanite/keepwire/server/backend/internal/config"
	"github.com/Vulcanite/keepwire/server/backend/internal/store"
)

const (
	testKeyID  = "test-key-id"
	testSecret = "test-secret-value"
)

var ctx = context.Background()

// fakeBucket is a small S3 stand-in, enough for upload, size check, list and download. The tests in
// s3_test.go run the same code against a real server.
type fakeBucket struct {
	objects map[string][]byte
	fail    func(w http.ResponseWriter, r *http.Request) bool
}

func (f *fakeBucket) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if f.fail != nil && f.fail(w, r) {
		return
	}
	key := strings.TrimPrefix(r.URL.Path, "/vault/")
	switch {
	case r.Method == http.MethodPut:
		body, _ := io.ReadAll(r.Body)
		f.objects[key] = body
		w.Header().Set("ETag", `"x"`)
	case r.URL.Query().Has("location"):
		io.WriteString(w, `<LocationConstraint>us-east-1</LocationConstraint>`)
	case r.Method == http.MethodHead:
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		w.Header().Set("ETag", `"x"`)
		http.ServeContent(w, r, "", time.Now(), bytes.NewReader(f.objects[key]))
	}
}

type fixture struct {
	*Service
	store  *store.Store
	bucket *fakeBucket
	dir    string
	log    *bytes.Buffer
}

func setup(t *testing.T) *fixture {
	t.Helper()
	fake := &fakeBucket{objects: map[string][]byte{}}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	return setupAt(t, fake, config.R2{Endpoint: srv.URL, Bucket: "vault", AccessKeyID: testKeyID, SecretAccessKey: testSecret})
}

func setupAt(t *testing.T, fake *fakeBucket, r2 config.R2) *fixture {
	t.Helper()
	dir := t.TempDir()
	cfg := config.Config{DBPath: filepath.Join(dir, "keepwire.db"), BackupHour: 3, R2: r2}
	st, err := store.Open(ctx, cfg.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	var log bytes.Buffer
	s := New(st.DB(), cfg, slog.New(slog.NewTextHandler(&log, nil)))
	return &fixture{Service: s, store: st, bucket: fake, dir: dir, log: &log}
}

func (f *fixture) exec(t *testing.T, stmt string, args ...any) {
	t.Helper()
	if _, err := f.db.Exec(stmt, args...); err != nil {
		t.Fatalf("%s: %v", stmt, err)
	}
}

// fill makes a vault with one item, a session, a setup token and a deleted row.
func (f *fixture) fill(t *testing.T) {
	t.Helper()
	f.exec(t, `INSERT INTO vault VALUES (1, 'v', '{}', x'00', '{}', 1, 't', 't')`)
	f.exec(t, `INSERT INTO items VALUES ('i', 1, 1, 0, '{"ct":"item-ciphertext"}', 't')`)
	f.exec(t, `INSERT INTO sessions VALUES ('s', x'01', 'session-device', 't', 't', 't')`)
	f.exec(t, `INSERT INTO meta VALUES ('setup_token_hash', 'setup-hash-value')`)
}

func (f *fixture) leftovers(t *testing.T) []string {
	t.Helper()
	found, err := filepath.Glob(filepath.Join(f.dir, ".backup-*"))
	if err != nil {
		t.Fatal(err)
	}
	return found
}

// checkClean opens a compressed backup and checks what is in it and what is not.
func checkClean(t *testing.T, packed []byte) {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(packed))
	if err != nil {
		t.Fatal(err)
	}
	plain, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(plain, []byte("item-ciphertext")) {
		t.Error("the item is missing from the backup")
	}
	for _, private := range []string{"session-device", "setup-hash-value"} {
		if bytes.Contains(plain, []byte(private)) {
			t.Errorf("the backup still contains %q", private)
		}
	}
	path := filepath.Join(t.TempDir(), "b.db")
	if err := os.WriteFile(path, plain, 0o600); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var mode string
	if err := errors.Join(CheckIntegrity(ctx, db), db.QueryRow(`PRAGMA journal_mode`).Scan(&mode)); err != nil {
		t.Fatal(err)
	}
	if mode != "delete" {
		t.Errorf("journal mode %q; a backup must be a single file", mode)
	}
}

func TestRun(t *testing.T) {
	f := setup(t)
	f.fill(t)
	stale := filepath.Join(f.dir, ".backup-crashed")
	if err := os.MkdirAll(stale, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := f.Run(ctx); err != nil {
		t.Fatal(err)
	}
	if len(f.bucket.objects) != 1 {
		t.Fatalf("%d objects uploaded, want 1", len(f.bucket.objects))
	}
	for key, body := range f.bucket.objects {
		if !IsKey(key) {
			t.Errorf("key %q does not match the documented format", key)
		}
		checkClean(t, body)
		if st := f.Status(); st.LastSizeBytes == nil || *st.LastSizeBytes != int64(len(body)) {
			t.Errorf("size = %v, want %d", st.LastSizeBytes, len(body))
		}
	}
	if left := f.leftovers(t); len(left) != 0 {
		t.Errorf("temporary files left: %v", left)
	}

	var sessions int
	if err := f.db.QueryRow(`SELECT count(*) FROM sessions`).Scan(&sessions); err != nil || sessions != 1 {
		t.Errorf("the live database lost its session: %d, %v", sessions, err)
	}
	// A new service over the same database is a restarted server.
	again := New(f.db, f.cfg, f.Service.log).Status()
	if again.LastSuccessAt == nil || again.LastError != nil || again.Running {
		t.Errorf("status after a restart: %+v", again)
	}
}

func TestFailureIsRecordedWithoutCredentials(t *testing.T) {
	f := setup(t)
	f.fill(t)
	f.bucket.fail = func(w http.ResponseWriter, r *http.Request) bool {
		w.WriteHeader(http.StatusForbidden)
		io.WriteString(w, `<Error><Code>InvalidAccessKeyId</Code><Message>no key `+testKeyID+" "+testSecret+"\nseen</Message></Error>")
		return true
	}
	err := f.Run(ctx)
	if err == nil {
		t.Fatal("want an error")
	}
	st := f.Status()
	if st.LastError == nil || st.LastErrorAt == nil || st.LastSuccessAt != nil {
		t.Fatalf("status = %+v", st)
	}
	if !strings.Contains(*st.LastError, "InvalidAccessKeyId") {
		t.Errorf("the error does not say what went wrong: %s", *st.LastError)
	}
	for _, text := range []string{err.Error(), *st.LastError, f.log.String()} {
		if strings.Contains(text, testKeyID) || strings.Contains(text, testSecret) {
			t.Errorf("credentials in %q", text)
		}
	}
	if left := f.leftovers(t); len(left) != 0 {
		t.Errorf("temporary files left: %v", left)
	}

	f.bucket.fail = nil
	if err := f.Run(ctx); err != nil {
		t.Fatal(err)
	}
	if st := f.Status(); st.LastError != nil || st.LastErrorAt != nil || st.LastSuccessAt == nil {
		t.Errorf("a success must clear the error: %+v", st)
	}
}

func TestSizeIsChecked(t *testing.T) {
	f := setup(t)
	f.fill(t)
	f.bucket.fail = func(w http.ResponseWriter, r *http.Request) bool {
		for k := range f.bucket.objects {
			f.bucket.objects[k] = f.bucket.objects[k][:10]
		}
		return false
	}
	if err := f.Run(ctx); err == nil || !strings.Contains(err.Error(), "expected") {
		t.Errorf("err = %v, want a size mismatch", err)
	}
}

func TestDamagedDatabaseIsNotUploaded(t *testing.T) {
	f := setup(t)
	f.fill(t)
	// An index that no longer matches its table is damage that VACUUM INTO copies faithfully.
	f.exec(t, `CREATE TABLE t (x)`)
	f.exec(t, `INSERT INTO t VALUES (1)`)
	f.exec(t, `CREATE INDEX t_x ON t (x)`)
	conn, err := f.db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []string{
		`PRAGMA writable_schema = ON`,
		`UPDATE sqlite_master SET sql = 'CREATE TABLE t (x CHECK (x > 5) NOT NULL)' WHERE name = 't'`,
		`PRAGMA writable_schema = RESET`,
	} {
		if _, err := conn.ExecContext(ctx, stmt); err != nil {
			t.Fatal(err)
		}
	}
	conn.Close()
	if err := f.Run(ctx); err == nil || len(f.bucket.objects) != 0 {
		t.Errorf("err = %v, %d objects; want a refusal", err, len(f.bucket.objects))
	}
	if left := f.leftovers(t); len(left) != 0 {
		t.Errorf("temporary files left: %v", left)
	}
}

func TestOnlyOneAtATime(t *testing.T) {
	f := setup(t)
	f.fill(t)
	entered, release := make(chan struct{}), make(chan struct{})
	f.bucket.fail = func(http.ResponseWriter, *http.Request) bool {
		select {
		case entered <- struct{}{}:
			<-release
		default:
		}
		return false
	}
	done := make(chan error)
	go func() { done <- f.Run(ctx) }()
	<-entered
	if !f.Status().Running {
		t.Error("status does not say running")
	}
	if err := f.Run(ctx); !errors.Is(err, ErrRunning) {
		t.Errorf("same service: %v", err)
	}
	other := New(f.db, f.cfg, f.Service.log) // stands in for `keepwire backup` in another process
	if err := other.Run(ctx); !errors.Is(err, ErrRunning) {
		t.Errorf("other service: %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Error(err)
	}
}

// The upload is there, but the server cannot tell the user. It must not upload again every minute.
func TestUnsavedResultWaitsToo(t *testing.T) {
	f := setup(t)
	f.fill(t)
	f.exec(t, `CREATE TRIGGER t BEFORE INSERT ON meta WHEN NEW.key = 'backup_last_success_at' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
	if err := f.Run(ctx); err == nil || !strings.Contains(err.Error(), "the backup is uploaded, but") {
		t.Fatalf("err = %v", err)
	}
	if next := f.Status().NextRunAt; time.Until(*next) < 4*time.Minute {
		t.Errorf("the next backup is at %v", next)
	}
}

func TestLeftoversDoNotStopABackup(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can remove everything")
	}
	f := setup(t)
	f.fill(t)
	old, stuck := filepath.Join(f.dir, ".backup-1"), filepath.Join(f.dir, ".backup-2")
	for _, dir := range []string{old, stuck} {
		if err := errors.Join(os.Mkdir(dir, 0o700), os.WriteFile(filepath.Join(dir, "snapshot.db"), nil, 0o600)); err != nil {
			t.Fatal(err)
		}
	}
	os.Chmod(stuck, 0) // as if it were root's
	defer os.Chmod(stuck, 0o700)
	if err := f.Run(ctx); err != nil {
		t.Fatal(err)
	}
	if left := f.leftovers(t); len(left) != 1 || left[0] != stuck {
		t.Errorf("left: %v", left)
	}
}

func TestCancelIsNotAFailure(t *testing.T) {
	f := setup(t)
	f.fill(t)
	cancelled, cancel := context.WithCancel(ctx)
	f.bucket.fail = func(http.ResponseWriter, *http.Request) bool { cancel(); return false }
	if err := f.Run(cancelled); !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v", err)
	}
	if st := f.Status(); st.LastError != nil {
		t.Errorf("recorded %q", *st.LastError)
	}
	if left := f.leftovers(t); len(left) != 0 {
		t.Errorf("temporary files left: %v", left)
	}
}

func TestEmptyVaultIsNotUploaded(t *testing.T) {
	f := setup(t)
	if err := f.Run(ctx); !errors.Is(err, errEmpty) || len(f.bucket.objects) != 0 {
		t.Errorf("err = %v, %d objects", err, len(f.bucket.objects))
	}
}

func TestStartCatchesUp(t *testing.T) {
	f := setup(t)
	f.fill(t)
	run, cancel := context.WithCancel(ctx)
	defer cancel()
	f.Start(run)
	for deadline := time.Now().Add(10 * time.Second); f.Status().LastSuccessAt == nil; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("no backup after start")
		}
	}
}

func TestNotConfigured(t *testing.T) {
	f := setupAt(t, nil, config.R2{Bucket: "vault"})
	f.Start(ctx)
	if err := f.Run(ctx); !errors.Is(err, ErrNotConfigured) {
		t.Errorf("err = %v", err)
	}
	if st := f.Status(); st.Configured || st.NextRunAt != nil {
		t.Errorf("status = %+v", st)
	}
}

func TestEndpointChecks(t *testing.T) {
	for endpoint, ok := range map[string]bool{
		"https://abc.r2.cloudflarestorage.com":       true,
		"https://abc.r2.cloudflarestorage.com/":      true,
		"http://127.0.0.1:9000":                      true,
		"http://storage.example.com":                 false,
		"https://abc.r2.cloudflarestorage.com/vault": false,
	} {
		_, err := OpenBucket(config.R2{Endpoint: endpoint, Bucket: "vault", AccessKeyID: "a", SecretAccessKey: "b"})
		if (err == nil) != ok {
			t.Errorf("%s: err = %v", endpoint, err)
		}
	}
}

func TestNextRun(t *testing.T) {
	at := func(s string) *time.Time {
		v, err := time.Parse(time.RFC3339, s)
		if err != nil {
			t.Fatal(err)
		}
		return &v
	}
	now := at("2026-12-26T12:00:00Z")
	for name, c := range map[string]struct {
		success, failure *time.Time
		failures         int32
		want             string
	}{
		"never":                   {nil, nil, 0, "2026-12-26T12:00:00Z"},
		"on schedule":             {at("2026-12-26T03:00:20Z"), nil, 0, "2026-12-27T03:00:00Z"},
		"manual before the hour":  {at("2026-12-26T01:00:00Z"), nil, 0, "2026-12-26T03:00:00Z"},
		"server was off":          {at("2026-12-20T03:00:20Z"), nil, 0, "2026-12-21T03:00:00Z"},
		"first failure":           {nil, at("2026-12-26T11:59:00Z"), 1, "2026-12-26T12:04:00Z"},
		"third failure":           {nil, at("2026-12-26T11:59:00Z"), 3, "2026-12-26T12:19:00Z"},
		"many failures":           {nil, at("2026-12-26T11:59:00Z"), 100, "2026-12-26T17:59:00Z"},
		"failure before restart":  {nil, at("2026-12-26T11:59:00Z"), 0, "2026-12-26T12:00:00Z"},
		"failure, next run later": {at("2026-12-26T03:00:20Z"), at("2026-12-26T11:00:00Z"), 1, "2026-12-27T03:00:00Z"},
	} {
		if got := nextRun(*now, 3, c.success, c.failure, c.failures); !got.Equal(*at(c.want)) {
			t.Errorf("%s: got %v, want %s", name, got, c.want)
		}
	}
}
