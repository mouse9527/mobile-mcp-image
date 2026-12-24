#!/bin/sh
# Starts a throw-away virtual desktop, then runs the given command on it.
set -eu
export DISPLAY=:99 XDG_MENU_PREFIX=xfce- XFCE_PANEL_MIGRATE_DEFAULT=1 NO_AT_BRIDGE=1
Xvfb "$DISPLAY" -screen 0 "${SCREEN:-720x1184}x24" -s 0 -nolisten tcp 2>/tmp/xvfb.log &
dbus=
n=0
until xdotool search --onlyvisible --class xfce4-panel >/dev/null 2>&1 && xdotool search --onlyvisible --class xfdesktop >/dev/null 2>&1; do
	if [ -z "$dbus" ] && xdotool getdisplaygeometry >/dev/null 2>&1; then
		dbus-run-session -- xfce4-session >/tmp/xfce.log 2>&1 &
		dbus=started
	fi
	n=$((n + 1))
	[ $n -lt 150 ] || { echo "the desktop did not start" >&2; cat /tmp/xvfb.log /tmp/xfce.log >&2; exit 1; }
	sleep 0.2
done
sleep 2 # icons and panel plugins
exec "$@"
