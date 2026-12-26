package store

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"errors"
	"time"
)

const (
	sessionLifetime = 12 * time.Hour
	sessionIdle     = 60 * time.Minute
	// Saving last_seen_at on every request would mean a disk sync for every request.
	lastSeenEvery = time.Minute
)

// Login is a new session. Token is not stored and cannot be read again.
type Login struct {
	Token     string
	ExpiresAt string
	Vault     Vault
}

type Session struct {
	ID         string
	DeviceName string
	CreatedAt  string
	LastSeenAt string
	ExpiresAt  string
}

// Login checks authKey and starts a session in one transaction, so a password change at the same
// moment cannot leave behind a session opened with the old password.
func (s *Store) Login(ctx context.Context, authKey []byte, deviceName string) (Login, error) {
	var login Login
	err := s.write(ctx, func(tx *sql.Tx) error {
		v, err := getVault(ctx, tx)
		if err != nil {
			return err
		}
		if err := v.check(authKey); err != nil {
			return err
		}
		login, err = s.newSession(ctx, tx, deviceName)
		return err
	})
	return login, err
}

func (s *Store) newSession(ctx context.Context, tx *sql.Tx, deviceName string) (Login, error) {
	v, err := getVault(ctx, tx)
	if err != nil {
		return Login{}, err
	}
	now := s.Now()
	if _, err := tx.Exec(`DELETE FROM sessions WHERE expires_at <= ? OR last_seen_at <= ?`,
		stamp(now), stamp(now.Add(-sessionIdle))); err != nil {
		return Login{}, err
	}
	raw := make([]byte, 32)
	rand.Read(raw)
	token := base64.RawURLEncoding.EncodeToString(raw)
	expires := stamp(now.Add(sessionLifetime))
	_, err = tx.Exec(`INSERT INTO sessions (id, token_hash, device_name, created_at, last_seen_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?)`, rand.Text(), hash(token), deviceName, stamp(now), stamp(now), expires)
	return Login{Token: token, ExpiresAt: expires, Vault: v}, err
}

// Authenticate returns the live session for token, or ErrNoSession.
func (s *Store) Authenticate(ctx context.Context, token string) (Session, error) {
	want := hash(token)
	var found Session
	err := s.eachSession(ctx, func(sess Session, tokenHash []byte) {
		if subtle.ConstantTimeCompare(tokenHash, want) == 1 {
			found = sess
		}
	})
	if err != nil {
		return Session{}, err
	}
	if found.ID == "" {
		return Session{}, ErrNoSession
	}
	now := s.Now()
	if found.LastSeenAt <= stamp(now.Add(-lastSeenEvery)) {
		_, err = s.db.ExecContext(ctx, `UPDATE sessions SET last_seen_at = ? WHERE id = ?`, stamp(now), found.ID)
	}
	return found, err
}

// checkSession fails if the session was ended after Authenticate, while the request was still arriving.
// Without this, an item under the old vault key could be saved just after the Secret Key was replaced.
func checkSession(tx *sql.Tx, id string) error {
	var found int
	err := tx.QueryRow(`SELECT 1 FROM sessions WHERE id = ?`, id).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNoSession
	}
	return err
}

// Sessions returns the live sessions, oldest first.
func (s *Store) Sessions(ctx context.Context) ([]Session, error) {
	var out []Session
	err := s.eachSession(ctx, func(sess Session, _ []byte) { out = append(out, sess) })
	return out, err
}

func (s *Store) eachSession(ctx context.Context, fn func(sess Session, tokenHash []byte)) error {
	now := s.Now()
	rows, err := s.db.QueryContext(ctx, `SELECT id, token_hash, device_name, created_at, last_seen_at, expires_at
		FROM sessions WHERE expires_at > ? AND last_seen_at > ? ORDER BY created_at`,
		stamp(now), stamp(now.Add(-sessionIdle)))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var sess Session
		var tokenHash []byte
		if err := rows.Scan(&sess.ID, &tokenHash, &sess.DeviceName, &sess.CreatedAt, &sess.LastSeenAt, &sess.ExpiresAt); err != nil {
			return err
		}
		fn(sess, tokenHash)
	}
	return rows.Err()
}

// EndSession deletes a session, or returns ErrNotFound.
func (s *Store) EndSession(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n > 0 {
		return err
	}
	return ErrNotFound
}
