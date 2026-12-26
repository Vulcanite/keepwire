// Package config reads settings from the environment. See docs/SPEC.md.
package config

import (
	"cmp"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
)

type R2 struct {
	Endpoint, Bucket, AccessKeyID, SecretAccessKey string
}

// Configured reports whether every backup setting is present.
func (r R2) Configured() bool {
	return r.Endpoint != "" && r.Bucket != "" && r.AccessKeyID != "" && r.SecretAccessKey != ""
}

type Config struct {
	Listen      string
	Hosts       []string
	TLSCert     string
	TLSKey      string
	DBPath      string
	AllowPublic bool
	R2          R2
	BackupHour  int
}

func Load() (Config, error) {
	c := Config{
		TLSCert:     os.Getenv("KEEPWIRE_TLS_CERT"),
		TLSKey:      os.Getenv("KEEPWIRE_TLS_KEY"),
		DBPath:      env("KEEPWIRE_DB", "/var/lib/keepwire/keepwire.db"),
		AllowPublic: os.Getenv("KEEPWIRE_ALLOW_PUBLIC") == "1",
		R2: R2{
			Endpoint:        os.Getenv("KEEPWIRE_R2_ENDPOINT"),
			Bucket:          os.Getenv("KEEPWIRE_R2_BUCKET"),
			AccessKeyID:     os.Getenv("KEEPWIRE_R2_ACCESS_KEY_ID"),
			SecretAccessKey: os.Getenv("KEEPWIRE_R2_SECRET_ACCESS_KEY"),
		},
	}

	addr, err := listenAddr(env("KEEPWIRE_LISTEN", "127.0.0.1:8443"))
	if err != nil {
		return Config{}, err
	}
	ip := addr.Addr()
	if !c.AllowPublic && !isPrivate(ip) {
		return Config{}, fmt.Errorf("KEEPWIRE_LISTEN: %s is not a private address; use the VPN address, or set KEEPWIRE_ALLOW_PUBLIC=1 if you are sure", ip)
	}
	if (c.TLSCert == "") != (c.TLSKey == "") {
		return Config{}, errors.New("set both KEEPWIRE_TLS_CERT and KEEPWIRE_TLS_KEY, or neither")
	}
	if c.TLSCert == "" && !ip.IsLoopback() {
		return Config{}, fmt.Errorf("KEEPWIRE_LISTEN: %s needs KEEPWIRE_TLS_CERT and KEEPWIRE_TLS_KEY; only loopback works without TLS", ip)
	}
	c.Listen = addr.String()

	if c.Hosts, err = hosts(env("KEEPWIRE_HOSTS", ip.String()+",localhost")); err != nil {
		return Config{}, err
	}

	if e := c.R2.Endpoint; e != "" {
		u, err := url.Parse(e)
		if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
			return Config{}, errors.New("KEEPWIRE_R2_ENDPOINT must be a URL such as https://<account>.r2.cloudflarestorage.com")
		}
	}

	c.BackupHour, err = strconv.Atoi(env("KEEPWIRE_BACKUP_HOUR", "3"))
	if err != nil || c.BackupHour < 0 || c.BackupHour > 23 {
		return Config{}, errors.New("KEEPWIRE_BACKUP_HOUR must be a number from 0 to 23")
	}
	return c, nil
}

func env(name, fallback string) string { return cmp.Or(os.Getenv(name), fallback) }

func listenAddr(s string) (netip.AddrPort, error) {
	host, port, err := net.SplitHostPort(s)
	if err != nil {
		return netip.AddrPort{}, fmt.Errorf("KEEPWIRE_LISTEN: %q is not an address and port", s)
	}
	switch host {
	case "localhost":
		host = "127.0.0.1"
	case "":
		host = "::"
	}
	addr, err := netip.ParseAddrPort(net.JoinHostPort(host, port))
	if err != nil {
		return netip.AddrPort{}, fmt.Errorf("KEEPWIRE_LISTEN: %q must be an IP address and port", s)
	}
	return netip.AddrPortFrom(addr.Addr().Unmap(), addr.Port()), nil
}

// 100.64.0.0/10 is carrier-grade NAT space, which Tailscale and some WireGuard setups use.
var sharedSpace = netip.MustParsePrefix("100.64.0.0/10")

func isPrivate(ip netip.Addr) bool {
	return ip.IsLoopback() || ip.IsPrivate() || sharedSpace.Contains(ip)
}

func hosts(list string) ([]string, error) {
	var out []string
	for h := range strings.SplitSeq(list, ",") {
		h = strings.ToLower(strings.TrimSpace(h))
		if h == "" {
			continue
		}
		h = strings.TrimSuffix(strings.TrimPrefix(h, "["), "]")
		if _, err := netip.ParseAddr(h); err != nil && strings.ContainsAny(h, ":/* ") {
			return nil, fmt.Errorf("KEEPWIRE_HOSTS: %q must be a plain host name, without scheme, port or wildcard", h)
		}
		if !slices.Contains(out, h) {
			out = append(out, h)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("KEEPWIRE_HOSTS is empty")
	}
	return out, nil
}
