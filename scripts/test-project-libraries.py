"""Linux CLI smoke for mixed folders and packages across two temporary projects.

Run from the root after building mythos-server, mythosctl, mythos-module-logic
and mythos-module-data. Uses the managed-deployment test's pinned HTTPS fixture.
"""

import runpy
import subprocess
import tempfile
from pathlib import Path

fixture = runpy.run_path("scripts/test-managed-deployment.py")


def exercise(cli, api, work):
    for project in ("author", "consumer"):
        api("projects", {"id": project, "name": project, "description": "", "author": "fixture"})

    def add(source, project="author", folder=None):
        path = work / "fixture.st"
        path.write_text(source, encoding="utf-8")
        return cli("import-pou", project, str(path), *(["--folder", folder] if folder else []))

    def folders(*args, **options):
        return cli("folders", "author", *args, **options)

    def library(*args, **options):
        return cli("library", "consumer", *args, **options)

    add("FUNCTION DoubleIt : INT VAR_INPUT n : INT; END_VAR DoubleIt := n * 2; END_FUNCTION")
    add("FUNCTION_BLOCK Pump VAR_OUTPUT speed : INT; END_VAR speed := DoubleIt(3); END_FUNCTION_BLOCK")
    add("PROGRAM Writer VAR motor : Pump; END_VAR motor(); END_PROGRAM")
    api("projects/author/data/types/LineT", {"source": "TYPE LineT : STRUCT\n n : DINT;\nEND_STRUCT;\nEND_TYPE\n"}, "PUT")
    api("projects/author/data/blocks/Line", {"type": "LineT", "retain": False}, "PUT")
    info = folders("list")
    assert {o["kind"] for o in info["objects"]} == {"program", "function", "function-block", "type", "block"}
    folders("--revision", info["revision"], "create", "Line")
    folders("--revision", info["revision"], "create", "Gone", fails="Refresh")
    folders("create", "Line/Drives")
    for obj in info["objects"]:
        folders("place", obj["key"], "Line/Drives")
    assert len(folders("list", "--kind", "function")["objects"]) == 1
    assert list(folders("move", "Line", "Cell")["placements"].values()) == ["Cell/Drives"] * 5
    folders("remove", "Cell/Drives", fails="empty folders")

    name = "org.example.cell"
    archive = str(work / "cell.zip")
    export = [
        "library", "author", "export", "Cell", "--id", name, "--version", "1.0.0",
        "--name", "Cell equipment", "--license", "MIT", "--namespace", "Motion",
    ]
    preview = cli(*export)
    assert set(preview["excluded"]) == {"program:Writer", "block:Line", "type:LineT"}
    cli(*export, "--out", archive, fails="--allow-excluded")
    assert not Path(archive).exists()
    saved = cli(*export, "--out", archive, "--allow-excluded")
    assert preview["sha256"] == saved["sha256"]
    assert library("check", archive)["ok"]
    assert library("install", archive)["added"]["id"] == name
    assert len(library("show", name)["blocks"]) == 2
    assert library("list")["packages"][0]["sha256"] == saved["sha256"]
    assert not library("check", archive)["ok"]
    library("remove", name, fails="--yes")
    library("remove", name, "--yes")
    assert not library("list")["packages"]
    library("install", archive)

    # A second export needs the first package. Pin precisely the installed version.
    cli("library", "author", "install", archive)
    folders("create", "Tools")
    add("FUNCTION Boost : INT VAR_INPUT n : INT; END_VAR Boost := Motion_DoubleIt(n); END_FUNCTION", folder="Tools")
    assert folders("list")["placements"]["library:Boost"] == "Tools"
    dependent = str(work / "tools.zip")
    tools = [
        "library", "author", "export", "Tools", "--id", "org.example.tools",
        "--name", "Tools", "--version", "2.0.0", "--license", "MIT",
    ]
    cli(*tools, fails="does not compile")
    report = cli(*tools, "--depend", name, "--out", dependent)
    assert report["package"]["depends"] == [{"id": name, "version": "1.0.0"}]
    library("remove", name, "--yes")
    assert not library("check", dependent)["ok"]
    newer = str(work / "cell-new.zip")
    export[export.index("1.0.0")] = "1.0.1"
    cli(*export, "--out", newer, "--allow-excluded")
    library("install", newer)
    mismatch = library("check", dependent)
    assert not mismatch["ok"] and "1.0.0" in str(mismatch["diagnostics"]), mismatch
    library("remove", name, "--yes")
    library("install", archive)
    library("install", dependent)
    library("remove", name, "--yes", fails="dependency")
    add("PROGRAM Main VAR m : Motion_Pump; n : INT; END_VAR m(); n := Boost(m.speed); END_PROGRAM", "consumer")
    check = api("projects/consumer/logic/programs/Main/check", {})
    assert check["ok"], check
    for obj in info["objects"]:
        folders("place", obj["key"], "")
    folders("remove", "Cell/Drives")
    folders("remove", "Cell")
    assert folders("list")["folders"] == ["Tools"]


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "bin").mkdir()
        for module in ("mythos-module-logic", "mythos-module-data"):
            subprocess.run(["strip", "-o", root / "bin" / module, fixture["BIN"] / module], check=True)
        with fixture["controller"](root, "edge") as (client, _, _, _, local_api):
            exercise(client, local_api, root)
    print("PASS pinned HTTPS CLI folders, package lifecycle, dependencies and cross-project compile")
