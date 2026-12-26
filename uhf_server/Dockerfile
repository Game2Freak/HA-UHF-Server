# The upstream image is downloaded directly during the user's local build.
# Do not publish images containing the proprietary UHF software.
FROM node:22-bookworm-slim AS node_runtime
FROM swapplications/uhf-server:2.3.0
USER root
COPY --from=node_runtime /usr/local/bin/node /usr/local/bin/uhf-ha-node
RUN /usr/local/bin/uhf-ha-node --version && command -v uhf-server && ffmpeg -version
COPY monitor.mjs /opt/uhf-ha/monitor.mjs
LABEL io.hass.name="UHF Server" \
      io.hass.description="UHF DVR with read-only monitoring" \
      io.hass.type="addon" \
      io.hass.version="0.1.0"
EXPOSE 8000 8099
ENTRYPOINT ["/usr/local/bin/uhf-ha-node", "/opt/uhf-ha/monitor.mjs"]
CMD []
