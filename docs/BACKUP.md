# Backups

The server makes one backup a day and uploads it to an S3 bucket. This page uses Cloudflare R2. Its free tier covers 10 GB, and a backup of a normal vault is a few megabytes or less.

A backup is a compressed copy of the database. The items in it are encrypted, so Cloudflare cannot read them. To read a backup you need the master password and the Secret Key. **A backup without your emergency kit is useless.** If you replace the Secret Key, backups made before that still need the old kit. Mark it with the date and keep it until those backups are gone, which is 90 days with the rules below.

## What protects the backups

The server holds a token that can write to the bucket. Someone who takes over the server has that token too. Two bucket rules limit the damage:

- A **lock rule** stops everybody, the token included, from deleting or overwriting a backup for 30 days.
- A **lifecycle rule** deletes backups after 90 days, so the bucket does not grow forever.

The token cannot change these rules. Your Cloudflare login can, so protect that account with a strong password and two-factor login. Keep that password on paper as well: you may need it at a time when you cannot open the vault.

## Set up the bucket

Use the dashboard or the commands. The commands run on your own computer and use Wrangler, Cloudflare's tool. Turn on R2 in the dashboard first, under **R2 object storage**.

### 1. Create a bucket

Dashboard: **R2 object storage**, **Create bucket**, name `keepwire-backups`. Leave public access off.

```sh
npx wrangler login
npx wrangler r2 bucket create keepwire-backups
```

### 2. Lock backups for 30 days

Dashboard: open the bucket, **Settings**, **Bucket lock rules**, **Add rule**. Prefix `keepwire/`, retention 30 days.

```sh
npx wrangler r2 bucket lock add keepwire-backups keep-30-days keepwire/ --retention-days 30
npx wrangler r2 bucket lock list keepwire-backups
```

### 3. Delete backups after 90 days

Dashboard: same page, **Object lifecycle rules**, **Add rule**. Prefix `keepwire/`, delete after 90 days.

```sh
npx wrangler r2 bucket lifecycle add keepwire-backups delete-after-90-days keepwire/ --expire-days 90
npx wrangler r2 bucket lifecycle list keepwire-backups
```

If the server stops making backups, this rule still deletes the old ones. After 90 days without a new backup there are none left. Look at the backup status in the vault's settings from time to time.

### 4. Create a token for this bucket only

In the dashboard:

1. On the **R2 object storage** page, select **Manage** next to **API Tokens**.
2. Select **Create Account API token**.
3. Permission: **Object Read & Write**. Do not use an Admin permission, because that could remove the lock.
4. Limit it to the bucket `keepwire-backups`.
5. Create it and copy the **Access Key ID** and **Secret Access Key**. Cloudflare shows the secret once.

### 5. Tell the server

On the server, open the settings with `sudo nano /etc/keepwire/keepwire.env` and fill in:

```sh
KEEPWIRE_R2_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
KEEPWIRE_R2_BUCKET=keepwire-backups
KEEPWIRE_R2_ACCESS_KEY_ID=<access key id>
KEEPWIRE_R2_SECRET_ACCESS_KEY=<secret access key>
```

The endpoint is shown with the new token. A bucket with an EU jurisdiction uses `https://<account id>.eu.r2.cloudflarestorage.com`. Do not put the bucket name in the endpoint.

```sh
sudo systemctl restart keepwire
sudo keepwire backup
sudo keepwire backup list
```

## When backups run

- Every day at 03:00 UTC. `KEEPWIRE_BACKUP_HOUR` changes the hour.
- At start, if the server was off at that time.
- After a failure, again after 5 minutes, then 10, then 20, up to every 6 hours.

An empty vault is not backed up, so a new server cannot put an empty backup on top of the ones you need.

## The drill

A backup that you have never restored is only a hope. Do this once now, and again every few months. It runs on your own computer and does not touch the server. It also proves that your emergency kit is right, so **read the Secret Key from the paper**.

You need this repository and a program for your own computer: `npm ci && make build`.

1. Find the newest backup with `sudo keepwire backup list` on the server.
2. Download it, on your computer:

   ```sh
   mkdir -m 700 drill && cd drill
   npx wrangler r2 object get keepwire-backups/keepwire/2026-01-31T03-00-00Z.db.gz --file vault.db.gz --remote
   ```

3. Restore it into the empty folder and start a private copy of the server:

   ```sh
   KEEPWIRE_DB=$PWD/keepwire.db ../bin/keepwire restore --from vault.db.gz
   KEEPWIRE_DB=$PWD/keepwire.db ../bin/keepwire serve
   ```

4. Open `http://localhost:8443` in a private window. Log in with the master password and the Secret Key **from the paper**. Compare the number of items with the real vault, and open the item you changed last.
5. Stop the server with Ctrl-C and delete the folder: `cd .. && rm -r drill`.

If a step fails, fix it now, while the real vault still works.

## Restore after losing the server

1. Set up a new server with steps 1 to 5 of the [README](../README.md). You do not need the old certificate. Do not create a new vault.
2. Add the four `KEEPWIRE_R2_` settings to `/etc/keepwire/keepwire.env`. If the old server was broken into, delete its R2 token and create a new one first.
3. Restore:

   ```sh
   sudo systemctl stop keepwire
   sudo keepwire restore --from latest
   sudo systemctl start keepwire
   ```

4. Log in on each device.

Devices that saw newer data than the backup warn you that the server has older data. After a restore that is expected, and you can accept it. The extension shows which of its items are newer. If you did **not** restore anything and see this warning, someone may have tampered with the server.

**If the old server was broken into**, do not trust `latest`. The attacker could have uploaded backups with old data. Run `sudo keepwire backup list` and choose one from before the break-in:

```sh
sudo keepwire restore --from keepwire/2026-01-31T03-00-00Z.db.gz
```

Then change your master password, and change the passwords of your important accounts.

`restore` refuses to replace a vault. With `--force` it does, and keeps the old database beside the new one as `keepwire.db.replaced-<time>`. Delete that file when you no longer need it.

## Read a backup without a server

```sh
bin/keepwire export --from vault.db.gz --format json --out vault.json
```

This asks for the Secret Key and master password and works offline. It lists any item it cannot decrypt.

- `json` holds everything, with dates and password history.
- `csv` holds everything except dates and earlier passwords. KeepWire can import all of it. Other password managers can import the logins and notes. Cards, bank accounts, SSH keys and API keys are in the `fields` column as JSON.

**The exported file is not encrypted.** Delete it when you are done.

**Do not open the CSV file in a spreadsheet.** A spreadsheet can run a cell that begins with `=`, `+`, `-` or `@` as a formula. Many tools put a quote in front of such cells. KeepWire does not, because that would silently change your passwords. It prints a warning with the number of such cells instead.
