# Klipper for quick look: a printer's own version from host/Dockerfile, with one line changed. Only
# `quicklook.py` builds and uses this image, so the change can't get into a simulated printer.
# BUILD and HOST are that file's stages of the same names.
ARG BUILD HOST
FROM ${BUILD} AS patched
COPY free-sent-messages.patch /
# `git apply` stops the build if anything around the line is different. Klipper then compiles its
# library again, because the source is newer.
RUN cd /opt/klipper && git apply --verbose /free-sent-messages.patch \
    && grep -q 'message_free(out);' klippy/chelper/serialqueue.c \
    && touch /before && sleep 1 \
    && cd klippy && /opt/klippy-env/bin/python chelper/__init__.py \
    && test chelper/c_helper.so -nt /before

FROM ${HOST}
COPY --from=patched /opt/klipper/klippy/chelper /opt/klipper/klippy/chelper
