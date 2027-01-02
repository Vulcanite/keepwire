#!/usr/bin/env bash
# Installs, upgrades and removes the KeepWire server on a systemd-based Linux machine that already
# runs a WireGuard interface. Read it before you run it as root.

set -Eeuo pipefail
umask 077

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PROGRAM_DIR=/usr/local/libexec/keepwire
COMMAND=/usr/local/bin/keepwire
UNIT=/etc/systemd/system/keepwire.service
CONFIG_DIR=/etc/keepwire
CONFIG=$CONFIG_DIR/keepwire.env
DATA_DIR=/var/lib/keepwire
SERVICE_USER=keepwire

die() {
    printf 'Error: %s\n' "$*" >&2
    exit 1
}

info() {
    printf '%s\n' "$*"
}

usage() {
    cat <<USAGE
Usage:
  sudo ./install.sh install --binary <file> --host <name> [--interface wg0]
      Install, or upgrade when it is already installed. Settings and data are kept.
  sudo ./install.sh uninstall [--purge]
      Remove the program. The vault and settings stay, unless you add --purge.
USAGE
}

# The interface's IPv4 address. Refuses anything that is not a private address.
vpn_address() {
    local found
    found=$(ip -4 -o addr show dev "$1" 2>/dev/null | awk '{ sub("/.*", "", $4); print $4 }') || true
    [[ -n $found ]] || die "Interface $1 has no IPv4 address. Is WireGuard up? Try: sudo wg show"
    [[ $found != *$'\n'* ]] || die "Interface $1 has more than one IPv4 address, so this script cannot choose."
    # RFC 1918, and 100.64.0.0/10.
    [[ $found =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.) ]] ||
        die "$found on $1 is a public address. KeepWire must only be reachable over the VPN."
    printf '%s\n' "$found"
}

write_config() {
    local host=$1 address=$2 current
    if [[ -e $CONFIG ]]; then
        info "Keeping the settings in $CONFIG"
        current=$(sed -n 's/^KEEPWIRE_LISTEN=//p' "$CONFIG")
        [[ $current == "$address":* ]] ||
            info "WARNING: it says KEEPWIRE_LISTEN=$current, but the VPN address is $address"
        sed -n 's/^KEEPWIRE_HOSTS=//p' "$CONFIG" | tr -d " \"'" | tr ',' '\n' | grep -Fx -- "$host" >/dev/null ||
            info "WARNING: $host is not in KEEPWIRE_HOSTS there, so the server will refuse that name"
        return
    fi
    cat > "$CONFIG" <<ENV
# Settings of the KeepWire server. docs/SPEC.md explains each one.
# Write the values without quotes, spaces or backslashes.
# After a change: sudo systemctl restart keepwire
KEEPWIRE_LISTEN=$address:443
KEEPWIRE_HOSTS=$host
KEEPWIRE_TLS_CERT=$CONFIG_DIR/tls/cert.pem
KEEPWIRE_TLS_KEY=$CONFIG_DIR/tls/key.pem

# Daily encrypted backups, see docs/BACKUP.md. They are off until all four are set.
#KEEPWIRE_R2_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
#KEEPWIRE_R2_BUCKET=
#KEEPWIRE_R2_ACCESS_KEY_ID=
#KEEPWIRE_R2_SECRET_ACCESS_KEY=
ENV
    info "Wrote $CONFIG"
}

install_binary() {
    local new=$PROGRAM_DIR/keepwire.new
    install -m 755 "$1" "$new"
    "$new" version >/dev/null 2>&1 || {
        rm -f "$new"
        die "$1 does not run here. Was it built for $(uname -m)?"
    }
    # Keep the version that works, not one that failed to start.
    if systemctl is-active --quiet keepwire && ! cmp -s "$new" "$PROGRAM_DIR/keepwire"; then
        cp -p "$PROGRAM_DIR/keepwire" "$PROGRAM_DIR/keepwire.previous"
    fi
    mv -f "$new" "$PROGRAM_DIR/keepwire"
    info "Installed KeepWire $("$PROGRAM_DIR/keepwire" version)"
}

# `sudo keepwire backup` and the other commands need the settings that systemd gives the service.
install_command() {
    cat > "$COMMAND" <<'WRAPPER'
#!/bin/sh
# Runs KeepWire with the settings of the service. Only root can read them.
# systemd takes a value as it is. A shell would act on a $ or & in a password, so do not source the file.
if [ -r /etc/keepwire/keepwire.env ]; then
    while read -r line || [ -n "$line" ]; do
        case $line in KEEPWIRE_*=*) ;; *) continue ;; esac
        value=${line#*=}
        case $value in \"*\" | \'*\') value=${value#?} value=${value%?} ;; esac
        export "${line%%=*}=$value"
    done < /etc/keepwire/keepwire.env
fi
exec /usr/local/libexec/keepwire/keepwire "$@"
WRAPPER
    chmod 755 "$COMMAND"
}

start_service() {
    if [[ ! -e $CONFIG_DIR/tls/cert.pem ]]; then
        info ""
        info "The server is not running yet, because it has no certificate."
        info "On your own computer, run deploy/renew-cert.sh. It copies the certificate here and starts the server."
        return
    fi
    systemctl restart keepwire
    # Active is not enough, because the server may still be waiting for the VPN address.
    local listen tries=0
    listen=$(sed -n "s/^KEEPWIRE_LISTEN=//p" "$CONFIG" | tr -d " \"'")
    until [[ -n $(ss -Hltn "src ${listen:-127.0.0.1:8443}") ]] || (( ++tries > 10 )); do sleep 1; done
    sleep 1
    if (( tries > 10 )) || ! systemctl is-active --quiet keepwire; then
        info "The server did not start. See: sudo journalctl -u keepwire -n 30"
        if [[ -e $PROGRAM_DIR/keepwire.previous ]]; then
            info "To go back to the previous version:"
            info "  sudo cp -p $PROGRAM_DIR/keepwire.previous $PROGRAM_DIR/keepwire && sudo systemctl restart keepwire"
        fi
        exit 1
    fi
    info "The server is running."
}

cmd_install() {
    local binary="" host="" interface=wg0 address
    while (( $# )); do
        case $1 in
            --binary) binary=${2:?--binary needs a file}; shift 2 ;;
            --host) host=${2:?--host needs a name}; shift 2 ;;
            --interface) interface=${2:?--interface needs a name}; shift 2 ;;
            *) usage >&2; die "Unknown option: $1" ;;
        esac
    done
    [[ -f $binary ]] || die "Give the KeepWire program with --binary <file>."
    [[ $host =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] ||
        die "Give the vault's full host name in lower case, for example --host vault.example.com"
    [[ $interface =~ ^[A-Za-z0-9_.+-]{1,15}$ ]] || die "Invalid interface name: $interface"
    address=$(vpn_address "$interface")

    if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
        useradd --system --user-group --no-create-home --home-dir "$DATA_DIR" --shell /bin/false "$SERVICE_USER"
    fi
    install -d -m 755 "$PROGRAM_DIR"
    install -d -m 750 -o root -g "$SERVICE_USER" "$CONFIG_DIR" "$CONFIG_DIR/tls"
    install -d -m 700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"

    write_config "$host" "$address"
    install_binary "$binary"
    install_command
    install -m 755 "$HERE/firewall.sh" "$PROGRAM_DIR/firewall.sh"
    sed "s/@INTERFACE@/$interface/g" "$HERE/keepwire.service" > "$UNIT"
    chmod 644 "$UNIT"
    systemctl daemon-reload
    systemctl enable --quiet keepwire
    start_service

    info ""
    info "To set up a new vault, connect to the VPN and open https://$host"
    info "It asks for a setup token. Once the server runs, print one with: sudo keepwire setup-token"
}

cmd_uninstall() {
    local purge=0 answer
    case ${1:-} in
        "") ;;
        --purge) purge=1 ;;
        *) usage >&2; die "Unknown option: $1" ;;
    esac
    if (( purge )); then
        info "This deletes the vault in $DATA_DIR and the settings in $CONFIG_DIR. Backups in the bucket stay."
        read -r -p "Type delete to go on: " answer
        [[ $answer == delete ]] || die "Nothing was removed."
    fi
    systemctl disable --now keepwire 2>/dev/null || true # stopping also closes the firewall port
    rm -f "$UNIT" "$COMMAND"
    rm -rf "$PROGRAM_DIR"
    systemctl daemon-reload
    if (( purge )); then
        rm -rf "$DATA_DIR" "$CONFIG_DIR"
        userdel "$SERVICE_USER" 2>/dev/null || true
        info "Removed KeepWire, its settings and the vault."
    else
        info "Removed KeepWire. The vault is still in $DATA_DIR and the settings in $CONFIG_DIR."
    fi
}

command=${1:-help}
(( $# )) && shift
case $command in
    install | uninstall)
        (( EUID == 0 )) || die "Run this as root, for example with sudo."
        command -v systemctl >/dev/null 2>&1 || die "This needs a Linux system with systemd."
        "cmd_$command" "$@"
        ;;
    help | -h | --help) usage ;;
    *) usage >&2; exit 2 ;;
esac
