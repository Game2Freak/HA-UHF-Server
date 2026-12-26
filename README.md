# UHF Server for Home Assistant — v0.1.1

Unofficial, local-build Home Assistant app/add-on for the official UHF DVR server by **Short Wavelength Applications Ltd**. Designed for Raspberry Pi 4 (8 GB) with 64-bit Home Assistant OS, also targets amd64. UHF is pinned to **2.3.0**. No MQTT, HACS, privileged mode, Docker socket or access to the Home Assistant configuration directory is needed by the add-on.

## Start here (Raspberry Pi / iPhone)

1. Confirm Home Assistant is running on the Pi 4 as Home Assistant OS (or a Supervisor installation) and **aarch64**. Check Settings → System → Repairs → three-dot menu → System information. A normal Home Assistant Container install cannot install add-ons. The Raspberry Pi 4 supports aarch64, but the installed OS must also be 64-bit.
2. Make a Home Assistant backup. Enable Advanced Mode from your Home Assistant profile, as this first release is marked experimental.
3. Go to Settings → Apps (formerly Add-ons) → App store → three-dot menu → Repositories. Add `https://github.com/Game2Freak/HA-UHF-Server` and close the dialog. Refresh the store if required.
4. Locate **UHF Server** in the new repository section and select Install. Installation builds locally and downloads the official UHF image and Node runtime, potentially a few hundred MB. Allow several minutes and sufficient storage.
5. Before starting, open the add-on **Configuration** tab. Enter a strong `server_password` for the UHF app/library, and a completely separate `monitor_token` of at least 16 characters (letters, digits, dot, underscore, tilde, hyphen). Use your password manager to generate it, keep it private and save the configuration. Keep `allow_unprotected_server: false`. Do not use the example placeholder as your token. The token is optional for DVR-only use but required for the cards.
6. Keep the Network port at **8000** unless you need to change it. Leave monitoring port 8099 disabled in the Network tab: Home Assistant talks to it internally. Enable **Start on boot** and **Watchdog**, then start the add-on. In Logs, confirm the UHF service starts and record the monitoring hostname printed by the wrapper (the GitHub repository install uses a different hostname from `local-uhf-server:8099`). Open **Open Web UI** from the Info tab. UHF will ask for the UHF password; the dashboard token is not the same password.
7. In the UHF iOS app, go to Settings → DVR Server and enter the Home Assistant Pi's local IP, port 8000 (or your chosen host port), and UHF password. The browser library is also accessible at `http://<HA-LAN-IP>:8000/` on your local network. If the port is changed in Network, use the changed host port, not the internal port.
8. Set up the native Home Assistant entities and dashboard using the steps below. First confirm the upstream web UI opens and a short authorised recording works, then verify the card updates after the next scan (default five minutes).

### Alternative: install from a ZIP locally

If you prefer a local installation, download the repository ZIP, extract it, and copy just the `uhf_server` folder into the Home Assistant `addons` share, so it appears as `/addons/uhf_server/config.yaml`. Reload the add-on store and install UHF Server from **Local apps**. On iPhone you can extract the ZIP from Files and use Samba Share via Files → Connect to Server, if configured. Local and repository installs are separate add-ons; use one or the other, not both simultaneously.

## Install the monitoring entities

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

The dashboard provides server reachability, upstream version (pinned image version), recording-folder count, recording size, free/used/total disk space, disk usage gauge with warning colours, low-storage status (90%), settings and the latest ten recording folders sorted by file modification time. It displays an honest unavailable state if a scan fails or the monitoring service is unreachable. The upstream web library is the reliable source for programme titles, accurate active/upcoming/finished/failed statuses, playback and downloads.

The **Open UHF Server settings / web UI** button navigates to the local add-on info page. Tap Open Web UI there. If you install via a Git repository instead of locally, the Supervisor slug changes: update `navigation_path` in the card from `/hassio/addon/local_uhf_server/info` to the actual add-on info URL, and update the monitor hostname using the add-on log. If you prefer a one-tap direct link on your LAN, replace that card's `tap_action` with:

```yaml
tap_action:
  action: url
  url_path: http://YOUR_HA_LAN_IP:8000/
```

**Home Assistant Ingress (v0.1.1)** opens the official UHF web interface within Home Assistant via an authenticated, admin-only proxy on private port 8100. Enable Show in sidebar for easy access. The UHF password is still required if challenged by the server. The proxy adapts common subpath URLs and streams responses; full upstream UI authentication and playback have not yet been verified on a live installation. Direct LAN access on port 8000 remains available for UHF iOS clients, including if Ingress is incompatible. Do not port-forward the UHF port to the internet. If the Ingress page fails, send the exact error plus the add-on logs with secrets removed.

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

This repository distributes source only. The default workflow validates wrapper tests on both runner architectures. A separate manually triggered smoke workflow builds locally on each CI runner, starts UHF with temporary storage and checks the health endpoint, token enforcement and empty recording inventory. It never pushes a container image or uploads UHF binaries. Where CI runner availability is limited, run the smoke script on an authorised Docker host instead. Actual Pi/HAOS playback, UHF authentication and full integration remain to be confirmed. This v0.1.1 is deliberately marked experimental; a stable/beta release split can follow after real-device testing.
