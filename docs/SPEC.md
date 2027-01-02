# KeepWire specification, version 1

This is the contract between the server, the web UI, the extension and the recovery tool.
If code and this file disagree, one of them has a bug.

## Threat model

| Attacker has | Outcome |
|---|---|
| The database or a backup | Reads item count, sizes, times and device names. Cannot read items, and cannot guess the master password without the Secret Key. |
| Full control of the server | Same as above, and can delete, withhold or roll back data. The extension detects a rollback of anything it has already seen, a deletion that none of the user's devices made, and a newer version that does not decrypt. The server's own web page keeps only the newest change number, so between visits it notices only a server whose number went down. **Can also serve altered web page code that steals both secrets when they are typed there.** The extension holds the same app in its own files and is not exposed to this. |
| A device on the VPN | Can reach the login page. Needs the master password and the Secret Key. |
| The R2 token | Can read and write backups. Bucket locks stop it from deleting recent ones. |
| A locked client device | Has the Secret Key and the ciphertext, so can try master passwords offline. Signing the device out on the server does not erase its copy. If one is stolen, replace the Secret Key and the master password. |
| An unlocked or infected client device | Reads everything. Nothing here protects against that. |

The server never receives the master password, the Secret Key, the wrap key, the vault key or any item plaintext.

## Encryption

- **Secret Key**: 16 random bytes, made at setup. Text form `KW1-` and seven groups of four Crockford base32 characters: 26 for the key, padded with two zero bits, then 2 for the checksum. The checksum is the first 10 bits of SHA-256(`keepwire/v1/secret-key-checksum` || key).
- **stretched** = Argon2id(NFKC(master password) as UTF-8, salt 16 bytes, 64 MiB, 3 passes, 1 lane, 32 bytes). Clients refuse weaker settings.
- **authKey** = HKDF-SHA256(ikm stretched, salt Secret Key, info `keepwire/v1/auth`, 32 bytes). Sent to log in.
- **wrapKey** = same with info `keepwire/v1/wrap`. Never leaves the client.
- **verifier** = SHA-256(`keepwire/v1/verifier` || authKey). The only form the server stores. A fast hash is enough because authKey already carries the Secret Key's 128 bits.
- **vaultKey**: 32 random bytes. Stored wrapped with wrapKey. AAD `keepwire/v1/vault-key|vaultId|alg|memoryKiB|iterations|parallelism|salt`.
- **itemKey** = HKDF-SHA256(ikm vaultKey, empty salt, info `keepwire/v1/items`, 32 bytes).
- **Item**: UTF-8 JSON (`VaultItem` in `shared/src/types.ts`) padded with trailing spaces to a multiple of 256 bytes. AAD `keepwire/v1/item|vaultId|itemId|revision`.
- **Deletion**: an envelope with an empty plaintext, so its ct is only the 16-byte tag. AAD `keepwire/v1/deleted|vaultId|itemId|revision`, with the revision of the tombstone. Only a device with the vault key can make one.
- **Envelope** `{v: 1, nonce, ct}`: AES-256-GCM, random 12-byte nonce, tag appended to ct. All binary fields everywhere are standard padded base64.

`shared/test/vectors.json` pins all of this for TypeScript and Go.

Changing the master password makes a new salt and re-wraps the same vault key. It does not re-encrypt items, so someone who already has the vault key keeps access to old copies.

Replacing the Secret Key makes a new Secret Key, salt and vault key. The client encrypts every item again and signs every deletion again, and the server stores all of it in one transaction. A deletion that the client cannot verify is left as it is. Backups made before still open with the old Secret Key and the master password of that time.

The web UI refuses a new master password shorter than 12 characters, and one that is mostly common words, years, repeats or keyboard patterns (`server/frontend/src/strength.ts`). The server cannot check this, because it never sees the password.

## Items

Every item has a name, notes and a favourite mark. `ITEM_TYPES` in `shared/src/items.ts` lists the types and what each holds. Logins use `username`, `password`, `urls` and `totp`. Cards, bank accounts, SSH keys and API keys keep their values in `fields`, as text. A bank account's `country` is a two-letter ISO 3166 code. The currency follows from it and is not stored (`shared/src/currency.ts`). The server learns nothing about types. A client that meets a type it does not know shows its name and notes, and keeps the rest when it saves.

`totp` is a base32 key (SHA-1, 6 digits, 30 seconds) or an `otpauth://totp/` link, which can also set SHA-256 or SHA-512, 7 or 8 digits, and the period. Codes follow RFC 6238 and are made on the client. The web UI can read the link from a picture of a QR code. The picture is read in the browser and is never stored or sent.

## The full vault in the extension

The web UI in `server/frontend` is built twice: into the server, and into the extension as its page `vault.html`. **Open full vault** opens the second one. Its code comes from the extension's own files, and only the encrypted API comes from the server. It takes the vault address and the Secret Key from the extension's storage, asks for the master password, and checks the first sync against the extension's encrypted copy. No website can open, frame or message this page.

The popup and the full vault each have a session of their own but share one lock. Activity in either keeps both open, one setting decides how long, and **Lock** in either locks both. A lock also cancels an unlock that is still running and empties the password form.

They also share one encrypted copy on disk. The full vault adds every record it has checked, and the worker makes all changes to the copy one at a time. When the user accepts older data in either place, the copy's `decisions` counter goes up. The other side then takes over the new copy, and records from before the decision are ignored. A new master password or Secret Key goes into the copy together with its new key data, so it works at once without a connection.

When the extension's **Add** or **Save as new login** is used, the popup leaves `{url, password}` in the extension's session storage, which is memory only. The page takes it out and starts a new item. Both may be empty.

The extension never sends a secret to the page that the server offers. That page is for the first setup and for devices that cannot run the extension.

## HTTP API

Base path `/api/v1`. JSON in and out. Types are in `shared/src/types.ts` and are normative. Times are RFC 3339 UTC. Auth is `Authorization: Bearer <token>`; there are no cookies.

| Method and path | Auth | Body | Result |
|---|---|---|---|
| GET `/status` | no | | `Status` |
| GET `/prelogin` | no | | `Prelogin`; 409 `not_initialized` |
| POST `/setup` | setup token | `SetupRequest` | 201 `LoginResponse`; 403 `bad_setup_token`; 409 `already_initialized` |
| POST `/login` | no | `{authKey, deviceName}` | `LoginResponse`; 401 `bad_credentials`; 429 `rate_limited` with `Retry-After` |
| POST `/logout` | yes | | 204 |
| GET `/items?since=N` | yes | | `SyncResponse` with `run`: every record with seq > N, tombstones included, in seq order |
| PUT `/items/{id}` | yes | `{baseRevision, deleted?, envelope}` | `ItemRecord`; 409 `conflict` with `current` |
| POST `/items/batch` | yes | `{items: ItemWrite[]}`, 1 to 500 | `SyncResponse` holding only the written records; all or nothing; 409 `conflict` with the first conflicting `current` |
| POST `/password` | yes | `ChangePasswordRequest` | 204, ends every other session; 401 `bad_credentials` |
| POST `/rekey` | yes | `RekeyRequest` | `SyncResponse` holding only the written records, ends every other session; all or nothing; 401 `bad_credentials`; 409 `vault_changed` or `conflict` |
| GET `/sessions` | yes | | `{sessions: SessionInfo[]}` |
| DELETE `/sessions/{id}` | yes | | 204; 404 `not_found` |
| GET `/system` | yes | | `SystemStatus` |
| POST `/backup/run` | yes | | `SystemStatus` once finished; 409 `backup_not_configured` or `backup_running`; 502 `backup_failed` |

Errors are `{"error": {"code", "message"}}`. A conflict adds `"current": ItemRecord | null`. Other codes: 400 `bad_request`, 401 `unauthorized` (missing, unknown or expired token), 404 `not_found`, 413 `too_large`, 415 `bad_content_type`, 421 `bad_host`, 403 `bad_origin`, 500 `internal`.

### Rules

- A write must send the revision it was based on, and becomes `baseRevision + 1`. `baseRevision` 0 creates. Any mismatch is a `conflict`. A tombstone keeps its revision, so re-creating a deleted id continues from there.
- A deletion is a write with `deleted: true` and a Deletion as its envelope. The server checks only its size. A client that has the item live accepts a tombstone for it only if the Deletion verifies, and treats any other as a rollback. An answer to `GET /items` must hold every record that the client knows from after the `seq` it asked for, or the server has lost it. `run` is a random name for this start of the server. When it differs from the one a client noted with its position, someone may have put back an older database in between, so the client asks for everything and compares it all again. A client also syncs right before every write, because after a restore a revision can stand for another edit than the one on screen. One loss stays invisible: if other devices have since changed the same item at least once more than was lost, the result looks like a normal edit. One revision never has two contents, so a known revision that comes back with another deletion mark or another envelope is a rollback too. The same goes for a newer version of a live item that is missing its envelope or does not decrypt: the client keeps its own copy and lets the user decide. A tombstone for an item that the client never had needs no proof, because deletions made before version 1 was final carry none.
- `/rekey` carries the `seq` the client last synced. If the vault has moved on, or a live item is missing from the request, the answer is `vault_changed` and nothing is written. A client that loses the reply can tell from the salt in `/prelogin` that the change was made. If it cannot tell, or the salt is still the old one, it ends its session and asks for a fresh unlock, because an item written with the old key could never be read again. `/password` is treated the same way.
- A write or key change is checked against its session again inside the transaction that stores it. A request that was still arriving when its session was ended gets 401 and changes nothing.
- Clients treat a missing, cut off or unreadable reply as "may have been done". They check before they report a failure or repeat a write.
- A confirmation is only for what was on screen. Deleting names the revision the user was asked about. Choosing after a rollback names the server copies that were listed; if they have changed, the client shows the new list and asks again. An item that someone changed on the server after this device's copy was made is marked in the list.
- `seq` is one counter for the vault and goes up by one for each written record.
- A client moves its sync position only to the `seq` of a `GET /items` response, never to one from its own write. Another device may have written in between.
- The first sync after a login asks for everything (`since=0`). A client that kept records from an earlier session treats any id missing from that answer as a rollback. A client that keeps no records remembers the highest `seq` that any of its tabs has seen, its own writes included. It goes back only when the user accepts older data. A restore ends every session, so no client can continue from a position that belongs to the old data.
- Item ids and vaultId are lowercase UUIDs. An envelope's ct is at most 256 KiB decoded, single-item bodies 512 KiB, batch bodies 16 MiB, rekey bodies 32 MiB (5 minutes to send it), a vault 10,000 live items. So a vault with more than about 24 MB of data cannot replace its Secret Key until large items are deleted. Without long notes or files pasted into them, 10,000 items stay well below that.
- Sessions last 12 hours and end after 60 minutes unused. The server stores only SHA-256 of a token.
- Failed logins, password changes and key replacements are limited per client address and globally. The wait grows and is capped at 60 seconds, so another VPN device cannot lock the owner out for long.
- The setup token is made on first start while the vault is empty. Only its hash is stored; it is printed to the server log and can be replaced with `keepwire setup-token`.
- Requests whose Host is not in the configured list get 421. A request with an Origin header must be same-origin or come from `chrome-extension://` or `moz-extension://`; anything else gets 403. No CORS headers are sent. Extensions reach the API through granted host permissions.
- Request bodies, authKeys and tokens are never logged.

## Storage

SQLite in WAL mode. The backend owns the schema in `internal/store/schema.sql`. The recovery tool relies on exactly this part:

```sql
CREATE TABLE vault (            -- one row
  id INTEGER PRIMARY KEY CHECK (id = 1),
  vault_id TEXT NOT NULL,
  kdf TEXT NOT NULL,            -- Kdf as JSON
  verifier BLOB NOT NULL,
  wrapped_vault_key TEXT NOT NULL, -- Envelope as JSON
  seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE items (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  seq INTEGER NOT NULL UNIQUE,
  deleted INTEGER NOT NULL,
  envelope TEXT,                -- Envelope as JSON; for a deleted item a Deletion, or NULL if it is an old one
  updated_at TEXT NOT NULL
);
CREATE TABLE sessions (...);    -- emptied in every backup
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); -- schema_version, setup_token_hash, backup state
```

## Backups

A snapshot is made with `VACUUM INTO`, has `sessions` emptied and `setup_token_hash` removed, is vacuumed, checked with `PRAGMA integrity_check`, gzipped and uploaded as `keepwire/YYYY-MM-DDTHH-MM-SSZ.db.gz`. It holds only ciphertext, so the master password and Secret Key are all that is needed to read it. It runs daily, and at start if the last success is over 24 hours old.

`restore` and `export` also accept the database file of a server that was not shut down cleanly. If its `-wal` file is next to it, the changes in there are included. `restore` first checks the form of every record and of the vault's own row, with the same rules as the API, and refuses a damaged file without touching the current vault. `export` still saves what is readable in such a file. `restore` always empties `sessions` and removes `setup_token_hash`.

## Command line

```
keepwire serve                       run the server
keepwire setup-token                 print a new setup token (only while the vault is empty)
keepwire backup                      back up now
keepwire backup list                 list backups in the bucket
keepwire restore --from <key|latest|file> [--force]
                                     put a backup in place; refuses to replace a vault without --force
keepwire export --from <file> --format json|csv --out <file>
                                     decrypt a backup or database on your own computer; needs no server
keepwire version
```

## Configuration

Environment variables. The service reads them from `/etc/keepwire/keepwire.env` (root, 0600).

| Name | Default | Meaning |
|---|---|---|
| `KEEPWIRE_LISTEN` | `127.0.0.1:8443` | Address and port. Public and wildcard addresses are refused unless `KEEPWIRE_ALLOW_PUBLIC=1`. If no interface has the address, the server waits up to 30 seconds and then exits. The service starts it again until the address is there. |
| `KEEPWIRE_HOSTS` | host part of the listen address, plus `localhost` | Comma-separated host names clients use |
| `KEEPWIRE_TLS_CERT`, `KEEPWIRE_TLS_KEY` | none | PEM files, reloaded when they change. Without them the server starts only on loopback, over plain HTTP, for development. |
| `KEEPWIRE_DB` | `/var/lib/keepwire/keepwire.db` | Database path |
| `KEEPWIRE_R2_ENDPOINT` | none | `https://<account>.r2.cloudflarestorage.com`; any S3 service works |
| `KEEPWIRE_R2_BUCKET`, `KEEPWIRE_R2_ACCESS_KEY_ID`, `KEEPWIRE_R2_SECRET_ACCESS_KEY` | none | Backups are off until all four are set |
| `KEEPWIRE_BACKUP_HOUR` | `3` | Hour of the day in UTC |
