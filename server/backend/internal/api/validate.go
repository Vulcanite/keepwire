package api

import (
	"errors"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/Vulcanite/keepwire/server/backend/internal/check"
)

// invalid turns an error from package check into an answer.
func invalid(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, check.ErrTooLarge) {
		return errTooLarge
	}
	return badRequest(err.Error())
}

func parseAuthKey(s string) ([]byte, error) {
	key, ok := check.Base64(s)
	if !ok || len(key) != 32 {
		return nil, badRequest("authKey must be 32 bytes in base64")
	}
	return key, nil
}

func cleanDeviceName(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "Unknown device", nil
	}
	if utf8.RuneCountInString(s) > 100 || strings.ContainsFunc(s, unicode.IsControl) {
		return "", badRequest("deviceName must be at most 100 characters, without control characters")
	}
	return s, nil
}

func parseCount(name, s string) (int64, error) {
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 0 {
		return 0, badRequest(name + " must be a whole number, 0 or more")
	}
	return n, nil
}
