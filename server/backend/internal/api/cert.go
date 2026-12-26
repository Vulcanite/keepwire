package api

import (
	"crypto/tls"
	"fmt"
	"log/slog"
	"os"
	"sync"
	"time"
)

// Cert is a TLS certificate that follows its files, so renewal needs no restart.
type Cert struct {
	certFile, keyFile string
	log               *slog.Logger

	mu    sync.Mutex
	cert  *tls.Certificate
	stamp string
}

func LoadCert(certFile, keyFile string, log *slog.Logger) (*Cert, error) {
	c := &Cert{certFile: certFile, keyFile: keyFile, log: log, stamp: fileStamp(certFile, keyFile)}
	pair, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		return nil, fmt.Errorf("TLS certificate: %w", err)
	}
	c.cert = &pair
	return c, nil
}

// Get reloads the pair if the files changed. If the new pair does not load, the old one stays in
// use until the files change again.
func (c *Cert) Get() *tls.Certificate {
	c.mu.Lock()
	defer c.mu.Unlock()
	stamp := fileStamp(c.certFile, c.keyFile)
	if stamp == c.stamp {
		return c.cert
	}
	c.stamp = stamp
	pair, err := tls.LoadX509KeyPair(c.certFile, c.keyFile)
	if err != nil {
		c.log.Error("new TLS certificate is not usable, keeping the old one", "err", err)
		return c.cert
	}
	c.cert = &pair
	c.log.Info("TLS certificate reloaded", "expires", pair.Leaf.NotAfter)
	return c.cert
}

func (c *Cert) TLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion:     tls.VersionTLS12,
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return c.Get(), nil },
	}
}

func (c *Cert) expiresAt() *time.Time {
	if c == nil {
		return nil
	}
	t := c.Get().Leaf.NotAfter.UTC()
	return &t
}

func fileStamp(paths ...string) string {
	var s string
	for _, p := range paths {
		if info, err := os.Stat(p); err == nil {
			s += fmt.Sprintln(info.ModTime().UnixNano(), info.Size())
		} else {
			s += "missing\n"
		}
	}
	return s
}
