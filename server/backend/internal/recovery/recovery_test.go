package recovery

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/Vulcanite/keepwire/server/backend/internal/backup"
	"github.com/Vulcanite/keepwire/server/backend/internal/config"
	"github.com/Vulcanite/keepwire/server/backend/internal/store"
)

var ctx = context.Background()

// vectors is the part of shared/test/vectors.json that makes up a vault.
type vectors struct {
	MasterPassword  string          `json:"masterPassword"`
	SecretKey       string          `json:"secretKey"`
	Kdf             json.RawMessage `json:"kdf"`
	VaultID         string          `json:"vaultId"`
	WrappedVaultKey json.RawMessage `json:"wrappedVaultKey"`
	Item            struct {
		ID        string          `json:"id"`
		Revision  int             `json:"revision"`
		Plaintext json.RawMessage `json:"plaintext"`
		Envelope  json.RawMessage `json:"envelope"`
	} `json:"item"`
}

func loadVectors(t *testing.T) (v vectors) {
	t.Helper()
	raw, err := os.ReadFile("../../../../shared/test/vectors.json")
	if err := errors.Join(err, json.Unmarshal(raw, &v)); err != nil {
		t.Fatal(err)
	}
	return v
}

// makeVault creates the database of the test vectors, plus any extra statements.
func makeVault(t *testing.T, path string, extra ...string) {
	t.Helper()
	v := loadVectors(t)
	st, err := store.Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	exec := func(stmt string, args ...any) {
		if _, err := st.DB().Exec(stmt, args...); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}
	exec(`INSERT INTO vault VALUES (1, ?, ?, zeroblob(32), ?, 9, 't', 't')`, v.VaultID, string(v.Kdf), string(v.WrappedVaultKey))
	exec(`INSERT INTO items VALUES (?, ?, 3, 0, ?, 't')`, v.Item.ID, v.Item.Revision, string(v.Item.Envelope))
	exec(`INSERT INTO items VALUES ('00000000-0000-4000-8000-00000000000a', 2, 2, 1, NULL, 't')`)
	for _, stmt := range extra {
		exec(stmt)
	}
}

func gzipFile(t *testing.T, path string) string {
	t.Helper()
	plain, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	w.Write(plain)
	w.Close()
	if err := os.WriteFile(path+".gz", b.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return path + ".gz"
}

func testConfig(t *testing.T) config.Config {
	return config.Config{DBPath: filepath.Join(t.TempDir(), "data", "keepwire.db")}
}

func liveItems(t *testing.T, path string) (n int) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.QueryRow(`SELECT count(*) FROM items WHERE deleted = 0`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func names(t *testing.T, dir string) (out []string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

func TestRestoreFromFile(t *testing.T) {
	src := filepath.Join(t.TempDir(), "b.db")
	makeVault(t, src)
	for _, from := range []string{src, gzipFile(t, src)} {
		cfg := testConfig(t)
		if err := restore(ctx, cfg, []string{"--from", from}, io.Discard); err != nil {
			t.Fatal(err)
		}
		if n := liveItems(t, cfg.DBPath); n != 1 {
			t.Errorf("%d items, want 1", n)
		}
		info, err := os.Stat(cfg.DBPath)
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Errorf("mode %v, %v", info.Mode(), err)
		}
		if got := names(t, filepath.Dir(cfg.DBPath)); !reflect.DeepEqual(got, []string{"keepwire.db"}) {
			t.Errorf("directory holds %v", got)
		}
	}
}

func TestRestoreKeepsTheOldVault(t *testing.T) {
	src := filepath.Join(t.TempDir(), "b.db")
	makeVault(t, src)
	cfg := testConfig(t)
	makeVault(t, cfg.DBPath, `INSERT INTO items VALUES ('00000000-0000-4000-8000-00000000000b', 1, 4, 0, '{}', 't')`)

	if err := restore(ctx, cfg, []string{"--from", src}, io.Discard); err == nil || !strings.Contains(err.Error(), "--force") {
		t.Fatalf("without --force: %v", err)
	}
	if n := liveItems(t, cfg.DBPath); n != 2 {
		t.Fatalf("a refused restore changed the vault: %d items", n)
	}
	if err := restore(ctx, cfg, []string{"--from", src, "--force"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	if n := liveItems(t, cfg.DBPath); n != 1 {
		t.Errorf("%d items after the restore, want 1", n)
	}
	kept, _ := filepath.Glob(cfg.DBPath + ".replaced-*")
	if len(kept) != 1 {
		t.Fatalf("old databases kept: %v", kept)
	}
	if n := liveItems(t, kept[0]); n != 2 {
		t.Errorf("the old database has %d items, want 2", n)
	}
}

func TestRestoreReplacesADamagedDatabase(t *testing.T) {
	src := filepath.Join(t.TempDir(), "b.db")
	makeVault(t, src)
	cfg := testConfig(t)
	if err := os.MkdirAll(filepath.Dir(cfg.DBPath), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", "-wal"} {
		if err := os.WriteFile(cfg.DBPath+suffix, bytes.Repeat([]byte("damaged "), 1000), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := restore(ctx, cfg, []string{"--from", src}, io.Discard); err == nil {
		t.Fatal("replaced an unreadable database without --force")
	}
	if err := restore(ctx, cfg, []string{"--from", src, "--force"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	if n := liveItems(t, cfg.DBPath); n != 1 {
		t.Errorf("%d items, want 1", n)
	}
}

func TestRestoreRefusesWhileServerRuns(t *testing.T) {
	src := filepath.Join(t.TempDir(), "b.db")
	makeVault(t, src)
	cfg := testConfig(t)
	st, err := store.Open(ctx, cfg.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	args := []string{"--from", src, "--force"}
	if err := restore(ctx, cfg, args, io.Discard); !errors.Is(err, errServerRunning) {
		t.Errorf("database in use: %v", err)
	}
	st.Close()

	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	cfg.Listen = l.Addr().String()
	if err := restore(ctx, cfg, args, io.Discard); !errors.Is(err, errServerRunning) {
		t.Errorf("address in use: %v", err)
	}
}

// withoutRules turns a table into one with the same data and no constraints, which SQLite calls undamaged.
func withoutRules(table string) string {
	return `CREATE TABLE copy AS SELECT * FROM ` + table + `; DROP TABLE ` + table + `; ALTER TABLE copy RENAME TO ` + table
}

func TestRestoreMakesItsOwnTables(t *testing.T) {
	src := filepath.Join(t.TempDir(), "b.db")
	makeVault(t, src, withoutRules("vault"), withoutRules("items"), `CREATE TABLE extra (x)`, `INSERT INTO meta VALUES ('backup_last_size', '5')`)
	cfg := testConfig(t)
	if err := restore(ctx, cfg, []string{"--from", src}, io.Discard); err != nil {
		t.Fatal(err)
	}
	clean := filepath.Join(t.TempDir(), "clean.db")
	makeVault(t, clean)
	tables := func(path string) (out string) {
		db, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := db.QueryRow(`SELECT group_concat(sql, ';') FROM (SELECT sql FROM sqlite_master ORDER BY name)`).Scan(&out); err != nil {
			t.Fatal(err)
		}
		var size int
		if err := db.QueryRow(`SELECT count(*) FROM meta WHERE key = 'backup_last_size'`).Scan(&size); err != nil || (path == cfg.DBPath && size != 1) {
			t.Errorf("the backup status is lost: %d, %v", size, err)
		}
		return out
	}
	if got, want := tables(cfg.DBPath), tables(clean); got != want {
		t.Errorf("tables:\n%s\nwant:\n%s", got, want)
	}
}

// Two restores within a second want the same name for the old database.
func TestSwapFailsBeforeItChangesAnything(t *testing.T) {
	dir := t.TempDir()
	path, candidate := filepath.Join(dir, "keepwire.db"), filepath.Join(dir, "new.db")
	files := map[string]string{path: "old", path + "-wal": "log", candidate: "new"}
	now := time.Now().UTC()
	for i := range 5 {
		files[path+".replaced-"+now.Add(time.Duration(i)*time.Second).Format("2006-01-02T15-04-05Z")] = "older"
	}
	for name, text := range files {
		if err := os.WriteFile(name, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := swap(candidate, path); !errors.Is(err, os.ErrExist) {
		t.Fatalf("err = %v", err)
	}
	for name, want := range files {
		if got, err := os.ReadFile(name); string(got) != want {
			t.Errorf("%s = %q, %v", name, got, err)
		}
	}
}

func TestRestoreRefusesBadBackups(t *testing.T) {
	dir := t.TempDir()
	file := func(name string, data []byte) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	vault := func(name string, extra ...string) string {
		path := filepath.Join(dir, name)
		makeVault(t, path, extra...)
		return path
	}
	good := vault("good.db")
	packed, err := os.ReadFile(gzipFile(t, good))
	if err != nil {
		t.Fatal(err)
	}
	empty := filepath.Join(dir, "empty.db")
	st, err := store.Open(ctx, empty)
	if err != nil {
		t.Fatal(err)
	}
	st.Close()

	for name, from := range map[string]string{
		"missing":     filepath.Join(dir, "none.db"),
		"not sqlite":  file("text.db", []byte("hello")),
		"cut short":   file("short.db.gz", packed[:len(packed)/2]),
		"no vault":    empty,
		"trigger":     vault("trigger.db", `CREATE TRIGGER t AFTER INSERT ON items BEGIN DELETE FROM items; END`),
		"new schema":  vault("schema.db", `UPDATE meta SET value = '999' WHERE key = 'schema_version'`),
		"no items":    vault("table.db", `DROP TABLE items`),
		"two vaults":  vault("two.db", withoutRules("vault"), `INSERT INTO vault SELECT 2, vault_id, kdf, verifier, wrapped_vault_key, seq, created_at, updated_at FROM vault`),
		"an id twice": vault("twice.db", withoutRules("items"), `INSERT INTO items SELECT id, revision, 1, deleted, envelope, updated_at FROM items WHERE seq = 3`),
		"no settings": "latest",
	} {
		cfg := testConfig(t)
		if err := restore(ctx, cfg, []string{"--from", from}, io.Discard); err == nil {
			t.Errorf("%s: accepted", name)
		}
		if left, _ := os.ReadDir(filepath.Dir(cfg.DBPath)); len(left) != 0 {
			t.Errorf("%s: left %v behind", name, left)
		}
	}

	defer func(n int64) { maxDatabase = n }(maxDatabase)
	maxDatabase = 1000
	if err := restore(ctx, testConfig(t), []string{"--from", good}, io.Discard); err == nil || !strings.Contains(err.Error(), "too large") {
		t.Errorf("size limit: %v", err)
	}
}

type prompts struct{ secretKey, password string }

func (p prompts) ask(_ context.Context, label string) (string, error) {
	if strings.HasPrefix(label, "Secret Key") {
		return p.secretKey, nil
	}
	return p.password, nil
}

func TestExport(t *testing.T) {
	v := loadVectors(t)
	dir := t.TempDir()
	src := filepath.Join(dir, "b.db")
	makeVault(t, src)
	packed := gzipFile(t, src)
	good := prompts{v.SecretKey, v.MasterPassword}

	var log bytes.Buffer
	out := filepath.Join(dir, "out.json")
	args := []string{"--from", packed, "--format", "json", "--out", out}
	if err := (exporter{good.ask, &log}).run(ctx, args); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(out)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("mode %v, %v", info.Mode(), err)
	}
	if !strings.Contains(log.String(), "NOT encrypted") {
		t.Errorf("no warning in %q", log.String())
	}
	raw, _ := os.ReadFile(out)
	var got struct{ Items []any }
	var want any
	if err := errors.Join(json.Unmarshal(raw, &got), json.Unmarshal(v.Item.Plaintext, &want)); err != nil {
		t.Fatal(err)
	}
	if len(got.Items) != 1 || !reflect.DeepEqual(got.Items[0], want) {
		t.Errorf("items = %v, want %v", got.Items, want)
	}
	if err := (exporter{good.ask, io.Discard}).run(ctx, args); err == nil {
		t.Error("overwrote an existing file")
	}

	out = filepath.Join(dir, "out.csv")
	if err := (exporter{good.ask, io.Discard}).run(ctx, []string{"--from", src, "--format", "csv", "--out", out}); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(out)
	rows, err := csv.NewReader(bytes.NewReader(raw)).ReadAll()
	if err != nil || len(rows) != 2 || rows[1][4] != `päss "quoted"` {
		t.Errorf("csv = %q, %v", rows, err)
	}

	for name, p := range map[string]prompts{
		"password":   {v.SecretKey, "wrong"},
		"secret key": {"KW1-0000", v.MasterPassword},
	} {
		out := filepath.Join(dir, "never")
		if err := (exporter{p.ask, io.Discard}).run(ctx, []string{"--from", src, "--format", "json", "--out", out}); err == nil {
			t.Errorf("wrong %s: no error", name)
		}
		if _, err := os.Stat(out); err == nil {
			t.Errorf("wrong %s: wrote a file", name)
		}
	}
}

func TestExportReportsUnreadableItems(t *testing.T) {
	v := loadVectors(t)
	src := filepath.Join(t.TempDir(), "b.db")
	// The right ciphertext under the wrong id is what a tampering server could try.
	makeVault(t, src, `INSERT INTO items SELECT '00000000-0000-4000-8000-00000000000c', revision, 9, 0, envelope, 't' FROM items WHERE deleted = 0`)
	var log bytes.Buffer
	out := filepath.Join(t.TempDir(), "out.json")
	err := (exporter{prompts{v.SecretKey, v.MasterPassword}.ask, &log}).run(ctx, []string{"--from", src, "--format", "json", "--out", out})
	if err == nil || !strings.Contains(log.String(), `"00000000-0000-4000-8000-00000000000c"`) {
		t.Errorf("err = %v, log = %q", err, log.String())
	}
	if raw, err := os.ReadFile(out); err != nil || !bytes.Contains(raw, []byte("alice")) {
		t.Errorf("the readable item is missing: %v", err)
	}
}

func TestRestoreOfARawDatabase(t *testing.T) {
	src := filepath.Join(t.TempDir(), "b.db")
	makeVault(t, src, `INSERT INTO sessions VALUES ('s', x'01', 'old laptop', 't', '9999', '9999')`,
		`INSERT INTO meta VALUES ('setup_token_hash', 'x')`)
	st, err := store.Open(ctx, src)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	// Stays in the -wal file, because the database is still open.
	if _, err := st.DB().Exec(`INSERT INTO items SELECT '00000000-0000-4000-8000-00000000000b', revision, 9, 0, envelope, 't' FROM items WHERE deleted = 0`); err != nil {
		t.Fatal(err)
	}
	cfg := testConfig(t)
	var out bytes.Buffer
	if err := restore(ctx, cfg, []string{"--from", src}, &out); err != nil {
		t.Fatal(err)
	}
	if n := liveItems(t, cfg.DBPath); n != 2 || !strings.Contains(out.String(), "2 items") {
		t.Errorf("%d items, want 2: %s", n, out.String())
	}
	if got := names(t, filepath.Dir(cfg.DBPath)); !reflect.DeepEqual(got, []string{"keepwire.db"}) {
		t.Errorf("files = %v", got)
	}
	db, err := sql.Open("sqlite", cfg.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var left int
	if err := db.QueryRow(`SELECT (SELECT count(*) FROM sessions) + (SELECT count(*) FROM meta WHERE key = 'setup_token_hash')`).Scan(&left); err != nil || left != 0 {
		t.Errorf("%d sessions and setup tokens survived, %v", left, err)
	}
}

func TestRestoreRefusesDamagedRecords(t *testing.T) {
	const tag = `"AAAAAAAAAAAAAAAAAAAAAA=="` // 16 bytes
	for name, damage := range map[string]string{
		"sequence zero":           `UPDATE items SET seq = 0 WHERE deleted = 0`,
		"sequence of the future":  `UPDATE items SET seq = 10 WHERE deleted = 0`,
		"sequence is text":        `UPDATE items SET seq = 'x' WHERE deleted = 0`,
		"revision zero":           `UPDATE items SET revision = 0 WHERE deleted = 0`,
		"no envelope":             `UPDATE items SET envelope = NULL WHERE deleted = 0`,
		"broken JSON":             `UPDATE items SET envelope = '{"v":1' WHERE deleted = 0`,
		"empty envelope":          `UPDATE items SET envelope = '{}' WHERE deleted = 0`,
		"short nonce":             `UPDATE items SET envelope = '{"v":1,"nonce":"AAAA","ct":` + tag + `}' WHERE deleted = 0`,
		"deleted is neither":      `UPDATE items SET deleted = 2 WHERE deleted = 0`,
		"deletion with an item":   `UPDATE items SET deleted = 1 WHERE deleted = 0`,
		"broken deletion":         `UPDATE items SET envelope = 'x' WHERE deleted = 1`,
		"no date":                 `UPDATE items SET updated_at = '' WHERE deleted = 0`,
		"id is no UUID":           `UPDATE items SET id = 'x' WHERE deleted = 0`,
		"vault: counter too low":  `UPDATE vault SET seq = 1`,
		"vault: weak kdf":         `UPDATE vault SET kdf = '{}'`,
		"vault: no key":           `UPDATE vault SET wrapped_vault_key = '{}'`,
		"vault: verifier cut off": `UPDATE vault SET verifier = x'00'`,
	} {
		t.Run(name, func(t *testing.T) {
			src := filepath.Join(t.TempDir(), "b.db")
			makeVault(t, src, damage)
			cfg := testConfig(t)
			makeVault(t, cfg.DBPath)
			err := restore(ctx, cfg, []string{"--from", src, "--force"}, io.Discard)
			if err == nil {
				t.Fatal("accepted")
			}
			if !strings.HasPrefix(name, "vault") && !strings.Contains(err.Error(), "keepwire export") {
				t.Errorf("does not say what to do: %v", err)
			}
			if got := names(t, filepath.Dir(cfg.DBPath)); !reflect.DeepEqual(got, []string{"keepwire.db"}) || liveItems(t, cfg.DBPath) != 1 {
				t.Errorf("the old vault changed: %v", got)
			}
		})
	}
}

// Restore must never refuse what the server itself writes.
func TestRestoreAcceptsWhatTheServerWrites(t *testing.T) {
	v := loadVectors(t)
	src := filepath.Join(t.TempDir(), "b.db")
	st, err := store.Open(ctx, src)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	token, err := st.NewSetupToken(ctx)
	if err != nil {
		t.Fatal(err)
	}
	setup := store.NewVault{ID: v.VaultID, AuthKey: make([]byte, 32)}
	var item store.Envelope
	if err := errors.Join(json.Unmarshal(v.Kdf, &setup.Kdf), json.Unmarshal(v.WrappedVaultKey, &setup.WrappedVaultKey), json.Unmarshal(v.Item.Envelope, &item)); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Setup(ctx, token, setup, "test"); err != nil {
		t.Fatal(err)
	}
	sessions, err := st.Sessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	deletion := store.Envelope{V: 1, Nonce: item.Nonce, Ct: "AAAAAAAAAAAAAAAAAAAAAA=="}
	const second = "00000000-0000-4000-8000-00000000000b"
	for _, w := range []store.ItemWrite{
		{ID: v.Item.ID, Envelope: item},
		{ID: second, Envelope: item},
		{ID: second, BaseRevision: 1, Deleted: true, Envelope: deletion},
	} {
		if _, _, err := st.WriteItems(ctx, sessions[0].ID, []store.ItemWrite{w}); err != nil {
			t.Fatal(err)
		}
	}
	cfg := testConfig(t)
	if err := restore(ctx, cfg, []string{"--from", src}, io.Discard); err != nil {
		t.Fatal(err)
	}
	if n := liveItems(t, cfg.DBPath); n != 1 {
		t.Errorf("%d items, want 1", n)
	}
}

func TestExportSavesWhatRestoreRefuses(t *testing.T) {
	v := loadVectors(t)
	src := filepath.Join(t.TempDir(), "b.db")
	makeVault(t, src, `INSERT INTO items VALUES ('broken', 'x', 4, 0, NULL, 't')`)
	var log bytes.Buffer
	out := filepath.Join(t.TempDir(), "out.json")
	err := (exporter{prompts{v.SecretKey, v.MasterPassword}.ask, &log}).run(ctx, []string{"--from", src, "--format", "json", "--out", out})
	if err == nil || !strings.Contains(log.String(), `"broken"`) {
		t.Errorf("err = %v, log = %q", err, log.String())
	}
	if raw, err := os.ReadFile(out); err != nil || !bytes.Contains(raw, []byte("alice")) {
		t.Errorf("the readable item is missing: %v", err)
	}
}

func TestExportReadsTheLog(t *testing.T) {
	v := loadVectors(t)
	src := filepath.Join(t.TempDir(), "b.db")
	makeVault(t, src)
	st, err := store.Open(ctx, src)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.DB().Exec(`UPDATE items SET deleted = 1, envelope = NULL`); err != nil { // stays in the -wal file
		t.Fatal(err)
	}
	var log bytes.Buffer
	out := filepath.Join(t.TempDir(), "out.json")
	err = (exporter{prompts{v.SecretKey, v.MasterPassword}.ask, &log}).run(ctx, []string{"--from", src, "--format", "json", "--out", out})
	if err != nil || !strings.Contains(log.String(), "Wrote 0 items") {
		t.Errorf("err = %v, log = %q", err, log.String())
	}
}

func TestCSVKeepsFormulaLikeCells(t *testing.T) {
	var out, log bytes.Buffer
	raw := json.RawMessage(`{"name":"=1+1","username":"+65 1234","password":"-@x","urls":["https://a.example","https://b.example"]}`)
	card := json.RawMessage(`{"type":"card","name":"Travel","totp":"","fields":{"number":"4242"}}`)
	if err := (exporter{log: &log}).writeCSV(&out, []json.RawMessage{raw, card}); err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(&out).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"", "=1+1", "https://a.example\nhttps://b.example", "+65 1234", "-@x", "", "", "", "false"}; !reflect.DeepEqual(rows[1], want) {
		t.Errorf("row = %q, want %q", rows[1], want)
	}
	if want := []string{"card", "Travel", "", "", "", "", `{"number":"4242"}`, "", "false"}; !reflect.DeepEqual(rows[2], want) {
		t.Errorf("row = %q, want %q", rows[2], want)
	}
	if !strings.Contains(log.String(), "3 cells") {
		t.Errorf("log = %q", log.String())
	}
}

// TestRealS3 backs up, lists and restores. docs/DEVELOPMENT.md shows how to start the S3 server.
func TestRealS3(t *testing.T) {
	cfg := testConfig(t)
	cfg.R2 = config.R2{
		Endpoint:        os.Getenv("KEEPWIRE_TEST_S3_ENDPOINT"),
		Bucket:          "keepwire-test-recovery",
		AccessKeyID:     os.Getenv("KEEPWIRE_TEST_S3_KEY_ID"),
		SecretAccessKey: os.Getenv("KEEPWIRE_TEST_S3_SECRET"),
	}
	if cfg.R2.Endpoint == "" {
		t.Skip("KEEPWIRE_TEST_S3_ENDPOINT is not set")
	}
	client, err := minio.New(strings.TrimPrefix(cfg.R2.Endpoint, "http://"),
		&minio.Options{Creds: credentials.NewStaticV4(cfg.R2.AccessKeyID, cfg.R2.SecretAccessKey, "")})
	if err != nil {
		t.Fatal(err)
	}
	if err := client.MakeBucket(ctx, cfg.R2.Bucket, minio.MakeBucketOptions{}); err != nil &&
		minio.ToErrorResponse(err).Code != "BucketAlreadyOwnedByYou" {
		t.Fatal(err)
	}

	makeVault(t, cfg.DBPath)
	st, err := store.Open(ctx, cfg.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	err = backup.New(st.DB(), cfg, slog.New(slog.DiscardHandler)).Run(ctx)
	if err := errors.Join(err, st.Close()); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	if err := list(ctx, cfg, &out); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	key, _, _ := strings.Cut(lines[len(lines)-1], " ")
	if !backup.IsKey(key) {
		t.Fatalf("list printed %q", out.String())
	}
	for _, from := range []string{key, "latest"} {
		cfg.DBPath = testConfig(t).DBPath // an empty directory, as on a new server
		if err := restore(ctx, cfg, []string{"--from", from}, io.Discard); err != nil {
			t.Fatal(err)
		}
		if n := liveItems(t, cfg.DBPath); n != 1 {
			t.Errorf("%s: %d items, want 1", from, n)
		}
	}

	if err := restore(ctx, cfg, []string{"--force", "--from", "keepwire/2020-01-01T00-00-00Z.db.gz"}, io.Discard); err == nil {
		t.Error("restored a backup that does not exist")
	}
	cfg.R2.SecretAccessKey = "wrong-secret"
	if err := list(ctx, cfg, io.Discard); err == nil || strings.Contains(err.Error(), "wrong-secret") {
		t.Errorf("wrong credentials: %v", err)
	}
}
