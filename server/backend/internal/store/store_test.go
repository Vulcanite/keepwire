package store

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

var (
	ctx  = context.Background()
	key1 = []byte("11111111111111111111111111111111")
	key2 = []byte("22222222222222222222222222222222")
	env  = Envelope{V: 1, Nonce: "bm9uY2Vub25jZTEy", Ct: "Y2lwaGVydGV4dA=="}
)

func open(t *testing.T) *Store {
	t.Helper()
	s, err := Open(ctx, filepath.Join(t.TempDir(), "data?100%", "keepwire.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func openWithVault(t *testing.T) (*Store, Login) {
	t.Helper()
	s := open(t)
	token, err := s.EnsureSetupToken(ctx)
	if err != nil {
		t.Fatal(err)
	}
	login, err := s.Setup(ctx, token, NewVault{ID: "v", AuthKey: key1, WrappedVaultKey: env}, "test")
	if err != nil {
		t.Fatal(err)
	}
	return s, login
}

func TestFileModes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "new", "keepwire.db")
	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for p, want := range map[string]os.FileMode{
		filepath.Dir(path): 0o700, path: 0o600, path + "-wal": 0o600, path + "-shm": 0o600,
	} {
		info, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if got := info.Mode().Perm(); got != want {
			t.Errorf("%s has mode %o, want %o", filepath.Base(p), got, want)
		}
	}
}

func TestPragmas(t *testing.T) {
	s := open(t)
	for pragma, want := range map[string]string{
		"journal_mode": "wal", "synchronous": "2", "foreign_keys": "1", "busy_timeout": "5000", "secure_delete": "1",
	} {
		var got string
		if err := s.db.QueryRow("PRAGMA " + pragma).Scan(&got); err != nil || got != want {
			t.Errorf("%s = %q, %v, want %q", pragma, got, err, want)
		}
	}
}

func TestReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "keepwire.db")
	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	if s, err = Open(ctx, path); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`UPDATE meta SET value = '2' WHERE key = 'schema_version'`); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if _, err = Open(ctx, path); err == nil {
		t.Error("opened a database with a newer schema")
	}
}

func TestSetupToken(t *testing.T) {
	s := open(t)
	first, err := s.EnsureSetupToken(ctx)
	if err != nil || first == "" {
		t.Fatalf("got %q, %v", first, err)
	}
	if again, err := s.EnsureSetupToken(ctx); err != nil || again != "" {
		t.Errorf("a second start made token %q, %v", again, err)
	}
	second, err := s.NewSetupToken(ctx)
	if err != nil {
		t.Fatal(err)
	}
	v := NewVault{ID: "v", AuthKey: key1}
	if _, err := s.Setup(ctx, first, v, ""); !errors.Is(err, ErrBadSetupToken) {
		t.Errorf("the replaced token gave %v", err)
	}
	if _, err := s.Setup(ctx, second, v, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := s.NewSetupToken(ctx); !errors.Is(err, ErrInitialized) {
		t.Errorf("a token for a full vault gave %v", err)
	}
	var left int
	s.db.QueryRow(`SELECT count(*) FROM meta WHERE key = 'setup_token_hash'`).Scan(&left)
	if left != 0 {
		t.Error("the used setup token is still stored")
	}
}

// race runs fn n times at once and returns how many calls succeeded.
func race(t *testing.T, n int, expected error, fn func(i int) error) int {
	t.Helper()
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() { errs[i] = fn(i) })
	}
	wg.Wait()
	won := 0
	for _, err := range errs {
		if err == nil {
			won++
		} else if !errors.Is(err, expected) {
			if _, conflict := errors.AsType[*ConflictError](err); !conflict || expected != nil {
				t.Errorf("unexpected error: %v", err)
			}
		}
	}
	return won
}

func TestRacingSetups(t *testing.T) {
	s := open(t)
	token, err := s.EnsureSetupToken(ctx)
	if err != nil {
		t.Fatal(err)
	}
	won := race(t, 8, ErrInitialized, func(i int) error {
		_, err := s.Setup(ctx, token, NewVault{ID: fmt.Sprint(i), AuthKey: key1}, "")
		return err
	})
	if won != 1 {
		t.Errorf("%d setups succeeded", won)
	}
}

func sessionID(t *testing.T, s *Store, login Login) string {
	t.Helper()
	me, err := s.Authenticate(ctx, login.Token)
	if err != nil {
		t.Fatal(err)
	}
	return me.ID
}

func TestRacingWriters(t *testing.T) {
	s, owner := openWithVault(t)
	me := sessionID(t, s, owner)
	for rev := range int64(5) {
		won := race(t, 8, nil, func(int) error {
			_, _, err := s.WriteItems(ctx, me, []ItemWrite{{ID: "a", BaseRevision: rev, Envelope: env}})
			return err
		})
		if won != 1 {
			t.Fatalf("%d writers got revision %d", won, rev+1)
		}
	}
	won := race(t, 20, nil, func(i int) error {
		_, _, err := s.WriteItems(ctx, me, []ItemWrite{{ID: fmt.Sprint("n", i), Envelope: env}})
		return err
	})
	if won != 20 {
		t.Fatalf("only %d of 20 independent writes succeeded", won)
	}
	seq, err := s.EachItem(ctx, 0, func(ItemRecord) error { return nil })
	if err != nil || seq != 25 {
		t.Errorf("seq = %d, %v, want 25", seq, err)
	}
}

func TestPasswordChangeRacesLogin(t *testing.T) {
	s, owner := openWithVault(t)
	me, err := s.Authenticate(ctx, owner.Token)
	if err != nil {
		t.Fatal(err)
	}
	race(t, 9, ErrBadCredentials, func(i int) error {
		if i == 0 {
			return s.ChangePassword(ctx, me.ID, KeyChange{Current: key1, AuthKey: key2, WrappedVaultKey: env})
		}
		_, err := s.Login(ctx, key1, "old password")
		return err
	})
	sessions, err := s.Sessions(ctx)
	if err != nil || len(sessions) != 1 || sessions[0].ID != me.ID {
		t.Errorf("sessions left: %+v, %v", sessions, err)
	}
}

func TestVaultIsFull(t *testing.T) {
	s, owner := openWithVault(t)
	me := sessionID(t, s, owner)
	_, err := s.db.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
		INSERT INTO items SELECT 'x' || i, 1, i, 0, '{}', '' FROM n`, maxLiveItems)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`UPDATE vault SET seq = ?`, maxLiveItems); err != nil {
		t.Fatal(err)
	}
	add := []ItemWrite{{ID: "new", Envelope: env}}
	if _, _, err := s.WriteItems(ctx, me, add); !errors.Is(err, ErrFull) {
		t.Errorf("adding to a full vault gave %v", err)
	}
	if _, _, err := s.WriteItems(ctx, me, []ItemWrite{{ID: "x1", BaseRevision: 1, Envelope: env}}); err != nil {
		t.Errorf("editing in a full vault gave %v", err)
	}
	if _, _, err := s.WriteItems(ctx, me, []ItemWrite{{ID: "x2", BaseRevision: 1, Deleted: true, Envelope: env}}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.WriteItems(ctx, me, add); err != nil {
		t.Errorf("adding after a delete gave %v", err)
	}
}

func TestSessionExpiry(t *testing.T) {
	s, login := openWithVault(t)
	start := time.Now()
	after := func(d time.Duration) error {
		s.Now = func() time.Time { return start.Add(d) }
		_, err := s.Authenticate(ctx, login.Token)
		return err
	}
	// Used every 50 minutes, it lasts until 12 hours.
	for d := 50 * time.Minute; d < 12*time.Hour; d += 50 * time.Minute {
		if err := after(d); err != nil {
			t.Fatalf("after %v: %v", d, err)
		}
	}
	if err := after(12*time.Hour + time.Second); !errors.Is(err, ErrNoSession) {
		t.Errorf("after 12 hours: %v", err)
	}

	start = start.Add(24 * time.Hour)
	s.Now = func() time.Time { return start }
	var err error
	if login, err = s.Login(ctx, key1, ""); err != nil {
		t.Fatal(err)
	}
	var rows int
	s.db.QueryRow(`SELECT count(*) FROM sessions`).Scan(&rows)
	if rows != 1 {
		t.Errorf("%d session rows, the expired one was not purged", rows)
	}
	if err := after(59 * time.Minute); err != nil {
		t.Errorf("idle for 59 minutes: %v", err)
	}
	if err := after((59 + 61) * time.Minute); !errors.Is(err, ErrNoSession) {
		t.Errorf("idle for 61 minutes: %v", err)
	}
}

func TestLastSeenIsNotSavedEveryTime(t *testing.T) {
	s, login := openWithVault(t)
	start := time.Now()
	lastSeen := func(d time.Duration) string {
		s.Now = func() time.Time { return start.Add(d) }
		if _, err := s.Authenticate(ctx, login.Token); err != nil {
			t.Fatal(err)
		}
		var got string
		s.db.QueryRow(`SELECT last_seen_at FROM sessions`).Scan(&got)
		return got
	}
	first := lastSeen(0)
	if lastSeen(30*time.Second) != first {
		t.Error("saved again after 30 seconds")
	}
	if lastSeen(2*time.Minute) == first {
		t.Error("not saved after 2 minutes")
	}
}

func TestTokenIsNotStored(t *testing.T) {
	s, login := openWithVault(t)
	var n int
	err := s.db.QueryRow(`SELECT count(*) FROM sessions WHERE instr(token_hash, ?) OR id = ?`, login.Token, login.Token).Scan(&n)
	if err != nil || n != 0 {
		t.Errorf("found the token in %d rows, %v", n, err)
	}
}
