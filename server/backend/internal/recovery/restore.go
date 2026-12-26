package recovery

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/Vulcanite/keepwire/server/backend/internal/backup"
	"github.com/Vulcanite/keepwire/server/backend/internal/check"
	"github.com/Vulcanite/keepwire/server/backend/internal/config"
	"github.com/Vulcanite/keepwire/server/backend/internal/store"
)

var errServerRunning = errors.New("the server is running; stop it first with: sudo systemctl stop keepwire")

// Restore handles `keepwire restore`. args excludes the command name.
func Restore(ctx context.Context, cfg config.Config, args []string) error {
	return restore(ctx, cfg, args, os.Stdout)
}

func restore(ctx context.Context, cfg config.Config, args []string, out io.Writer) error {
	flags := flag.NewFlagSet("restore", flag.ContinueOnError)
	from := flags.String("from", "", "a backup name from `keepwire backup list`, latest, or a local .db or .db.gz file")
	force := flags.Bool("force", false, "replace an existing vault; the old database is kept beside the new one")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *from == "" || flags.NArg() > 0 {
		return errors.New("usage: keepwire restore --from <name|latest|file> [--force]")
	}
	if err := checkNotRunning(ctx, cfg); err != nil {
		return err
	}
	if !*force {
		if err := checkNoVault(ctx, cfg.DBPath); err != nil {
			return err
		}
	}

	dir := filepath.Dir(cfg.DBPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(dir, ".restore-*") // on the same disk, so the last step is a rename
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)

	src := *from
	if src == "latest" || backup.IsKey(src) {
		if src, err = download(ctx, cfg, src, filepath.Join(tmp, "download")); err != nil {
			return err
		}
	}
	candidate := filepath.Join(tmp, "keepwire.db")
	if err := unpackDatabase(src, candidate); err != nil {
		return err
	}
	items, err := verify(ctx, candidate)
	if err != nil {
		return fmt.Errorf("this backup cannot be used: %w", err)
	}
	rebuilt := filepath.Join(tmp, "rebuilt.db")
	if err := rebuild(ctx, candidate, rebuilt); err != nil {
		return fmt.Errorf("this backup cannot be used: %w", err)
	}
	candidate = rebuilt
	if err := matchOwner(candidate, dir); err != nil {
		return err
	}
	// Check again: the download may have taken a while.
	if err := checkNotRunning(ctx, cfg); err != nil {
		return err
	}
	old, err := swap(candidate, cfg.DBPath)
	if err != nil {
		return err
	}
	if old != "" {
		fmt.Fprintf(out, "The old database is kept as %s\n", old)
	}
	fmt.Fprintf(out, "Restored a vault with %d items to %s\n", items, cfg.DBPath)
	fmt.Fprintln(out, "Start the server, then log in again on every device.")
	return nil
}

// download fetches a backup to path. key may be "latest".
func download(ctx context.Context, cfg config.Config, key, path string) (string, error) {
	bucket, err := backup.OpenBucket(cfg.R2)
	if err != nil {
		return "", err
	}
	if key == "latest" {
		backups, err := bucket.List(ctx)
		if err != nil {
			return "", err
		}
		if len(backups) == 0 {
			return "", errors.New("the bucket holds no backups")
		}
		key = backups[len(backups)-1].Key
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	if err := errors.Join(bucket.Download(ctx, key, f), f.Close()); err != nil {
		return "", fmt.Errorf("download %s: %w", key, err)
	}
	return path, nil
}

// checkNotRunning fails if a server uses the database or the listen address. It also folds the
// write-ahead log into the database, so that the old database is one complete file.
func checkNotRunning(ctx context.Context, cfg config.Config) error {
	if conn, err := net.DialTimeout("tcp", cfg.Listen, time.Second); err == nil {
		conn.Close()
		return fmt.Errorf("something is listening on %s; %w", cfg.Listen, errServerRunning)
	}
	if _, err := os.Stat(cfg.DBPath); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	db, err := sql.Open("sqlite", cfg.DBPath)
	if err != nil {
		return err
	}
	defer db.Close()
	// Leaving WAL mode needs the database to itself. Damage is no reason to stop a restore.
	_, err = db.ExecContext(ctx, `PRAGMA journal_mode = DELETE`)
	if e, ok := errors.AsType[*sqlite.Error](err); ok && e.Code()&0xff == sqlite3.SQLITE_BUSY {
		return errServerRunning
	}
	return nil
}

func checkNoVault(ctx context.Context, path string) error {
	if info, err := os.Stat(path); errors.Is(err, os.ErrNotExist) || (err == nil && info.Size() == 0) {
		return nil
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return err
	}
	defer db.Close()
	var vaults int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM vault`).Scan(&vaults); err != nil {
		return fmt.Errorf("%s exists but cannot be read (%w); use --force to replace it", path, err)
	}
	if vaults > 0 {
		return fmt.Errorf("%s already holds a vault; use --force to replace it", path)
	}
	return nil
}

// verify checks that the server will accept the database, and returns the number of live items.
// It does not trust the file: whoever holds the bucket token could have written it.
func verify(ctx context.Context, path string) (items int, err error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return 0, err
	}
	defer db.Close()
	if err := backup.CheckIntegrity(ctx, db); err != nil {
		return 0, err
	}
	// Triggers and views are code that would run inside the server. KeepWire has none.
	var code int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM sqlite_master WHERE type IN ('trigger', 'view')`).Scan(&code); err != nil {
		return 0, err
	}
	if code > 0 {
		return 0, errors.New("it contains triggers or views, which KeepWire never writes")
	}
	if items, err = checkItems(ctx, db); err != nil {
		return 0, err
	}
	if err := db.Close(); err != nil {
		return 0, err
	}

	st, err := store.Open(ctx, path) // checks the schema version
	if err != nil {
		return 0, err
	}
	return items, errors.Join(checkVault(ctx, st), st.Close())
}

func checkVault(ctx context.Context, st *store.Store) error {
	v, err := st.Vault(ctx)
	if err != nil {
		return err
	}
	var verifier int
	if err := st.DB().QueryRowContext(ctx, `SELECT length(verifier) FROM vault`).Scan(&verifier); err != nil {
		return err
	}
	if verifier != sha256.Size {
		return errors.New("the login data is damaged")
	}
	return errors.Join(check.UUID("vaultId", v.ID), check.Kdf(v.Kdf), check.WrappedKey(v.WrappedVaultKey))
}

// checkItems looks at every record and returns the number of live items. One broken record can stop every
// device from syncing. It cannot tell whether an item decrypts: that takes the master password.
func checkItems(ctx context.Context, db *sql.DB) (live int, err error) {
	var newest int64
	if err := db.QueryRowContext(ctx, `SELECT coalesce(max(seq), 0) FROM vault`).Scan(&newest); err != nil {
		return 0, err
	}
	rows, err := db.QueryContext(ctx, `SELECT id, revision, seq, deleted, envelope, updated_at FROM items`)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	total, damaged, first := 0, 0, ""
	for rows.Next() {
		var r record
		err := rows.Scan(&r.id, &r.revision, &r.seq, &r.deleted, &r.envelope, &r.updatedAt)
		if err == nil {
			err = r.check(newest)
		}
		total++
		if err != nil {
			if damaged++; damaged == 1 {
				first = fmt.Sprintf("%q: %v", r.id, err)
			}
		} else if r.deleted == 0 {
			live++
		}
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if damaged > 0 {
		return 0, fmt.Errorf("%d of its %d records are damaged, the first is %s. "+
			"Restore an older backup, or save the items that are still readable with: keepwire export", damaged, total, first)
	}
	return live, nil
}

type record struct {
	id, updatedAt          string
	revision, seq, deleted int64
	envelope               []byte
}

// check takes the vault's change counter, which no record can be ahead of.
func (r record) check(newest int64) error {
	if err := check.UUID("item id", r.id); err != nil {
		return err
	}
	if r.revision < 1 || r.seq < 1 || r.seq > newest || r.deleted < 0 || r.deleted > 1 || r.updatedAt == "" {
		return errors.New("a number or date is missing or impossible")
	}
	if r.deleted == 1 && r.envelope == nil { // from before deletions were signed
		return nil
	}
	var e store.Envelope
	if err := json.Unmarshal(r.envelope, &e); err != nil {
		return errors.New("the encrypted data is missing or damaged")
	}
	if r.deleted == 1 {
		return check.Deletion(e)
	}
	return check.Envelope(e)
}

// rebuild copies the data into a new database with our own tables. The tables in the file may lack rules that
// the server relies on, such as the one that there is only one vault. Sessions stay behind.
func rebuild(ctx context.Context, from, to string) error {
	st, err := store.Open(ctx, to)
	if err != nil {
		return err
	}
	defer st.Close()
	db := st.DB()
	db.SetMaxOpenConns(1) // ATTACH counts for one connection only
	if _, err := db.ExecContext(ctx, `ATTACH ? AS old`, from); err != nil {
		return err
	}
	for _, stmt := range []string{
		`INSERT INTO vault (id, vault_id, kdf, verifier, wrapped_vault_key, seq, created_at, updated_at)
			SELECT id, vault_id, kdf, verifier, wrapped_vault_key, seq, created_at, updated_at FROM old.vault`,
		`INSERT INTO items (id, revision, seq, deleted, envelope, updated_at)
			SELECT id, revision, seq, deleted, envelope, updated_at FROM old.items`,
		`INSERT OR REPLACE INTO meta (key, value) SELECT key, value FROM old.meta`,
		`DETACH old`,
	} {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	return errors.Join(backup.Clean(ctx, db), st.Close())
}

// matchOwner gives the file to the owner of dir. As root, the service could not open it otherwise.
func matchOwner(path, dir string) error {
	info, err := os.Stat(dir)
	if err != nil {
		return err
	}
	owner, ok := info.Sys().(*syscall.Stat_t)
	if !ok || os.Geteuid() != 0 {
		return nil
	}
	return os.Chown(path, int(owner.Uid), int(owner.Gid))
}

// swap puts candidate at path. An old database moves to the returned name; path itself is replaced
// in one step.
func swap(candidate, path string) (old string, err error) {
	if _, err := os.Lstat(path); err == nil {
		old = path + ".replaced-" + time.Now().UTC().Format("2006-01-02T15-04-05Z")
		// First, because it fails if the name is taken. Nothing has changed then.
		if err := os.Link(path, old); err != nil {
			return "", err
		}
		// These are gone unless the old database is damaged. SQLite would apply a leftover log to
		// the new database, so they must move before it comes.
		for _, suffix := range []string{"-wal", "-shm"} {
			if err := os.Rename(path+suffix, old+suffix); err != nil && !errors.Is(err, os.ErrNotExist) {
				return "", err
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if err := os.Rename(candidate, path); err != nil {
		return old, err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return old, err
	}
	defer dir.Close()
	return old, dir.Sync()
}
