# Configuration

| Option | Default | Purpose |
| --- | --- | --- |
| `server_password` | empty | Required UHF password unless explicitly allowing unprotected mode. |
| `allow_unprotected_server` | false | Keep false for normal use. |
| `monitor_token` | empty | Separate 16–128-character secret for private HA monitoring; blank disables detailed metrics. Allowed: letters, digits, dot, underscore, tilde and hyphen. |
| `recordings_directory` | `/media/uhf` | Existing parent below `/media`; the last folder is created. |
| `commercial_detection` | false | Commercial processing after recording; off initially to reduce Pi CPU use. |
| `single_file_recordings` | false | Merge completed recordings into a TS file; needs temporary extra disk space. |
| `log_level` | INFO | Upstream verbosity. DEBUG may show sensitive stream details, so avoid sharing unredacted debug logs. |
| `scan_interval` | 300 | Seconds between recording file inventory scans, 60–3600. |

The port 8000 hosts the official DVR API and browser management/player. Keep 8099 disabled in Network: it is ordinarily only needed on the Supervisor internal network. Public health endpoint within the container reports availability only, with no recorded file names. Detailed GET `/api/status` requires header `X-UHF-Monitor-Token` matching the configured token. There are no write/delete or playback endpoints in the monitor.

The official web UI has schedules, programme names, recordings and playback. Monitoring counts recording folders, not completed or scheduled programmes. The database is persistent under `/data/uhf/db.json`; recordings are persistent under `/media/uhf` by default. Back up while idle. For the supplied HA sensors and native cards, follow the top-level package README.

## Home Assistant Ingress (0.1.1)

Open Web UI now opens in Home Assistant through its authenticated Ingress gateway. Enable **Show in sidebar** for a shortcut. The dedicated ingress listener on internal port 8100 is not exposed on the LAN and accepts only Supervisor connections. UHF may still prompt for its own password. Port 8000 remains available on the LAN for UHF clients or direct browser access. Proxy compatibility with the real upstream UI, including authentication and playback, is experimental; if it fails, send the displayed error and redacted add-on logs.
