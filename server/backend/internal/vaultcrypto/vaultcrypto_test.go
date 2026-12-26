package vaultcrypto

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
)

type vectors struct {
	MasterPassword  string   `json:"masterPassword"`
	SecretKey       string   `json:"secretKey"`
	SecretKeyBytes  []byte   `json:"secretKeyBytes"`
	Kdf             Kdf      `json:"kdf"`
	VaultID         string   `json:"vaultId"`
	AuthKey         []byte   `json:"authKey"`
	WrapKey         []byte   `json:"wrapKey"`
	WrappedVaultKey Envelope `json:"wrappedVaultKey"`
	Item            struct {
		ID        string          `json:"id"`
		Revision  int64           `json:"revision"`
		Plaintext json.RawMessage `json:"plaintext"`
		Envelope  Envelope        `json:"envelope"`
	} `json:"item"`
}

func load(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile("../../../../shared/test/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func flip(b []byte) []byte {
	out := bytes.Clone(b)
	out[len(out)/2] ^= 1
	return out
}

func TestVectors(t *testing.T) {
	v := load(t)
	key, err := ParseSecretKey(v.SecretKey)
	if err != nil || !bytes.Equal(key, v.SecretKeyBytes) {
		t.Fatalf("ParseSecretKey = %x, %v", key, err)
	}
	auth, wrap, err := deriveKeys(v.MasterPassword, key, v.Kdf)
	if err != nil || !bytes.Equal(auth, v.AuthKey) || !bytes.Equal(wrap, v.WrapKey) {
		t.Fatalf("deriveKeys: auth %x wrap %x err %v", auth, wrap, err)
	}
	vault, err := Unlock(v.MasterPassword, key, v.VaultID, v.Kdf, v.WrappedVaultKey)
	if err != nil {
		t.Fatal(err)
	}

	plain, err := vault.Decrypt(v.Item.ID, v.Item.Revision, v.Item.Envelope)
	if err != nil {
		t.Fatal(err)
	}
	var got, want any
	if err := errors.Join(json.Unmarshal(plain, &got), json.Unmarshal(v.Item.Plaintext, &want)); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("item = %v, want %v", got, want)
	}

	// Everything the AAD or the tag covers must fail when changed.
	tampered, badNonce, badVersion := v.Item.Envelope, v.Item.Envelope, v.Item.Envelope
	tampered.Ct = flip(tampered.Ct)
	badNonce.Nonce = badNonce.Nonce[:8]
	badVersion.V = 2
	for name, c := range map[string]struct {
		id  string
		rev int64
		env Envelope
	}{
		"revision":    {v.Item.ID, v.Item.Revision + 1, v.Item.Envelope},
		"id":          {v.VaultID, v.Item.Revision, v.Item.Envelope},
		"ciphertext":  {v.Item.ID, v.Item.Revision, tampered},
		"nonce size":  {v.Item.ID, v.Item.Revision, badNonce},
		"version":     {v.Item.ID, v.Item.Revision, badVersion},
		"no envelope": {v.Item.ID, v.Item.Revision, Envelope{V: 1}},
	} {
		if plain, err := vault.Decrypt(c.id, c.rev, c.env); err == nil || len(plain) != 0 {
			t.Errorf("wrong %s: got %q, %v", name, plain, err)
		}
	}
}

func TestUnlockRejectsWrongKeys(t *testing.T) {
	v := load(t)
	tampered := v.WrappedVaultKey
	tampered.Ct = flip(tampered.Ct)
	for name, c := range map[string]struct {
		password string
		key      []byte
		vaultID  string
		wrapped  Envelope
	}{
		"password":    {v.MasterPassword + "x", v.SecretKeyBytes, v.VaultID, v.WrappedVaultKey},
		"secret key":  {v.MasterPassword, flip(v.SecretKeyBytes), v.VaultID, v.WrappedVaultKey},
		"vault id":    {v.MasterPassword, v.SecretKeyBytes, v.Item.ID, v.WrappedVaultKey},
		"wrapped key": {v.MasterPassword, v.SecretKeyBytes, v.VaultID, tampered},
	} {
		if _, err := Unlock(c.password, c.key, c.vaultID, v.Kdf, c.wrapped); !errors.Is(err, ErrWrongKeys) {
			t.Errorf("wrong %s: err = %v", name, err)
		}
	}
}

func TestUnlockRefusesUnsafeKdf(t *testing.T) {
	v := load(t)
	for name, change := range map[string]func(*Kdf){
		"algorithm":     func(k *Kdf) { k.Alg = "argon2i" },
		"little memory": func(k *Kdf) { k.MemoryKiB = 1024 },
		"huge memory":   func(k *Kdf) { k.MemoryKiB = 1 << 21 },
		"few passes":    func(k *Kdf) { k.Iterations = 1 },
		"many passes":   func(k *Kdf) { k.Iterations = 1000 },
		"lanes":         func(k *Kdf) { k.Parallelism = 4 },
		"short salt":    func(k *Kdf) { k.Salt = base64.StdEncoding.EncodeToString(make([]byte, 8)) },
		"salt encoding": func(k *Kdf) { k.Salt = "!" },
	} {
		kdf := v.Kdf
		change(&kdf)
		if _, err := Unlock(v.MasterPassword, v.SecretKeyBytes, v.VaultID, kdf, v.WrappedVaultKey); err == nil || errors.Is(err, ErrWrongKeys) {
			t.Errorf("%s: err = %v, want refusal before any work", name, err)
		}
	}
}

func TestParseSecretKey(t *testing.T) {
	v := load(t)
	loose := " " + strings.ToLower(strings.ReplaceAll(v.SecretKey, "-", " ")) + "\n"
	loose = strings.Replace(loose, "0", "o", 1)
	if key, err := ParseSecretKey(loose); err != nil || !bytes.Equal(key, v.SecretKeyBytes) {
		t.Errorf("loose form: %x, %v", key, err)
	}
	last := v.SecretKey[len(v.SecretKey)-1:]
	for name, text := range map[string]string{
		"empty":     "",
		"no prefix": strings.TrimPrefix(v.SecretKey, "KW1-"),
		"short":     v.SecretKey[:len(v.SecretKey)-1],
		"long":      v.SecretKey + "0",
		"swapped":   strings.Replace(v.SecretKey, "208H", "280H", 1),
		"checksum":  strings.TrimSuffix(v.SecretKey, last) + "Z",
		"letter U":  strings.Replace(v.SecretKey, "208H", "20UH", 1),
	} {
		if _, err := ParseSecretKey(text); err == nil {
			t.Errorf("%s: accepted %q", name, text)
		}
	}
}
