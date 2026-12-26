#!/bin/bash
# Klipper's batch mode: read a config and a G-code file with no board attached.
# Usage: batch.sh <gcode> <main dictionary> [NAME=dictionary ...]
# Every endstop "triggers" and every temperature wait is skipped, so this checks the config,
# the macros and the move limits. It says nothing about homing, leveling or heating.
#
# In a container that's always there (firmware/quicklook/inside.py), DW_KLIPPER is the folder with
# klipper and klippy-env. Klipper is copied first, as this changes it.
set -euo pipefail
prepared=${DW_PREPARED:-/prepared} tmp=${DW_TMP:-/tmp} klipper=/opt/klipper env=/opt/klippy-env
if [ -n "${DW_KLIPPER:-}" ]; then
  klipper=$tmp/klipper env=$DW_KLIPPER/klippy-env
  cp -a "$DW_KLIPPER/klipper" "$klipper"
fi
gcode=$1 main=$2
shift 2
config=/home/dw/printer_data/config  # where the config believes it is
mkdir -p "$config" && cp -r "$prepared/config/." "$config"
[ ! -d "$prepared/addons" ] || cp -r "$prepared/addons/klipper/." "$klipper/"
# Klipper 0.14 can't start in this mode with a CAN board: it makes up a reply to its own bus status
# query and then refuses it ("Unknown value '0'"). Skip that query, here only; the simulated
# printers run Klipper unchanged.
stats=$klipper/klippy/extras/canbus_stats.py
if grep -q 'canbus_bus_state=%u' "$stats"; then
  sed -i 's/^    def handle_connect(self):$/&\n        return/' "$stats"
fi
args=(-d "$main")
for d in "$@"; do args+=(-d "$d"); done
cd "$tmp"
# Happy Hare won't start without a log file, so one is given, and shown at the end.
status=0
"$env/bin/python" "$klipper/klippy/klippy.py" "$config/printer.cfg" \
  -i "$gcode" -o "$tmp/out.serial" -l "$tmp/klippy.log" "${args[@]}" || status=$?
cat "$tmp/klippy.log"
exit $status
