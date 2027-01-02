// KeepWire is a self-hosted password vault. The server stores only ciphertext.
package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime/debug"
	"syscall"
	"time"

	"github.com/Vulcanite/keepwire/server/backend/internal/api"
	"github.com/Vulcanite/keepwire/server/backend/internal/backup"
	"github.com/Vulcanite/keepwire/server/backend/internal/config"
	"github.com/Vulcanite/keepwire/server/backend/internal/recovery"
	"github.com/Vulcanite/keepwire/server/backend/internal/store"
	"github.com/Vulcanite/keepwire/server/backend/web"
)

var version = "dev"

const usage = `usage: keepwire <command>

  serve                       run the server
  setup-token                 print a new setup token (only while the vault is empty)
  backup                      back up now
  backup list                 list backups in the bucket
  restore --from <key|latest|file> [--force]
                              put a backup in place
  export --from <file> --format json|csv --out <file>
                              decrypt a backup or database on your own computer
  version`

var errUsage = errors.New(usage)

// How long serve waits for the VPN address. At boot the interface can come up after the server.
const addressWait = 30 * time.Second

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage
	}
	command, args := args[0], args[1:]

	// These need no configuration.
	switch command {
	case "version":
		fmt.Println(version)
		return nil
	case "help", "-h", "--help":
		fmt.Println(usage)
		return nil
	case "export":
		return recovery.Export(ctx, args)
	case "serve", "setup-token", "backup", "restore":
	default:
		return errUsage
	}

	cfg, err := config.Load()
	if err != nil {
		return err
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	switch {
	case command == "restore":
		return recovery.Restore(ctx, cfg, args)
	case command == "backup" && len(args) == 1 && args[0] == "list":
		return recovery.List(ctx, cfg)
	case len(args) > 0:
		return errUsage
	case command == "backup":
		return backupNow(ctx, cfg, log)
	case command == "setup-token":
		return setupToken(ctx, cfg)
	default:
		return serve(ctx, cfg, log)
	}
}

func serve(ctx context.Context, cfg config.Config, log *slog.Logger) error {
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(128 << 20)
	}

	st, err := store.Open(ctx, cfg.DBPath)
	if err != nil {
		return err
	}
	defer st.Close()

	var cert *api.Cert
	if cfg.TLSCert != "" {
		if cert, err = api.LoadCert(cfg.TLSCert, cfg.TLSKey, log); err != nil {
			return err
		}
	}
	ui, err := fs.Sub(web.Dist, "dist")
	if err != nil {
		return err
	}
	backups := backup.New(st.DB(), cfg, log)

	srv := &http.Server{
		Handler: api.New(api.Options{
			Version: version, Hosts: cfg.Hosts, Store: st, Backup: backups, Cert: cert, UI: ui, Log: log,
		}),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       time.Minute,
		WriteTimeout:      2 * time.Minute,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
	ln, err := listen(ctx, cfg.Listen, addressWait, log)
	if ctx.Err() != nil {
		return nil // the service was stopped while it waited
	}
	if err != nil {
		return err
	}

	token, err := st.EnsureSetupToken(ctx)
	if err != nil {
		return err
	}
	if token != "" {
		log.Info("the vault is empty; enter this setup token in the web UI", "setup_token", token)
	}
	backups.Start(ctx)

	stopped := make(chan error, 1)
	go func() {
		if cert == nil {
			stopped <- srv.Serve(ln)
			return
		}
		srv.TLSConfig = cert.TLSConfig()
		stopped <- srv.ServeTLS(ln, "", "")
	}()
	log.Info("listening", "addr", ln.Addr(), "tls", cert != nil, "version", version)

	select {
	case err := <-stopped:
		return err
	case <-ctx.Done():
	}
	log.Info("shutting down")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return srv.Shutdown(ctx)
}

// listen opens the address. If no interface has it yet, it tries again until the wait is over.
func listen(ctx context.Context, addr string, wait time.Duration, log *slog.Logger) (net.Listener, error) {
	deadline := time.Now().Add(wait)
	for first := true; ; first = false {
		ln, err := net.Listen("tcp", addr)
		if !errors.Is(err, syscall.EADDRNOTAVAIL) {
			return ln, err
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("no interface got the address within %s, is the VPN up? %w", wait, err)
		}
		if first {
			log.Info("waiting for the address, no interface has it yet", "addr", addr, "up_to", wait)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func setupToken(ctx context.Context, cfg config.Config) error {
	st, err := openExisting(ctx, cfg)
	if err != nil {
		return err
	}
	defer st.Close()
	token, err := st.NewSetupToken(ctx)
	if err != nil {
		return err
	}
	fmt.Println(token)
	return nil
}

func backupNow(ctx context.Context, cfg config.Config, log *slog.Logger) error {
	st, err := openExisting(ctx, cfg)
	if err != nil {
		return err
	}
	defer st.Close()
	return backup.New(st.DB(), cfg, log).Run(ctx)
}

// openExisting is for commands beside the server. They often run as root, and the service could not open
// what root made. So it does not create the database, and goes on as the user who owns it.
func openExisting(ctx context.Context, cfg config.Config) (*store.Store, error) {
	info, err := os.Stat(cfg.DBPath)
	if err != nil {
		return nil, fmt.Errorf("no database yet, start the server first: %w", err)
	}
	if owner, ok := info.Sys().(*syscall.Stat_t); ok && os.Geteuid() == 0 {
		uid, gid := int(owner.Uid), int(owner.Gid)
		// The user goes last, because only root may change the groups.
		if err := cmp.Or(syscall.Setgroups([]int{gid}), syscall.Setgid(gid), syscall.Setuid(uid)); err != nil {
			return nil, fmt.Errorf("become the owner of %s: %w", cfg.DBPath, err)
		}
	}
	return store.Open(ctx, cfg.DBPath)
}
