# Everything that runs here is built from this one file, so Docker is all a PC needs.
#
# The app, which compose.yaml starts (start.cmd):
#   printer    a simulated printer: `simd`, Klipper and Moonraker, looked after by docker/run.py
#   web        the page, Mainsail, and the one address for all of it
#   quicklook  works out a whole print in minutes
#   models     makes the 3D models (get-models.cmd)
#
# For work on the project itself, host/sim.py and firmware/quicklook use these alone:
#   host        Klipper host and Moonraker
#   host-simd   the same, with Klipper on simd's clock and CAN buses
#   host-quick  the same as `host`, with one line of Klipper changed for quick look
#   tiny-board  Klipper built as a Linux process: a stand-in board, to test without simd
#
# Klipper and Moonraker are at the exact versions that `printers/<name>/host.toml` gives. There are no
# defaults, so one printer can't quietly get another's.
#
# The hosts are Debian 11, as many printers' Raspberry Pis still run: Python 3.9.

# Debian 11 is out of support, so its packages now come from the archive.
FROM debian:bullseye-slim AS base
RUN sed -i 's#deb.debian.org#archive.debian.org#' /etc/apt/sources.list \
    && echo 'Acquire::Check-Valid-Until "false";' > /etc/apt/apt.conf.d/99archive


FROM base AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git gcc g++ make libc6-dev python3-dev python3-venv \
      libffi-dev libsodium-dev libjpeg-dev zlib1g-dev \
    && rm -rf /var/lib/apt/lists/*

ARG KLIPPER_COMMIT
RUN git clone -q https://github.com/Klipper3d/klipper.git /opt/klipper \
    && cd /opt/klipper && git -c advice.detachedHead=false checkout -q "$KLIPPER_COMMIT" \
    && git describe --always --tags --long > klippy/.version
RUN python3 -m venv /opt/klippy-env \
    && /opt/klippy-env/bin/pip install --no-cache-dir wheel \
    && /opt/klippy-env/bin/pip install --no-cache-dir \
         -r /opt/klipper/scripts/klippy-requirements.txt "numpy<2"

ARG MOONRAKER_COMMIT
RUN git clone -q https://github.com/Arksine/moonraker.git /opt/moonraker \
    && cd /opt/moonraker && git -c advice.detachedHead=false checkout -q "$MOONRAKER_COMMIT" \
    && git describe --always --tags --long > moonraker/.version
RUN python3 -m venv /opt/moonraker-env \
    && /opt/moonraker-env/bin/pip install --no-cache-dir -U pip wheel \
    && /opt/moonraker-env/bin/pip install --no-cache-dir \
         -r /opt/moonraker/scripts/moonraker-requirements.txt

# The stand-in board. Built before .git goes, so its version is right.
RUN cd /opt/klipper && printf 'CONFIG_LOW_LEVEL_OPTIONS=y\nCONFIG_MACH_LINUX=y\n' > .config \
    && make olddefconfig >/dev/null && make -j6 >/dev/null && cp out/klipper.elf /opt/tiny-board \
    && rm -rf out .config .config.old

# Klipper rebuilds this library if it's older than its sources, so build it last.
RUN rm -rf /opt/klipper/.git /opt/moonraker/.git \
    && cd /opt/klipper/klippy && /opt/klippy-env/bin/python chelper/__init__.py \
    && /opt/klippy-env/bin/python -m compileall -q . && test -f chelper/c_helper.so


FROM base AS tiny-board
COPY --from=build /opt/tiny-board /opt/tiny-board
# Same place and the same way `simd` provides the main board.
CMD ["/opt/tiny-board", "-I", "/run/dw/mcu"]


FROM base AS host
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl iproute2 python3 libsodium23 libjpeg62-turbo libopenjp2-7 zlib1g \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 1000 --groups tty dw
COPY --from=build /opt/klipper /opt/klipper
COPY --from=build /opt/klippy-env /opt/klippy-env
COPY --from=build /opt/moonraker /opt/moonraker
COPY --from=build /opt/moonraker-env /opt/moonraker-env
# Git on Windows doesn't record that a script can be run, and Docker on Linux goes by that
COPY --chmod=755 host/entrypoint.sh host/batch.sh /usr/local/bin/
ENV HOME=/home/dw PYTHONUNBUFFERED=1
WORKDIR /home/dw
ENTRYPOINT ["entrypoint.sh"]


# compose.simd.yml can put another checkout's in its place. Built here, so it matches this image's C library.
FROM scratch AS hostclock
COPY firmware/hostclock /

FROM build AS hostclock-build
COPY --from=hostclock dw_hostclock.c /
RUN gcc -O2 -Wall -shared -fPIC -o /opt/dw_hostclock.so /dw_hostclock.c -ldl -lpthread

FROM host AS host-simd
COPY --from=hostclock-build /opt/dw_hostclock.so /opt/dw_hostclock.so
ENV DW_HOSTCLOCK=/opt/dw_hostclock.so
# In place of python-can, for klippy.py and canbus_query.py only: a program's own folder comes first.
COPY --from=hostclock can.py /opt/klipper/klippy/
COPY --from=hostclock can.py /opt/klipper/scripts/


# Klipper for quick look. The patch stops the build if anything around the line is different. Klipper then
# compiles its library again, because the source is newer.
FROM build AS patched
COPY firmware/quicklook/free-sent-messages.patch /
RUN cd /opt/klipper && git apply --verbose /free-sent-messages.patch \
    && grep -q 'message_free(out);' klippy/chelper/serialqueue.c \
    && touch /before && sleep 1 \
    && cd klippy && /opt/klippy-env/bin/python chelper/__init__.py \
    && test chelper/c_helper.so -nt /before

FROM host AS host-quick
COPY --from=patched /opt/klipper/klippy/chelper /opt/klipper/klippy/chelper


# ---- The app ----

# The simulator. It's built for Debian 12 and runs on Debian 11, so it brings its own C library and starts
# through that library's loader.
FROM rust:1-bookworm AS simd
COPY core /w/core
WORKDIR /w/core
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/target \
    CARGO_TARGET_DIR=/target CARGO_BUILD_JOBS=4 cargo build --release --locked -p simd \
    && mkdir -p /out/lib && cp /target/release/simd /out/simd.bin \
    && from=/lib/$(uname -m)-linux-gnu && loader=$(basename "$from"/ld-linux-*.so.*) \
    && for l in "$loader" libc.so.6 libm.so.6 libgcc_s.so.1 libdl.so.2 libpthread.so.0 librt.so.1; do \
         cp -L "$from/$l" /out/lib/ || exit 1; done \
    && printf '#!/bin/sh\nexec /opt/simd/lib/%s --library-path /opt/simd/lib /opt/simd/simd.bin "$@"\n' "$loader" > /out/simd \
    && chmod 755 /out/simd

# The boards' firmware: Klipper's own code, as libraries that `simd` loads
FROM rust:1-bookworm AS firmware
COPY firmware/build_in_docker.sh /firmware/
COPY firmware/board /firmware/board
COPY firmware/configs /firmware/configs
RUN mkdir -p /out /klipper && cd /firmware/configs && for c in *.config; do c=${c%.config}; \
      bash /firmware/build_in_docker.sh v0.14.0 "${c%-slb}" "$c" && rm -rf /tmp/klipper || exit 1; done

# Each printer's config, made ready. One with an EMU gets its config from Happy Hare's own installer, which
# gets no network and looks for Klipper's Python in this place.
#
# `configs` is the folder that DW_CONFIGS names (README.md), or printers/ again. It's only there while bake.py
# runs, which takes .cfg files from it and nothing else, so what else is in it doesn't get into an image.
FROM debian:bookworm-slim AS prepared
RUN apt-get update && apt-get install -y --no-install-recommends make python3 python3-venv git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /root/klippy-env && /root/klippy-env/bin/pip install -q "jinja2==3.1.6"
WORKDIR /w
COPY emu/fetch.py emu/software.toml emu/software.lock.json emu/
ENV DW_LOCAL=/w/local
RUN python3 emu/fetch.py && cp -r local/src/happy-hare-* /src
COPY host host
COPY emu emu
COPY catalog catalog
COPY docker/bake.py docker/
COPY printers printers
ARG KLIPPER_COMMIT MOONRAKER_COMMIT
RUN --network=none --mount=type=bind,from=configs,target=/configs \
    DW_CONFIGS=/configs python3 docker/bake.py /prepared /presets

FROM host-simd AS printer
COPY --from=simd /out /opt/simd
COPY --from=firmware /out /srv/firmware
COPY docker/run.py /srv/
COPY catalog /srv/catalog
COPY --from=prepared /w/printers /srv/printers
COPY --from=prepared /prepared /srv/prepared
# None of it runs as root. It adds modules such as Happy Hare's to Klipper's and Moonraker's folders, so it
# owns the folders.
RUN find /opt/klipper /opt/moonraker -type d -exec chown dw:dw {} + \
    && install -d -o dw -g dw /home/dw/printer_data /home/dw/printer_data/gcodes /data
USER dw
HEALTHCHECK --start-period=90s --start-interval=2s --interval=20s --timeout=5s CMD ["curl", "-sf", "-o", "/dev/null", "http://127.0.0.1:28290/health"]
ENTRYPOINT ["python3", "-u", "/srv/run.py"]

FROM node:24-bookworm-slim AS page
WORKDIR /w/web
COPY web/package.json web/package-lock.json ./
# When the download of a platform's own package fails, npm leaves it out and says that all went well. So load
# them here: otherwise Docker keeps the broken install, and every later build fails too
RUN for try in 1 2 3; do npm ci --no-audit --no-fund \
      && node --input-type=module -e "import 'rolldown'; import 'lightningcss'" && npx tsc --version && exit 0; \
    done; exit 1
COPY web ./
# `--mode server`: everything at the page's own address (src/app/printers.ts)
RUN npx tsc --noEmit && npx vite build --mode server --outDir /page

# Mainsail's released files, the same as in host/mainsail
FROM alpine:3.22 AS mainsail
ADD --checksum=sha256:39d24af5e7ffe7fb973928a29901f5b6de07e2d6b02dce409a4b1653ded47bcc \
    https://github.com/mainsail-crew/mainsail/releases/download/v2.13.2/mainsail.zip /mainsail.zip
RUN mkdir /html && unzip -q /mainsail.zip -d /html

FROM node:24-bookworm-slim AS mainsails
COPY --from=mainsail /html /html
COPY docker/mainsail.ts /
COPY --from=prepared /prepared/printers.json /
RUN node /mainsail.ts /html /mainsails /printers.json

FROM node:24-bookworm-slim AS web
COPY --from=mainsails /mainsails /srv/mainsail
COPY --from=page /page /srv/page
COPY --from=prepared /presets /srv/page/orca
COPY --from=prepared /prepared/printers.json /srv/page/
COPY catalog /srv/catalog
COPY web/server /srv/web/server
RUN install -d /files
USER node
HEALTHCHECK --start-period=20s --start-interval=1s --interval=30s --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "/srv/web/server/serve-app.ts"]

# A queue of one (web/server/quicklook.ts), then Klipper's batch mode and `simd quicklook`
# (firmware/quicklook/inside.py). Its Klipper is the changed one, so it isn't a simulated printer's.
FROM host-quick AS quicklook
RUN apt-get update && apt-get install -y --no-install-recommends git libstdc++6 && rm -rf /var/lib/apt/lists/*
COPY --from=page /usr/local/bin/node /usr/local/bin/node
RUN node --version && rm -rf /opt/moonraker /opt/moonraker-env
COPY --from=simd /out /opt/simd
COPY --from=firmware /out /srv/firmware/out
COPY firmware/quicklook /srv/firmware/quicklook
COPY --chmod=755 host/batch.sh /srv/firmware/quicklook/
COPY web/server /srv/web/server
COPY --from=prepared /w/printers /srv/printers
COPY --from=prepared /prepared /srv/prepared
RUN install -d -o dw -g dw /scratch /files/quicklook
USER dw
WORKDIR /srv
ENV PYTHONDONTWRITEBYTECODE=1
HEALTHCHECK --start-period=30s --start-interval=1s --interval=30s --timeout=5s CMD ["curl", "-sf", "-o", "/dev/null", "http://127.0.0.1:8080/health"]
ENTRYPOINT ["node", "/srv/web/server/quicklook-app.ts"]

# CAD to 3D models. The CAD and the models go to local/, which compose.yaml puts in here.
FROM python:3.12-slim AS models
# Open CASCADE wants libGL, though nothing here draws
RUN pip install --no-cache-dir uv==0.12.19 \
    && apt-get update && apt-get install -y --no-install-recommends libgl1 && rm -rf /var/lib/apt/lists/*
WORKDIR /w
ENV DW_LOCAL=/w/local UV_FROZEN=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never PYTHONUNBUFFERED=1
COPY tools/cad/pyproject.toml tools/cad/uv.lock tools/cad/
COPY tools/catalog/pyproject.toml tools/catalog/uv.lock tools/catalog/
# python-fcl is on PyPI for x86 only, as far as Linux goes. For arm64 it's built here, from the same version's source
RUN uv sync --no-cache --project tools/cad \
    && if [ "$(uname -m)" = x86_64 ]; then uv sync --no-cache --project tools/catalog --no-dev; else \
         apt-get update && apt-get install -y --no-install-recommends git g++ libfcl-dev && rm -rf /var/lib/apt/lists/* \
         && uv sync --no-cache --project tools/catalog --no-dev --no-install-package python-fcl \
         && uv pip install --no-cache --no-deps --python tools/catalog/.venv/bin/python \
              "python-fcl @ git+https://github.com/BerkeleyAutomation/python-fcl@f7d55f1470a3a69868ad7c5c538b37d89f3b1ad8"; fi
ENV UV_NO_SYNC=1 UV_OFFLINE=1
RUN cd tools/cad && uv run python -c 'import OCP.STEPControl, manifold3d, fast_simplification' \
    && cd ../catalog && uv run python -c 'import OCP.Bnd, fcl, rtree, trimesh'
COPY tools tools
COPY host/printer.py host/
COPY catalog catalog
COPY printers printers
ENTRYPOINT ["python", "tools/get_models.py"]
