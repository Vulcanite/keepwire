package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

const maxLiveItems = 10_000

// ItemRecord matches shared/src/types.ts. Envelope stays as the stored JSON.
type ItemRecord struct {
	ID        string          `json:"id"`
	Revision  int64           `json:"revision"`
	Seq       int64           `json:"seq"`
	Deleted   bool            `json:"deleted"`
	Envelope  json.RawMessage `json:"envelope"`
	UpdatedAt string          `json:"updatedAt"`
}

type ItemWrite struct {
	ID           string
	BaseRevision int64
	Deleted      bool
	Envelope     Envelope // for a deletion, the client's proof that it asked for it
}

// ConflictError means a write was based on another revision than the stored one.
type ConflictError struct {
	Current *ItemRecord // nil if there is no such item
}

func (*ConflictError) Error() string { return "the item was changed somewhere else" }

const itemColumns = `id, revision, seq, deleted, envelope, updated_at`

func scanItem(scan func(...any) error) (ItemRecord, error) {
	var r ItemRecord
	err := scan(&r.ID, &r.Revision, &r.Seq, &r.Deleted, (*[]byte)(&r.Envelope), &r.UpdatedAt)
	return r, err
}

// EachItem calls fn for every record with seq > since, in seq order, and returns the vault's seq.
// It goes row by row because a full vault does not fit in a small server's memory.
func (s *Store) EachItem(ctx context.Context, since int64, fn func(ItemRecord) error) (int64, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	var seq int64
	if err := tx.QueryRow(`SELECT seq FROM vault`).Scan(&seq); err != nil {
		return 0, err
	}
	rows, err := tx.Query(`SELECT `+itemColumns+` FROM items WHERE seq > ? ORDER BY seq`, since)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	for rows.Next() {
		r, err := scanItem(rows.Scan)
		if err != nil {
			return 0, err
		}
		if err := fn(r); err != nil {
			return 0, err
		}
	}
	return seq, rows.Err()
}

// WriteItems applies every write or none, and returns the vault's new seq with the new records.
func (s *Store) WriteItems(ctx context.Context, session string, writes []ItemWrite) (seq int64, records []ItemRecord, err error) {
	err = s.write(ctx, func(tx *sql.Tx) error {
		if err := checkSession(tx, session); err != nil {
			return err
		}
		seq, records, err = s.writeItems(tx, writes)
		return err
	})
	return seq, records, err
}

func (s *Store) writeItems(tx *sql.Tx, writes []ItemWrite) (seq int64, records []ItemRecord, err error) {
	records = make([]ItemRecord, 0, len(writes))
	grew := false
	for _, w := range writes {
		cur, err := getItem(tx, w.ID)
		if err != nil {
			return 0, nil, err
		}
		if (cur == nil && w.BaseRevision != 0) || (cur != nil && w.BaseRevision != cur.Revision) {
			return 0, nil, &ConflictError{Current: cur}
		}
		grew = grew || (!w.Deleted && (cur == nil || cur.Deleted))
		env, err := json.Marshal(w.Envelope)
		if err != nil {
			return 0, nil, err
		}
		r, err := s.putRecord(tx, ItemRecord{ID: w.ID, Revision: w.BaseRevision + 1, Deleted: w.Deleted, Envelope: env})
		if err != nil {
			return 0, nil, err
		}
		records = append(records, r)
		seq = r.Seq
	}
	if !grew {
		return seq, records, nil
	}
	var live int
	if err := tx.QueryRow(`SELECT count(*) FROM items WHERE deleted = 0`).Scan(&live); err != nil {
		return 0, nil, err
	}
	if live > maxLiveItems {
		return 0, nil, ErrFull
	}
	return seq, records, nil
}

// getItem returns nil if there is no such item.
func getItem(tx *sql.Tx, id string) (*ItemRecord, error) {
	r, err := scanItem(tx.QueryRow(`SELECT `+itemColumns+` FROM items WHERE id = ?`, id).Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &r, err
}

// putRecord stores r with the next seq.
func (s *Store) putRecord(tx *sql.Tx, r ItemRecord) (ItemRecord, error) {
	r.UpdatedAt = stamp(s.Now())
	if err := tx.QueryRow(`UPDATE vault SET seq = seq + 1, updated_at = ? RETURNING seq`, r.UpdatedAt).Scan(&r.Seq); err != nil {
		return r, err
	}
	_, err := tx.Exec(`INSERT INTO items (`+itemColumns+`) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, seq = excluded.seq,
			deleted = excluded.deleted, envelope = excluded.envelope, updated_at = excluded.updated_at`,
		r.ID, r.Revision, r.Seq, r.Deleted, string(r.Envelope), r.UpdatedAt)
	return r, err
}
