#!/usr/bin/env bash
# Linux-only isolated desktop fixture runner. Requires sudo unshare, ip, setpriv, xvfb-run.
set -euo pipefail
script=$(realpath "${1:?Pass desktop test script}")
electron=$(realpath "${2:?Pass Electron binary}")
playwright=$(realpath "${3:?Pass installed Playwright module directory}")
source_dir=$(realpath "${VESPERA_TEST_SOURCE:-$(dirname "$0")/..}")
evidence=$(realpath -m "${4:-$source_dir/out/v2-merge-evidence}")
mkdir -p "$evidence"
profile=$(mktemp -d)
trap 'rm -rf -- "$profile"' EXIT
mkdir -p "$profile"/{home,config,cache,data,desktop}
# Only loopback; no inherited proxy, application credentials or host-network access.
sudo -n unshare --net bash -euc '
  ip link set lo up
  exec setpriv --reuid="$1" --regid="$2" --clear-groups --no-new-privs \
    env -i PATH=/usr/bin:/bin HOME="$3/home" XDG_CONFIG_HOME="$3/config" \
    XDG_CACHE_HOME="$3/cache" XDG_DATA_HOME="$3/data" LANG=C.UTF-8 \
    VESPERA_LAB_PROFILE="$3" VESPERA_LAB_SOURCE="$4" \
    xvfb-run -a --server-args="-screen 0 1600x1000x24" /usr/bin/node "${@:5}"
' vespera-lab "$(id -u)" "$(id -g)" "$profile" "$source_dir" "$script" "$electron" "$playwright" "$evidence"
