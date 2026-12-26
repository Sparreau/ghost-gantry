# Runs a command with the Rust toolchain in Docker. Usage: tools/rust.sh cargo test
set -e
root="$(cd "$(dirname "$0")/.." && pwd -W 2>/dev/null || pwd)"
name="$(basename "$root")"
MSYS_NO_PATHCONV=1 exec docker run --rm --name "gg-rust-$name-$$" -v "$root:/w" -w /w/core -v gg-cargo:/usr/local/cargo/registry \
  -v "gg-target-$name:/target" -e CARGO_TARGET_DIR=/target -e "CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-6}" rust:1-bookworm "$@"
