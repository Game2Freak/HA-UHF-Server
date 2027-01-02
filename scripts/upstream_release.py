#!/usr/bin/env python3
"""Find official multi-architecture stable releases and stage a pinned wrapper bump.

No image is published and no code from the registry response is executed.
"""
import argparse
import json
import os
from pathlib import Path
import re
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
TAG = re.compile(r"^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$")
DIGEST = re.compile(r"^sha256:[a-f0-9]{64}$")
HUB_API = "https://hub.docker.com/v2/repositories/swapplications/uhf-server/tags/"
MAX_PAGES = 10

def version_tuple(tag):
    if not isinstance(tag, str) or not TAG.fullmatch(tag):
        raise ValueError("Not a stable numerical version")
    return tuple(map(int, tag.split(".")))

def candidate_from_tags(tags, current):
    baseline = version_tuple(current)
    candidates = {}
    ambiguous = set()
    for row in tags:
        if not isinstance(row, dict):
            continue
        tag, digest = row.get("name"), row.get("digest")
        if not isinstance(tag, str) or not TAG.fullmatch(tag) or not isinstance(digest, str) or not DIGEST.fullmatch(digest):
            continue
        if version_tuple(tag) <= baseline:
            continue
        images = row.get("images")
        if not isinstance(images, list):
            continue
        arches = {image.get("architecture") for image in images
                  if isinstance(image, dict) and image.get("os") == "linux"
                  and image.get("architecture") in ("amd64", "arm64")
                  and isinstance(image.get("digest"), str) and DIGEST.fullmatch(image["digest"])
                  and image.get("status", "active") == "active"}
        if arches != {"amd64", "arm64"}:
            continue
        if tag in candidates and candidates[tag] != digest:
            ambiguous.add(tag)
        candidates[tag] = digest
    for tag in ambiguous:
        candidates.pop(tag, None)
    if not candidates:
        return None
    tag = max(candidates, key=version_tuple)
    return tag, candidates[tag]

def fetch_tags():
    tags = []
    for page in range(1, MAX_PAGES + 1):
        # Never use a registry-supplied next URL.
        request = Request(f"{HUB_API}?page_size=100&page={page}",
                          headers={"Accept": "application/json", "User-Agent": "HA-UHF-Server-release-check"})
        with urlopen(request, timeout=25) as response:
            raw = response.read(4 * 1024 * 1024 + 1)
        if len(raw) > 4 * 1024 * 1024:
            raise ValueError("Registry response too large")
        payload = json.loads(raw)
        if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
            raise ValueError("Unexpected registry response")
        tags.extend(payload["results"])
        if not payload.get("next"):
            return tags
    raise ValueError("Registry pagination limit reached; release not published")

def read_version(root=ROOT):
    cfg = (root / "uhf_server/config.yaml").read_text()
    match = re.search(r'^version: "([^"]+)"$', cfg, re.M)
    mon = (root / "uhf_server/monitor.mjs").read_text()
    upstream = re.search(r"^export const UHF_VERSION = '([^']+)';", mon, re.M)
    if not match or not upstream:
        raise ValueError("Expected pinned versions not found")
    version_tuple(match[1]); version_tuple(upstream[1])
    return match[1], upstream[1]

def stage_release(tag, digest, root=ROOT):
    old_wrapper, old_upstream = read_version(root)
    if version_tuple(tag) <= version_tuple(old_upstream) or not DIGEST.fullmatch(digest):
        raise ValueError("Refusing downgrade or invalid digest")
    major, minor, patch = version_tuple(old_wrapper)
    new_version = f"{major}.{minor}.{patch+1}"
    directory = root / "uhf_server"
    def replace_once(s, pattern, value):
        out, n = re.subn(pattern, lambda _: value, s, flags=re.M)
        if n != 1:
            raise ValueError("Expected exactly one version declaration")
        return out
    docker = (directory / "Dockerfile").read_text()
    docker = replace_once(docker, r"^FROM swapplications/uhf-server:" + re.escape(old_upstream) + r"(?:@sha256:[a-f0-9]{64})?$",
                          f"FROM swapplications/uhf-server:{tag}@{digest}")
    docker = replace_once(docker, r'io\.hass\.version="' + re.escape(old_wrapper) + '"',
                          f'io.hass.version="{new_version}"')
    monitor = (directory / "monitor.mjs").read_text()
    monitor = replace_once(monitor, r"^export const UHF_VERSION = '" + re.escape(old_upstream) + "';",
                           f"export const UHF_VERSION = '{tag}';")
    # Preserve the rest of the monitor's surrounding file and comment.
    monitor = replace_once(monitor, r"^export const ADDON_VERSION = '" + re.escape(old_wrapper) + "';",
                           f"export const ADDON_VERSION = '{new_version}';")
    config = replace_once((directory / "config.yaml").read_text(),
                          r'^version: "' + re.escape(old_wrapper) + '"$', f'version: "{new_version}"')
    changelog = (directory / "CHANGELOG.md").read_text()
    if not changelog.startswith("# Changelog\n"):
        raise ValueError("Unexpected changelog")
    changelog = changelog.replace("# Changelog\n", f"# Changelog\n\n## {new_version} — upstream UHF Server {tag}\n- Update the official UHF Server base from {old_upstream} to {tag} (immutable multi-architecture digest).\n- Released only after wrapper tests and both architecture smoke tests. Real DVR playback and conversion still require a local check. Use Home Assistant app-update backups to roll back if necessary.\n", 1)
    readme_path = root / "README.md"
    readme = replace_once(readme_path.read_text(),
                          r"^# UHF Server for Home Assistant — v" + re.escape(old_wrapper) + "$",
                          f"# UHF Server for Home Assistant — v{new_version}")
    readme = replace_once(readme, r"UHF is pinned to \*\*" + re.escape(old_upstream) + r"\*\*",
                          f"UHF is pinned to **{tag}**")
    for filename, content in (("Dockerfile", docker), ("monitor.mjs", monitor), ("config.yaml", config), ("CHANGELOG.md", changelog)):
        (directory / filename).write_text(content)
    readme_path.write_text(readme)
    return new_version

def main():
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="action", required=True)
    subparsers.add_parser("discover")
    stage = subparsers.add_parser("stage")
    stage.add_argument("--tag", required=True)
    stage.add_argument("--digest", required=True)
    args = parser.parse_args()
    if args.action == "discover":
        _, current = read_version()
        candidate = candidate_from_tags(fetch_tags(), current)
        values = {"tag": candidate[0] if candidate else "", "digest": candidate[1] if candidate else ""}
        print(f"Current UHF Server: {current}; candidate: {values['tag'] or 'none'}")
        if os.environ.get("GITHUB_OUTPUT"):
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as f:
                for k, v in values.items():
                    f.write(f"{k}={v}\n")
    else:
        print(f"Staged wrapper {stage_release(args.tag, args.digest)}")

if __name__ == "__main__":
    main()
