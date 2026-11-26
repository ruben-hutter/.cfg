#!/usr/bin/env bash
# Launch kDrive once the system tray is available.
#
# kDrive minimizes to the tray; if it starts before a StatusNotifier host
# exists, it falls back to popping up its settings window at login. Waiting
# for org.kde.StatusNotifierWatcher prevents that (hard cap 120 s so a broken
# tray can never block kDrive entirely).
set -u

WATCHER="org.kde.StatusNotifierWatcher"
LOG_TAG="${0##*/}"

# Single instance guard
if pgrep -f -- "$HOME/.local/bin/kDrive.AppImage" >/dev/null 2>&1; then
    logger -t "$LOG_TAG" "kDrive already running, nothing to do"
    exit 0
fi

for _ in $(seq 1 120); do
    busctl --user status "$WATCHER" >/dev/null 2>&1 && break
    sleep 1
done

if busctl --user status "$WATCHER" >/dev/null 2>&1; then
    logger -t "$LOG_TAG" "tray watcher present, starting kDrive"
else
    logger -t "$LOG_TAG" "WARNING: tray watcher not seen after 120s, starting kDrive anyway"
fi

exec "$HOME/.local/bin/kDrive.AppImage"
