# Changelog

## 0.1.1 — experimental Ingress
- Open Web UI now uses Home Assistant Ingress rather than an external Safari link.
- Admin-only Ingress on internal port 8100 with an upstream path compatibility proxy; no new LAN port.
- Direct LAN DVR API, passwords, monitoring, storage and database paths remain unchanged.
- Added proxy unit tests; the actual upstream web app still needs real-device validation.

## 0.1.0 — experimental
- Pinned official UHF 2.3.0 image for aarch64 and amd64; build locally, no binary redistribution.
- Persistent UHF database and configurable media directory.
- Password protection, optional commercial detection, optional single-file recordings.
- Lightweight authenticated monitoring and watchdog, native HA sensors/dashboard package.
- Wrapper tests and optional native architecture smoke checks.
