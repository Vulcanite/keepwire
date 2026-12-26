package vaultcrypto

import (
	"crypto/sha256"
	"errors"
	"math/big"
	"strings"
)

// Crockford base32: no I, L, O or U.
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

const (
	keyBytes   = 16
	keyChars   = 26 // 128 bits, padded with two zero bits
	checkChars = 2
)

var errTypo = errors.New("the Secret Key has a typo; check it against your emergency kit")

// ParseSecretKey reads the KW1-... text form. It accepts any case, spacing and dashes.
func ParseSecretKey(text string) ([]byte, error) {
	s := strings.Map(func(r rune) rune {
		if (r >= '0' && r <= '9') || (r >= 'A' && r <= 'Z') {
			return r
		}
		return -1
	}, strings.ToUpper(text))
	s, ok := strings.CutPrefix(s, "KW1")
	if !ok {
		return nil, errors.New("a Secret Key starts with KW1")
	}
	s = strings.NewReplacer("O", "0", "I", "1", "L", "1").Replace(s)
	if len(s) != keyChars+checkChars {
		return nil, errors.New("the Secret Key is incomplete or too long")
	}

	n := new(big.Int)
	for _, c := range s[:keyChars] {
		v := strings.IndexRune(alphabet, c)
		if v < 0 {
			return nil, errors.New("the Secret Key contains an invalid character")
		}
		n.Lsh(n, 5).Or(n, big.NewInt(int64(v)))
	}
	if n.Bit(0) != 0 || n.Bit(1) != 0 {
		return nil, errTypo
	}
	key := n.Rsh(n, 2).FillBytes(make([]byte, keyBytes))
	if checksum(key) != s[keyChars:] {
		return nil, errTypo
	}
	return key, nil
}

// checksum is the first 10 bits of a labelled SHA-256, as two characters.
func checksum(key []byte) string {
	h := sha256.Sum256(append([]byte("keepwire/v1/secret-key-checksum"), key...))
	ten := int(h[0])<<2 | int(h[1])>>6
	return string([]byte{alphabet[ten>>5], alphabet[ten&31]})
}
