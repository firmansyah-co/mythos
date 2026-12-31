#!/usr/bin/env python3
"""Contract tests for release profile composition and installer-facing metadata."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACKAGER = ROOT / "scripts" / "package-release.py"
PROFILES = {
    "controller": {
        "bins": [
            "mythos",
            "mythosctl",
            "mythos-server",
            "mythos-module-modbus",
            "mythos-module-hmi",
            "mythos-module-discovery",
            "mythos-module-runtime-vm",
            "mythos-module-logic",
            "mythos-module-data",
        ],
        "uis": ["org.mythos.hmi", "org.mythos.discovery", "org.mythos.logic", "org.mythos.data"],
        "web": True,
    },
    "logic-runtime": {
        "bins": ["mythos", "mythosctl", "mythos-server", "mythos-module-runtime-vm", "mythos-module-logic", "mythos-module-discovery"],
        "uis": [],
        "web": False,
    },
    "hmi-runtime": {
        "bins": ["mythos", "mythosctl", "mythos-server", "mythos-module-hmi", "mythos-module-discovery", "mythos-module-data"],
        "uis": ["org.mythos.hmi", "org.mythos.discovery", "org.mythos.data"],
        "web": True,
    },
    "connector-modbus": {"bins": ["mythos-module-modbus"], "uis": [], "web": False},
}


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="mythos-profiles-") as temp:
        root = Path(temp)
        bins = root / "bin"
        web = root / "web"
        modules = root / "modules-ui"
        out = root / "dist"
        bins.mkdir()
        (web).mkdir()
        (web / "index.html").write_text("<!doctype html>")
        all_bins = {name for profile in PROFILES.values() for name in profile["bins"]}
        for name in all_bins:
            (bins / name).write_bytes(name.encode())
        for profile in PROFILES.values():
            for module in profile["uis"]:
                entry = modules / module / "entry.js"
                entry.parent.mkdir(parents=True, exist_ok=True)
                entry.write_text("export default {}")

        for profile, expected in PROFILES.items():
            subprocess.run(
                [
                    sys.executable,
                    str(PACKAGER),
                    "--version",
                    "1.2.3",
                    "--target",
                    "x86_64-unknown-linux-gnu",
                    "--profile",
                    profile,
                    "--bin-dir",
                    str(bins),
                    "--web",
                    str(web),
                    "--modules-ui",
                    str(modules),
                    "--out",
                    str(out),
                ],
                check=True,
                stdout=subprocess.PIPE,
                text=True,
            )
            name = "mythos-1.2.3-x86_64-unknown-linux-gnu.zip" if profile == "controller" else f"mythos-{profile}-1.2.3-x86_64-unknown-linux-gnu.zip"
            archive = out / name
            assert archive.is_file(), archive
            with zipfile.ZipFile(archive) as zip_file:
                entries = set(zip_file.namelist())
                metadata = json.loads(zip_file.read("profile.json"))
            assert metadata["profile"] == profile
            assert metadata["components"] == expected["bins"]
            assert ("web/index.html" in entries) == expected["web"]
            for binary in expected["bins"]:
                assert f"bin/{binary}" in entries, (profile, binary)
            for module in expected["uis"]:
                assert f"modules-ui/{module}/entry.js" in entries, (profile, module)

    print("product profile packaging contracts passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
