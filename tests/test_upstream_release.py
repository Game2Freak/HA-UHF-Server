import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("upstream_release", ROOT / "scripts/upstream_release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

def digest(c):
    return "sha256:" + c * 64

def tag(name, c="a", arches=("amd64", "arm64")):
    return {"name": name, "digest": digest(c), "images": [
        {"os": "linux", "architecture": arch, "digest": digest("b"), "status": "active"} for arch in arches
    ]}

class TestUpstreamRelease(unittest.TestCase):
    def test_stable_semver_and_both_architectures(self):
        rows = [tag("latest"), tag("3.0.0-beta.1"), tag("2.3.0"), tag("2.9.0", arches=("amd64",)), tag("2.4.0"), tag("2.10.0", "c")]
        self.assertEqual(release.candidate_from_tags(rows, "2.3.0"), ("2.10.0", digest("c")))
        self.assertIsNone(release.candidate_from_tags(rows, "2.10.0"))
        self.assertIsNone(release.candidate_from_tags([tag("2.4.0"), tag("2.4.0", "c")], "2.3.0"))
        self.assertIsNone(release.candidate_from_tags([{"name":"2.9.0","digest":"sha256:invalid","images":[]}], "2.3.0"))

    def test_stage_changes_only_versions_and_changelog_and_refuses_downgrade(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            directory = root / "uhf_server"
            directory.mkdir()
            files = {
                "Dockerfile": 'FROM swapplications/uhf-server:2.3.0\nLABEL io.hass.version="0.1.26"\n',
                "config.yaml": 'name: UHF Server\nversion: "0.1.26"\n',
                "monitor.mjs": "export const ADDON_VERSION = '0.1.26';\nexport const UHF_VERSION = '2.3.0'; // pinned\n",
                "CHANGELOG.md": "# Changelog\n\n## 0.1.26\n",
            }
            (root / "README.md").write_text("# UHF Server for Home Assistant — v0.1.26\nUHF is pinned to **2.3.0**.\n")
            for name, data in files.items():
                (directory / name).write_text(data)
            self.assertEqual(release.stage_release("2.4.0", digest("a"), root), "0.1.27")
            self.assertEqual(release.read_version(root), ("0.1.27", "2.4.0"))
            self.assertIn("v0.1.27", (root / "README.md").read_text())
            self.assertIn("**2.4.0**", (root / "README.md").read_text())
            self.assertIn("2.4.0@" + digest("a"), (directory / "Dockerfile").read_text())
            self.assertIn("// pinned", (directory / "monitor.mjs").read_text())
            self.assertEqual(release.stage_release("2.5.0", digest("b"), root), "0.1.28")
            with self.assertRaises(ValueError):
                release.stage_release("2.4.0", digest("a"), root)
            with self.assertRaises(ValueError):
                release.stage_release("2.6.0", "bad digest", root)

if __name__ == "__main__":
    unittest.main()
