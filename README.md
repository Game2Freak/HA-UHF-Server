# UHF Server for Home Assistant — v0.1.30

Unofficial, local-build Home Assistant app/add-on for the official UHF DVR server by **Short Wavelength Applications Ltd**. Designed for Raspberry Pi 4 (8 GB) with 64-bit Home Assistant OS, also targets amd64. UHF is pinned to **2.3.0**. No MQTT, HACS, privileged mode, Docker socket or access to the Home Assistant configuration directory is needed by the add-on.

## Start here (Raspberry Pi / iPhone)

1. Confirm Home Assistant is running on the Pi 4 as Home Assistant OS (or a Supervisor installation) and **aarch64**. Check Settings → System → Repairs → three-dot menu → System information. A normal Home Assistant Container install cannot install add-ons. The Raspberry Pi 4 supports aarch64, but the installed OS must also be 64-bit.
2. Make a Home Assistant backup. Enable Advanced Mode from your Home Assistant profile if needed to access the app store and user management.
3. Go to Settings → Apps (formerly Add-ons) → App store → three-dot menu → Repositories. Add `https://github.com/Game2Freak/HA-UHF-Server` and close the dialog. Refresh the store if required.
4. Locate **UHF Server** in the new repository section and select Install. Installation builds locally and downloads the official UHF image and Node runtime, potentially a few hundred MB. Allow several minutes and sufficient storage.
5. Before starting, open the add-on **Configuration** tab. Enter a strong `server_password` for the UHF app/library, and a completely separate `monitor_token` of at least 16 characters (letters, digits, dot, underscore, tilde, hyphen). Use your password manager to generate it, keep it private and save the configuration. Keep `allow_unprotected_server: false`. Do not use the example placeholder as your token. The token is optional for DVR-only use but required for the cards.
6. Keep the Network port at **8000** unless you need to change it. Leave monitoring port 8099 disabled in the Network tab: Home Assistant talks to it internally. Enable **Start on boot** and **Watchdog**, then start the add-on. In Logs, confirm the UHF service starts and record the monitoring hostname printed by the wrapper (the GitHub repository install uses a different hostname from `local-uhf-server:8099`). Open **Open Web UI** from the Info tab. UHF will ask for the UHF password; the dashboard token is not the same password.
7. In the UHF iOS app, go to Settings → DVR Server and enter the Home Assistant Pi's local IP, port 8000 (or your chosen host port), and UHF password. The browser library is also accessible at `http://<HA-LAN-IP>:8000/` on your local network. If the port is changed in Network, use the changed host port, not the internal port.
8. Set up the native Home Assistant entities and dashboard using the steps below. First confirm the upstream web UI opens and a short authorised recording works, then verify the card updates after the next scan (default five minutes).

### Alternative: install from a ZIP locally

If you prefer a local installation, download the repository ZIP, extract it, and copy just the `uhf_server` folder into the Home Assistant `addons` share, so it appears as `/addons/uhf_server/config.yaml`. Reload the add-on store and install UHF Server from **Local apps**. On iPhone you can extract the ZIP from Files and use Samba Share via Files → Connect to Server, if configured. Local and repository installs are separate add-ons; use one or the other, not both simultaneously.

## Updating from 0.1.1

1. Wait until no recording is in progress. Update UHF Server from **Settings → Apps / Add-ons**, then start it. This retains the same UHF image, password, monitoring token, database, media directory and Ingress proxy.
2. Replace only the UHF package file with the new [home_assistant/packages/uhf_server.yaml](home_assistant/packages/uhf_server.yaml). Existing entity IDs and secrets stay the same. Run **Check configuration** and restart HA Core. Do not replace your entire HA configuration.
3. Update only the UHF dashboard/view, or add the new compact [UHF card](home_assistant/dashboard/uhf-card.yaml) to an existing view. See below.
4. Allow 30–60 seconds for the first CPU and RAM values. If the container counters are not available on your host, those sensors show unavailable rather than incorrectly displaying system-wide figures.
5. Configure the mobile notification action and use the test button. The add-on does not need a Home Assistant access token or permission to send notifications; HA handles alerts locally.

## Install the monitoring entities

**Manual setup required:** Installing or updating the add-on does not install Home Assistant packages, secrets or Lovelace cards automatically. The add-on deliberately does not modify Home Assistant Core configuration.

Copy `home_assistant/packages/uhf_server.yaml` to `/config/packages/uhf_server.yaml` (create `packages` if needed). If packages are not already enabled, merge this into your existing `configuration.yaml`; do **not** replace the whole file or duplicate a `homeassistant:` key:

```yaml
homeassistant:
  packages: !include_dir_named packages
```

Add **only** the following two lines to your existing `/config/secrets.yaml`. Replace the example token placeholder with the exact monitor token you entered in the add-on configuration. The URL should use the hostname printed in the add-on's log if different from the local-install default:

```yaml
uhf_monitor_url: 'http://local-uhf-server:8099/api/status'
uhf_monitor_token: 'REPLACE_WITH_YOUR_ACTUAL_MONITOR_TOKEN'
```

If you already have `homeassistant: packages:` configured with another folder, put the package in that folder instead. If you use an existing `rest:` or `template:` configuration, packages normally merge the lists; check your configuration before restarting. Under Developer Tools → YAML, run **Check configuration**, then restart **Home Assistant Core**. The monitoring sensor should update within 30 seconds. The recording inventory updates independently at the next configured scan.

### Optional Plex conversion dashboard

Automatic export does not require a Home Assistant package. For conversion monitoring, use the latest `uhf_server.yaml` package above. For the manual conversion button, also copy [uhf_plex_manual.yaml](home_assistant/packages/uhf_plex_manual.yaml) into your packages directory; create a separate random manual token in the add-on's Configuration tab (32–128 permitted characters).

Add both additional secrets to your existing `/config/secrets.yaml` **before checking configuration or restarting Core**:

```yaml
uhf_plex_export_url: 'http://YOUR_INTERNAL_UHF_ADDON_HOST:8099/api/plex/export'
uhf_plex_export_token: 'REPLACE_WITH_YOUR_MANUAL_TOKEN'
```

Use the same hostname as `uhf_monitor_url` and the exact manual token set in the add-on. A missing secret will prevent configuration validation. Save and restart the add-on, check configuration, restart Home Assistant Core and add the [Plex dashboard card](home_assistant/dashboard/uhf-plex-card.yaml). Keep 8099 unpublished. The manual button requires the monitoring package and manual package; it is hidden when manual conversion is unavailable.

Under Developer Tools → States, check `sensor.uhf_monitor` (expected state: `online`) and `binary_sensor.uhf_server_online` (expected: `on`). If Home Assistant assigned a suffix to any entity ID because a similarly named entity already exists, update the references in the package/dashboard to the actual entity IDs. For a new installation, names match out of the box.

Optional: prevent the recent file-name list from being written to HA history by adding `sensor.uhf_monitor` to your existing `recorder.exclude.entities` list in `configuration.yaml`. Do not overwrite other exclusions. All derived storage/count entities can remain in history. Example for an installation with no existing recorder configuration:

```yaml
recorder:
  exclude:
    entities:
      - sensor.uhf_monitor
```

## Install the dashboard (native Lovelace)

There are two options, so you do not need to replace your existing Premium Dark dashboard:

- **Separate dashboard (recommended first):** Settings → Dashboards → Add dashboard → New dashboard from scratch, name it `UHF Server`. Open the new dashboard, choose Edit dashboard → three-dot menu → Raw configuration editor. Paste **all** of `home_assistant/dashboard/uhf-dashboard.yaml` into the new empty dashboard and save.
- **Add one view to your current dashboard:** in your existing dashboard's raw editor, append the content of `home_assistant/dashboard/uhf-view.yaml` as one item under its existing `views:` list, maintaining indentation. Preview/save and leave your other views unchanged. Back up the dashboard's YAML first. Your theme is inherited; all cards are built in and adapt to dark mode/mobile.

- **Compact card in any existing view:** Add a Manual card and paste the content of [uhf-card.yaml](home_assistant/dashboard/uhf-card.yaml). It provides the key statistics, the three latest recording folders and an Ingress link. It uses the existing theme, does not replace your dashboard and needs no HACS resources.

The full dashboard provides server reachability, add-on and UHF versions, uptime, container CPU and memory, performance and free-storage history, recording-folder count and size, disk gauge, alerts, and the latest ten recording folders (name, format, size and last file modification). If a scan fails or monitoring is unreachable, the UI reports unavailable rather than zero. The upstream web library is the reliable source for programme titles, accurate active/upcoming/finished/failed statuses, playback and downloads. The latest file activity time is not the recording start time.

CPU is averaged over each 15-second sample, including the UHF process, recorder subprocesses and the wrapper (100% means one logical core, so approximately 400% can use all four Pi 4 cores). RAM is the container's accounted memory in MiB, including filesystem cache; it is not the total RAM used by the Pi. The first CPU sample establishes a baseline; cgroup v2 and common v1 layouts are supported. Uptime measures time since the upstream process launched. HA polls every 30 seconds. Keep these derived sensors in Recorder for the history graphs.

**Open UHF Library** uses private Home Assistant Ingress rather than a LAN web link. **Add-on settings** opens its Info page. The included card navigation paths assume installation using the exact GitHub repository URL above (Supervisor's repository hash is `a4852c10`). If installed locally, replace `a4852c10_uhf_server` with `local_uhf_server` in the card paths. If installed using a different repository URL, find the actual slug in the app's Info page URL or internal hostname from Logs; replace the slug in the card. Enable **Show in sidebar** for a reliable additional shortcut.

**Home Assistant Ingress** opens the official UHF web interface within HA through an authenticated, admin-only proxy on private port 8100. The UHF password is still required if challenged. Ingress was confirmed working on the original Raspberry Pi 4 installation in v0.1.1; 0.1.2 does not change the proxy. Direct LAN access on port 8000 remains available for UHF clients. Do not port-forward UHF to the internet.

## Notifications (optional mobile push)

The package automatically creates persistent Home Assistant notifications after a sustained problem:

| Problem | Delay before alert |
| --- | --- |
| UHF or monitoring service not online | 3 minutes |
| Recording filesystem at least 90% used | 5 minutes |
| Disk statistics unavailable while UHF online | 3 minutes |
| Recording file inventory scan error while UHF online | 3 minutes |

The check runs once per minute so an alert may take up to one extra minute after the stated delay. Persistent alerts use distinct IDs and clear automatically once a healthy state has lasted at least one minute. The package remembers which problems have already produced an alert across HA restarts and avoids repeated pushes while the same issue stays active. Unavailable scan/disk data during a server outage does not create duplicate alerts. HA must be running to deliver alerts; these do not detect a complete HA/Pi outage. If both HA and UHF are down, use separate external uptime monitoring.

To enable mobile push:

1. In Developer Tools → Actions, find the exact `notify.mobile_app_...` action for your iPhone (your Companion app must have notification permissions).
2. Open the full UHF dashboard and enter that **action name** (not a token) in **Phone notification action**. Alternatively set `input_text.uhf_mobile_notify_action` from Developer Tools or Helpers.
3. Tap **Test notifications**. A persistent notification should appear in HA. Your phone should also receive a test push if the mobile action exists and is working. Dismiss the test notification manually.
4. To disable mobile push, clear the text helper; HA's persistent alerts still work. To disable all automatic alerts, disable the **UHF Server monitoring alerts** automation.

The wrapper never sends playback URLs, recording names or credentials in notifications. Individual failed recordings cannot be reliably detected from file modification times; this version alerts on library-scan and storage errors, not on a programme's recording result. Use the official UHF library to check failed recordings. Support for real recording outcomes requires a documented status API or reliably identified upstream status events.

## Recording storage and Pi 4 performance

- Default directory: `/media/uhf`. Schedules, server state and sessions live inside `/data/uhf/db.json` (persistent add-on data), not inside the image. Recordings survive add-on rebuilds and uninstalling the add-on does not automatically remove the media folder. Uninstalling can remove `/data`; back up first.
- For an SSD, prefer using Home Assistant OS's supported data-disk feature. If a network share is configured as **Media** in Settings → System → Storage → Network storage, set `recordings_directory` to `/media/NAME_OF_MOUNT/uhf`. The parent mount must already exist. The wrapper creates only the final folder, and rejects symlinks escaping `/media`. Verify the NAS is mounted and writable before starting; it cannot guarantee a mount stays connected. Changing the path does not migrate old files or rewrite the UHF database.
- Don't use an ordinary SD card as a long-term DVR drive. Video files can use many gigabytes and many small writes. Keep space available for Home Assistant itself.
- Commercial detection is disabled by default to protect the shared HA Pi CPU. Enable it only after testing normal recordings. It runs Comskip after recording; it can use CPU for minutes and affect HA responsiveness. Single-file mode is off initially; enable if desired for finished TS files, but UHF's merge may temporarily require twice the size of a recording.
- Recordings are HLS folders with a playlist and segments by default. The monitoring count is the number of direct child folders containing a playlist or media file, not the number of completed programmes. Partial recordings may be counted. The displayed names are filesystem folder names/IDs (not guessed programme names), and storage is logical file size for those folders including auxiliary files. The drive gauge measures the entire recording filesystem, not just UHF files.
- The monitor scans only direct child recording folders, never follows symlinks, never reads playlist contents or the private UHF database, and never serves media through its monitoring endpoint. There is a scan budget of 250,000 directory entries / 25 seconds to avoid burdening the Pi. Over-budget or failed scans intentionally show unavailable; a larger interval reduces frequency but will not fix a scan that exceeds the budget.
- Add-on data participates in Supervisor backups. Backups are hot to avoid stopping recordings; for a reliable database snapshot, make a backup when UHF is idle (or stop it manually first). Recordings are under the media share, separate from the add-on data; review whether your HA system backup includes Media, and make a separate copy of recordings if required. Never delete the database or individual HLS segments while UHF is running.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| App does not appear | Confirm aarch64/amd64, Supervisor, Advanced Mode and `/addons/uhf_server/config.yaml`; reload the store. |
| Build fails | Send the full build log (remove credentials). No image is published; the Pi must reach Docker Hub to download the two base images. |
| Add-on stops immediately | Check `server_password`, token format, storage parent path, available space and Logs. The wrapper deliberately refuses an unprotected default. |
| UHF iOS app cannot connect | Use HA's LAN IP and published host port; ensure the UHF password matches. Confirm Open Web UI works on the same network. |
| Monitoring unavailable | Confirm add-on running and correct monitor token in both secrets.yaml and add-on options. Check printed internal hostname, restart HA after secret changes. |
| Internal DNS does not resolve | First verify the add-on log and HA internal DNS. As a last resort, enable 8099 in the add-on Network tab and use `http://HA-LAN-IP:8099/api/status` in secrets.yaml. Keep token enabled and port restricted to your LAN; do not port-forward. |
| Recording list missing or unknown | Wait for scan interval, check media access and logs. The list counts media-containing folders only, not schedules. |
| Dashboard says entity not found | Look in Developer Tools → States and verify package setup/actual entity IDs. |

## Source and release policy

Upstream is proprietary: [official source distribution repository and licence](https://github.com/swapplications/uhf-server-dist), [official image](https://hub.docker.com/r/swapplications/uhf-server). The wrapper is independent and downloads the official image locally, only using the documented server arguments/environment. No UHF binaries, UHF web UI code, wordmarks or copied assets are included. UHF and its original software remain the property of Short Wavelength Applications Ltd. Do not publish the resulting locally built image, or bundle upstream artifacts, without the upstream owner's permission. This is an unofficial project and is not endorsed by the developer.

This repository distributes source only. The default workflow validates wrapper tests on both runner architectures. A separate manually triggered smoke workflow builds locally on each CI runner, starts UHF with temporary storage and checks the health endpoint, token enforcement and empty recording inventory. It never pushes a container image or uploads UHF binaries. Where CI runner availability is limited, run the smoke script on an authorised Docker host instead. Ingress was confirmed by the original user on their Pi; real-device performance sensors and notification delivery in v0.1.2 still need validation. The app is marked stable from v0.1.6 based on reported recording use. Optional Ingress auto-login remains opt-in and retains its manual fallback; future upgrades still need real-device validation.



### Upstream updates and rollback

The daily **Check and test upstream UHF updates** workflow checks official
stable tags, pins the multi-architecture image digest, and publishes a new
add-on version only after tests on amd64 and arm64 pass. Choose manual or
automatic installation with Home Assistant's existing UHF Server Auto update
switch. Use Home Assistant app-update backups to restore the prior version
and app data if an update fails. See the [update and rollback instructions](uhf_server/DOCS.md#upstream-uhf-server-updates-and-rollback).


## v0.1.28: activity monitoring and notification migration

The add-on now monitors the authenticated UHF recording list once per minute while
the server responds. This is read-only: no recordings, schedules or files are
modified. Unknown upstream statuses remain unknown, and a failed or stale query
does not report false zero counts. Potential duplicates are exact broadcast
matches and are warnings only.

**For existing installations:** after updating, back up your configuration.
Verify that your existing `homeassistant: packages:` includes the directory
containing the UHF packages. Replace only the existing
`home_assistant/packages/uhf_server.yaml` and (if installed)
`home_assistant/packages/uhf_plex_manual.yaml` files in that directory. Do not add
a second copy; preserve your existing secrets, settings and entity IDs. Use
Developer tools → YAML → Check configuration before restarting HA Core (not the
UHF add-on). Wait for the monitor to report online. If it still shows unavailable,
download **UHF diagnostics** from the authenticated Ingress page. An authorized
request timestamp that remains empty suggests HA is not reaching the monitor;
a recent rejected timestamp suggests a monitor-token mismatch. A healthy DVR
can continue recording even if the HA monitoring package is missing or broken.

New helpers are available in Settings → Devices & services → Helpers.
See [activity monitoring and alerts](uhf_server/DOCS.md#recording-activity-monitoring-and-notifications)
for the notification switches and diagnostic details. The existing media paths,
passwords, tokens, conversion engines and upstream UHF version are unchanged.

## v0.1.30: storage and release safeguards

The Plex exporter now reports capacity on the **output** filesystem, separately
from the original UHF recording filesystem. It reserves 2 GiB of free space
in addition to estimated conversion workspace (the new
`plex_export_min_free_gib` setting; set to 0 to retain the former 128 MiB
minimum). When there is insufficient estimated free space, jobs are deferred
and retried on the next automatic scan, or the next manual conversion request
if automatic export is disabled. Existing originals and exports are retained;
no recordings or leftover temporary files are automatically deleted. The
estimate is not a guarantee against concurrent writers consuming disk space.
The export status remains error while jobs are deferred so existing HA export
notifications still work, but the deferred count is separate from failed jobs.
Temporary-file counts represent all recognized wrapper partial files, including
work in progress during a scan. A nonzero count while idle can indicate an
interrupted conversion. Review storage manually rather than deleting files
while the add-on is running.

The existing monitoring package continues to work without changes. To expose
the new capacity/temporary-file/deferred sensors and improved notification test
in HA, replace only the existing `uhf_server.yaml` package, validate the
configuration and restart Core. The optional manual Plex package and all
secrets are unchanged. The test now reports an invalid Companion action or
surfaces a missing/failing action in the script trace; an accepted call does not
prove phone delivery. Keep just one monitoring alert and one Plex export alert
automation (the package-managed versions); disable older UI-imported duplicates.

Before installing any update, confirm no recording or conversion is active and
keep a Home Assistant app-update backup. The last known v0.1.29 source is
[available here](https://github.com/Game2Freak/HA-UHF-Server/tree/15ebde98fd56bdf42f248a12abc0991cd3a42334).
Use the Supervisor backup for rollback; the source link alone cannot restore the
installed app, data or media. Automatic HA app updates cannot guarantee an idle
recording window, so use manual installation when recording continuity matters.
