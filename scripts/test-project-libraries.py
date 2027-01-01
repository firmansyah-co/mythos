"""Linux CLI smoke for mixed folders and packages across two temporary projects.

Run from the root after building mythos-server, mythosctl, mythos-module-logic,
mythos-module-data and mythos-module-runtime-vm. Uses the managed-deployment test's pinned HTTPS fixture.
"""

import runpy
import subprocess
import tempfile
from pathlib import Path
from urllib.error import HTTPError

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

    folders("create", "Contracts")
    add("INTERFACE IValve VAR_INPUT Enable : BOOL; END_VAR VAR_OUTPUT Opened : BOOL; END_VAR END_INTERFACE", folder="Contracts")
    add("FUNCTION_BLOCK Valve IMPLEMENTS IValve VAR_INPUT Enable : BOOL; END_VAR VAR_OUTPUT Opened : BOOL; END_VAR VAR internalState : BOOL; END_VAR internalState := Enable; Opened := internalState; END_FUNCTION_BLOCK", folder="Contracts")
    add("VAR_GLOBAL ProcessData Count : INT := 1; END_VAR", folder="Contracts")
    add("FUNCTION Scale : INT VAR_INPUT x : INT; END_VAR Scale := x + 2; END_FUNCTION", folder="Contracts")
    assert folders("list", "--kind", "interface")["objects"][0]["name"] == "IValve"
    assert cli("library", "author", "validate")["ok"]
    assert cli("library", "author", "source", "ProcessData")["source"].startswith("VAR_GLOBAL")
    path = work / "globals.st"
    path.write_text("VAR_GLOBAL ProcessData RETAIN Count : INT := 3; END_VAR", encoding="utf-8")
    cli("library", "author", "update", "ProcessData", str(path))
    for old, new in (("IValve", "IActuator"), ("ProcessData", "ProcessMemory")):
        preview = cli("rename-pou", "author", old, new, "--preview")
        cli("rename-pou", "author", old, new, "--revision", preview["revision"])
    assert "IMPLEMENTS IActuator" in cli("library", "author", "source", "Valve")["source"]
    assert cli("find-references", "author", "IActuator")["files"][0]["name"] == "Valve"
    package = str(work / "contract.zip")
    cli("library", "author", "export", "Contracts", "--id", "org.example.contracts",
        "--name", "Device contracts", "--version", "1.0.0", "--license", "MIT",
        "--namespace", "Cell.Drives", "--out", package)
    assert library("check", package)["ok"]
    library("install", package)
    add("""PROGRAM Inspect
VAR v : Cell.Drives.Valve; bank : ARRAY [1..2] OF Cell.Drives.Valve; n : INT; history : ARRAY [1..3] OF INT; END_VAR
v(Enable := TRUE);
bank[2](Enable := TRUE);
Cell.Drives.ProcessMemory.Count := 4;
n := Cell.Drives.Scale(Cell.Drives.ProcessMemory.Count);
history[2] := n;
END_PROGRAM""", "consumer")
    root = "projects/consumer"
    api(f"{root}/activate", method="POST")
    check = api(f"{root}/logic/programs/Inspect/check", {})
    assert check["ok"], check
    instance = api(f"{root}/logic/programs/Inspect/build", method="POST")["instance"]
    assert instance["data"][0]["retain"]
    instance["run"] = True
    applied = api(f"{root}/runtimes", {"instances": [instance]}, "PUT")
    assert applied["applied"], applied
    runtime = instance["id"]
    fixture["wait_for"](lambda: any(r["id"] == runtime and r["scans"] for r in cli("runtimes")["runtimes"]))
    page = cli("runtime", "consumer", runtime, "monitor")
    values = {row["variable"]: row["value"] for row in page["values"]}
    bad_member = cli("runtime", "consumer", runtime, "watch", "bank[3].Opened")["values"][0]
    assert bad_member["value"] is None and "outside" in bad_member["error"]
    assert values["bank[2].Opened"] is True and values["bank[1].internalState"] is False, page
    assert values["n"] == 6 and values["history[2]"] == 6, page
    assert values["v.internalState"] is True and values["__FC.Cell_Drives_Scale.x"] == 4, page
    assert values["Cell_Drives_ProcessMemory.Count"] == 4 and page["system"]["scans"], page
    filtered = cli("runtime", "consumer", runtime, "monitor", "--filter", "history", "--offset", "1", "--limit", "1")
    assert filtered["total"] == 3 and filtered["values"][0]["value"] == 6, filtered
    cli("runtime", "author", runtime, "monitor", fails="runs project")
    print("PASS dotted package, GVL, INTERFACE, runtime/POU/FC observability and project guard")

    # A second program reads the same list in task order. Its only dependency
    # on the library is the GVL, so the package must still be in its build lock.
    add("""PROGRAM Reader VAR resultValue : INT; END_VAR
resultValue := Cell.Drives.ProcessMemory.Count * 2;
END_PROGRAM""", "consumer")
    reader = api(f"{root}/logic/programs/Reader/build", method="POST")
    assert [p["id"] for p in reader["built_with"]["packages"]] == ["org.example.contracts"]
    line = f"{root}/logic/runtimes/Line"
    task = {"name": "control", "kind": {"type": "cyclic", "interval_ms": 40},
            "priority": 3, "programs": ["Inspect", "Reader"]}
    api(line, {"module": "vm", "target": "pc", "run": True, "tasks": [task]}, "PUT")
    instance = api(f"{line}/build", method="POST")["instance"]
    assert len(instance["data"]) == 1
    assert api(f"{root}/runtimes", {"instances": [instance]}, "PUT")["applied"]
    fixture["wait_for"](lambda: any(r["id"] == "Line" and r["scans"] for r in cli("runtimes")["runtimes"]))
    monitor = cli("runtime", "consumer", "Line", "monitor", "--filter", "Reader")
    observed = {row["variable"]: row["value"] for row in monitor["values"]}
    assert observed["Reader.resultValue"] == 8 and observed["Reader.Cell_Drives_ProcessMemory.Count"] == 4
    api(f"{root}/logic/programs/Reader/source",
        {"source": "PROGRAM Reader Cell.Drives.ProcessMemory.Count := 11; END_PROGRAM"}, "PUT")
    try:
        api(f"{line}/build", method="POST")
    except HTTPError as exc:
        message = exc.read().decode()
        assert all(term in message for term in ("Inspect", "Reader", "Count", "one writer")), message
    else:
        raise AssertionError("The compiler accepted two writers for the same GVL member")
    print("PASS GVL-only dependency, multi-program handover and duplicate writer refusal")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "bin").mkdir()
        for module in ("mythos-module-logic", "mythos-module-data", "mythos-module-runtime-vm"):
            subprocess.run(["strip", "-o", root / "bin" / module, fixture["BIN"] / module], check=True)
        with fixture["controller"](root, "edge") as (client, _, _, _, local_api):
            exercise(client, local_api, root)
    print("PASS pinned HTTPS CLI folders, package lifecycle, dependencies and cross-project compile")
