#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Try the extension in a GNOME Shell that runs in a window, without logging
# out. The nested shell gets its own profile (settings, extensions, keyring
# and session bus), so nothing in your real session is loaded or changed.
#
# Usage: tools/nested.sh [--server URL] [--reset] [--host]
#
#   --server URL  llama-swap address to use (remembered in the profile)
#   --reset       start from an empty profile
#   --host        never use a distrobox, even without mutter-devkit
#
# GNOME Shell needs the "mutter-devkit" viewer to show itself in a window.
# Where the host does not have it (image-based systems such as Silverblue or
# Bazzite, where installing it means a reboot), the script runs GNOME Shell
# from a distrobox instead and creates that box on first use.
#
# Limits of a nested shell: it cannot see your user systemd units, so service
# control is not testable here, and API keys go to a throwaway keyring inside
# the profile that is unlocked with a fixed password. Use --reset to wipe it.

set -eu

BOX=${NESTED_BOX:-gnome-devkit}
DEVKIT=/usr/libexec/mutter-devkit
REPO=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
UUID=$(sed -n 's/.*"uuid": *"\([^"]*\)".*/\1/p' "$REPO/metadata.json")
ZIP="$REPO/build/$UUID.shell-extension.zip"
PROFILE="${XDG_CACHE_HOME:-$HOME/.cache}/llama-swap-nested"
HOST_RUNTIME=${NESTED_HOST_RUNTIME:-${XDG_RUNTIME_DIR:-/run/user/$(id -u)}}
# Kept short: Wayland socket paths are limited to 108 bytes.
RUNTIME="$HOST_RUNTIME/llama-swap-nested"
SETTINGS=/org/gnome/shell/extensions/llama-swap-menu

die() {
    echo "nested.sh: $*" >&2
    exit 1
}

[ -n "$UUID" ] || die "could not read the UUID from metadata.json"

# ---- Inside the private session bus ---------------------------------------

if [ "${1:-}" = "--inner" ]; then
    server=${2:-}

    dconf write /org/gnome/shell/enabled-extensions "['$UUID']"
    dconf write /org/gnome/shell/disable-user-extensions false
    # There is no user systemd on this bus, so unit detection cannot work.
    dconf write "$SETTINGS/first-run-done" true
    if [ -n "$server" ]; then
        dconf write "$SETTINGS/server-url" "'$server'"
    fi

    keyring_pid=
    if command -v gnome-keyring-daemon > /dev/null 2>&1; then
        printf nested | gnome-keyring-daemon --unlock --foreground \
            --components=secrets > /dev/null 2>&1 &
        keyring_pid=$!
    fi

    status=0
    gnome-shell --devkit || status=$?

    if [ -n "$keyring_pid" ]; then
        kill "$keyring_pid" 2> /dev/null || true
    fi
    exit "$status"
fi

# ---- Inside the profile environment (host or distrobox) -------------------

if [ "${1:-}" = "--session" ]; then
    shift
    [ -x "$DEVKIT" ] || die "$DEVKIT is missing here"

    mkdir -p "$PROFILE/home" "$PROFILE/data" "$PROFILE/config" "$PROFILE/cache"
    mkdir -p "$RUNTIME"
    chmod 700 "$RUNTIME"
    trap 'rm -rf "$RUNTIME"' EXIT

    # The viewer is a normal app on the host compositor, and screen content
    # reaches it through the host's PipeWire; both live in the real runtime
    # directory, so name them by absolute path.
    WAYLAND_DISPLAY="$HOST_RUNTIME/$(basename "${WAYLAND_DISPLAY:-wayland-0}")"
    PIPEWIRE_REMOTE="$HOST_RUNTIME/pipewire-0"
    [ -S "$WAYLAND_DISPLAY" ] || die "no Wayland display at $WAYLAND_DISPLAY"

    # A distrobox has no system bus of its own; use the host's.
    if [ ! -S /run/dbus/system_bus_socket ] &&
        [ -S /run/host/run/dbus/system_bus_socket ]; then
        DBUS_SYSTEM_BUS_ADDRESS=unix:path=/run/host/run/dbus/system_bus_socket
        export DBUS_SYSTEM_BUS_ADDRESS
    fi

    unset DISPLAY DBUS_SESSION_BUS_ADDRESS XDG_SESSION_ID XDG_CURRENT_DESKTOP
    export WAYLAND_DISPLAY PIPEWIRE_REMOTE
    export HOME="$PROFILE/home"
    export XDG_DATA_HOME="$PROFILE/data"
    export XDG_CONFIG_HOME="$PROFILE/config"
    export XDG_CACHE_HOME="$PROFILE/cache"
    export XDG_RUNTIME_DIR="$RUNTIME"
    export XDG_SESSION_TYPE=wayland

    dbus-run-session -- "$REPO/tools/nested.sh" --inner "${1:-}"
    exit $?
fi

# ---- Entry point -----------------------------------------------------------

server=
reset=false
use_host=false
while [ $# -gt 0 ]; do
    case "$1" in
    --server)
        [ $# -ge 2 ] || die "--server needs an address"
        server=$2
        shift 2
        ;;
    --reset)
        reset=true
        shift
        ;;
    --host)
        use_host=true
        shift
        ;;
    -h | --help)
        sed -n '4,22p' "$0" | sed 's/^# \{0,1\}//'
        exit 0
        ;;
    *) die "unknown option: $1" ;;
    esac
done

[ -f "$ZIP" ] || die "$ZIP not found; run 'make pack' first"
# Installing an old build looks exactly like a change that does not work.
stale=$(find "$REPO/extension.js" "$REPO/prefs.js" "$REPO/lib" \
    "$REPO/metadata.json" "$REPO/stylesheet.css" "$REPO/schemas" "$REPO/icons" \
    -newer "$ZIP" -print -quit)
[ -z "$stale" ] || die "${stale#"$REPO/"} is newer than the build; run 'make nested' (or 'make pack' first)"

if $reset; then
    rm -rf "$PROFILE"
fi

# Install the freshly built extension into the profile.
target="$PROFILE/data/gnome-shell/extensions/$UUID"
rm -rf "$target"
mkdir -p "$target"
unzip -q "$ZIP" -d "$target"
glib-compile-schemas --strict "$target/schemas"

if [ -x "$DEVKIT" ] || $use_host; then
    exec "$REPO/tools/nested.sh" --session "$server"
fi

command -v distrobox > /dev/null 2>&1 ||
    die "mutter-devkit is not installed and distrobox is not available"

# Prefer the system podman: other builds on PATH (Homebrew's, for one) can
# fail to create a box on image-based hosts.
if [ -x /usr/bin/podman ]; then
    PATH="/usr/bin:$PATH"
    export PATH
fi

if ! distrobox list 2> /dev/null | grep -q "| $BOX "; then
    # Match the host release so the nested shell is the version you run.
    release=$(. /etc/os-release && echo "${VERSION_ID:-}")
    image=${NESTED_IMAGE:-registry.fedoraproject.org/fedora-toolbox:$release}
    echo "Creating distrobox '$BOX' from $image (first run only)..."
    distrobox create --yes --name "$BOX" --image "$image"
    distrobox enter "$BOX" -- sudo dnf install -y \
        gnome-shell mutter-devkit dbus-daemon gnome-keyring adwaita-icon-theme
fi

exec distrobox enter "$BOX" -- \
    env NESTED_HOST_RUNTIME="$HOST_RUNTIME" \
    "$REPO/tools/nested.sh" --session "$server"
