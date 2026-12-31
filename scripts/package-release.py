#!/usr/bin/env python3
"""Pack one platform's release bundle: mythos-<version>-<target>.zip.

    bin/mythos[.exe]                 the CLI (update, rollback, plugins)
    bin/mythosctl[.exe]              the headless profile deployment CLI
    bin/mythos-server[.exe]          the controller
    bin/mythos-module-modbus[.exe]   modules, found beside the server: the Modbus driver
    bin/mythos-module-hmi[.exe]      the HMI service module (ADR-011)
    bin/mythos-module-discovery[.exe] the discovery service module (ADR-012)
    bin/mythos-module-runtime-vm[.exe] the logic runtime module (ADR-013)
    bin/mythos-module-logic[.exe]    the logic authoring module (ADR-013)
    bin/mythos-module-data[.exe]     and the data module: user types and data blocks (ADR-014)
    web/                             the workbench, served by the server from ../web
    modules-ui/<module id>/          each module's workbench UI, served at /modules/<id>/ui/

The layout is what `mythos update` installs and what mythos-server looks for, so changing it
means changing crates/mythos-cli/src/install.rs and crates/mythos-core/src/bin/mythos-server.rs.

Usage:
    package-release.py --version 1.2.0 --target x86_64-unknown-linux-gnu \\
        --bin-dir target/release --web frontend/packages/ui-shell/dist \\
        --modules-ui modules-ui --out dist

`--modules-ui` holds one directory per module id, each with the module's built `entry.js`.
"""

import argparse
import os
import sys
import json
import zipfile

# A profile is a release composition whose archive checksum is verified by the installer. The controller profile preserves the legacy
# bundle name and contents. Other profiles are deliberately explicit so an installer cannot
# silently pull the whole controller into an IDE or connector installation.
PROFILES = {
    "controller": {
        "description": "Compatibility controller profile with the current server and modules",
        "executables": [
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
        "service": "mythos-server",
    },
    "logic-runtime": {
        "description": "Headless logic runtime host and logic runtime module",
        "executables": ["mythos", "mythosctl", "mythos-server", "mythos-module-runtime-vm", "mythos-module-logic", "mythos-module-discovery"],
        "uis": [],
        "web": False,
        "service": "mythos-server",
    },
    "hmi-runtime": {
        "description": "HMI runtime host and HMI service modules",
        "executables": ["mythos", "mythosctl", "mythos-server", "mythos-module-hmi", "mythos-module-discovery", "mythos-module-data"],
        "uis": ["org.mythos.hmi", "org.mythos.discovery", "org.mythos.data"],
        "web": True,
        "service": "mythos-server",
    },
    "connector-modbus": {
        "description": "Modbus connector capability pack",
        "executables": ["mythos-module-modbus"],
        "uis": [],
        "web": False,
        "service": None,
    },
}

EXECUTABLES = [
    "mythos",
    "mythosctl",
    "mythos-server",
    "mythos-module-modbus",
    "mythos-module-hmi",
    "mythos-module-discovery",
    "mythos-module-runtime-vm",
    "mythos-module-logic",
    "mythos-module-data",
]
# Module UIs a controller bundle must carry: a module shipped without its UI would serve routes nobody can
# use from the workbench. Individual runtime profiles can intentionally omit a UI.
REQUIRED_UIS = PROFILES["controller"]["uis"]


def profile_manifest(version: str, target: str, profile: str) -> dict:
    definition = PROFILES[profile]
    return {
        "schema_version": 1,
        "profile": profile,
        "version": version,
        "target": target,
        "description": definition["description"],
        "components": definition["executables"],
        "module_uis": definition["uis"],
        "service": definition["service"],
        "web": definition["web"],
        "status": "implemented",
        "limitations": ([] if profile == "controller" else [
            "This profile is a packaging composition. Runtime startup policy remains explicit and is not enabled by installation."
        ]),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", required=True, help="the release version, without a leading v")
    parser.add_argument("--target", required=True, help="the Rust target triple built for")
    parser.add_argument("--bin-dir", required=True, help="where cargo put the executables")
    parser.add_argument("--web", required=True, help="the built workbench (holds index.html)")
    parser.add_argument("--modules-ui", required=True, help="one directory per module id, holding its UI")
    parser.add_argument("--out", required=True, help="directory to write the bundle into")
    parser.add_argument("--profile", choices=sorted(PROFILES), default="controller", help="product profile to package (default: controller)")
    args = parser.parse_args()

    version = args.version.lstrip("v")
    profile = args.profile
    definition = PROFILES[profile]
    suffix = ".exe" if "windows" in args.target else ""
    missing = []
    for name in definition["executables"]:
        if not os.path.isfile(os.path.join(args.bin_dir, name + suffix)):
            missing.append(name + suffix)
    if definition["web"] and not os.path.isfile(os.path.join(args.web, "index.html")):
        missing.append(os.path.join(args.web, "index.html"))
    for module in definition["uis"]:
        entry = os.path.join(args.modules_ui, module, "entry.js")
        if not os.path.isfile(entry):
            missing.append(entry)
    if missing:
        print(f"package-release: missing {', '.join(missing)}", file=sys.stderr)
        return 1

    os.makedirs(args.out, exist_ok=True)
    filename = f"mythos-{version}-{args.target}.zip" if profile == "controller" else f"mythos-{profile}-{version}-{args.target}.zip"
    bundle = os.path.join(args.out, filename)
    manifest = json.dumps(profile_manifest(version, args.target, profile), indent=2, sort_keys=True) + "\n"
    with zipfile.ZipFile(bundle, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        manifest_info = zipfile.ZipInfo("profile.json")
        manifest_info.compress_type = zipfile.ZIP_DEFLATED
        manifest_info.external_attr = (0o100644 << 16)
        zf.writestr(manifest_info, manifest.encode("utf-8"))
        for name in definition["executables"]:
            info = zipfile.ZipInfo(f"bin/{name}{suffix}")
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (0o100755 << 16)  # a regular, executable file
            with open(os.path.join(args.bin_dir, name + suffix), "rb") as f:
                zf.writestr(info, f.read())
        sources = []
        if definition["web"]:
            sources.append((args.web, "web"))
        if definition["uis"]:
            sources.append((args.modules_ui, "modules-ui"))
        for source, prefix in sources:
            for root, _dirs, files in os.walk(source):
                for file in sorted(files):
                    path = os.path.join(root, file)
                    relative = os.path.relpath(path, source).replace(os.sep, "/")
                    info = zipfile.ZipInfo(f"{prefix}/{relative}")
                    info.compress_type = zipfile.ZIP_DEFLATED
                    info.external_attr = (0o100644 << 16)
                    with open(path, "rb") as f:
                        zf.writestr(info, f.read())
    print(bundle)
    return 0


if __name__ == "__main__":
    sys.exit(main())
