// Package check tells whether data has the form that clients write. The API uses it for requests, and
// the recovery tool for backups.
package check

import (
	"encoding/base64"
	"errors"
	"regexp"
	"strings"

	"github.com/Vulcanite/keepwire/server/backend/internal/store"
)

const (
	gcmNonce = 12
	gcmTag   = 16
	MaxCt    = 256 << 10
)

// ErrTooLarge means that an envelope holds more than any client writes.
var ErrTooLarge = errors.New("the envelope is too large")

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// UUID accepts the lowercase form only.
func UUID(name, s string) error {
	if !uuidPattern.MatchString(s) {
		return errors.New(name + " must be a lowercase UUID")
	}
	return nil
}

// Base64 accepts only the one canonical form: key settings are authenticated as text.
func Base64(s string) ([]byte, bool) {
	if strings.ContainsAny(s, "\r\n") { // Go ignores these
		return nil, false
	}
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	return b, err == nil
}

// Envelope checks the form of an encrypted item.
func Envelope(e store.Envelope) error {
	if e.V != 1 {
		return errors.New("envelope version must be 1")
	}
	if nonce, ok := Base64(e.Nonce); !ok || len(nonce) != gcmNonce {
		return errors.New("envelope nonce must be 12 bytes in base64")
	}
	ct, ok := Base64(e.Ct)
	if !ok || len(ct) < gcmTag {
		return errors.New("envelope ct must be at least 16 bytes in base64")
	}
	if len(ct) > MaxCt {
		return ErrTooLarge
	}
	return nil
}

// Deletion wants the encryption of nothing, which is only a tag.
func Deletion(e store.Envelope) error {
	if err := Envelope(e); err != nil {
		return err
	}
	if ct, _ := Base64(e.Ct); len(ct) != gcmTag {
		return errors.New("the envelope of a deletion must be empty inside")
	}
	return nil
}

// WrappedKey checks the form of the encrypted vault key.
func WrappedKey(e store.Envelope) error {
	if err := Envelope(e); err != nil {
		return err
	}
	if ct, _ := Base64(e.Ct); len(ct) != 32+gcmTag {
		return errors.New("wrappedVaultKey must hold a 32-byte key")
	}
	return nil
}

// Kdf has the same limits as shared/src/crypto.ts.
func Kdf(k store.Kdf) error {
	salt, ok := Base64(k.Salt)
	if !ok || len(salt) != 16 {
		return errors.New("kdf salt must be 16 bytes in base64")
	}
	if k.Alg != "argon2id" || k.Parallelism != 1 ||
		k.MemoryKiB < 65536 || k.MemoryKiB > 1048576 ||
		k.Iterations < 3 || k.Iterations > 20 {
		return errors.New("kdf settings are too weak or not supported")
	}
	return nil
}
