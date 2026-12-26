# Mainsail's released files, served the way they are on the real printers: nginx in front of Moonraker.
FROM alpine:3.22 AS unpack
ADD --checksum=sha256:39d24af5e7ffe7fb973928a29901f5b6de07e2d6b02dce409a4b1653ded47bcc \
    https://github.com/mainsail-crew/mainsail/releases/download/v2.13.2/mainsail.zip /mainsail.zip
RUN mkdir /html && unzip -q /mainsail.zip -d /html

FROM nginx:1.28-alpine
COPY --from=unpack /html /usr/share/nginx/html
COPY nginx.conf /etc/nginx/templates/default.conf.template
