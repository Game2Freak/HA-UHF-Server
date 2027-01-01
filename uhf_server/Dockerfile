# The upstream image is downloaded directly during the user's local build.
# Do not publish images containing the proprietary UHF software.
FROM node:22-bookworm-slim AS node_runtime
# Package the CLI and its own Debian runtime, independently of the upstream
# application's OS. BuildKit selects the native amd64/arm64 package.
FROM debian:bookworm-slim AS mkv_runtime
RUN apt-get update && apt-get install -y --no-install-recommends mkvtoolnix \
    && mkdir -p /opt/uhf-mkv/lib \
    && cp /usr/bin/mkvmerge /opt/uhf-mkv/mkvmerge \
    && ldd /usr/bin/mkvmerge > /tmp/mkv-libs \
    && ! grep -q 'not found' /tmp/mkv-libs \
    && awk '$2 == "=>" && $3 ~ /^\// {print $3}' /tmp/mkv-libs > /tmp/mkv-deps \
    && while read -r lib; do cp -L "$lib" /opt/uhf-mkv/lib/ || exit 1; done < /tmp/mkv-deps \
    && loader="$(awk '$1 ~ /^\// {print $1; exit}' /tmp/mkv-libs)" \
    && test -n "$loader" && cp -L "$loader" /opt/uhf-mkv/ld.so \
    && printf '%s\n' '#!/bin/sh' 'exec /opt/uhf-mkv/ld.so --library-path /opt/uhf-mkv/lib /opt/uhf-mkv/mkvmerge "$@"' > /opt/uhf-mkv/run \
    && chmod 755 /opt/uhf-mkv/run \
    && /opt/uhf-mkv/run --version \
    && rm -rf /var/lib/apt/lists/* /tmp/mkv-libs /tmp/mkv-deps
FROM swapplications/uhf-server:2.3.0
USER root
COPY --from=node_runtime /usr/local/bin/node /usr/local/bin/uhf-ha-node
COPY --from=mkv_runtime /opt/uhf-mkv /opt/uhf-mkv
RUN ln -s /opt/uhf-mkv/run /usr/local/bin/uhf-ha-mkvmerge \
    && /usr/local/bin/uhf-ha-node --version && command -v uhf-server && ffmpeg -version \
    && /usr/local/bin/uhf-ha-mkvmerge --version
COPY monitor.mjs ingress.mjs plex-export.mjs recording-management.mjs metadata.mjs activity.mjs /opt/uhf-ha/
COPY vendor/ /opt/uhf-ha/vendor/
LABEL io.hass.name="UHF Server" \
      io.hass.description="UHF DVR with monitoring and optional Plex export" \
      io.hass.type="addon" \
      io.hass.version="0.1.28"
EXPOSE 8000 8099 8100
ENTRYPOINT ["/usr/local/bin/uhf-ha-node", "/opt/uhf-ha/monitor.mjs"]
CMD []

