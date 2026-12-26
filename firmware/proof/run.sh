#!/bin/bash
# Proves the boards with Klipper's real host. Builds what it needs.
# Usage: bash firmware/proof/run.sh ready steppers home probe [load:30]
#        CONFIG=/proof/other.cfg bash firmware/proof/run.sh ...
#        NO_CLOCK=1 leaves Klipper on Linux's own clock, to show why it needs simd's
#        PRINTER=printers/voron-24 with CONFIG=/proof/<its config> tries another printer's boards
#        MACHINE=real uses sim-machine instead of the bare stand-in, and allows the page test
#        ROUGH_TAP=1 with it keeps the build's probe error, which the limits must catch
#        SPEED=3 runs three times faster than real time
#        TRACE=1 logs Klipper's idea of each trigger time in klippy.log
# Logs go to local/proof/<time>/.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
export MSYS_NO_PATHCONV=1
win() { (cd "$1" && pwd -W 2>/dev/null || pwd); }

[ -e "$root/firmware/out/v0.14.0-stm32f446xx.so" ] || bash "$root/firmware/build.sh"
bash "$root/tools/rust.sh" cargo build -q --release -p simd
docker build -q -t gg-fw-klipper "$(win "$here")" > /dev/null

stamp="$(date -u +%Y%m%d-%H%M%S)-$$"
out="$root/local/proof/$stamp"
mkdir -p "$out"
echo "logs: $out"
docker run --rm --init --name "gg-fw-proof-$stamp" --network none \
  -v "gg-target-$(basename "$root"):/target:ro" \
  -v "$(win "$root/firmware/out"):/firmware:ro" -v "$(win "$root/${PRINTER:-tests/fixtures/modded}"):/printer:ro" \
  -v "$(win "$here"):/proof:ro" -v "$(win "$root/firmware/hostclock"):/hostclock:ro" \
  -e "NO_CLOCK=${NO_CLOCK:-}" -e "TRACE=${TRACE:-}" -e "SPEED=${SPEED:-1}" -e "MACHINE=${MACHINE:-stub}" -e "ROUGH_TAP=${ROUGH_TAP:-}" -v "$(win "$out"):/out" \
  gg-fw-klipper bash /proof/inside.sh "${CONFIG:-/proof/two-boards.cfg}" "$@" | tee "$out/result.txt"
exit "${PIPESTATUS[0]}"
