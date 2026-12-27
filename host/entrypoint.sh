#!/bin/bash
# Start Klipper and Moonraker on the working copy of a printer's config.
#
# /prepared (read-only) is what `host/prepare.py` made. It's copied once into this container's
# own disk, so nothing the simulator saves can reach it. A new run is a new container, which is
# how the working copy gets thrown away.
#
# In the app (docker/run.py), all of this runs as an ordinary user from the start, and
# DW_PREPARED says where the config is.
set -euo pipefail

prepared=${DW_PREPARED:-/prepared}
data=/home/dw/printer_data
as_dw=()
[ "$(id -u)" != 0 ] || as_dw=(setpriv --reuid dw --regid dw --init-groups)

if [ ! -e "$data/config/printer.cfg" ]; then
  mkdir -p "$data"/{config,gcodes,logs,comms}
  cp -r "$prepared/config/." "$data/config/"
  # Modules such as Happy Hare's, which its installer links into these folders on a real printer.
  if [ -d "$prepared/addons" ]; then
    cp -r "$prepared/addons/klipper/." /opt/klipper/
    cp -r "$prepared/addons/moonraker/." /opt/moonraker/
  fi
  [ "$(id -u)" != 0 ] || chown -R dw:dw "$data"
fi

# The config's own serial paths, pointing at what the board program provides in /run/dw.
while read -r path target; do
  mkdir -p "$(dirname "$path")"
  ln -sfn "$target" "$path"
done < "$prepared/serial-links"

# There's no Pi. 45.0 C until something else writes here (in place, Klipper keeps it open).
[ -e /run/dw/pi_temp ] || echo 45000 > /run/dw/pi_temp

# With simd, Klipper reads simd's clock, so when the simulator pauses, Klipper does too. The
# library looks for the clock once, as Klipper starts, so simd has to be there first.
klipper_env=()
if [ -n "${DW_HOSTCLOCK:-}" ]; then
  for _ in $(seq 100); do [ -e /run/dw/clock ] && break; sleep 0.1; done
  [ -e /run/dw/clock ] || echo "simd hasn't made /run/dw/clock; Klipper is on Linux's own clock"
  klipper_env=(env "LD_PRELOAD=$DW_HOSTCLOCK")
fi

"${as_dw[@]}" /opt/moonraker-env/bin/python /opt/moonraker/moonraker/moonraker.py -d "$data" &
"${as_dw[@]}" "${klipper_env[@]}" /opt/klippy-env/bin/python /opt/klipper/klippy/klippy.py \
  "$data/config/printer.cfg" -I "$data/comms/klippy.serial" \
  -a "$data/comms/klippy.sock" -l "$data/logs/klippy.log" &

# Mainsail reads the printer's name and colors from Moonraker's database.
(
  until curl -sf http://127.0.0.1:7125/server/info >/dev/null; do sleep 0.5; done
  while read -r body; do
    curl -sf -o /dev/null -H 'Content-Type: application/json' -d "$body" \
      http://127.0.0.1:7125/server/database/item || echo "could not store: $body"
  done < "$prepared/mainsail-db.jsonl"
) &

# Klipper or Moonraker ending means something is wrong: stop, so it's noticed.
wait -n %1 %2 || true
echo "Klipper or Moonraker stopped; see $data/logs"
exit 1
