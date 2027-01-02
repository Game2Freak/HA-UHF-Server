# Configuration

| Option | Default | Purpose |
| --- | --- | --- |
| `server_password` | empty | Required UHF password unless explicitly allowing unprotected mode. |
| `allow_unprotected_server` | false | Keep false for normal use. |
| `ingress_auto_login` | false | Experimental automatic UHF login only inside authenticated Ingress. |
| `ingress_auto_login_users` | [] | Named list of authorized Home Assistant accounts. Each entry has a friendly name and exact 32-character user ID. |
| `ingress_auto_login_user_id` | empty | Legacy single-account ID. Used only when the new list is empty. Clear it after migrating to the list. |
| `monitor_token` | empty | Separate 16–128-character secret for private HA monitoring; blank disables detailed metrics. Allowed: letters, digits, dot, underscore, tilde and hyphen. |
| `recordings_directory` | `/media/uhf` | Existing parent below `/media`; the last folder is created. |
| `commercial_detection` | false | Commercial processing after recording; off initially to reduce Pi CPU use. |
| `single_file_recordings` | false | Merge completed recordings into a TS file; needs temporary extra disk space. |
| `plex_export` | false | Enable automatic finished recording export. |
| `plex_export_manual_token` | empty | Optional separate 32–128 character secret for manual export; never reuse the monitor or UHF password. |
| `plex_export_directory` | `/media/uhf-plex` | Separate writable folder below /media; parent must already exist. |
| `plex_export_min_free_gib` | 2 | Free space to reserve on the export filesystem beyond estimated temporary conversion files. 0 keeps the old 128 MiB minimum; never automatically deletes recordings. |
| `plex_export_format` | mkv | MKV or MP4 stream-copy, or TS native UHF export (direct copy or server download). |
| `plex_export_ts_fallback` | true | Retain validated native TS when the preferred MKV/MP4 fails. |
| `plex_export_existing` | true | Include completed older recordings; false uses the first enabled startup timestamp. |
| `log_level` | INFO | Upstream verbosity. DEBUG may show sensitive stream details, so avoid sharing unredacted debug logs. |
| `scan_interval` | 300 | Seconds between recording file inventory scans, 60–3600. |

The port 8000 hosts the official DVR API and browser management/player. Keep 8099 disabled in Network: it is ordinarily only needed on the Supervisor internal network. Public health endpoint within the container reports availability only, with no recorded file names. Detailed GET `/api/status` requires header `X-UHF-Monitor-Token` matching the configured token. Monitoring credentials are read-only. The optional manual export POST endpoint uses a distinct secret; there are no recording delete or playback endpoints.

The official web UI has schedules, programme names, recordings and playback. Monitoring counts recording folders, not completed or scheduled programmes. The database is persistent under `/data/uhf/db.json`; recordings are persistent under `/media/uhf` by default. Back up while idle. For the supplied HA sensors and native cards, follow the top-level package README.

## Home Assistant Ingress (0.1.1)

Open Web UI now opens in Home Assistant through its authenticated Ingress gateway. Enable **Show in sidebar** for a shortcut. The dedicated ingress listener on internal port 8100 is not exposed on the LAN and accepts only Supervisor connections. UHF may still prompt for its own password. Port 8000 remains available on the LAN for UHF clients or direct browser access. Proxy compatibility with the real upstream UI, including authentication and playback, is experimental; if it fails, send the displayed error and redacted add-on logs.

## Monitoring and alerts (0.1.2)

Update the HA package and cards from the repository after updating the add-on. Existing secrets and entities are preserved. New metrics: uptime (seconds since the UHF process started), container CPU (100% = one core), memory (MiB including filesystem cache), latest recording file modification time, and distinct pending/ok/error statuses for disk and library scans. CPU/RAM samples are collected every 15 seconds using read-only Linux cgroup counters; unavailable metrics return null and do not fall back to host totals. The monitoring token is still required. In HA, configure the optional Companion app notification action in the dashboard and use the test button. Automatic persistent/mobile alerts cover monitoring outages, 90% disk usage, disk statistics errors and scan failures, not individual programme recording outcomes.


## Plex / Samba export (0.1.3)

Enable `plex_export` in Configuration, choose TS for native UHF export (recommended when FFmpeg timestamp errors occur), or MKV for remuxing, save and restart. The exporter checks at the configured scan interval and processes one completed HLS recording at a time. It requires a local playlist ending in EXT-X-ENDLIST with readable, unencrypted media. No transcoding takes place; original video/audio codecs are retained and subtitle/data streams are not exported. Unsupported or incomplete recordings remain untouched. Enable native single_file_recordings for efficient direct TS copies of new recordings.

The original `/media/uhf` recordings remain available to UHF. Plex should scan only `/media/uhf-plex`. The Home Assistant Samba share's media share exposes this as `uhf-plex` (enable the media share if necessary); mount it read-only on the Plex machine. Output names use recording folder names plus a stable identifier, not inferred episode metadata. Existing export files are never replaced; deletion of an export permits it to be recreated if the source remains. The export needs extra space for a complete copy. The destination filesystem must support hard links for atomic publication; a local Home Assistant media folder shared via Samba works, but an external network mount may not. After a hard shutdown, incomplete hidden .uhf-export-*.partial files can be removed while the add-on is stopped.

Monitor status includes export enabled/status/completed/pending/failed/last file. From 0.1.9 it also reports the count and 15 most recent finalized files currently in the export directory (both MKV and MP4), including files whose source was deleted. This is an inventory, not a permanent history. Use the updated monitoring package and optional Plex card. Check the add-on log for export progress and failures.

## Manual conversion and Home Assistant dashboard setup
Set a unique, random 32–128 character `plex_export_manual_token` (letters, digits, dot, underscore, tilde, hyphen), save and restart. This permits an immediate scan even with automatic export disabled. Existing recording cutoff settings remain respected. Repeated requests during a scan are rejected without creating a duplicate job. Incomplete recordings remain ineligible.

**The add-on does not automatically install or update Home Assistant packages, secrets or dashboards.**
The add-on only has access to its own data and the media share; it does not modify Home Assistant Core configuration. Automatic export works without either package.

For the conversion dashboard, install or replace [uhf_server.yaml](https://github.com/Game2Freak/HA-UHF-Server/blob/main/home_assistant/packages/uhf_server.yaml) in `/config/packages/` (or your configured packages directory). This requires the existing monitoring secrets `uhf_monitor_url` and `uhf_monitor_token`, explained in the [repository README](https://github.com/Game2Freak/HA-UHF-Server#install-the-monitoring-entities).

For the **Convert recordings now** button, also install [uhf_plex_manual.yaml](https://github.com/Game2Freak/HA-UHF-Server/blob/main/home_assistant/packages/uhf_plex_manual.yaml) beside it. Add BOTH of the following lines to your existing `/config/secrets.yaml` **before running Check configuration or restarting Home Assistant** (do not replace existing secrets):
```yaml
uhf_plex_export_url: http://YOUR_INTERNAL_UHF_ADDON_HOST:8099/api/plex/export
uhf_plex_export_token: YOUR_DISTINCT_MANUAL_TOKEN
```
Use the same internal hostname as the existing `uhf_monitor_url` secret. Match the token to the Manual Plex conversion token in the app configuration. A missing secret causes a configuration validation error; both names must be defined if the optional manual package is installed. Save and restart the add-on, run Developer Tools → YAML → Check configuration, then restart Home Assistant Core. Allow 30–60 seconds for the monitoring sensor to update. If the button is hidden, check that `sensor.uhf_monitor` is online, `binary_sensor.uhf_plex_manual_available` is on, and `script.uhf_convert_recordings_now` exists. Keep port 8099 unpublished. Add `home_assistant/dashboard/uhf-plex-card.yaml` as a separate manual card, or combine it with your existing UHF dashboard. The optional package uses the existing configured mobile notification action for failure alerts. The UHF password and Ingress authentication are unchanged.

## Experimental Ingress automatic sign-in (0.1.5)
Keep `server_password` configured and `allow_unprotected_server` false. Set `ingress_auto_login` true. In v0.1.6 and newer, add authorized accounts under `ingress_auto_login_users` with a friendly name and an exact Home Assistant account ID from Settings > People > Users (enable Advanced Mode in your HA profile if needed). Only the listed accounts receive automatic sign-in. Users without a matching identity header still use the normal UHF form. Home Assistant Supervisor must supply the trusted remote-user ID; the app refuses direct requests to the Ingress listener.

The wrapper makes a normal UHF login request to the loopback DVR service, with the configured password remaining on the server. It returns the normal UHF session token to the same authorized browser. No stored password is embedded in the client. The existing UHF web modules receive a small optional compatibility hook, so a different upstream UI/API revision may not work. If it fails, manually sign in or disable the option; no restart of the DVR is needed for manual sign-in. The UHF iOS app and ordinary LAN/VPN connections still use their configured password. Use HTTPS for remote HA access as before.

Changing the allowed accounts or disabling auto-login prevents further automatic sign-ins; existing UHF sessions continue to follow upstream expiry/revocation behavior. The wrapper does not revoke UHF sessions. Rotate the UHF password if an existing session must be revoked.

## Configuration help and account list (0.1.6)
The standard Configuration tab now describes every setting. The manual Plex token is a unique random secret you create for the dashboard action, not a credential from Plex. It must match the `uhf_plex_export_token` Home Assistant secret; it is unrelated to `uhf_monitor_token` and the UHF server password. Leave it empty unless using the manual conversion package.

For automatic login, add entries under **Authorized Home Assistant users**. Each entry contains a descriptive name (for your reference) and the 32-character account ID; only the ID is trusted. The new nonempty list replaces the old single ID, not merges with it. Move the old ID into the list and clear the legacy field, especially before removing the last user. Invalid entries disable automatic login until corrected. Manual login is unaffected. Up to 32 distinct account IDs are supported.

To find IDs for accounts linked to person entities, paste this into Home Assistant Developer Tools > Template:
```jinja
{% for p in states.person if p.attributes.user_id %}
{{ p.name }}: {{ p.attributes.user_id }}
{% endfor %}
```
For other accounts use Settings > People > Users. No Home Assistant account password is required. The native app option editor uses an editable list rather than a dynamic user selector. Existing sessions remain valid under UHF's own expiry rules even if an ID is removed; rotate the UHF password if you need to revoke existing UHF sessions.

## Automatic sign-in troubleshooting (0.1.7)
If automatic sign-in does not work, confirm the installed app version, the automatic sign-in setting and authorized Home Assistant user list, then open the native app from the sidebar and inspect the app Log tab. Messages starting with "Ingress auto-login" identify whether the Supervisor supplied an identity, the identity matched the account list, the compatible login and API modules were found, and whether the upstream sign-in succeeded. The log messages contain no account IDs, passwords, request bodies or session tokens. If either check fails, manual sign-in remains available. Refresh the page after an update; allow at least 30 seconds between repeated automatic sign-in attempts.

From v0.1.8 the authorized Ingress page requests a fresh local JavaScript module graph with a per-startup cache version. The diagnostics report when the app module and versioned assets are requested. This does not grant any additional access, and the version is not an authentication credential. If automatic sign-in still fails, use manual login and check the new redacted diagnostic messages.

## Conversion progress and errors (0.1.11)
Update the monitoring package and dashboard card after installing this version. The monitor now polls the in-memory status endpoint every five seconds (the recording inventory scan interval is unchanged). Progress estimates the active file's timeline processed divided by the duration in its HLS playlist, not the elapsed processing time or a batch percentage. Unknown timestamps/duration remain indeterminate. The exporter reserves 100% for successful atomic publication. Short conversions may finish between refreshes.

Earlier versions only reported “FFmpeg remux failed” without the reason. New versions capture bounded FFmpeg error output privately and report fixed categories such as invalid timestamps, incompatible codecs, damaged media, unavailable segments or storage problems. Unclassified failures report the FFmpeg exit code, not arbitrary stderr which could contain sensitive data. In case of repeated failures, temporarily disable Automatic Plex conversion and use the manual button to test. Original recording files are not changed; no partially converted recording is published. The exporter does not silently skip errors or re-encode to hide them.

From 0.1.12, a timestamp-related failure gets one additional stream-copy attempt using FFmpeg's generated presentation timestamps (+genpts). This may resolve missing PTS when DTS is available; it cannot repair all malformed timestamps. If retry fails, the original and diagnostic remain available. A missing diagnostic on the dashboard usually means the monitoring package has not been updated and Home Assistant Core restarted.

From 0.1.13, a non-monotonic DTS failure gets one controlled stream-copy retry that allows FFmpeg to adjust DTS values. Any warning other than narrowly recognized timestamp correction messages rejects the output, even if FFmpeg exits successfully. Timing may change and playback should be checked; the original remains untouched. This is not a general damaged-media repair or guarantee of audio/video synchronization. No dashboard/package changes are required from 0.1.12.

From 0.1.14, timestamp recovery emits individual severity-labelled warnings (no repeated-message compression) and reports the first five distinct safe warning summaries on rejection. No additional warning is silently accepted. Unexpected messages are summarized from fixed known diagnostics or a limited vocabulary; original paths, URLs and arbitrary stream metadata are not exposed. No Home Assistant changes are required from 0.1.12.

## Automatic recovery policy (0.1.15)
The recovery-policy dropdown defaults to strict. Select review to automatically keep a successfully processed file with unrecognized warnings in the separate sibling directory (default /media/uhf-plex-review), or best_effort to automatically publish warning-only output when FFmpeg finishes successfully. An error-level diagnostic with a successful FFmpeg exit goes to the review folder in best_effort mode; a nonzero exit is never published. Recovered outputs are not guaranteed to play correctly; inspect playback and audio sync. Originals remain available and existing output files are not overwritten. Keep Plex pointed specifically at the export directory and not the parent or review folder. An existing review file suppresses repeated automatic attempts for its source name; a manual scan may retry without overwriting the review copy. No Home Assistant changes are necessary from 0.1.12.

## Native UHF export (0.1.18)
Enable UHF native single-file recordings and set Plex file format to ts. UHF 2.2.0 and newer merges new finished recordings into index.ts with its companion playlist. The exporter copies that native file unchanged, without invoking FFmpeg or rewriting timestamps, using validated completed playlist references and atomic publication. Older completed segmented recordings use the same native single-file download as the UHF web library, via a separate authenticated loopback session using the configured server password. The exporter requires a unique matching library file path, validates MPEG-TS packets and transfer size before publication, and signs out after transfer. If the server returns no Content-Length, the local media size is used as a conservative completeness check. Errors are reported with their stage and HTTP status or byte counts. Incomplete exports are discarded; originals remain untouched. Existing MKV, MP4 and TS exports are inventoried together. MKV and MP4 now use the same native TS source before FFmpeg stream-copy. The exporter verifies the remuxed output by reading its audio/video packets without decoding. If remuxing or validation fails, the default enabled plex_export_ts_fallback publishes the validated TS instead, without overwriting existing files. Failed preferred formats remain visible in diagnostics; automatic scans avoid retrying that same fallback during the current add-on run, while manual scans and restart can retry. Existing TS files are retained even after a successful MKV/MP4 retry. Disable the fallback to keep only the requested format. Allow room for both temporary TS and remuxed output. The current-file label and progress show the preparation, remux and validation phases on existing dashboards. The recovery policy does not apply to TS mode. No dashboard or HA package update is needed from 0.1.12.

### Detailed remux diagnostics (0.1.19)
If MP4 or MKV falls back to TS, enable Detailed Plex conversion diagnostics in add-on Configuration, save and restart, and retry manually. In the add-on Log tab look for Plex FFmpeg diagnostic lines for initial remux, timestamp retry or packet validation. These lines are limited and obvious sensitive values are redacted; review before sharing as media metadata may be private. Turn this setting off after troubleshooting. No warnings are ignored and the valid TS fallback is unchanged.

### MKV conversion engine (0.1.20)
Auto tries MKVToolNix first, then FFmpeg. Both use the same validated native TS input, preserve encoded video/audio and do not transcode. MKVToolNix output must complete without warnings and pass the existing packet validation. Choose mkvtoolnix or ffmpeg to limit to one engine. MP4 uses FFmpeg directly first; since 0.1.22 a non-monotonic DTS failure retries directly with a 50 ms MPEG-TS discontinuity threshold, while missing PTS uses generated timestamps. Both retries require clean final packet validation. Enable plex_export_mp4_mkv_recovery only if you want the optional temporary MKVToolNix intermediate after direct attempts fail; disabled by default. Both intermediate and final file must pass packet validation. Allow additional temporary space (roughly three copies during the optional MKV retry). No re-encoding; TS fallback remains available if both fail. TS remains a direct export. The native TS fallback remains available. The image includes a private Debian MKVToolNix runtime for amd64 and arm64; it increases image size, not continuous CPU usage.


## Configuration categories

The Configuration tab groups existing settings through category-prefixed labels:
**Access** (password and automatic Home Assistant sign-in), **Recording** (storage
and recording preferences), **Plex export** (basic export settings),
**Conversion advanced** (remux engines, recovery and diagnostics), **Programme metadata** (optional guide and episode naming), and
**Monitoring** (Home Assistant sensors, logs and scan interval). Existing
configuration keys are unchanged. Home Assistant renders these as a flat list,
not separate collapsible sections.

## Manage Plex recordings

When automatic or manual Plex export is configured, open UHF Server through
Home Assistant Ingress and follow **Manage Plex recordings** at the bottom of
the UHF page. Sign in to UHF as usual (automatic sign-in also works).
This shows completed HLS and native single-file recordings with the original folder name, start time, duration and recognized TS, MP4 and MKV
exports in the configured export folder.

- **Delete Plex copies**: confirm removal of the listed copies, keeping the
  original. The add-on remembers this decision across restarts and skips
  automatic and manual re-export of that recording.
- **Delete original and Plex copies**: confirm permanent removal of both.
  The original is deleted through the authenticated UHF API. If UHF cannot
  remove it, refresh and check what remains; export suppression is retained.
- **Acknowledge / stop retrying**: clears that recording’s conversion failure and pauses automatic and manual retries without deleting the UHF original or any exported files. The acknowledgement survives restarts. Other errors remain visible.
- **Allow re-export**: clear the suppression to permit export on a subsequent
  scan. The existing conversion settings and cutoff still apply.

Only recognized files in the configured Plex export folder and completed,
direct-child UHF HLS recordings can be managed. Review files, renamed files,
orphaned exports and externally deleted files are not managed; no originals
are removed directly from the filesystem. Wait for active conversion to
finish before deleting. Plex may need a library refresh to reflect deletions.


## Programme metadata (optional)

Enable **Programme metadata · Episode naming** to use confirmed series and
episode numbers for new exports. It is disabled by default. No HA package,
Plex account token, API key, or re-encoding is required.

1. In the add-on Configuration, enter your authorized provider's details separately:
   - **Programme metadata · EPG server address**: for example `http://PROVIDER:80`.
   - **Programme metadata · EPG username**: your provider's username.
   - **Programme metadata · EPG password**: your provider's password.

   The add-on automatically constructs the XMLTV URL and safely encodes special
   characters in the credentials. Prefer HTTPS if available; HTTP exposes
   credentials to the network between the add-on and provider. The username and
   password fields are masked. If your provider supplies a different full guide
   URL, or you already configured one before v0.1.25, leave all three separate
   fields blank and use **Programme metadata · Legacy full guide URL (optional)**.
   Incomplete new fields do not silently reuse an older URL.
   The add-on does not extract credentials from UHF recording stream URLs.
2. Keep **Programme metadata · TVmaze lookup** enabled if you want optional
   public TVmaze metadata. Disable it to avoid TVmaze requests entirely.
3. Save and restart the add-on.

The add-on reads the local UHF recording list through normal password
authentication and matches the programme title, channel and scheduled
broadcast interval against the XMLTV guide. Recording padding is tolerated.
It requires an unambiguous match and a timezone-qualified recording timestamp.
XMLTV zero-based `xmltv_ns` and explicit `onscreen` season/episode numbers
are supported. Multipart and conflicting episode entries are not guessed.
TVmaze can fill a missing episode number when an exact, distinctive episode
subtitle is available and exactly one series and episode match. The recording
date alone is not treated as an original air date, because UK channels often
broadcast repeats. TVmaze data attribution: [TVmaze](https://www.tvmaze.com/)
([API](https://www.tvmaze.com/api), CC BY-SA).

Example (illustrative episode number):

- Matched: `Gold Rush - S11E06 (2026.12.26 17-58) [32cd6416c2].mkv`
- Unmatched: `Gold Rush 2026.12.26 17-58 [32cd6416c2].mkv`

The S/E marker is intentionally outside brackets for Plex matching. Files stay
in the existing export directory; Plex recommends series and season folders
for optimal TV library matching, but this release does not reorganize your
library. Previously exported files and originals are not renamed. New files include the start date and time even if episode naming is disabled, when UHF provides a usable start timestamp. The add-on uses its configured TZ environment (UTC if absent) for qualified timestamps and preserves UHF’s clock text for naive timestamps without guessing an offset. If no usable start time is available, the older date-based fallback remains. Confirmed
names are remembered across restarts and format changes even if metadata is
later disabled, and recording management recognizes both naming styles.

The guide is streamed, with a 64 MiB decompressed size limit and 30-second
download deadline. It uses UTF-8 XMLTV (HTTP transport compression is fine),
a bounded in-memory cache of relevant programme matches, and normally fetches
at most once an hour when a new export requires metadata. A failed guide fetch
backs off for 15 minutes. If a recording wasn't included in the cached guide,
the guide is unavailable/too large, the channel is ambiguous or the UHF API
doesn't provide sufficient fields, the current name is used. TVmaze requests
are bounded and cached; only show names are searched externally, never the
UHF password, EPG URL, channel credentials or recording stream URLs.
Existing successful conversion and fallback behaviour is preserved.

XML parsing uses sax-js 1.6.1, vendored under its Blue Oak Model License;
see vendor/sax-LICENSE.md.


## Upstream UHF Server updates and rollback

The add-on builds against a specific official UHF Server image. GitHub Actions
checks for newer stable numerical versions daily. It also supports a manual
check from the repository’s Actions tab. Only releases supporting Linux amd64
and arm64 are candidates. The workflow pins the image digest, runs wrapper
tests and YAML validation, builds and boots locally on both architectures, and
checks the authenticated UHF recordings API. If any check fails, nothing is
published. No UHF image is redistributed. A successful candidate is published
as a new add-on version using a non-force, fast-forward-only commit.

### Choose manual or automatic installation (Home Assistant app on iOS)

Open Settings → Apps → UHF Server. Turn **Auto update** off to inspect and
install each tested release manually, or on to let Home Assistant install
published app updates automatically. Manual installation is recommended if
you want to schedule a quiet time and test in your UHF iOS app before relying
on the new version. Automatic updates can interrupt recordings during the
build/restart. The scheduled GitHub workflow does not directly touch your
Home Assistant server.

### Prepare rollback before updating

Open Settings → System → Backups → App update backups (in recent Home
Assistant versions). Select **Backup before update** and set retention to at
least two app update backups if storage allows. Check its backup location
and ensure you can restore/decrypt the backup. For an especially important
update, wait until no recordings or exports are active, stop UHF Server and
take a manual backup selecting the UHF Server app. Then start it/update it.
This app’s normal backups are hot, so making the database snapshot when
recording is idle is important. The add-on’s private data includes its DVR
database, options and export naming/suppression state; recordings under
/media are separate. Protect the media directory separately if needed.

### Restore the previous version from the Home Assistant app

If the new version fails, turn **Auto update** off so it is not immediately
reinstalled. Open Settings → System → Backups, select the previous UHF
Server app-update backup, and restore that app (not the entire system).
Restart the restored app if necessary and test the UHF iOS app, web UI,
recording and export. The restore is handled by Home Assistant outside the
UHF app, so the UHF web interface need not work. Available backups and
rebuild/restore success depend on your Home Assistant installation and
image availability; verify this workflow on your own system. Restoring
database state also rolls back schedules and library changes made after
the backup; existing media files may need reconciliation. Do not delete
media to perform a rollback.

This is a manual rollback, not an automatic host-level downgrade. Passing
smoke tests cannot guarantee playback or every provider's recording
compatibility. Test a short authorised recording and conversion on a quiet
day. The wrapper does not acquire Docker socket access, Supervisor admin
permissions or automatically restore databases.

 
## Recording activity monitoring and notifications

Version 0.1.28 adds read-only recording-list monitoring. A short, bounded,
ordinary password-authenticated session against the loopback UHF API runs once
per minute while UHF responds, and logs out afterwards. No program schedules
are modified. Counts are based on explicit status fields (scheduled, recording,
completed, failed, stopped, cancelled); unknown or unsupported values are
not inferred from files or timestamps. Check the upstream UHF library when
the unknown count is nonzero or the API is unavailable. After a failed or stale
poll, recording counts and lists become unavailable, not zero. Duplicate
warnings require matching title, channel, timezone-qualified start and duration
on distinct IDs, and are only suggestions for manual review.

The monitor preserves the existing API and attributes and adds active/upcoming/
recent recording lists, counts, duplicate candidates, last successful API poll,
a bounded activity journal and request timestamps. The journal stores at most
100 events on the private add-on data volume; Home Assistant receives the most
recent 20. It starts quietly on first install, then records observed transitions
from scheduled/recording to completed, failed or stopped; very short recordings
or transitions during downtime can be missed. Actual new conversion output,
failure, and TS fallback are recorded separately from current scan counters.
Repeated identical conversion results do not create repeated alerts. History
survives a normal restart; storage failure is shown explicitly and a damaged
journal is preserved rather than overwritten. Restoring an older add-on backup
may also roll back the journal.

In **Open Web UI** (authenticated admin Ingress), the **Download UHF diagnostics**
link returns a shareable JSON report with version, health, storage, monitoring
request timestamps, API and conversion status. It excludes recording names, IDs,
paths, credentials, tokens, URLs, raw logs and guide/provider details. Review
the report before sharing. A successful monitor timestamp shows that a request
with the configured read-only token reached the wrapper; a rejected timestamp
indicates a request without the correct token. No new LAN ports or Supervisor
permissions are required.

To enable the monitoring and notifications in Home Assistant, replace your
existing UHF package files in their current location, preserving existing
secrets and custom settings; do not add duplicates. Verify package inclusion
and run Check configuration before restarting Core. The add-on does not edit the
Home Assistant configuration. The existing server-problem entity remains for
dashboard compatibility; alerts now distinguish an explicitly offline DVR,
unavailable HA monitoring and a failing authenticated recording API.

The existing phone notification action is used; enter the exact
`notify.mobile_app_...` action from Developer Tools and test it. Existing
problem alerts remain on by default; individual **UHF Mute ... alerts**
helpers disable new alerts without changing other alerts. New recording
completed/failed/stopped, conversion completed/failed/TS fallback, add-on update,
and recovery notifications are opt-in **UHF Notify ...** helpers. Recovery is
mobile-only, while the other selected events use the existing persistent and
mobile notification script. The activity notification cursor is restored after
a normal HA restart. The first observation seeds it without replaying the old
journal; if more than 20 events occur while HA is disconnected, older events
are available only in the add-on's bounded history. Do not reset the cursor
unless intentionally troubleshooting. The general Plex job-error alert is
separate and may duplicate an opted-in per-recording failure; use the general
Plex mute helper to avoid that.

**No changes to Premium Dark Lovelace are required to enable these helpers.**
The additional entity IDs are available through Developer Tools → States for
a later dashboard update. Start with a short recording while the update is
being tested; verify a completed recording, exported file, notifications,
fresh monitor timestamps and diagnostics. If the recording status field is not
recognized by the pinned upstream API, keep using the official UHF library,
and report the unknown count rather than relying on guessed status.

## Storage protection (0.1.30)

`plex_export_min_free_gib` reserves space in addition to estimated temporary
conversion workspace. Both automatic and manual scans defer a recording when
there is insufficient free space and retry after space is freed. The normal
export error state remains compatible with older HA packages; the new
`plex_export_deferred` count separates storage deferrals from conversion
failures. The authenticated status and downloadable diagnostics also show
Plex free space, required space, reserve, disk usage, finalized export size,
recognized temporary file count/size, and scan start/finish times. These
statistics do not list private filenames in shareable diagnostics. Temporary
files are only counted; old files are never automatically deleted. A live
conversion may temporarily increase this count, so check again while idle.
The recording disk metrics still refer to the recording filesystem.

Updating to 0.1.30 does not require replacing either Home Assistant package
for existing functions. To add new entities and the clearer test-notification
script, replace only the existing monitoring package from the repository,
check configuration and restart Core. Keep the same tokens and existing
notification helper state; disable duplicate imported automations. For an
unavailable Companion action, the test trace shows an error instead of
silently continuing. For scheduled recordings, prefer manual add-on updates
during an idle period; an app-update backup is the supported recovery path.
