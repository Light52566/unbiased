#!/usr/bin/env bash
# First-time setup of a fresh Ubuntu 24.04 server for the beta. Run it as root, over SSH with
# a key that already works, because it turns password logins off (docs/runbooks/cloud-server.md):
#   ssh root@<server> 'cat > setup-server.sh && bash setup-server.sh <user> </dev/null' < infra/prod/setup-server.sh
# Installs Docker, creates <user> (Docker access, no sudo, root's SSH keys), adds swap and a
# firewall that only lets SSH in, turns IPv6 off, then restarts the server. Safe to run again.
# For another timezone than Europe/Istanbul, put TZ=<zone> before `bash`, e.g. TZ=Europe/Berlin.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: $0 <user>" >&2; exit 2; }
user="$1"
[ "$(id -u)" = 0 ] || { echo "run this as root" >&2; exit 1; }
# Without a key, turning passwords off would lock everyone out.
[ -s /root/.ssh/authorized_keys ] || { echo "add an SSH key for root first (ssh-copy-id)" >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
apt=(apt-get -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confold)
"${apt[@]}" update
"${apt[@]}" upgrade
"${apt[@]}" install curl ufw rclone cron unattended-upgrades
timedatectl set-timezone "${TZ:-Europe/Istanbul}"   # backup.sh's 03:30 is local time

command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
systemctl enable --now docker cron

id "$user" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$user"
usermod -aG docker "$user"
install -d -m 700 -o "$user" -g "$user" "/home/$user/.ssh"
install -m 600 -o "$user" -g "$user" /root/.ssh/authorized_keys "/home/$user/.ssh/authorized_keys"

if [ ! -f /swapfile ]; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# Image downloads from GHCR kept being reset over the server's IPv6 route (2026-12-27).
# A workaround, not a requirement: on another host, or once pulls work over IPv6, try without it.
printf 'net.ipv6.conf.all.disable_ipv6=1\nnet.ipv6.conf.default.disable_ipv6=1\n' > /etc/sysctl.d/99-no-ipv6.conf

# Only SSH comes in: the site uses cloudflared's outgoing connection.
ufw allow OpenSSH
ufw --force enable

printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' \
  > /etc/ssh/sshd_config.d/00-unbiased.conf
sshd -t
systemctl restart ssh
shutdown -r +1
echo "setup done, restarting in 1 minute"
