# UHF Server for Home Assistant

A local-build wrapper around the official UHF DVR Server 2.3.0. Targets 64-bit Raspberry Pi (aarch64) and amd64. Includes a private, read-only status endpoint for native Home Assistant sensors and Lovelace cards, with container resource usage, storage, recording-file inventory and optional HA notifications. No MQTT or HACS needed.

**First start:** Set a UHF server password; set a separate monitoring token for HA sensors. Start the app, enable Watchdog, and use Open Web UI inside Home Assistant. Show in sidebar is also available. Use the LAN IP and port 8000 in the UHF iOS app's DVR settings.

Official UHF software: [Short Wavelength Applications Ltd](https://github.com/swapplications/uhf-server-dist). This is an unofficial wrapper; the original server is not redistributed in this package.


Optional Plex export: enable `plex_export` to remux completed recordings into separate MKV or MP4 files under `/media/uhf-plex`. See DOCS.md.
