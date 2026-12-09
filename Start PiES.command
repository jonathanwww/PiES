#!/bin/bash
# Double-click in Finder to launch the prepared PiES browser application.
# Keep this file beside package.json; it finds the project from its own location.
set -u

PIES_PROJECT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)" || exit 1
cd "$PIES_PROJECT" || exit 1
PIES_LAUNCH_PID=""
PIES_LAUNCH_CHECK="${1:-}"

fail() {
    printf '\nPiES could not start: %s\n' "$1" >&2
    if [ -t 0 ] && [ "$PIES_LAUNCH_CHECK" != "--check" ]; then
        printf '\nPress Return to close this window. '
        read -r _pies_answer
    fi
    exit 1
}

if [ "$(uname -s)" != "Darwin" ]; then
    fail 'This launcher is for macOS.'
fi

# Finder does not necessarily load shell profiles. Prefer the runtime already
# used for this build, then try ordinary Node installations.
PIES_SELECTED_NODE=""
for pies_candidate in \
    "${PIES_NODE:-}" \
    "$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node" \
    /opt/homebrew/opt/node@24/bin/node \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "$(command -v node 2>/dev/null || true)"; do
    if [ -n "$pies_candidate" ] && [ -x "$pies_candidate" ] && \
        "$pies_candidate" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1)' >/dev/null 2>&1; then
        PIES_SELECTED_NODE="$pies_candidate"
        break
    fi
done
[ -n "$PIES_SELECTED_NODE" ] || fail 'Node.js 22.12 or newer is needed. Install Node.js 24, then try again.'
export PATH="$(dirname "$PIES_SELECTED_NODE"):/opt/homebrew/bin:/usr/local/bin:$PATH"
export PIES_PYTHON="${PIES_PYTHON:-$PIES_PROJECT/.venv/bin/python}"

[ -x "$PIES_PYTHON" ] || fail 'The Python environment is missing. Run yarn setup:python in the PiES folder first.'
[ -f "$PIES_PROJECT/node_modules/@theia/cli/bin/theia.js" ] || fail 'The application dependencies are missing. Run yarn install in the PiES folder first.'
[ -f "$PIES_PROJECT/browser-app/lib/backend/main.js" ] && \
    [ -f "$PIES_PROJECT/browser-app/lib/frontend/index.html" ] || fail 'The browser application has not been built. Run yarn build in the PiES folder first.'

if [ "${1:-}" = "--check" ]; then
    "$PIES_SELECTED_NODE" --version || exit 1
    "$PIES_PYTHON" --version || exit 1
    printf 'PiES launcher is ready. Application files and local runtimes were found.\n'
    exit 0
fi

export PIES_PORT="${PIES_PORT:-3000}"
case "$PIES_PORT" in ''|*[!0-9]*) fail 'PIES_PORT must be a number between 1 and 65535.' ;; esac
[ "$PIES_PORT" -ge 1 ] && [ "$PIES_PORT" -le 65535 ] || fail 'PIES_PORT must be between 1 and 65535.'
PIES_LAUNCH_URL="http://127.0.0.1:$PIES_PORT/"
PIES_LAUNCH_LOG="$PIES_PROJECT/.pies-data/mac-launcher.log"

check_server() {
    # Recognize PiES, rather than opening an unrelated app using the same port.
    local pies_page
    if ! pies_page="$(/usr/bin/curl --noproxy '*' --silent --show-error --fail --connect-timeout 1 --max-time 2 "$PIES_LAUNCH_URL" 2>/dev/null)"; then
        return 1
    fi
    case "$pies_page" in *'<title>PiES</title>'*) return 0 ;; *) return 2 ;; esac
}

open_pies() {
    printf '\nOpening PiES at %s\n' "$PIES_LAUNCH_URL"
    /usr/bin/open "$PIES_LAUNCH_URL" || printf 'Open the address above in Safari or Chrome.\n'
}

check_server
pies_server_status=$?
if [ "$pies_server_status" -eq 0 ]; then
    printf 'PiES is already running.\n'
    open_pies
    exit 0
elif [ "$pies_server_status" -eq 2 ]; then
    fail "Another application is using port $PIES_PORT. Close it or set PIES_PORT to a different port."
fi

mkdir -p "$PIES_PROJECT/.pies-data" || fail 'Could not create the local log folder.'
printf 'Starting PiES…\nYour browser will open when it is ready.\n\nKeep this Terminal window open while presenting; you can minimize it.\nPress Control+C here to stop PiES.\n'

stop_pies() {
    if [ -n "$PIES_LAUNCH_PID" ] && kill -0 "$PIES_LAUNCH_PID" 2>/dev/null; then
        # start.mjs forwards this signal to its own Theia child process.
        kill -TERM "$PIES_LAUNCH_PID" 2>/dev/null || true
        wait "$PIES_LAUNCH_PID" 2>/dev/null || true
    fi
}
trap stop_pies EXIT
trap 'exit 0' INT TERM HUP

"$PIES_SELECTED_NODE" "$PIES_PROJECT/scripts/start.mjs" browser >"$PIES_LAUNCH_LOG" 2>&1 &
PIES_LAUNCH_PID=$!
pies_ready=0
for ((pies_attempt = 0; pies_attempt < 90; pies_attempt++)); do
    if ! kill -0 "$PIES_LAUNCH_PID" 2>/dev/null; then
        tail -n 25 "$PIES_LAUNCH_LOG" >&2
        fail "See the startup details above, or $PIES_LAUNCH_LOG."
    fi
    if check_server; then
        pies_ready=1
        break
    fi
    sleep 1
done
if [ "$pies_ready" -ne 1 ]; then
    tail -n 25 "$PIES_LAUNCH_LOG" >&2
    fail "PiES did not become ready. Startup details are in $PIES_LAUNCH_LOG."
fi

open_pies
printf '\nPiES is ready. Leave this window open during your presentation.\n'
wait "$PIES_LAUNCH_PID"
pies_exit_status=$?
PIES_LAUNCH_PID=""
if [ "$pies_exit_status" -ne 0 ]; then
    tail -n 25 "$PIES_LAUNCH_LOG" >&2
    fail "PiES stopped unexpectedly. Details are in $PIES_LAUNCH_LOG."
fi
