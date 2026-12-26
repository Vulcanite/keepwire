package config

import (
	"os"
	"slices"
	"strings"
	"testing"
)

func setEnv(t *testing.T, vars map[string]string) {
	t.Helper()
	for _, kv := range os.Environ() {
		if name, _, _ := strings.Cut(kv, "="); strings.HasPrefix(name, "KEEPWIRE_") {
			t.Setenv(name, "")
		}
	}
	for k, v := range vars {
		t.Setenv(k, v)
	}
}

func TestDefaults(t *testing.T) {
	setEnv(t, nil)
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.Listen != "127.0.0.1:8443" || c.DBPath != "/var/lib/keepwire/keepwire.db" || c.BackupHour != 3 {
		t.Errorf("unexpected defaults: %+v", c)
	}
	if !slices.Equal(c.Hosts, []string{"127.0.0.1", "localhost"}) {
		t.Errorf("hosts = %v", c.Hosts)
	}
	if c.R2.Configured() {
		t.Error("backups should be off")
	}
}

func TestListen(t *testing.T) {
	tests := []struct {
		listen      string
		tls, public bool
		want        string // "" means refused
	}{
		{listen: "127.0.0.1:1", want: "127.0.0.1:1"},
		{listen: "localhost:1", want: "127.0.0.1:1"},
		{listen: "[::1]:1", want: "[::1]:1"},
		{listen: "10.8.0.1:443", tls: true, want: "10.8.0.1:443"},
		{listen: "172.16.0.1:443", tls: true, want: "172.16.0.1:443"},
		{listen: "192.168.1.1:443", tls: true, want: "192.168.1.1:443"},
		{listen: "100.64.0.1:443", tls: true, want: "100.64.0.1:443"},
		{listen: "[fd00::1]:443", tls: true, want: "[fd00::1]:443"},
		{listen: "[::ffff:10.0.0.1]:443", tls: true, want: "10.0.0.1:443"},
		{listen: "10.8.0.1:443"},
		{listen: "10.8.0.1:443", public: true},
		{listen: "0.0.0.0:443", tls: true},
		{listen: "[::]:443", tls: true},
		{listen: ":443", tls: true},
		{listen: "8.8.8.8:443", tls: true},
		{listen: "172.32.0.1:443", tls: true},
		{listen: "100.128.0.1:443", tls: true},
		{listen: "[2606:4700::1]:443", tls: true},
		{listen: "[::ffff:8.8.8.8]:443", tls: true},
		{listen: "0.0.0.0:443", public: true},
		{listen: "0.0.0.0:443", tls: true, public: true, want: "0.0.0.0:443"},
		{listen: "8.8.8.8:443", tls: true, public: true, want: "8.8.8.8:443"},
		{listen: "vault.example:443", tls: true},
		{listen: "127.0.0.1"},
		{listen: "127.0.0.1:99999"},
	}
	for _, tt := range tests {
		vars := map[string]string{"KEEPWIRE_LISTEN": tt.listen}
		if tt.tls {
			vars["KEEPWIRE_TLS_CERT"], vars["KEEPWIRE_TLS_KEY"] = "c.pem", "k.pem"
		}
		if tt.public {
			vars["KEEPWIRE_ALLOW_PUBLIC"] = "1"
		}
		setEnv(t, vars)
		c, err := Load()
		if (err == nil) != (tt.want != "") || c.Listen != tt.want {
			t.Errorf("%+v: got %q, %v", tt, c.Listen, err)
		}
	}
}

func TestInvalidSettings(t *testing.T) {
	for name, value := range map[string]string{
		"KEEPWIRE_TLS_CERT":    "only-one.pem",
		"KEEPWIRE_TLS_KEY":     "only-one.pem",
		"KEEPWIRE_BACKUP_HOUR": "24",
		"KEEPWIRE_HOSTS":       "https://vault.example",
		"KEEPWIRE_R2_ENDPOINT": "account.r2.cloudflarestorage.com",
	} {
		setEnv(t, map[string]string{name: value})
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s=%s: error %v does not name the setting", name, value, err)
		}
	}
}

func TestHosts(t *testing.T) {
	setEnv(t, map[string]string{"KEEPWIRE_HOSTS": " Vault.Example ,10.8.0.1,[fd00::1],vault.example"})
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"vault.example", "10.8.0.1", "fd00::1"}; !slices.Equal(c.Hosts, want) {
		t.Errorf("hosts = %v, want %v", c.Hosts, want)
	}
}
