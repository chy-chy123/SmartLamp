#!/usr/bin/env bash
set -euo pipefail
if [[ "$(id -u)" != 0 ]]; then
    echo "Run this script with sudo." >&2
    exit 1
fi
if [[ $# != 1 || ! "$1" =~ ^[A-Za-z0-9.-]+$ ]]; then
    echo "Usage: sudo bash deploy/ubuntu24/install.sh PUBLIC_IP_OR_HOSTNAME" >&2
    exit 2
fi
public_host="$1"
source_dir="$(cd "$(dirname "$0")/../.." && pwd)"
target=/opt/smartlamp
envfile=/etc/smartlamp/smartlamp.env
apt-get update
apt-get install -y python3-venv nginx curl rsync
if ! id smartlamp >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/smartlamp --shell /usr/sbin/nologin smartlamp
fi
install -d -m 0700 /etc/smartlamp
install -d -o smartlamp -g smartlamp -m 0700 /var/lib/smartlamp
install -d "$target"
if [[ "$source_dir" != "$target" ]]; then
    rsync -a --exclude=__pycache__/ --exclude=/static/snapshots/ \
        "$source_dir"/{app.py,wsgi.py,requirements-server.txt,backend,templates,static,hardware} "$target/"
fi
install -d -o smartlamp -g smartlamp -m 0700 "$target/config" "$target/static/snapshots"
python3 -m venv "$target/.venv"
"$target/.venv/bin/python" -m pip install -r "$target/requirements-server.txt"
if [[ ! -e "$envfile" ]]; then
    (umask 077
    tmp="$(mktemp /etc/smartlamp/env.XXXXXX)"
    trap 'rm -f -- "$tmp"' EXIT
    python3 - "$public_host" > "$tmp" <<'PY'
import secrets
import sys
print("SMARTLAMP_CLOUD_TCP_PORT=9000")
print("SMARTLAMP_ACK_TIMEOUT=1.5")
print("SMARTLAMP_DISABLE_CAMERA=1")
print("SMARTLAMP_PUBLIC_HOST=" + sys.argv[1])
print("SMARTLAMP_DEVICES_PATH=/var/lib/smartlamp/devices.json")
print("SMARTLAMP_SECRET_KEY=" + secrets.token_hex(32))
print("SMARTLAMP_ACCESS_PASSWORD=" + secrets.token_urlsafe(24))
PY
    mv -- "$tmp" "$envfile"
    )
fi
install -m 0644 "$source_dir/deploy/ubuntu24/smartlamp.service" /etc/systemd/system/smartlamp.service
install -m 0644 "$source_dir/deploy/ubuntu24/nginx-smartlamp.conf" /etc/nginx/sites-available/smartlamp
if [[ "$(readlink /etc/nginx/sites-enabled/default || true)" == /etc/nginx/sites-available/default ]]; then
    unlink /etc/nginx/sites-enabled/default
fi
ln -sfn /etc/nginx/sites-available/smartlamp /etc/nginx/sites-enabled/smartlamp
nginx -t
systemctl daemon-reload
systemctl enable smartlamp nginx
systemctl restart smartlamp
systemctl reload-or-restart nginx
curl --fail --silent --show-error --retry 8 --retry-connrefused --retry-delay 1 \
    http://127.0.0.1/api/auth/status | python3 -c 'import json,sys; s=json.load(sys.stdin); assert s["ok"] and s["auth_required"] and not s["authenticated"], s; print(s)'
echo "Deployment check passed. Read the access password locally: sudo grep '^SMARTLAMP_ACCESS_PASSWORD=' $envfile"
