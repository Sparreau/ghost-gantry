# Proves a virtual board tells Klipper's host the same things as the real one: builds the real
# ARM firmware from the same commit and options, and compares the two data dictionaries.
#
#   bash firmware/check_dict.sh <klipper commit> <chip> [config]     (run build.sh first)
set -e
root="$(cd "$(dirname "$0")/.." && (pwd -W 2>/dev/null || pwd))"
commit="$1" chip="$2" config="${3:-$2}"
docker image inspect gg-fw-arm >/dev/null 2>&1 || docker build -q -t gg-fw-arm - <<'DOCKERFILE'
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    git make gcc cpp python3 gcc-arm-none-eabi libnewlib-arm-none-eabi && rm -rf /var/lib/apt/lists/*
DOCKERFILE
MSYS_NO_PATHCONV=1 exec docker run --rm --name "gg-fw-check-$commit-$chip-$$" \
  -v "$root/firmware:/firmware:ro" -v gg-fw-klipper:/klipper:ro gg-fw-arm bash -ec '
    git config --global --add safe.directory "*"
    git -c advice.detachedHead=false clone -q --shared /klipper/git /tmp/klipper
    cd /tmp/klipper && git -c advice.detachedHead=false checkout -q "$0"
    cp "/firmware/configs/$2.config" .config && make olddefconfig >/dev/null
    make -j6 >/tmp/make.log 2>&1 || { tail -20 /tmp/make.log; exit 1; }
    python3 /firmware/compare_dict.py out/klipper.dict "/firmware/out/$0-$1.dict"
  ' "$commit" "$chip" "$config"
