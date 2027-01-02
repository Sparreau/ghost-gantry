#!/bin/sh
# Starts Ghost Gantry on Linux or macOS, as start.cmd does in Windows. See README.md.
set -eu
cd "$(dirname "$0")"
printers() {
  for p in printers/*/host.toml; do
    p=$(basename "$(dirname "$p")")
    if [ ! -f printers/leave-out.txt ] || ! tr -d '\r' < printers/leave-out.txt | grep -qx "$p"; then echo "$p"; fi
  done
}
# One container for each printer: a folder in printers/ with a host.toml. start.cmd writes the same list
mkdir -p local
{
  echo "# Written by start.sh: see compose.yaml"
  echo "services:"
  for p in $(printers); do
    printf '  "%s":\n' "$p"
    echo "    extends: { file: compose.yaml, service: printer }"
    echo "    profiles: !reset []"
    echo "    hostname: SIM-$p"
    echo "    environment: { DW_PRINTER: \"$p\" }"
    echo "    volumes: [\"$p:/home/dw/printer_data\", \"$p-state:/data\"]"
  done
  echo "volumes:"
  for p in $(printers); do printf '  "%s":\n  "%s-state":\n' "$p" "$p"; done
} > local/printers.yaml
if [ "${1:-}" = --list ]; then exit; fi
# Docker Desktop brings Compose and Buildx. A Linux distribution's Docker often leaves them out
missing() { echo "$1" >&2; exit 1; }
command -v docker >/dev/null || missing "This needs Docker. See \"Linux and macOS\" in README.md."
docker compose version >/dev/null 2>&1 || missing "Docker's Compose plugin is missing. On Ubuntu: sudo apt install docker-compose-v2"
docker buildx version >/dev/null 2>&1 || missing "Docker's Buildx plugin is missing. On Ubuntu: sudo apt install docker-buildx"
docker info >/dev/null 2>&1 || missing "Docker isn't running, or your user may not use it. \"docker info\" says which."
# Docker on Linux would make these itself, but as root
mkdir -p local/models local/catalog
# Without this, Docker calls an image new each time, and starts the printers again: that ends a print
export BUILDX_NO_DEFAULT_ATTESTATIONS=1
docker compose -f compose.yaml -f local/printers.yaml up -d --build --wait --remove-orphans
echo "Ghost Gantry is running: http://127.0.0.1:28000"
echo "To stop it: docker compose down --remove-orphans"
