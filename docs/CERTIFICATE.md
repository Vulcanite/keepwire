# Certificates

Browsers need HTTPS to run the vault's encryption code, so the server needs a certificate even inside the VPN.

Let's Encrypt cannot connect to a server that is only on a VPN. It can check a DNS record instead, which is called DNS-01. `deploy/renew-cert.sh` does this with [lego](https://github.com/go-acme/lego).

## Why this runs on your own computer

The script needs a Cloudflare API token that can edit DNS. Cloudflare can limit a token to one zone, but not to one record. Whoever has the token can change every record of the domain: move your website, redirect your mail, and get certificates for any name in it.

The vault server should not hold that power. So the token stays on your computer, and the server only receives the finished certificate for one name. The script refuses wildcards, because a stolen wildcard key would work for the whole domain.

## Create the token

1. In the Cloudflare dashboard, open **My Profile**, **API Tokens**, **Create Token**, and choose **Custom token**.
2. Permissions: **Zone / Zone / Read** and **Zone / DNS / Edit**.
3. Zone Resources: **Include / Specific zone /** your domain.
4. Create the token. Cloudflare shows it once.

Save it on your computer:

```sh
mkdir -p ~/.config/keepwire
(umask 077 && cat > ~/.config/keepwire/cloudflare-token)   # paste, Enter, Ctrl-D
```

## Get and renew

Connect to the VPN and run:

```sh
deploy/renew-cert.sh --host vault.example.com --email you@example.com --server ubuntu@10.66.66.1
```

If the server needs an SSH key that is not your default one, add `--key ~/path/to/key`.

The script

1. gets a new certificate if there is none, or if under 30 days remain
2. compares it with the one on the server
3. copies it over SSH if they differ. The server loads it without a restart.

It is safe to run every day. If the VPN was off, the next run finishes the job. With cron:

```
0 12 * * * /path/to/keepwire/deploy/renew-cert.sh --host vault.example.com --email you@example.com --server ubuntu@10.66.66.1
```

The job needs `lego` in cron's `PATH`, an SSH key that works without a question, and a server user who can run `sudo` without a password. Cloud images usually set that up. The vault's settings page shows when the certificate ends, so you can see whether the job works.

For a first try without Let's Encrypt's rate limits, put `LEGO_SERVER=letsencrypt-staging` in front of the command. Browsers do not trust that certificate. Afterwards, delete `~/.local/share/keepwire/lego/certificates` and run the command again without it.

Every certificate from a public CA is listed in public logs. People can find the name `vault.example.com` there. They still cannot reach the server.

## Alternative: a separate zone for the challenge

Let's Encrypt follows a CNAME. You can point only the challenge name at a second zone that holds nothing else:

```
_acme-challenge.vault.example.com  CNAME  _acme-challenge.vault.other-domain.example
```

Give the token access to the second zone only. A leaked token can then get a certificate for the vault's name and do nothing to your main domain. lego follows the CNAME by itself. The cost is a second domain.

## Alternative: a private CA, without a domain

You can be your own certificate authority. Do this on your own computer, never on the server:

```sh
mkdir -m 700 vault-ca && cd vault-ca
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -days 3650 -keyout ca.key -out ca.pem \
  -subj "/CN=My vault CA" -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -addext "nameConstraints=critical,permitted;DNS:vault.home.arpa"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout key.pem -out vault.csr -subj "/CN=vault.home.arpa"
printf 'subjectAltName=DNS:vault.home.arpa\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' > vault.ext
openssl x509 -req -in vault.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 365 -extfile vault.ext -out cert.pem
```

Install the server with `--host vault.home.arpa`. Put `cert.pem` and `key.pem` in `/etc/keepwire/tls`, owned by `root:keepwire` with mode 640, and run `sudo systemctl start keepwire`. Add `10.66.66.1 vault.home.arpa` to the hosts file of each device, and import `ca.pem` as a trusted authority in each browser.

The name constraint means that this CA works for the vault's name only. Even so, whoever has `ca.key` and its password can pretend to be your vault. The work of trusting it on every device, and of renewing by hand each year, is why a domain is easier.
