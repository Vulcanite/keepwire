// Package vaultcrypto decrypts a vault with the master password and Secret Key.
//
// The server never uses it: only `keepwire export` does, on the owner's own computer. The format
// is defined in docs/SPEC.md, written by shared/src/crypto.ts and pinned by shared/test/vectors.json.
// There is no encryption here, because Go never needs to write an item.
package vaultcrypto

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"

	"golang.org/x/crypto/argon2"
	"golang.org/x/text/unicode/norm"
)

// ErrWrongKeys means the master password or the Secret Key is wrong, or the vault row was altered.
var ErrWrongKeys = errors.New("wrong master password or Secret Key")

// Kdf holds the Argon2id settings. Salt stays base64 because the AAD uses it in that form.
type Kdf struct {
	Alg         string `json:"alg"`
	MemoryKiB   uint32 `json:"memoryKiB"`
	Iterations  uint32 `json:"iterations"`
	Parallelism uint8  `json:"parallelism"`
	Salt        string `json:"salt"`
}

// Envelope is AES-256-GCM output. Ct ends with the 16-byte tag.
type Envelope struct {
	V     int    `json:"v"`
	Nonce []byte `json:"nonce"`
	Ct    []byte `json:"ct"`
}

// Vault decrypts items.
type Vault struct {
	id      string
	itemKey []byte
}

// Unlock derives the keys and opens the vault key.
func Unlock(password string, secretKey []byte, vaultID string, kdf Kdf, wrapped Envelope) (*Vault, error) {
	_, wrapKey, err := deriveKeys(password, secretKey, kdf)
	if err != nil {
		return nil, err
	}
	aad := fmt.Sprintf("keepwire/v1/vault-key|%s|%s|%d|%d|%d|%s",
		vaultID, kdf.Alg, kdf.MemoryKiB, kdf.Iterations, kdf.Parallelism, kdf.Salt)
	vaultKey, err := open(wrapKey, wrapped, aad)
	if err != nil {
		return nil, ErrWrongKeys
	}
	itemKey, err := hkdf.Key(sha256.New, vaultKey, nil, "keepwire/v1/items", 32)
	if err != nil {
		return nil, err
	}
	return &Vault{id: vaultID, itemKey: itemKey}, nil
}

// Decrypt returns the item's JSON. It fails if the id, revision or data were changed.
func (v *Vault) Decrypt(itemID string, revision int64, env Envelope) ([]byte, error) {
	plain, err := open(v.itemKey, env, fmt.Sprintf("keepwire/v1/item|%s|%s|%d", v.id, itemID, revision))
	return bytes.TrimRight(plain, " "), err
}

func deriveKeys(password string, secretKey []byte, kdf Kdf) (authKey, wrapKey []byte, err error) {
	salt, err := base64.StdEncoding.DecodeString(kdf.Salt)
	// The same limits as assertKdf in shared/src/crypto.ts.
	if err != nil || len(salt) != 16 || kdf.Alg != "argon2id" || kdf.Parallelism != 1 ||
		kdf.MemoryKiB < 64<<10 || kdf.MemoryKiB > 1<<20 || kdf.Iterations < 3 || kdf.Iterations > 20 {
		return nil, nil, errors.New("the vault has unsafe key settings")
	}
	if len(secretKey) != keyBytes {
		return nil, nil, errors.New("the Secret Key must be 16 bytes")
	}
	stretched := argon2.IDKey(norm.NFKC.Bytes([]byte(password)), salt, kdf.Iterations, kdf.MemoryKiB, kdf.Parallelism, 32)
	if authKey, err = hkdf.Key(sha256.New, stretched, secretKey, "keepwire/v1/auth", 32); err != nil {
		return nil, nil, err
	}
	wrapKey, err = hkdf.Key(sha256.New, stretched, secretKey, "keepwire/v1/wrap", 32)
	return authKey, wrapKey, err
}

func open(key []byte, env Envelope, aad string) ([]byte, error) {
	if env.V != 1 {
		return nil, errors.New("written by a newer KeepWire")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(env.Nonce) != gcm.NonceSize() { // Open panics on any other length
		return nil, errors.New("damaged or altered")
	}
	plain, err := gcm.Open(nil, env.Nonce, env.Ct, []byte(aad))
	if err != nil {
		return nil, errors.New("damaged or altered")
	}
	return plain, nil
}
