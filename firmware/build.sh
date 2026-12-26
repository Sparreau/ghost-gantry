# Builds the simulated boards' firmware: real Klipper, compiled as a library the simulator loads.
#
#   bash firmware/build.sh              every board, for the version below
#   bash firmware/build.sh <config>     one: stm32f446xx, stm32g0b1xx or stm32g0b1xx-slb
#
# <config> is a file in firmware/configs. Writes firmware/out/<version>-<config>.so and .dict, which
# git ignores. Everything runs in Docker. Klipper's source is kept in the volume gg-fw-klipper.
set -e
root="$(cd "$(dirname "$0")/.." && (pwd -W 2>/dev/null || pwd))"
version=v0.14.0
mkdir -p "$root/firmware/out"
for config in ${1:-stm32f446xx stm32g0b1xx stm32g0b1xx-slb}; do
  if [ ! -f "$root/firmware/configs/$config.config" ]; then
    sed -n '3,7s/^# \{0,1\}//p' "$0" >&2
    exit 2
  fi
  MSYS_NO_PATHCONV=1 docker run --rm --name "gg-fw-build-$config-$$" --cpus "${GG_CPUS:-6}" \
    -v "$root/firmware:/firmware:ro" -v "$root/firmware/out:/out" -v gg-fw-klipper:/klipper \
    rust:1-bookworm bash /firmware/build_in_docker.sh "$version" "${config%-slb}" "$config"
done
