#!/bin/bash
# Runs in the container: simd, Klipper, then the test.
# Usage: inside.sh <config> <test arguments...>
set -eu
config="$1"
shift
cp /hostclock/can.py /opt/klipper/klippy/

cp /target/release/simd /tmp/simd
stub=--stub-machine
[ "${MACHINE:-stub}" = stub ] || stub=
cp /printer/build.toml /tmp/build.toml
# The proof's limits are for Klipper and the boards, so Tap mustn't add its own error: the
# build gives it a real one's roughness, in every setting but the two that stay here. ROUGH_TAP=1 leaves
# that in, to see the limits fail.
if [ -z "$stub" ] && [ -z "${ROUGH_TAP:-}" ]; then
  sed -i -E '/^\[machine\.tap\]/,/^\[/ { /^(trigger|max_lift)_mm *=/b; /^[a-z_]+ *=/d }' /tmp/build.toml
fi
cp "$config" /tmp/printer.cfg
/tmp/simd $stub --moonraker none --speed "${SPEED:-1}" --report 30 /tmp/build.toml > /out/simd.log 2>&1 &
simd=$!
for _ in $(seq 50); do
  [ -e /run/dw/mcu ] && break
  sleep 0.1
done
cp /proof/dw_busy.py /opt/klipper/klippy/extras/
printf '\n[dw_busy]\n' >> /tmp/printer.cfg
if [ -n "${TRACE:-}" ]; then
  cp /proof/dw_trace.py /opt/klipper/klippy/extras/
  printf '\n[dw_trace]\n' >> /tmp/printer.cfg
fi
cc -O2 -shared -fPIC -o /tmp/dw_hostclock.so /hostclock/dw_hostclock.c -ldl -lpthread
[ -n "${NO_CLOCK:-}" ] || export LD_PRELOAD=/tmp/dw_hostclock.so
python /opt/klipper/klippy/klippy.py /tmp/printer.cfg -a /tmp/klippy.sock \
  -l /out/klippy.log > /out/klippy.out 2>&1 &

unset LD_PRELOAD

status=0
python /proof/drive.py "$@" || status=$?
kill -0 "$simd" 2>/dev/null || { echo "simd has stopped:"; tail -5 /out/simd.log; status=1; }
chmod -R a+rw /out
exit $status
