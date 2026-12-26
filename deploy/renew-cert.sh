#!/usr/bin/env bash
# Gets or renews the vault's certificate and copies it to the server.
#
# Run this on your own computer, not on the server. Let's Encrypt checks a DNS record, because the
# server cannot be reached from the internet. That needs a Cloudflare API token, and such a token can
# edit the whole DNS zone. Someone who broke into the server would then control your domain, so the
# token stays away from the server. docs/CERTIFICATE.md has the setup and the alternatives.
#
# Safe to run every day: it does nothing while the certificate has 30 days left and the server has it.

set -euo pipefail
umask 077

DAYS=30
TOKEN_FILE=${KEEPWIRE_DNS_TOKEN_FILE:-$HOME/.config/keepwire/cloudflare-token}
LEGO_DIR=${KEEPWIRE_LEGO_DIR:-$HOME/.local/share/keepwire/lego}

die() {
    printf 'Error: %s\n' "$*" >&2
    exit 1
}

usage="usage: renew-cert.sh --host vault.example.com --email you@example.com --server user@10.66.66.1 [--key ssh-key-file]"
host="" email="" server=""
ssh_options=(-o ConnectTimeout=15)
while (( $# )); do
    case $1 in
        --host) host=${2:?$usage}; shift 2 ;;
        --email) email=${2:?$usage}; shift 2 ;;
        --server) server=${2:?$usage}; shift 2 ;;
        --key) ssh_options+=(-o IdentitiesOnly=yes -i "${2:?$usage}"); shift 2 ;;
        *) die "$usage" ;;
    esac
done
[[ -n $email && -n $server && $server != -* ]] || die "$usage"
# One name, never a wildcard: a stolen key must not work for the rest of the domain.
[[ $host =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || die "--host must be one full host name, without a wildcard"

cert=$LEGO_DIR/certificates/$host.crt
key=$LEGO_DIR/certificates/$host.key

if ! openssl x509 -in "$cert" -noout -checkend $(( DAYS * 86400 )) >/dev/null 2>&1; then
    command -v lego >/dev/null || die "lego is not installed. Get it from https://github.com/go-acme/lego/releases"
    [[ $(lego --version) =~ version\ ([0-9]+) && ${BASH_REMATCH[1]} -ge 5 ]] || die "lego 5 or newer is needed"
    [[ -f $TOKEN_FILE ]] || die "Put the Cloudflare API token in $TOKEN_FILE"
    [[ -z $(find "$TOKEN_FILE" \( -perm -040 -o -perm -004 \)) ]] || die "Others can read the token. Run: chmod 600 $TOKEN_FILE"
    echo "Asking Let's Encrypt for a certificate for $host"
    CLOUDFLARE_DNS_API_TOKEN_FILE=$TOKEN_FILE lego run --path "$LEGO_DIR" --accept-tos --email "$email" \
        --dns cloudflare --domains "$host" --renew-force --no-random-sleep
fi

# Compare with the server each time, so that a failed copy is repaired by the next run.
if ssh "${ssh_options[@]}" "$server" 'sudo cat /etc/keepwire/tls/cert.pem 2>/dev/null' | cmp -s - "$cert"; then
    echo "The server has the current certificate: $(openssl x509 -in "$cert" -noout -enddate)"
    exit 0
fi

# Unpack beside the target and rename, so the server never reads half a file. It loads the new pair
# by itself; "start" matters only for the first certificate.
# shellcheck disable=SC2016 # the server expands these variables, not this computer
install_remote='
    set -eu
    umask 077
    cd /etc/keepwire/tls
    tmp=$(mktemp -d .new.XXXXXX)
    trap "rm -rf $tmp" EXIT
    tar -xf - -C "$tmp"
    chown root:keepwire "$tmp/key.pem" "$tmp/cert.pem"
    chmod 640 "$tmp/key.pem" "$tmp/cert.pem"
    mv -f "$tmp/key.pem" key.pem
    mv -f "$tmp/cert.pem" cert.pem
    systemctl start keepwire
'
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
cp "$cert" "$staging/cert.pem"
cp "$key" "$staging/key.pem"
# shellcheck disable=SC2029
COPYFILE_DISABLE=1 tar -cf - -C "$staging" key.pem cert.pem | ssh "${ssh_options[@]}" "$server" "sudo sh -c '$install_remote'"
echo "Copied the certificate to $server: $(openssl x509 -in "$cert" -noout -enddate)"
