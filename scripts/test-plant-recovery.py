"""Three disposable servers. A fresh engineering host recovers from a surviving peer."""
import json
import os
import runpy
import tempfile
import urllib.error
from pathlib import Path

controller = runpy.run_path("scripts/test-managed-deployment.py")["controller"]


def pair(client, peer, address, pin, role="engineer"):
    code = peer("pair-code", "--role", role)["code"]
    client("pair", "--address", address, "--peer-fingerprint", pin, code=code)


def main(work):
    kit, offline = work / "kit.json", work / "offline.json"
    with controller(work, "edge") as (peer, address, pin, node, _):
        with controller(work, "workstation") as (source, _, _, _, api):
            api("projects", {"id": "line", "name": "Line", "author": "", "description": ""})
            source("recovery", "key", "--out", kit)
            if os.name == "posix":
                assert kit.stat().st_mode & 0o077 == 0
            assert "identity" in json.loads(kit.read_text())
            source("recovery", "configure", "line", "--key", kit, "--before-deploy")
            assert source("recovery", "policy", "line")["before_deploy"]
            try:
                api("projects/line/plant/download", {"confirm": True})
                raise AssertionError("Deployment proceeded without its required replica")
            except urllib.error.HTTPError as error:
                assert error.code == 412, error.read()
            pair(source, peer, address, pin)
            api("projects/line/plant/devices/plc", {"name": "Mixer", "node": node}, "PUT")
            asset = Path("logic/draft/Mixer.st")
            program = "FUNCTION_BLOCK Mixer\nEND_FUNCTION_BLOCK"
            (work / "workstation/line--plc" / asset).write_text(program)
            result = source("recovery", "backup", "line")
            assert result["complete"] and result["copies"] == [{"node": node, "stored": True}]
            archive = result["archive"]["id"]
            assert source("recovery", "list", "--from", node)["archives"][0]["id"] == archive
            source("recovery", "export", archive, "--out", offline)
            assert "Mixer" not in offline.read_text()
            source("recovery", "disable", "line", "--yes")
            assert source("recovery", "policy", "line") is None
            source("recovery", "remove", archive, "--yes")
            print("PASS required replication, signed archive, paired storage, export, removal")
        # The original workstation is stopped. No source directory is shared.
        fresh = work / "replacement"
        fresh.mkdir()
        with controller(fresh, "workstation") as (new, _, _, _, api):
            pair(new, peer, address, pin)
            assert new("recovery", "list", "--from", node)["archives"][0]["id"] == archive
            active = api("projects/active")
            base = ["recovery", "restore", "--id", archive, "--from", node, "--key", kit]
            preview = new(*base, "--as", "copy")
            assert not preview["restored"] and "copy" not in api("projects")
            new(*base, "--as", "other", "--confirm", preview["revision"], fails="Preview")
            restored = new(*base, "--as", "copy", "--confirm", preview["revision"])
            assert restored["restored"] and not restored["activated"]
            new(*base, "--as", "COPY", fails="already exists")
            root = fresh / "workstation"
            assert (root / "copy--plc" / asset).read_text() == program
            assert all(d["node"] is None for d in api("projects/copy/plant")["devices"])
            one = ["recovery", "restore", "--file", offline, "--device", "plc", "--as", "spare"]
            wrong = work / "other.json"
            new("recovery", "key", "--out", wrong)
            new(*one, "--key", wrong, fails="signer")
            checked = new(*one, "--key", kit)
            new(*one, "--key", kit, "--confirm", checked["revision"])
            assert (root / "spare" / asset).read_text() == program
            assert api("projects/active") == active
            data = json.loads(offline.read_text())
            data["payload"] = "corrupt"
            offline.write_text(json.dumps(data))
            new(*one, "--key", kit, fails="checksum")
            print("PASS source offline, peer and file restore, preview binding, no activation, tamper rejection")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        main(Path(directory))
