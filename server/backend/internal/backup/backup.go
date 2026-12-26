// Package backup snapshots the database and uploads it to S3-compatible storage.
package backup

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/Vulcanite/keepwire/server/backend/internal/config"
)

var (
	ErrNotConfigured = errors.New("backups are not configured")
	ErrRunning       = errors.New("a backup is already running")

	errEmpty = errors.New("the vault is empty, so there is nothing to back up")
)

// Status is the backup part of SystemStatus in shared/src/types.ts.
type Status struct {
	Configured    bool       `json:"configured"`
	Running       bool       `json:"running"`
	LastSuccessAt *time.Time `json:"lastSuccessAt"`
	LastError     *string    `json:"lastError"`
	LastErrorAt   *time.Time `json:"lastErrorAt"`
	LastSizeBytes *int64     `json:"lastSizeBytes"`
	NextRunAt     *time.Time `json:"nextRunAt"`
}

const (
	timeout    = 30 * time.Minute
	firstWait  = 5 * time.Minute // after a failure; doubles each time
	maxWait    = 6 * time.Hour
	tempPrefix = ".backup-" // temporary directories, beside the database
)

type Service struct {
	db  *sql.DB
	cfg config.Config
	log *slog.Logger
	now func() time.Time

	running  atomic.Bool
	failures atomic.Int32 // in a row
	failedAt atomic.Pointer[time.Time]
}

// New never fails: with no R2 settings it returns a service that reports Configured false.
func New(db *sql.DB, cfg config.Config, log *slog.Logger) *Service {
	return &Service{db: db, cfg: cfg, log: log, now: time.Now}
}

// Start runs the daily schedule until ctx ends. It returns at once.
func (s *Service) Start(ctx context.Context) {
	if !s.cfg.R2.Configured() {
		s.log.Warn("backups are off; set KEEPWIRE_R2_* to turn them on")
		return
	}
	go func() {
		// Looking at the clock every minute needs no special case for a clock change, a manual
		// backup in between or a vault that is set up later.
		tick := time.NewTicker(time.Minute)
		defer tick.Stop()
		for {
			s.runIfDue(ctx)
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
		}
	}()
}

func (s *Service) runIfDue(ctx context.Context) {
	if next := s.Status().NextRunAt; next == nil || next.After(s.now()) {
		return
	}
	if err := s.Run(ctx); err != nil {
		s.log.Debug("no backup made", "reason", err) // Run has already logged real failures
	}
}

// nextRun is the first scheduled hour after the last success. If the server was off at that time
// it lies in the past, so the backup runs at the next start. A failure postpones it.
func nextRun(now time.Time, hour int, lastSuccess, lastError *time.Time, failures int32) time.Time {
	next := now
	if lastSuccess != nil {
		y, m, d := lastSuccess.UTC().Date()
		next = time.Date(y, m, d, hour, 0, 0, 0, time.UTC)
		if !next.After(*lastSuccess) {
			next = next.AddDate(0, 0, 1)
		}
	}
	if lastError != nil && failures > 0 {
		wait := maxWait
		if failures < 10 {
			wait = min(maxWait, firstWait<<(failures-1))
		}
		if retry := lastError.Add(wait); retry.After(next) {
			next = retry
		}
	}
	return next
}

// Run makes and uploads one backup. It returns ErrNotConfigured or ErrRunning when it cannot start.
func (s *Service) Run(ctx context.Context) error {
	if !s.cfg.R2.Configured() {
		return ErrNotConfigured
	}
	if !s.running.CompareAndSwap(false, true) {
		return ErrRunning
	}
	defer s.running.Store(false)

	// `keepwire backup` may run beside the server, so lock across processes too. A lock on the
	// directory leaves no file behind and ends with the process.
	dir, err := os.Open(filepath.Dir(s.cfg.DBPath))
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := syscall.Flock(int(dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return ErrRunning
		}
		return err
	}

	var vaults int
	if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM vault`).Scan(&vaults); err != nil {
		return err
	}
	if vaults == 0 {
		// A new server must not put an empty backup on top of the ones you want to restore.
		return errEmpty
	}

	size, err := s.backUp(ctx, dir.Name())
	if errors.Is(err, context.Canceled) {
		return err // the server is stopping; the next start tries again
	}
	if recordErr := s.record(ctx, size, err); recordErr != nil {
		if err == nil {
			recordErr = fmt.Errorf("the backup is uploaded, but its date could not be saved: %w", recordErr)
		}
		err = errors.Join(err, recordErr)
	}
	if err != nil {
		now := s.now()
		s.failedAt.Store(&now) // not read from the database: that may be what failed
		s.failures.Add(1)
		s.log.Error("backup failed", "err", err)
		return err
	}
	s.failures.Store(0)
	s.log.Info("backup done", "bytes", size)
	return nil
}

func (s *Service) backUp(ctx context.Context, dir string) (size int64, err error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	bucket, err := OpenBucket(s.cfg.R2)
	if err != nil {
		return 0, err
	}

	// We hold the lock, so any directory already here was left by a crash.
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, err
	}
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), tempPrefix) {
			continue
		}
		// `sudo keepwire backup` may have left one that only root can remove. A backup matters more.
		if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
			s.log.Warn("cannot remove what an interrupted backup left behind", "err", err)
		}
	}
	tmp, err := os.MkdirTemp(dir, tempPrefix+"*") // mode 0700
	if err != nil {
		return 0, err
	}
	defer os.RemoveAll(tmp)

	plain, packed := filepath.Join(tmp, "snapshot.db"), filepath.Join(tmp, "snapshot.db.gz")
	if err := snapshot(ctx, s.db, plain); err != nil {
		return 0, err
	}
	md5Base64, sha256Hex, err := compress(plain, packed)
	if err != nil {
		return 0, err
	}
	f, err := os.Open(packed)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return 0, err
	}
	return info.Size(), bucket.upload(ctx, keyFor(s.now()), f, info.Size(), md5Base64, sha256Hex)
}

// Meta keys. The state lives only in the database, so it survives restarts and a backup made by
// `keepwire backup` shows up in the running server.
const (
	keySuccessAt = "backup_last_success_at"
	keySize      = "backup_last_size"
	keyError     = "backup_last_error"
	keyErrorAt   = "backup_last_error_at"
)

func (s *Service) record(ctx context.Context, size int64, failure error) error {
	// Record a timeout as well, although its context is over.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	now := s.now().UTC().Format(time.RFC3339)
	values := map[string]string{keySuccessAt: now, keySize: strconv.FormatInt(size, 10)}
	if failure != nil {
		values = map[string]string{keyError: failure.Error(), keyErrorAt: now}
	} else if _, err := tx.ExecContext(ctx, `DELETE FROM meta WHERE key IN (?, ?)`, keyError, keyErrorAt); err != nil {
		return err
	}
	for k, v := range values {
		if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`, k, v); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Service) Status() Status {
	st := Status{Configured: s.cfg.R2.Configured(), Running: s.running.Load()}
	meta, err := s.readMeta()
	if err != nil {
		s.log.Error("read backup status", "err", err)
		msg := "cannot read the backup status"
		st.LastError = &msg
		return st
	}
	if v, ok := meta[keyError]; ok {
		st.LastError = &v
	}
	if n, err := strconv.ParseInt(meta[keySize], 10, 64); err == nil {
		st.LastSizeBytes = &n
	}
	st.LastSuccessAt = parseTime(meta[keySuccessAt])
	st.LastErrorAt = parseTime(meta[keyErrorAt])
	if st.Configured {
		next := nextRun(s.now().UTC(), s.cfg.BackupHour, st.LastSuccessAt, s.failedAt.Load(), s.failures.Load())
		st.NextRunAt = &next
	}
	return st
}

func (s *Service) readMeta() (map[string]string, error) {
	rows, err := s.db.Query(`SELECT key, value FROM meta WHERE key LIKE 'backup_%'`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	meta := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		meta[k] = v
	}
	return meta, rows.Err()
}

func parseTime(s string) *time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return nil
	}
	return &t
}
