# Run by build.sh, inside the container.
set -e
commit="$1" chip="$2" config="$3"

(
  flock 9
  if [ ! -d /klipper/git ]; then
    git clone -q --bare https://github.com/Klipper3d/klipper.git /klipper/git.new
    mv /klipper/git.new /klipper/git
  fi
  git -C /klipper/git cat-file -e "$commit^{commit}" 2>/dev/null \
    || git -C /klipper/git fetch -q --tags origin '+refs/heads/*:refs/heads/*'
) 9>/klipper/lock

# A clean checkout with its history, so the version string is the real one
git -c advice.detachedHead=false clone -q --shared /klipper/git /tmp/klipper
cd /tmp/klipper
git -c advice.detachedHead=false checkout -q "$commit"
for p in /firmware/patches/*.patch; do
  [ ! -e "$p" ] || git apply "$p"
done
cp -r /firmware/board src/workshop
cp "/firmware/configs/$config.config" .config

make olddefconfig >/dev/null
# Klipper's config tool must have kept every option asked for
grep '^CONFIG_' "/firmware/configs/$config.config" | while read -r line; do
  grep -qxF "$line" .config || { echo "Klipper $commit doesn't accept $line" >&2; exit 1; }
done
grep -qx "CONFIG_MCU=\"$chip\"" .config || { echo "$config.config isn't for $chip" >&2; exit 1; }

# Our board code in place of src/stm32. No Klipper file is changed.
make -j6 CONFIG_BOARD_DIRECTORY=workshop >/tmp/make.log 2>&1 \
  || { cat /tmp/make.log >&2; exit 1; }
grep -i 'warning' /tmp/make.log || true

cp out/klipper.elf "/out/$commit-$config.so.new"
mv "/out/$commit-$config.so.new" "/out/$commit-$config.so"
cp out/klipper.dict "/out/$commit-$config.dict"
ls -l "/out/$commit-$config.so" "/out/$commit-$config.dict"
