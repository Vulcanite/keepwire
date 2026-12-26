# Development

## Layout

| Path | What it is |
|---|---|
| `docs/SPEC.md` | The contract between all parts. Change it first. |
| `shared/` | TypeScript used by the web page and the extension: encryption, API client, sync, item types, one-time codes, URL matching, generator. `src/ui` holds the look and the React parts both use |
| `server/frontend/` | The full vault, React. It is built into the server as a web page and into the extension as `vault.html`. `src/host.ts` holds what differs. |
| `server/backend/` | The server, Go. The built web page is embedded in it. |
| `server/backend/internal/store` | SQLite. The only code that writes items. |
| `server/backend/internal/api` | HTTP |
| `server/backend/internal/backup` | Snapshots, upload and schedule |
| `server/backend/internal/recovery` | The `restore`, `export` and `backup list` commands |
| `server/backend/internal/vaultcrypto` | Decryption in Go, for `export` only. The server never uses it. |
| `client/` | The browser extension. `src/vaultPage.tsx` starts the full vault inside it. |
| `deploy/` | Installer, systemd unit, firewall and certificate scripts |

## Build

You need Node.js 22 or newer and the Go version in `server/backend/go.mod`.

```sh
npm ci
make build       # bin/keepwire, with the web page inside
make extension   # client/dist/chrome and client/dist/firefox
```

## Run locally

On a loopback address the server works without a certificate.

```sh
KEEPWIRE_DB=/tmp/keepwire-dev/keepwire.db bin/keepwire serve
```

Open `http://localhost:8443`. The setup token is in the output. For work on the web page, leave the server running and start `npm run dev -w server/frontend`. It reloads on each change and passes API calls on to the server.

## Test

```sh
make test                                      # everything that needs no other programs
npm run lint:firefox -w client                 # after make extension
npx playwright install chromium && npm run e2e -w client
shellcheck deploy/*.sh
```

`KEEPWIRE_BROWSER=/path/to/msedge npm run e2e -w client` runs the extension tests in another Chromium-based browser. Add `KEEPWIRE_PORT=18310` to run two at the same time.

`client/test/random.test.ts` runs random sequences of edits, locks, lost connections and restored backups, and checks that nothing disappears or is overwritten without a warning. `make test` runs a few. After a change to syncing, run more, each time with another seed:

```sh
cd client && RUNS=1000 SEED=5000 LIMIT=90 npx vitest run test/random.test.ts
```

`shared/test/vectors.json` keeps the TypeScript and Go encryption in step. If you change the format, add a new version. Do not edit the old vectors, because old backups must stay readable.

The backup tests use a small fake by default. To run them against a real S3 server as well, as CI does:

```sh
docker run -d --rm --name keepwire-test-s3 -p 127.0.0.1:18400:7070 --tmpfs /data \
  -e ROOT_ACCESS_KEY=keepwire-test -e ROOT_SECRET_KEY=keepwire-test-secret versity/versitygw:v1.12.0 posix /data
cd server/backend
KEEPWIRE_TEST_S3_ENDPOINT=http://127.0.0.1:18400 KEEPWIRE_TEST_S3_KEY_ID=keepwire-test \
  KEEPWIRE_TEST_S3_SECRET=keepwire-test-secret go test -race ./internal/backup ./internal/recovery
docker stop keepwire-test-s3
```

`deploy/install.sh` changes users, services and the firewall. Test it on a throwaway machine, never on your own computer.

## Dependencies

Every dependency can read what the code around it can read, so there are few. Think twice before adding one to `shared/`, `client/` or `server/frontend/`, where the master password is.
