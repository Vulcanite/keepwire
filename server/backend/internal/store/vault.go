package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
)

// Kdf and Envelope match shared/src/types.ts.
type Kdf struct {
	Alg         string `json:"alg"`
	MemoryKiB   int    `json:"memoryKiB"`
	Iterations  int    `json:"iterations"`
	Parallelism int    `json:"parallelism"`
	Salt        string `json:"salt"`
}

type Envelope struct {
	V     int    `json:"v"`
	Nonce string `json:"nonce"`
	Ct    string `json:"ct"`
}

type Vault struct {
	ID              string
	Kdf             Kdf
	WrappedVaultKey Envelope

	verifier []byte
}

func verifierFor(authKey []byte) []byte {
	h := sha256.New()
	h.Write([]byte("keepwire/v1/verifier"))
	h.Write(authKey)
	return h.Sum(nil)
}

func (v Vault) check(authKey []byte) error {
	if subtle.ConstantTimeCompare(v.verifier, verifierFor(authKey)) != 1 {
		return ErrBadCredentials
	}
	return nil
}

type querier interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func (s *Store) Vault(ctx context.Context) (Vault, error) { return getVault(ctx, s.db) }

func getVault(ctx context.Context, q querier) (Vault, error) {
	var v Vault
	var kdf, wrapped []byte
	err := q.QueryRowContext(ctx, `SELECT vault_id, kdf, verifier, wrapped_vault_key FROM vault`).
		Scan(&v.ID, &kdf, &v.verifier, &wrapped)
	if errors.Is(err, sql.ErrNoRows) {
		return Vault{}, ErrNotInitialized
	}
	if err != nil {
		return Vault{}, err
	}
	return v, errors.Join(json.Unmarshal(kdf, &v.Kdf), json.Unmarshal(wrapped, &v.WrappedVaultKey))
}

// EnsureSetupToken returns a new setup token if the vault is empty and has none yet, else "".
func (s *Store) EnsureSetupToken(ctx context.Context) (string, error) {
	return s.setupToken(ctx, `INSERT INTO meta (key, value) VALUES ('setup_token_hash', ?) ON CONFLICT DO NOTHING`)
}

// NewSetupToken replaces the setup token. It returns ErrInitialized once the vault is set up.
func (s *Store) NewSetupToken(ctx context.Context) (string, error) {
	token, err := s.setupToken(ctx, `INSERT OR REPLACE INTO meta (key, value) VALUES ('setup_token_hash', ?)`)
	if err == nil && token == "" {
		err = ErrInitialized
	}
	return token, err
}

func (s *Store) setupToken(ctx context.Context, insert string) (string, error) {
	token := rand.Text()
	err := s.write(ctx, func(tx *sql.Tx) error {
		_, err := getVault(ctx, tx)
		if err == nil {
			token = ""
			return nil
		}
		if !errors.Is(err, ErrNotInitialized) {
			return err
		}
		res, err := tx.Exec(insert, hex.EncodeToString(hash(token)))
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n == 0 {
			token = ""
			return err
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	return token, nil
}

type NewVault struct {
	ID              string
	Kdf             Kdf
	AuthKey         []byte
	WrappedVaultKey Envelope
}

// Setup creates the vault, uses up the setup token and logs the device in, all or nothing.
func (s *Store) Setup(ctx context.Context, setupToken string, v NewVault, deviceName string) (Login, error) {
	kdf, wrapped, err := marshalKeys(v.Kdf, v.WrappedVaultKey)
	if err != nil {
		return Login{}, err
	}
	var login Login
	err = s.write(ctx, func(tx *sql.Tx) error {
		if _, err := getVault(ctx, tx); !errors.Is(err, ErrNotInitialized) {
			if err == nil {
				err = ErrInitialized
			}
			return err
		}
		var want string
		err := tx.QueryRow(`SELECT value FROM meta WHERE key = 'setup_token_hash'`).Scan(&want)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if subtle.ConstantTimeCompare([]byte(want), []byte(hex.EncodeToString(hash(setupToken)))) != 1 {
			return ErrBadSetupToken
		}
		now := stamp(s.Now())
		if _, err := tx.Exec(`INSERT INTO vault (id, vault_id, kdf, verifier, wrapped_vault_key, seq, created_at, updated_at)
			VALUES (1, ?, ?, ?, ?, 0, ?, ?)`, v.ID, kdf, verifierFor(v.AuthKey), wrapped, now, now); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM meta WHERE key = 'setup_token_hash'`); err != nil {
			return err
		}
		login, err = s.newSession(ctx, tx, deviceName)
		return err
	})
	return login, err
}

// KeyChange replaces what is needed to log in and to unlock.
type KeyChange struct {
	Current         []byte // the login key until now
	Kdf             Kdf
	AuthKey         []byte
	WrappedVaultKey Envelope
}

// ChangePassword swaps the keys if c.Current is right, and ends every session except the caller's.
func (s *Store) ChangePassword(ctx context.Context, session string, c KeyChange) error {
	return s.write(ctx, func(tx *sql.Tx) error { return s.changeKeys(ctx, tx, session, c) })
}

// Rekey also replaces every item, because the client encrypted them all under a new vault key.
// It does all of it or nothing. seq is the vault as the client saw it, so no change can get lost.
func (s *Store) Rekey(ctx context.Context, session string, c KeyChange, seq int64, writes []ItemWrite) (newSeq int64, records []ItemRecord, err error) {
	err = s.write(ctx, func(tx *sql.Tx) error {
		if err := s.changeKeys(ctx, tx, session, c); err != nil {
			return err
		}
		var now int64
		if err := tx.QueryRow(`SELECT seq FROM vault`).Scan(&now); err != nil {
			return err
		}
		if now != seq {
			return ErrVaultChanged
		}
		newSeq = seq
		if len(writes) > 0 {
			if newSeq, records, err = s.writeItems(tx, writes); err != nil {
				return err
			}
		}
		// An item left out would stay under the old key, and nobody could read it again.
		var forgotten int
		if err := tx.QueryRow(`SELECT count(*) FROM items WHERE deleted = 0 AND seq <= ?`, seq).Scan(&forgotten); err != nil {
			return err
		}
		if forgotten > 0 {
			return ErrVaultChanged
		}
		return nil
	})
	return newSeq, records, err
}

func (s *Store) changeKeys(ctx context.Context, tx *sql.Tx, session string, c KeyChange) error {
	if err := checkSession(tx, session); err != nil {
		return err
	}
	kdf, wrapped, err := marshalKeys(c.Kdf, c.WrappedVaultKey)
	if err != nil {
		return err
	}
	v, err := getVault(ctx, tx)
	if err != nil {
		return err
	}
	if err := v.check(c.Current); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE vault SET kdf = ?, verifier = ?, wrapped_vault_key = ?, updated_at = ?`,
		kdf, verifierFor(c.AuthKey), wrapped, stamp(s.Now())); err != nil {
		return err
	}
	_, err = tx.Exec(`DELETE FROM sessions WHERE id <> ?`, session)
	return err
}

func marshalKeys(kdf Kdf, wrapped Envelope) (string, string, error) {
	k, err := json.Marshal(kdf)
	if err != nil {
		return "", "", err
	}
	w, err := json.Marshal(wrapped)
	return string(k), string(w), err
}

func hash(token string) []byte {
	h := sha256.Sum256([]byte(token))
	return h[:]
}
