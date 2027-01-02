# Changelog

## 0.1.30 — storage safeguards and release validation
- Report Plex output filesystem free space, used percentage, finalized export size, temporary-file count/size, and scan timestamps independently of original recording storage. Temporary files are reported, never automatically removed.
- Add a configurable conversion free-space reserve (default 2 GiB; 0 keeps the old 128 MiB minimum). Preflight defers jobs without creating media, retries automatically, and keeps originals and existing exports. Deferred jobs are counted separately rather than recorded as conversion failures; existing export error alerts still work. TS fallback remains available if an intermediate remux cannot proceed.
- Optional updated HA monitor package adds storage sensors and a notification test that surfaces configuration/action failures rather than silently ignoring them. Existing entities and secrets are unchanged.
- Verify synchronized release versions, Docker build context and native login/recordings API after container restart on ARM64 and AMD64. Automatic upstream version changes also update README.
- UHF 2.3.0, recording formats, authentication and network exposure remain unchanged. Back up and update while idle; rollback using the Home Assistant pre-update app backup.

## 0.1.29 — Docker packaging hotfix
- Include activity.mjs in the restricted Docker build context. Fixes Supervisor build failure when upgrading to 0.1.28.
- Add a Docker COPY smoke test for the exact local build context on ARM64 and AMD64, before wrapper tests. No upstream image pull or redistribution is needed for this check.
- All 0.1.28 functionality, settings and UHF Server 2.3.0 remain unchanged.

## 0.1.28 — recording activity, monitoring and diagnostics
- Read-only authenticated DVR activity polling, counts, recent and upcoming lists, conservative duplicate warnings, explicit unknown/error states.
- Persistent bounded recording-transition and conversion history, with quiet first-run seeding and duplicate outcome suppression.
- Credential-free downloadable Ingress diagnostics and latest accepted/rejected monitoring request timestamps.
- Updated HA packages distinguish DVR offline, monitoring feed unavailable and recording API errors; add per-type mute/opt-in notification helpers and a restored activity cursor. Replace existing packages after updating; secrets stay unchanged.
- UHF 2.3.0 remains pinned. No changes to the recording, remux, authentication, port or deletion behavior. Real-device status mapping and notification testing required.

## 0.1.27 — tested upstream updates and rollback guide
- Daily official UHF image version check, optional manual GitHub workflow dispatch, architecture-specific wrapper and authenticated API smoke tests before publishing a pinned update.
- Choose manual or automatic installation with Home Assistant’s existing app update switch; document app-update backups and rollback from Home Assistant even when the UHF app cannot start.
- Upstream version remains 2.3.0 in this release; no DVR or conversion changes.

## 0.1.26 — recording times and acknowledge conversion failures
- Include recording start date and time in new Plex export names, with or without confirmed season/episode metadata. Existing exports and original filenames remain unchanged.
- Show original recording folder and duration on the management page. Acknowledge / stop retrying keeps all media, clears the recording’s failure and persists retry suppression until allowed again.
- Stop repeatedly logging cached TS fallback failures during automatic scans. Log successful EPG downloads and matched broadcast counts without credentials.
- Existing conversion engines and pinned upstream UHF Server 2.3.0 are unchanged.

## 0.1.25 — simpler EPG setup
- Separate EPG server address, username and password configuration fields. The add-on constructs the XMLTV URL locally, safely encoding credentials.
- Existing custom guide URLs remain supported when all three new fields are blank. Incomplete settings fall back to other metadata or existing filenames without stopping the add-on.
- Conversion, deletion and metadata matching are unchanged.

## 0.1.24 — optional programme metadata
- Grouped, opt-in XMLTV guide and TVmaze options for confident episode naming of new Plex exports, with the existing date-based filename as fallback.
- Match programme title, unique channel and broadcast interval; support zero-based XMLTV season/episode numbers and explicit SxxExx. TVmaze searches exact series and episode title only, not assumed first-air dates.
- Persist confirmed filenames before export, preserve previous exports, and include named files in inventory, format changes and recording management. Existing remux/validation behaviour is unchanged.
- Bounded streaming guide parsing, no background metadata polling, no provider credentials in metadata logs or TVmaze requests.

## 0.1.23 — clearer settings and recording management
- Category-prefixed configuration labels and reordered options retain all existing settings keys and values.
- Signed-in Ingress users can manage recognized Plex exports and completed UHF originals with explicit confirmation. Deleted export copies are not automatically recreated unless re-export is enabled for that recording.
- Existing TS, MKV and MP4 conversion logic is unchanged. No Home Assistant package changes required.

## 0.1.22 — direct MP4 timestamp recovery
- A direct MP4 TS remux that fails due to non-monotonic DTS retries with FFmpeg MPEG-TS discontinuity correction at 50 ms rather than timestamp clamping. Missing PTS retains the existing retry. No re-encoding.
- The MKV intermediate for MP4 is now optional and disabled by default to avoid additional processing and storage. TS fallback and validation remain. No HA package changes.

## 0.1.21 — MP4 via MKV recovery
- When direct MP4 remux fails, try a temporary MKVToolNix intermediate and then FFmpeg MKV-to-MP4 stream-copy, with validation at both stages. No audio or video encoding; original TS fallback and files remain intact.
- Check extra disk space before creating the intermediate. Clean up temporary files on completion or failure.
- Wait for UHF health before starting automatic conversion to avoid a startup connection error. No HA package changes required.

## 0.1.20 — alternative MKV remux engine
- Auto MKV mode tries MKVToolNix first and FFmpeg if it fails. Both stream-copy from the validated native TS; no video or audio encoding is added.
- Configurable MKV engine, MKVToolNix progress, strict exit and packet checks, and existing TS fallback. MP4 remains FFmpeg.
- Bundle the CLI with a separate native Debian runtime on both supported architectures; CI exercises actual MKVToolNix when installed. No HA package or dashboard updates needed.

## 0.1.19 — actionable remux diagnostics
- Recognize additional video-parameter and timestamp warning categories instead of vague fragments.
- Optional detailed Plex conversion diagnostics log bounded, redacted local FFmpeg stderr for failed initial remux, timestamp retry and output validation; no authentication traffic is logged.
- The existing strict checks and native TS fallback remain unchanged. No dashboard changes required.

## 0.1.18 — native TS-first MP4 and MKV
- All formats now use the native UHF download or merged TS before optional FFmpeg stream-copy.
- Validate remuxed packets before publication; optional automatic fallback retains the native TS if remux fails. Existing exports and recordings are never overwritten.
- Show the active preparation/remux/validation stage in the existing progress card and report the reason for fallback. Avoid repeated fallback attempts until manual retry or restart.
- Allow additional free space for the intermediate TS. No HA configuration update required.

## 0.1.17 — automatic native UHF downloads
- TS mode downloads older completed segmented recordings via the native UHF library API, using a separate ordinary password-authenticated loopback session. New native index.ts files remain direct copies.
- Validate packet framing, transfer size, unique recording path and unchanged source before atomic publication; report safe stage-specific errors and byte progress.
- No FFmpeg conversion in TS mode. No dashboard or HA package changes.

## 0.1.16 — native UHF TS export
- New TS output mode copies a completed UHF native index.ts directly with byte-based progress. No FFmpeg remux or timestamp changes.
- Confirm the playlist references only index.ts and, if byte ranges are present, covers the entire file; validate MPEG-TS framing, unchanged source and matching copy size before atomic publication.
- Older segmented recordings are not silently concatenated; use UHF Library single-file download. TS files appear in the existing export inventory.
- No HA package/dashboard changes from 0.1.12.

## 0.1.15 — configurable automatic recovery
- Strict remains the default; review saves warning-bearing, successfully processed candidates outside Plex; best_effort automatically exports successfully processed files with warnings only. Failed FFmpeg processes never publish.
- Review copies are never counted as completed Plex exports or overwritten, and automatic scans skip existing review copies. Original recordings and existing authentication remain unchanged.
- No Home Assistant package/dashboard changes from 0.1.12.

## 0.1.14 — timestamp recovery warning diagnostics
- Ask FFmpeg to emit each warning individually and include its severity, avoiding compressed repeat messages that cannot safely be classified. Error-level lines remain rejected.
- Show up to five safe warning summaries when a recovery output is rejected, without exposing arbitrary FFmpeg text, URLs or stream metadata. No Home Assistant package/dashboard changes.

## 0.1.13 — controlled DTS recovery
- For non-monotonic DTS failures only, allow FFmpeg to make its documented timestamp adjustments on the single retry. Reject any other warning or failed process; do not re-encode or ignore unrelated media errors.
- Regression test reproduces the strict conversion failure using synthetic MPEG-TS segments and checks all 100 video packets survive recovery. Timing may be adjusted.
- No Home Assistant package or dashboard changes required from 0.1.12.

## 0.1.12 — timestamp recovery and actionable errors
- On timestamp-related FFmpeg failure, retry at most once with generated presentation timestamps, without re-encoding or dropping packets. Strict validation, fresh temporary output, and original preservation remain enabled.
- Display the failed recording and diagnostic directly on the progress card; explain missing monitoring attributes and show when timestamp recovery is running.

## 0.1.11 — conversion progress and diagnostics
- Uses actual FFmpeg output timestamps and playlist duration to estimate active file progress; unknown duration is reported without a fabricated percentage.
- Captures bounded error output and exposes safe diagnostic categories and failed recording names without logging arbitrary stderr. Strict conversion validation and original preservation remain unchanged.
- Updated HA monitoring package polls every five seconds for progress and the Plex dashboard card displays the progress bar and last error.

## 0.1.10 — clearer Home Assistant package and secrets setup
- Configuration help now explicitly identifies the manual package files, required secrets, setup order and dashboard prerequisites.
- Expanded Documentation tab and repository README. No access to Home Assistant configuration added; no conversion or sign-in behavior changed.

## 0.1.9 — Plex export dashboard inventory
- Reports the number and 15 most recent finalized export files, even when manual-only export is enabled. Original recordings and ingress login are unchanged.
- Update the Home Assistant monitoring package to expose the new attributes.

## 0.1.8 — Ingress asset refresh
- Refreshes the local UHF JavaScript module graph for explicitly authorized automatic-login accounts, to prevent stale cached login modules from skipping the compatibility hook.
- Existing password checks, direct access, manual sign-in and recording behavior unchanged.
- Tested with a synthetic UHF module graph; live compatibility remains to be verified.

## 0.1.7 — Ingress sign-in diagnostics
- Adds rate-limited, redacted messages for account matching, upstream compatibility hooks and the normal password-login result.
- No changes to access permissions, stored credentials, recording behavior or manual sign-in fallback.

## 0.1.6 — clearer configuration and multiple authorized users
- English display names and help text for every option and network port, including the distinction between the Plex manual conversion token, monitoring token and UHF password.
- Add or remove named Home Assistant accounts for automatic Ingress login using immutable account IDs. Valid named list takes precedence over the legacy single ID; legacy setting retained for upgrades.
- Built-in Home Assistant app configuration supports a list editor, not a live user directory dropdown.
- Release stage changed to stable based on ongoing recording use; automatic sign-in remains opt-in and retains manual fallback.

## 0.1.5 — experimental Ingress sign-in
- Optional automatic sign-in through authenticated Home Assistant Ingress, limited to an explicitly configured Home Assistant user ID. Disabled by default.
- Uses the existing UHF password server-side and UHF's normal password login; password remains required for direct connections.
- Manual login remains available on missing identity, incompatible upstream UI, failed authentication or disabled feature.
- Tested against a synthetic upstream; live UHF 2.3.0 compatibility is not yet confirmed.

## 0.1.4 — manual Plex export
- Optional manual scan trigger using a separate authorization token; works with automatic export disabled.
- Existing monitoring credentials remain read-only, and no additional network port is published.
- Optional Home Assistant package and dashboard card, with export status and failure notification.
- UHF and Ingress authentication unchanged.

## 0.1.3 — optional Plex recording export
- Remux completed local HLS recordings into a separate MKV (default) or MP4 folder using FFmpeg stream copy, without deleting or modifying originals.
- Optional existing recording export, one job at a time, free-space checks and atomic no-overwrite publication.
- Existing UHF version, recordings, database, Ingress and network ports unchanged.
- Tested with synthetic HLS recordings; real UHF playlists and local device builds still require validation.

## 0.1.2 — monitoring and alerts
- Added uptime and container CPU/RAM metrics (cgroup v2 and common cgroup v1 layouts).
- Added latest recording file activity timestamp and distinct storage/scan error states.
- New native HA performance, storage history and monitoring cards, plus a compact card for existing dashboards.
- Optional Companion app push alerts and persistent HA notifications for sustained outages, low storage and storage/scan problems. No inferred individual recording failures.
- Preserves the existing UHF 2.3.0 image, Ingress code, settings, credentials, recording paths and database.
- Update the HA package and dashboard separately after updating the app. Live v0.1.2 metrics and alerts still require real-device testing.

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

