#!/usr/bin/env bash
# Installs unifi-relay on the Raspberry Pi that runs the Home Screens hub.
#
#   sudo ./install-relay.sh <unifi-console-ip> [port]
#
# Reads the console's certificate fingerprint, shows it to you for
# confirmation, writes /etc/unifi-relay.env and starts the service.
# Re-run it if the console's certificate changes.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0 <console-ip>" >&2
  exit 1
fi

HOST="${1:-}"
PORT="${2:-443}"
if [[ -z "$HOST" ]]; then
  echo "Usage: sudo $0 <unifi-console-ip> [port]" >&2
  exit 1
fi

NODE="$(command -v node || true)"
if [[ -z "$NODE" ]]; then
  echo "Node.js not found. Home Screens normally installs Node 22; check 'node -v'." >&2
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
install -d -m 0755 /opt/unifi-relay
install -m 0644 "$HERE/unifi-relay.mjs" /opt/unifi-relay/unifi-relay.mjs

echo "Reading certificate from $HOST:$PORT ..."
OUT="$("$NODE" /opt/unifi-relay/unifi-relay.mjs fingerprint "$HOST" "$PORT")"
echo "$OUT" | grep -v '^UNIFI_CERT_SHA256='
FP="$(echo "$OUT" | sed -n 's/^UNIFI_CERT_SHA256=//p')"
if [[ -z "$FP" ]]; then
  echo "Could not read the fingerprint." >&2
  exit 1
fi

echo
echo "You can compare it with the certificate your browser shows at https://$HOST"
read -r -p "Does this look right, and should the relay be pinned to this certificate? [y/N] " ANSWER
if [[ ! "$ANSWER" =~ ^[yYjJ]$ ]]; then
  echo "Aborted. Nothing in /etc was changed."
  exit 1
fi

umask 077
cat > /etc/unifi-relay.env <<EOF
UNIFI_HOST=$HOST
UNIFI_PORT=$PORT
UNIFI_CERT_SHA256=$FP
LISTEN_HOST=127.0.0.1
LISTEN_PORT=8787
EOF
chmod 0644 /etc/unifi-relay.env   # contains no secrets

install -m 0644 "$HERE/unifi-relay.service" /etc/systemd/system/unifi-relay.service
systemctl daemon-reload
systemctl enable unifi-relay.service
systemctl restart unifi-relay.service
sleep 1

if command -v curl >/dev/null; then
  echo
  echo "Health check:"
  curl -fsS http://127.0.0.1:8787/health && echo
fi

echo
echo "Done. Test with your API key:"
echo "  curl -s -H 'X-API-Key: YOUR_KEY' http://127.0.0.1:8787/proxy/protect/integration/v1/sensors"
echo "Logs: journalctl -u unifi-relay -f"
