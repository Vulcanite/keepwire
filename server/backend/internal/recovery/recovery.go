// Package recovery holds the commands used when the server is lost: restore, export and backup list.
package recovery

import (
	"bufio"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"text/tabwriter"

	"github.com/Vulcanite/keepwire/server/backend/internal/backup"
	"github.com/Vulcanite/keepwire/server/backend/internal/config"
)

// maxDatabase stops a crafted backup from filling the disk. A full vault, 10,000 items of 256 KiB
// in base64, stays below it.
var maxDatabase int64 = 4 << 30

// List handles `keepwire backup list`.
func List(ctx context.Context, cfg config.Config) error { return list(ctx, cfg, os.Stdout) }

func list(ctx context.Context, cfg config.Config, out io.Writer) error {
	bucket, err := backup.OpenBucket(cfg.R2)
	if err != nil {
		return err
	}
	backups, err := bucket.List(ctx)
	if err != nil {
		return err
	}
	if len(backups) == 0 {
		fmt.Fprintln(out, "No backups yet.")
		return nil
	}
	w := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	for _, b := range backups {
		fmt.Fprintf(w, "%s\t%d bytes\n", b.Key, b.Size)
	}
	return w.Flush()
}

// unpack writes the database in src, a .db or .db.gz file, to a new private file dst.
// unpackDatabase also copies the write-ahead log. A database that was not closed properly, or is in use,
// has its newest changes there.
func unpackDatabase(src, dst string) error {
	if err := unpack(src, dst); err != nil {
		return err
	}
	if _, err := os.Stat(src + "-wal"); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return unpack(src+"-wal", dst+"-wal")
}

func unpack(src, dst string) (err error) {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	r := bufio.NewReader(in)
	var plain io.Reader = r
	if magic, _ := r.Peek(2); string(magic) == "\x1f\x8b" {
		if plain, err = gzip.NewReader(r); err != nil {
			return fmt.Errorf("%s: %w", filepath.Base(src), err)
		}
	}

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	n, err := io.Copy(out, io.LimitReader(plain, maxDatabase+1))
	if n > maxDatabase {
		err = errors.New("the database is too large to be a KeepWire vault")
	}
	if err := errors.Join(err, out.Sync(), out.Close()); err != nil {
		return fmt.Errorf("unpack %s: %w", filepath.Base(src), err)
	}
	return nil
}
