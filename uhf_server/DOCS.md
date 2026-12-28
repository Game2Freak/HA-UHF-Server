# Configuration

| Option | Default | Purpose |
| --- | --- | --- |
| `server_password` | empty | Required UHF password unless explicitly allowing unprotected mode. |
| `allow_unprotected_server` | false | Keep false for normal use. |
| `monitor_token` | empty | Separate 16–128-character secret for private HA monitoring; blank disables detailed metrics. Allowed: letters, digits, dot, underscore, tilde and hyphen. |
| `recordings_directory` | `/media/uhf` | Existing parent below `/media`; the last folder is created. |
| `commercial_detection` | false | Commercial processing after recording; off initially to reduce Pi CPU use. |
| `single_file_recordings` | false | Merge completed recordings into a TS file; needs temporary extra disk space. |
| `plex_export` | false | Enable automatic finished recording export. |
| `plex_export_directory` | `/media/uhf-plex` | Separate writable folder below /media; parent must already exist. |
| `plex_export_format` | mkv | MKV or MP4 (codec compatibility varies). |
| `plex_export_existing` | true | Include completed older recordings; false uses the first enabled startup timestamp. |
| `log_level` | INFO | Upstream verbosity. DEBUG may show sensitive stream details, so avoid sharing unredacted debug logs. |
| `scan_interval` | 300 | Seconds between recording file inventory scans, 60–3600. |

The port 8000 hosts the official DVR API and browser management/player. Keep 8099 disabled in Network: it is ordinarily only needed on the Supervisor internal network. Public health endpoint within the container reports availability only, with no recorded file names. Detailed GET `/api/status` requires header `X-UHF-Monitor-Token` matching the configured token. There are no write/delete or playback endpoints in the monitor.

The official web UI has schedules, programme names, recordings and playback. Monitoring counts recording folders, not completed or scheduled programmes. The database is persistent under `/data/uhf/db.json`; recordings are persistent under `/media/uhf` by default. Back up while idle. For the supplied HA sensors and native cards, follow the top-level package README.

## Home Assistant Ingress (0.1.1)

Open Web UI now opens in Home Assistant through its authenticated Ingress gateway. Enable **Show in sidebar** for a shortcut. The dedicated ingress listener on internal port 8100 is not exposed on the LAN and accepts only Supervisor connections. UHF may still prompt for its own password. Port 8000 remains available on the LAN for UHF clients or direct browser access. Proxy compatibility with the real upstream UI, including authentication and playback, is experimental; if it fails, send the displayed error and redacted add-on logs.

## Monitoring and alerts (0.1.2)

Update the HA package and cards from the repository after updating the add-on. Existing secrets and entities are preserved. New metrics: uptime (seconds since the UHF process started), container CPU (100% = one core), memory (MiB including filesystem cache), latest recording file modification time, and distinct pending/ok/error statuses for disk and library scans. CPU/RAM samples are collected every 15 seconds using read-only Linux cgroup counters; unavailable metrics return null and do not fall back to host totals. The monitoring token is still required. In HA, configure the optional Companion app notification action in the dashboard and use the test button. Automatic persistent/mobile alerts cover monitoring outages, 90% disk usage, disk statistics errors and scan failures, not individual programme recording outcomes.


## Plex / Samba export (0.1.3)

Enable `plex_export` in Configuration, keep MKV for broad compatibility, save and restart. The exporter checks at the configured scan interval and processes one completed HLS recording at a time. It requires a local playlist ending in EXT-X-ENDLIST with readable, unencrypted media. No transcoding takes place; original video/audio codecs are retained and subtitle/data streams are not exported. Unsupported or incomplete recordings remain untouched. Leave native single_file_recordings off initially.

The original `/media/uhf` recordings remain available to UHF. Plex should scan only `/media/uhf-plex`. The Home Assistant Samba share's media share exposes this as `uhf-plex` (enable the media share if necessary); mount it read-only on the Plex machine. Output names use recording folder names plus a stable identifier, not inferred episode metadata. Existing export files are never replaced; deletion of an export permits it to be recreated if the source remains. The export needs extra space for a complete copy. The destination filesystem must support hard links for atomic publication; a local Home Assistant media folder shared via Samba works, but an external network mount may not. After a hard shutdown, incomplete hidden .uhf-export-*.partial files can be removed while the add-on is stopped.

Monitor status includes export enabled/status/completed/pending/failed/last file. The existing dashboard is unchanged. Check the add-on log for export progress and failures.
