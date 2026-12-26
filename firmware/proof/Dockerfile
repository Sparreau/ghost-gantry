# Klipper's real host, for firmware/proof/run.sh. No Moonraker: the test talks to Klipper.
FROM python:3.9-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git gcc libc6-dev libffi-dev iproute2 stress \
    && rm -rf /var/lib/apt/lists/*
ARG KLIPPER_COMMIT=c9559fa04ec6b11fb1a9a1610903546319fcf310
RUN git clone -q https://github.com/Klipper3d/klipper.git /opt/klipper \
    && cd /opt/klipper && git -c advice.detachedHead=false checkout -q "$KLIPPER_COMMIT" \
    && pip install --no-cache-dir -r scripts/klippy-requirements.txt "numpy<2" \
    && python klippy/chelper/__init__.py
