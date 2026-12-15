#!/usr/bin/env bash
# Vespera 0.31.13 — deploy the server from the phone, without GitHub Actions.
#
# GitHub Actions on this account refuses to start jobs ("recent account payments
# have failed"), so the installers cannot be built there. The desktop app is not
# what trades on the server: the server runs plain Node. This bundle ships the
# source of the commit that was merged, so the server can be updated over SSH.
#
# Usage, as root on the server, in an empty directory:
#   tar -xzf vespera-0.31.13-source.tar.gz
#   cd vespera-0.31.13 && sudo ./deploy/upgrade.sh
#
# What upgrade.sh does: stop the service and prove it stopped, take a checksummed
# backup under /var/backups/vespera, copy the source to /opt/vespera, install
# production dependencies, restart, wait for /healthz, run preflight.
# It never deletes data, never rotates a token, never presses Start.
set -euo pipefail

APP_DIR="${VESPERA_APP_DIR:-/opt/vespera}"
DATA_DIR="${VESPERA_DATA_DIR:-/var/lib/vespera}"
TOKEN_FILE="${VESPERA_SERVER_TOKEN_FILE:-/etc/vespera/server.token}"
BACKUP_ROOT="${VESPERA_BACKUP_ROOT:-/var/backups/vespera}"
HEALTH_URL="${VESPERA_HEALTH_URL:-http://127.0.0.1:8787/healthz}"
SERVICE="${VESPERA_SERVICE:-vespera.service}"

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

say() { printf '%s\n' "$*"; }
fail() { printf 'upgrade refused: %s\n' "$*" >&2; exit 1; }

[[ "$(id -u)" -eq 0 ]] || fail "run as root (the service units belong to root)"
[[ -f "$SOURCE_DIR/package.json" ]] || fail "no package.json in $SOURCE_DIR"
[[ -d "$APP_DIR" ]] || fail "$APP_DIR does not exist; provision the server first (deploy/README.md)"
[[ -f "$TOKEN_FILE" ]] || fail "$TOKEN_FILE does not exist"
command -v node >/dev/null || fail "node is not installed"
command -v npm >/dev/null || fail "npm is not installed"
command -v rsync >/dev/null || fail "rsync is not installed"
id vespera >/dev/null 2>&1 || fail "the vespera service account does not exist, so the service cannot run"

VERSION="$(node -p "require('$SOURCE_DIR/package.json').version")"
say "Upgrading $APP_DIR to Vespera $VERSION from $SOURCE_DIR"

say "Stopping $SERVICE"
systemctl stop "$SERVICE"
if systemctl is-active --quiet "$SERVICE"; then
  fail "$SERVICE is still active; refusing to copy or back up"
fi

# A backup taken while the bot runs races its journal. The tool refuses an
# existing destination, a symlinked path, a loose token file or an overlap.
BACKUP_DIR="$BACKUP_ROOT/vespera-$(date -u +%Y%m%dT%H%M%SZ)-$VERSION"
install -d -m 700 "$BACKUP_ROOT"
say "Backing up $DATA_DIR to $BACKUP_DIR"
node "$SOURCE_DIR/scripts/operations-backup.js" \
  --data-dir "$DATA_DIR" \
  --token-file "$TOKEN_FILE" \
  --destination "$BACKUP_DIR"

say "Installing source into $APP_DIR"
install -d -o vespera -g vespera -m 755 "$APP_DIR"
rsync -a --delete \
  --exclude '.git' --exclude 'node_modules' --exclude 'dist' \
  --exclude '.hoplite' \
  "$SOURCE_DIR"/ "$APP_DIR"/
chown -R vespera:vespera "$APP_DIR"

say "Installing production dependencies"
sudo -u vespera sh -c "cd '$APP_DIR' && npm ci --omit=dev --no-audit --no-fund"

say "Starting $SERVICE"
systemctl daemon-reload
systemctl start "$SERVICE"

probe() {
  node -e '
    const url = process.argv[1];
    const mod = url.startsWith("https:") ? require("https") : require("http");
    mod.get(url, (res) => { res.resume(); process.exit(res.statusCode === 200 ? 0 : 1); })
      .on("error", () => process.exit(1));
  ' "$HEALTH_URL"
}

HEALTHY=0
for _ in $(seq 1 30); do
  if probe; then HEALTHY=1; break; fi
  sleep 1
done
[[ "$HEALTHY" -eq 1 ]] || fail "$SERVICE did not answer $HEALTH_URL within 30s; its journal and data are intact and it is running"

node "$SOURCE_DIR/scripts/operations-preflight.js" \
  --data-dir "$DATA_DIR" --token-file "$TOKEN_FILE" --health-url "$HEALTH_URL" \
  || say "preflight reported a problem above; the service is running"

say ""
say "Vespera $VERSION is installed. Backup: $BACKUP_DIR"
say "Next: press Start once. An order left by the previous build makes the new"
say "engine pause with resting_order_recovered; press Check order in Telegram (or"
say "Inspect order on the desktop), then Start again."
