// Package store keeps the vault in SQLite. It only ever sees ciphertext.
package store

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schema string

const schemaVersion = "1"

var (
	ErrNotInitialized = errors.New("the vault is not set up")
	ErrInitialized    = errors.New("the vault is already set up")
	ErrBadSetupToken  = errors.New("wrong setup token")
	ErrBadCredentials = errors.New("wrong credentials")
	ErrNoSession      = errors.New("no such session")
	ErrNotFound       = errors.New("not found")
	ErrFull           = errors.New("the vault is full")
	ErrVaultChanged   = errors.New("the vault was changed somewhere else")
)

type Store struct {
	db *sql.DB
	// Now is the clock. Tests replace it.
	Now func() time.Time
}

// Open opens the database at path, creating it and its directory if needed.
func Open(ctx context.Context, path string) (*Store, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	// Create the file first: SQLite would use the umask, and copies this mode to the WAL files.
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	err = errors.Join(f.Chmod(0o600), f.Close())
	if err != nil {
		return nil, err
	}

	dsn := url.URL{Scheme: "file", Path: path, RawQuery: url.Values{
		"_txlock": {"immediate"},
		"_pragma": {
			"busy_timeout(5000)",
			"journal_mode(WAL)",
			"synchronous(FULL)",
			"foreign_keys(ON)",
			"secure_delete(ON)",
			"cache_size(-1024)", // KiB, for each connection
		},
	}.Encode()}
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)

	s := &Store{db: db, Now: time.Now}
	if err := s.migrate(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

// DB is for the backup service, which snapshots the whole file.
func (s *Store) DB() *sql.DB { return s.db }

func (s *Store) migrate(ctx context.Context) error {
	return s.write(ctx, func(tx *sql.Tx) error {
		var tables int
		if err := tx.QueryRow(`SELECT count(*) FROM sqlite_master`).Scan(&tables); err != nil {
			return err
		}
		if tables == 0 {
			_, err := tx.Exec(schema)
			return err
		}
		var version string
		if err := tx.QueryRow(`SELECT value FROM meta WHERE key = 'schema_version'`).Scan(&version); err != nil {
			return fmt.Errorf("not a KeepWire database: %w", err)
		}
		if version != schemaVersion {
			return fmt.Errorf("schema version %s is not supported by this KeepWire", version)
		}
		return nil
	})
}

// write runs fn in one transaction. The DSN makes it BEGIN IMMEDIATE, so what fn reads cannot
// change before it writes.
func (s *Store) write(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// Fixed width, so times compare correctly as text in SQL.
const timeFormat = "2006-01-02T15:04:05.000Z"

func stamp(t time.Time) string { return t.UTC().Format(timeFormat) }
