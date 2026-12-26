package backup

import (
	"compress/gzip"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"

	_ "modernc.org/sqlite"
)

// snapshot writes a clean copy of the database to path: no sessions, no setup token, no traces of
// deleted rows. SQLite reads and writes page by page, so memory use does not grow with the vault.
func snapshot(ctx context.Context, db *sql.DB, path string) error {
	// SQLite accepts an existing file if it is empty. Making it here sets the mode.
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if _, err := db.ExecContext(ctx, `VACUUM INTO ?`, path); err != nil {
		return fmt.Errorf("copy the database: %w", err)
	}

	snap, err := sql.Open("sqlite", path)
	if err != nil {
		return err
	}
	defer snap.Close()
	if err := Clean(ctx, snap); err != nil {
		return fmt.Errorf("clean the snapshot: %w", err)
	}
	return CheckIntegrity(ctx, snap)
}

// Clean removes what must not outlive a running server, and leaves a single file without a log.
func Clean(ctx context.Context, db *sql.DB) error {
	db.SetMaxOpenConns(1)
	for _, stmt := range []string{
		`PRAGMA journal_mode = DELETE`, // keep everything in the one file
		`DELETE FROM sessions`,
		`DELETE FROM meta WHERE key = 'setup_token_hash'`,
		`VACUUM`,
	} {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	return nil
}

// CheckIntegrity reads the whole database and fails if SQLite finds damage.
func CheckIntegrity(ctx context.Context, db *sql.DB) error {
	var result string
	if err := db.QueryRowContext(ctx, `PRAGMA integrity_check(1)`).Scan(&result); err != nil {
		return fmt.Errorf("integrity check: %w", err)
	}
	if result != "ok" {
		return fmt.Errorf("integrity check: %s", result)
	}
	return nil
}

// compress gzips src into dst and returns the hashes of the result.
func compress(src, dst string) (md5Base64, sha256Hex string, err error) {
	in, err := os.Open(src)
	if err != nil {
		return "", "", err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", "", err
	}
	m, s := md5.New(), sha256.New()
	zw := gzip.NewWriter(io.MultiWriter(out, m, s))
	_, err = io.Copy(zw, in)
	if err := errors.Join(err, zw.Close(), out.Close()); err != nil {
		return "", "", fmt.Errorf("compress the snapshot: %w", err)
	}
	return base64.StdEncoding.EncodeToString(m.Sum(nil)), hex.EncodeToString(s.Sum(nil)), nil
}
