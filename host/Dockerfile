# A simulated printer's Klipper host and Moonraker, at the exact versions that
# `printers/<name>/host.toml` gives. There are no defaults, so one printer can't quietly get
# another's.
#
# Debian 11, as many printers' Raspberry Pis still run: Python 3.9.
# Targets:
#   host        Klipper host and Moonraker
#   host-simd   the same, with Klipper on simd's clock and CAN buses
#   tiny-board  Klipper built as a Linux process: a stand-in board, to test without simd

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
COPY --chmod=755 entrypoint.sh batch.sh /usr/local/bin/
ENV HOME=/home/dw PYTHONUNBUFFERED=1
WORKDIR /home/dw
ENTRYPOINT ["entrypoint.sh"]


# `hostclock` is firmware/hostclock, passed in by compose.simd.yml. Built here, so it matches
# this image's C library.
FROM build AS hostclock-build
COPY --from=hostclock dw_hostclock.c /
RUN gcc -O2 -Wall -shared -fPIC -o /opt/dw_hostclock.so /dw_hostclock.c -ldl -lpthread

FROM host AS host-simd
COPY --from=hostclock-build /opt/dw_hostclock.so /opt/dw_hostclock.so
ENV DW_HOSTCLOCK=/opt/dw_hostclock.so
# In place of python-can, for klippy.py and canbus_query.py only: a program's own folder comes first.
COPY --from=hostclock can.py /opt/klipper/klippy/
COPY --from=hostclock can.py /opt/klipper/scripts/
