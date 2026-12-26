#!/usr/bin/env bash
# Opens the vault's port on the WireGuard interface, and closes it again. keepwire.service runs
# this as root before the server starts and after it stops.
#
# Many cloud images, and servers set up with wg-manager, reject every port that was not opened on
# purpose. The rule here covers one interface, one address and one port. IPv4 only.

set -euo pipefail

# What was opened, so that it can be closed after the settings change. Only root can write here.
STATE=/run/keepwire-firewall

usage() {
    echo "usage: firewall.sh open <interface> <address:port> | close" >&2
    exit 2
}

has() { command -v "$1" >/dev/null 2>&1; }

# change <add|delete> <interface> <address> <port>
change() {
    local action=$1 interface=$2 address=$3 port=$4 zone rich
    local -a rule=(INPUT -i "$interface" -d "$address" -p tcp --dport "$port" -j ACCEPT)

    if has iptables; then
        if [[ $action == add ]]; then
            iptables -w -C "${rule[@]}" 2>/dev/null || iptables -w -I "${rule[@]}"
        else
            while iptables -w -D "${rule[@]}" 2>/dev/null; do :; done
        fi
    fi

    # UFW and firewalld keep their own rules, so they need to know as well. Both ignore repeats.
    if has ufw && ufw status 2>/dev/null | grep -q '^Status: active'; then
        rule=(allow in on "$interface" to "$address" port "$port" proto tcp)
        if [[ $action == add ]]; then
            ufw "${rule[@]}"
        else
            ufw delete "${rule[@]}" || true
        fi
    elif has firewall-cmd && firewall-cmd --state >/dev/null 2>&1; then
        zone=$(firewall-cmd --get-zone-of-interface="$interface" 2>/dev/null) || zone=$(firewall-cmd --get-default-zone)
        rich="rule family=ipv4 destination address=$address/32 port port=$port protocol=tcp accept"
        [[ $action == add ]] || action=remove
        # Now, and after firewalld reloads.
        firewall-cmd --zone="$zone" "--$action-rich-rule=$rich" || true
        firewall-cmd --permanent --zone="$zone" "--$action-rich-rule=$rich" || true
    fi
}

close_port() {
    local interface address port
    [[ -f $STATE ]] || return 0
    read -r interface address port < "$STATE"
    change delete "$interface" "$address" "$port"
    rm -f "$STATE"
}

case ${1:-} in
    open)
        (( $# == 3 )) || usage
        [[ $3 =~ ^([0-9.]+):([0-9]+)$ ]] || { echo "firewall.sh: '$3' is not an IPv4 address and port" >&2; exit 1; }
        address=${BASH_REMATCH[1]} port=${BASH_REMATCH[2]}
        close_port
        (umask 077; echo "$2 $address $port" > "$STATE")
        change add "$2" "$address" "$port"
        ;;
    close)
        close_port
        ;;
    *)
        usage
        ;;
esac
