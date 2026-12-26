# KeepWire

KeepWire is a password vault for one person. You run it on your own small server, and you reach it only through your own WireGuard VPN. It has a web page and a browser extension for Chrome, Brave, Edge and Firefox.

Your devices encrypt everything before it leaves them. The server stores data it cannot read.

![The web vault: filters on the left, a list of items, and one login with its live one-time code](docs/web-vault.png)

KeepWire is new and has had no independent security audit. If you want a mature self-hosted password manager, use [Vaultwarden](https://github.com/dani-garcia/vaultwarden) with the Bitwarden apps. KeepWire is for people who want something small enough to read in full.

## What it does

- Stores logins, credit and debit cards, bank accounts, SSH keys, API keys and notes.
- Makes passwords, and keeps the last five of each login.
- Makes one-time codes (TOTP), so it can replace an authenticator app. You can add one from a picture of the QR code.
- Fills logins and one-time codes from the extension when you ask it to.
- Opens the full vault from the extension with one click. Only the master password is left to type. New items are added there, with the current site filled in.
- Replaces a Secret Key that may have leaked, and encrypts every item again with new keys.
- Imports CSV files from other password managers.
- Backs up every day to Cloudflare R2 or any other S3 storage. The backups are encrypted too.
- Reads a backup on your own computer without any server.

## What it does not do

- No sharing, no second user, no organisations.
- No phone app. The web page works in a phone browser over the VPN.
- No passkeys, no file attachments, no filling of card forms.
- No recovery. If you lose the master password, or lose the Secret Key and every device, your data is gone.

## How it works

```
 your devices                          your server (1 GB is enough)
+-------------------+   WireGuard    +------------------------------+     HTTPS     +-----------+
| browser extension |--------------->| keepwire, 10.66.66.1:443     |-------------->| R2 bucket |
| or web page       |  HTTPS inside  | one program, SQLite database |  one backup   | locked    |
| encrypts here     |                | stores only ciphertext       |  every day    | 30 days   |
+-------------------+                +------------------------------+               +-----------+
```

Two secrets open the vault: a **master password** that you remember, and a **Secret Key** that KeepWire makes at setup and keeps on your devices. Someone who steals the database or a backup cannot guess the master password, because the Secret Key is random and is not in the stolen data.

The rest of this section follows your data from setup to a restored backup. [docs/SPEC.md](docs/SPEC.md) has the exact format.

### 1. Setup: making the keys

Your browser makes two random values: the Secret Key and a **vault key**. The vault key is the one that encrypts your items.

Then it turns the master password and the Secret Key into two more keys. Argon2id works through the master password slowly on purpose, so that each guess costs an attacker time and memory. HKDF mixes in the Secret Key and makes two separate keys from the result:

- The **login key** proves to the server who you are. It is sent when you log in, and the server stores only a hash of it.
- The **wrap key** encrypts the vault key. It never leaves your device.

The server receives the login key and the encrypted vault key. Neither one can decrypt your items.

*Why a separate vault key?* When you change the master password, only the vault key has to be encrypted again, not every item.

If your Secret Key may have leaked, for example with a stolen laptop, choose **Replace the Secret Key** in the settings. That makes a new Secret Key and a new vault key, encrypts every item again, and signs out your other devices. Someone who has the old key then cannot log in or read anything new. Backups from before the change still open with the old kit, so keep it until they are gone.

### 2. Unlocking

1. Your device asks the server for the salt, a random value that Argon2id needs.
2. It makes the login key and the wrap key again from what you typed and the Secret Key.
3. It sends the login key. If the hash matches, the server returns the encrypted vault key and a session that lasts at most 12 hours.
4. Your device opens the vault key with the wrap key, downloads the encrypted items and decrypts them in memory.

The extension also keeps an encrypted copy, so it can open the vault when the server is away. That copy is read-only until it syncs again.

### 3. Saving and syncing

Each item is encrypted by itself with AES-256-GCM. The encryption also covers the item's id and revision number, so the server cannot swap two items or give an old version a newer number. It could still send back a whole old copy, and step 6 shows how that is noticed.

Every save says which revision it was based on. If another device saved first, the server refuses, and you see both versions and choose. Nothing is overwritten silently.

A deletion is signed with your keys as well. If the server says that an item is gone and cannot show that signature, the extension keeps the item and warns you.

### 4. Filling a login

The extension cannot see your pages until you open it. When you press **Fill**, it compares the tab's address with the saved one, checks again inside the page, and fills only fields that you can see. It never submits the form. A look-alike address gets nothing.

### 5. Backing up

Once a day the server:

1. takes a clean copy of the database while it runs, without the login sessions
2. checks the copy for damage and compresses it
3. uploads it to the bucket with a checksum, and confirms that it arrived in full

The bucket keeps each backup locked for 30 days and deletes it after 90. The server's own token cannot delete a locked backup, so someone who takes over the server cannot destroy your recent backups. If backups stop, the web page warns you.

### 6. Restoring

On a new server, `keepwire restore --from latest` downloads the newest backup, checks it and puts it in place. You log in with the same master password and Secret Key.

The extension compares the restored data with what it saw before. If the server is behind, it lists the newer items and offers to upload them. The same check warns you if someone puts old data on the server on purpose.

A backup that you have never opened is only a hope, so [docs/BACKUP.md](docs/BACKUP.md) has a drill that takes a few minutes.

## Threat model in short

| Someone has | What they get |
|---|---|
| A backup or the database | Item count, sizes, times and device names. No contents. |
| Your server | The same. They can also delete data or put back old data. The extension warns you when the data is older than what it has seen, or when an item was deleted without your signature. |
| A device on your VPN | The login page. |
| Your computer, with KeepWire locked | The Secret Key and the encrypted items. Only the master password protects you here, so choose a long one and encrypt the disk. If the computer is stolen, replace the Secret Key and the master password. |
| Your unlocked or infected computer | Everything. KeepWire cannot help there. |

**Use the extension, not the web page.** The server sends the web page's code each time you open it. Someone who controls the server could send altered code that steals your master password when you type it. Every web vault has this problem. The extension does not, because it brings its own copy of the whole vault. **Open full vault** runs from your computer, and only encrypted data comes from the server. You need the server's page only for the first setup, and on a device that cannot run the extension, such as a phone.

**One-time codes next to passwords are a trade-off.** Whoever opens the vault then has both. It still protects you when a site leaks your password. Keep the codes for your most important accounts, such as your email and the ones that run this server, in a separate app if you want two real steps there.

## Quick start

You need:

- a domain name with its DNS on Cloudflare. Without one, see the private CA in [docs/CERTIFICATE.md](docs/CERTIFICATE.md)
- a Linux or macOS computer (or WSL on Windows) with Node.js 22 or newer and the Go version in [server/backend/go.mod](server/backend/go.mod)
- about an hour

The examples use `vault.example.com`, the VPN address `10.66.66.1` and the user `ubuntu`. Replace them with yours.

### 1. Get a server

Any Linux server with systemd works. Oracle Cloud's Always Free tier is enough. It offers two VM.Standard.E2.1.Micro machines with 1 GB of memory each, and Arm machines with 2 OCPUs and 12 GB in total. Choose Ubuntu.

Oracle may take back free machines that are idle. A vault for one person is idle almost all the time, so treat the server as something you can lose. That is what the backups are for.

### 2. Set up the VPN

Use [wg-manager](https://github.com/Vulcanite/wg-manager). Follow its README to install it on the server and open its UDP port in your provider's firewall. Then add your computer:

```sh
sudo wg-manager add laptop --tunnel split
```

`split` sends only traffic for the VPN server through the tunnel. Connect, and check that this works:

```sh
ssh ubuntu@10.66.66.1
```

Do not open TCP port 443 in your provider's firewall. KeepWire must be reachable through the VPN only.

### 3. Add a DNS record

In the Cloudflare dashboard, add an `A` record: name `vault`, address `10.66.66.1`, proxy status **DNS only**.

Anyone can look up this name and see the private address. That does not let them reach it. Some home routers drop public names that point to private addresses. If the name does not resolve at home, allow it in the router's DNS rebinding settings, or add `10.66.66.1 vault.example.com` to your computer's hosts file.

### 4. Build and install

On your computer:

```sh
git clone https://github.com/Vulcanite/keepwire && cd keepwire
npm ci
GOOS=linux GOARCH=amd64 make build     # GOARCH=arm64 for an Arm server
ssh ubuntu@10.66.66.1 mkdir -p keepwire
scp -r bin/keepwire deploy ubuntu@10.66.66.1:keepwire/
```

On the server. Read `install.sh` first, because it runs as root:

```sh
cd keepwire
sudo deploy/install.sh install --binary keepwire --host vault.example.com
```

It creates a user, a locked-down systemd service and `/etc/keepwire/keepwire.env`. It opens port 443 on the VPN interface only. The server does not start yet, because it has no certificate.

### 5. Get a certificate

On your computer, install [lego](https://github.com/go-acme/lego/releases) 5 or newer and save a Cloudflare API token as described in [docs/CERTIFICATE.md](docs/CERTIFICATE.md). Then run:

```sh
deploy/renew-cert.sh --host vault.example.com --email you@example.com --server ubuntu@10.66.66.1
```

This copies the certificate to the server and starts it. Run the same command every day from a scheduled job. It does nothing until renewal is due.

### 6. Create the vault

Print a setup token on the server:

```sh
sudo keepwire setup-token
```

Open `https://vault.example.com`, enter the token and choose a master password. Use one that you use nowhere else. Four or five random words work well. KeepWire refuses common ones. KeepWire then shows your Secret Key as an **emergency kit**. Print it, write the master password on it by hand, and store it like a passport.

### 7. Load the extension

On your computer:

```sh
make extension
```

**Chrome, Brave, Edge**

1. Open `chrome://extensions`, `brave://extensions` or `edge://extensions`.
2. Turn on **Developer mode**.
3. Choose **Load unpacked** and select `client/dist/chrome`.

Keep the folder, because the browser loads the extension from there. If you build in WSL, copy it to a Windows folder first, so that it loads when WSL is not running.

**Firefox** accepts only signed extensions for permanent use.

- To try it: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and select `client/dist/firefox/manifest.json`. Firefox removes it when it closes.
- To keep it: sign it with your own free [addons.mozilla.org](https://addons.mozilla.org/developers/addon/api/key/) API key. First change the `id` in `client/scripts/manifest.ts` to one of your own, because each id belongs to one Mozilla account. Then:

  ```sh
  make extension
  npx web-ext sign --source-dir client/dist/firefox --channel unlisted --api-key "$KEY" --api-secret "$SECRET"
  ```

  Open the `.xpi` file from `web-ext-artifacts` in Firefox. `unlisted` means that Mozilla signs it and does not publish it.

Open the extension and enter the vault address, your Secret Key and master password. The browser asks for access to the vault address and no other site.

From now on, open the vault with **Open full vault** in the extension.

### 8. Turn on backups

Do this before you put real passwords in. [docs/BACKUP.md](docs/BACKUP.md) takes you through it, and through a restore drill.

## Looking after it

| Task | Command on the server |
|---|---|
| See the log | `sudo journalctl -u keepwire` |
| Back up now | `sudo keepwire backup` |
| List backups | `sudo keepwire backup list` |
| Change settings | edit `/etc/keepwire/keepwire.env`, then `sudo systemctl restart keepwire` |
| Upgrade | copy the new files, then run the same `install.sh install` command. Update the extension at the same time: replace its folder, then press **Reload** on your browser's extensions page |
| Remove, keep the vault | `sudo deploy/install.sh uninstall` |

An upgrade keeps the previous program as `/usr/local/libexec/keepwire/keepwire.previous`. If the new version does not start, the installer prints the command that puts the old one back.

## Tested on

The installer and service were tested in an Ubuntu 24.04 container with systemd and a real WireGuard interface, with plain iptables, UFW and firewalld. Other distributions are untested. Reports are welcome.

The extension was tested in Chromium 161, Edge 159 and Firefox 162. Brave uses the same build as Chrome, and it has not been tried there. The web page was tested in Chromium at desktop and phone sizes, and not yet in Safari.

## More

- [docs/SPEC.md](docs/SPEC.md): encryption, API, storage and settings
- [docs/BACKUP.md](docs/BACKUP.md): backups, restore and export
- [docs/CERTIFICATE.md](docs/CERTIFICATE.md): certificates and the alternatives
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): code layout and tests
- [SECURITY.md](SECURITY.md): how to report a security problem

## License

MIT. See [LICENSE](LICENSE). The typeface is [Atkinson Hyperlegible](https://www.brailleinstitute.org/freefont/) by the Braille Institute, under the SIL Open Font License. It was picked because `0` and `O`, or `1`, `l` and `I`, are easy to tell apart in a password.
