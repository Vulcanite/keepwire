package recovery

import (
	"context"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/term"

	"github.com/Vulcanite/keepwire/server/backend/internal/backup"
	"github.com/Vulcanite/keepwire/server/backend/internal/vaultcrypto"
)

const exportUsage = "usage: keepwire export --from <file.db|file.db.gz> --format json|csv --out <file>"

// exporter is the export command with its terminal replaced in tests.
type exporter struct {
	ask func(ctx context.Context, label string) (string, error)
	log io.Writer
}

// Export handles `keepwire export`.
func Export(ctx context.Context, args []string) error {
	return exporter{ask: askTerminal, log: os.Stderr}.run(ctx, args)
}

func (e exporter) run(ctx context.Context, args []string) (err error) {
	flags := flag.NewFlagSet("export", flag.ContinueOnError)
	from := flags.String("from", "", "a backup or database file")
	format := flags.String("format", "", "json (everything) or csv (no dates or password history)")
	out := flags.String("out", "", "the file to write; it must not exist")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *from == "" || *out == "" || flags.NArg() > 0 || (*format != "json" && *format != "csv") {
		return errors.New(exportUsage)
	}
	if _, err := os.Lstat(*out); err == nil {
		return fmt.Errorf("%s already exists; choose another name", *out)
	}

	db, closeDB, err := openReadOnly(ctx, *from)
	if err != nil {
		return err
	}
	defer closeDB()
	vaultID, vault, err := e.unlock(ctx, db)
	if err != nil {
		return err
	}
	items, unreadable, err := decryptItems(ctx, db, vault)
	if err != nil {
		return err
	}

	f, err := os.OpenFile(*out, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if *format == "json" {
		err = writeJSON(f, vaultID, items)
	} else {
		err = e.writeCSV(f, items)
	}
	if err := errors.Join(err, f.Close()); err != nil {
		os.Remove(*out) // half an export is worse than none
		return err
	}

	fmt.Fprintf(e.log, "Wrote %d items to %s\n", len(items), *out)
	fmt.Fprintln(e.log, "WARNING: this file is NOT encrypted. Anyone who can read it has all your passwords.")
	fmt.Fprintln(e.log, "Delete it as soon as you are done with it.")
	for _, u := range unreadable {
		fmt.Fprintln(e.log, "Could not read item", u)
	}
	if len(unreadable) > 0 {
		return fmt.Errorf("%d items could not be read; the other %d were exported", len(unreadable), len(items))
	}
	return nil
}

// openReadOnly opens a database file, or a compressed one through a temporary copy. The copy holds
// only ciphertext.
func openReadOnly(ctx context.Context, path string) (*sql.DB, func(), error) {
	tmp, err := os.MkdirTemp("", "keepwire-export-*")
	if err != nil {
		return nil, nil, err
	}
	cleanup := func() { os.RemoveAll(tmp) }
	fail := func(err error) (*sql.DB, func(), error) { cleanup(); return nil, nil, err }

	copied := filepath.Join(tmp, "keepwire.db")
	if err := unpackDatabase(path, copied); err != nil {
		return fail(err)
	}
	db, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: copied}).String())
	if err != nil {
		return fail(err)
	}
	cleanup = func() { db.Close(); os.RemoveAll(tmp) }
	if err := backup.CheckIntegrity(ctx, db); err != nil {
		return fail(fmt.Errorf("%s: %w", path, err))
	}
	return db, cleanup, nil
}

func (e exporter) unlock(ctx context.Context, db *sql.DB) (string, *vaultcrypto.Vault, error) {
	var id string
	var kdfJSON, wrappedJSON []byte
	err := db.QueryRowContext(ctx, `SELECT vault_id, kdf, wrapped_vault_key FROM vault`).Scan(&id, &kdfJSON, &wrappedJSON)
	if err != nil {
		return "", nil, fmt.Errorf("no vault in this file: %w", err)
	}
	var kdf vaultcrypto.Kdf
	var wrapped vaultcrypto.Envelope
	if err := errors.Join(json.Unmarshal(kdfJSON, &kdf), json.Unmarshal(wrappedJSON, &wrapped)); err != nil {
		return "", nil, fmt.Errorf("the vault keys are damaged: %w", err)
	}

	text, err := e.ask(ctx, "Secret Key: ")
	if err != nil {
		return "", nil, err
	}
	secretKey, err := vaultcrypto.ParseSecretKey(text)
	if err != nil {
		return "", nil, err
	}
	password, err := e.ask(ctx, "Master password: ")
	if err != nil {
		return "", nil, err
	}
	vault, err := vaultcrypto.Unlock(password, secretKey, id, kdf, wrapped)
	return id, vault, err
}

// decryptItems returns the live items as JSON, and a line for each one it could not read.
func decryptItems(ctx context.Context, db *sql.DB, vault *vaultcrypto.Vault) (items []json.RawMessage, unreadable []string, err error) {
	rows, err := db.QueryContext(ctx, `SELECT id, revision, envelope FROM items WHERE deleted = 0 ORDER BY seq`)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var revision int64
		var envelope []byte
		var env vaultcrypto.Envelope
		err := rows.Scan(&id, &revision, &envelope)
		if err == nil {
			err = json.Unmarshal(envelope, &env)
		}
		var plain []byte
		if err == nil {
			plain, err = vault.Decrypt(id, revision, env)
		}
		if err == nil {
			err = json.Unmarshal(plain, &item{})
		}
		if err != nil {
			unreadable = append(unreadable, fmt.Sprintf("%q: %v", id, err))
			continue
		}
		items = append(items, plain)
	}
	return items, unreadable, rows.Err()
}

func writeJSON(w io.Writer, vaultID string, items []json.RawMessage) error {
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	return enc.Encode(struct {
		Format     string            `json:"format"`
		VaultID    string            `json:"vaultId"`
		ExportedAt string            `json:"exportedAt"`
		Items      []json.RawMessage `json:"items"` // VaultItem in shared/src/types.ts
	}{"keepwire-export-1", vaultID, time.Now().UTC().Format(time.RFC3339), append([]json.RawMessage{}, items...)})
}

type item struct {
	Type, Name, Username, Password, TOTP, Notes string
	URLs                                        []string
	Fields                                      json.RawMessage // what cards, bank accounts, SSH keys and API keys hold
	Favorite                                    bool
}

// writeCSV writes every cell exactly as it is stored. A spreadsheet runs a cell that begins with
// = + - or @ as a formula, and the usual fix is to put a quote in front. That would silently break
// the passwords and usernames that this file exists to save, so we warn instead. The KeepWire import
// page reads these columns as they are.
func (e exporter) writeCSV(w io.Writer, items []json.RawMessage) error {
	cw := csv.NewWriter(w)
	if err := cw.Write([]string{"type", "name", "url", "username", "password", "totp", "fields", "notes", "favorite"}); err != nil {
		return err
	}
	risky := 0
	for _, raw := range items {
		var it item
		if err := json.Unmarshal(raw, &it); err != nil {
			return err
		}
		fields := string(it.Fields)
		if fields == "{}" {
			fields = ""
		}
		row := []string{it.Type, it.Name, strings.Join(it.URLs, "\n"), it.Username, it.Password, it.TOTP, fields, it.Notes, strconv.FormatBool(it.Favorite)}
		for _, cell := range row {
			if cell != "" && strings.ContainsRune("=+-@\t\r", rune(cell[0])) {
				risky++
			}
		}
		if err := cw.Write(row); err != nil {
			return err
		}
	}
	cw.Flush()
	if risky > 0 {
		fmt.Fprintf(e.log, "WARNING: %d cells begin with a character that a spreadsheet runs as a formula.\n", risky)
		fmt.Fprintln(e.log, "Import this file into a password manager. Do not open it in a spreadsheet.")
	}
	return cw.Error()
}

// askTerminal reads a line without showing it.
func askTerminal(ctx context.Context, label string) (string, error) {
	fd := int(os.Stdin.Fd())
	state, err := term.GetState(fd)
	if err != nil {
		return "", errors.New("run this in a terminal: it asks for the master password and Secret Key")
	}
	fmt.Fprint(os.Stderr, label)
	defer fmt.Fprintln(os.Stderr)

	type answer struct {
		text []byte
		err  error
	}
	done := make(chan answer, 1)
	go func() {
		text, err := term.ReadPassword(fd)
		done <- answer{text, err}
	}()
	select {
	case a := <-done:
		return string(a.text), a.err
	case <-ctx.Done(): // Ctrl-C: ReadPassword is still waiting, so turn echo back on for it
		term.Restore(fd, state)
		return "", ctx.Err()
	}
}
