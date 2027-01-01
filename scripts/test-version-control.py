"""Exercise the installed CLI, pinned HTTPS and real Git. Never contacts GitHub."""
import runpy
import tempfile
from pathlib import Path

controller = runpy.run_path("scripts/test-managed-deployment.py")["controller"]


def main(work):
    with controller(work, "workstation") as (cli, _, _, _, api):
        api("projects", {"id": "line", "name": "Line", "author": "", "description": ""})
        api("projects/line/plant/devices/plc", {"name": "Mixer"}, "PUT")
        original = api("projects/active")
        path = work / "workstation/line--plc/logic/programs/Motor.st"
        path.parent.mkdir(exist_ok=True)
        path.write_text("PROGRAM Motor\nEND_PROGRAM\n")
        assert not cli("vcs", "status", "line")["enabled"]
        assert not api("vcs?project=line")["enabled"]
        status = cli("vcs", "init", "line")
        assert any(v["path"].endswith("/Motor.st") for v in status["changes"])
        first = cli("vcs", "commit", "line", "-m", "Initial", "--revision", status["revision"])
        assert not cli("vcs", "status", "line")["changes"]
        assert cli("vcs", "auth", "status")["state"] == "signed_out"
        cli("vcs", "publish", "line", "org/line", fails="Sign in")
        cli("vcs", "repositories", fails="Sign in")
        cli("vcs", "auth", "logout")
        print("PASS local plant commit with devices, sign-out and offline GitHub refusal")
        path.write_text("PROGRAM Motor\n// reviewed change\nEND_PROGRAM\n")
        cli("vcs", "commit", "line", "-m", "Stale", "--revision", status["revision"], fails="changed")
        relative = "line--plc/logic/programs/Motor.st"
        info = cli("vcs", "blame", "line", relative)
        assert api("vcs?project=line&path=" + relative) == info
        assert info["lines"] == [first["commit"], None, first["commit"]]
        diff = cli("vcs", "diff", "line", "--path", relative)
        assert "+// reviewed change" in diff["diff"]
        status = cli("vcs", "status", "line")
        last = cli("vcs", "commit", "line", "-m", "Comment", "--revision", status["revision"])
        assert cli("vcs", "diff", "line", "--reference", last["commit"],
                   "--base", first["commit"])["diff"] == diff["diff"]
        assert [v["id"] for v in cli("vcs", "log", "line", "--path", relative)["commits"]] == [
            last["commit"], first["commit"]
        ]
        assert cli("vcs", "blame", "line", relative, "--reference", last["commit"])["lines"][1] == last["commit"]
        print("PASS per-file log, diff, committed and uncommitted line blame")
        print("PASS revision-bound commit, history and diff against saved files and commits")
        restore = ["vcs", "restore", "line", "--reference", first["commit"], "--as", "copy"]
        review = cli(*restore)
        assert not review["restored"] and "copy" not in api("projects")
        cli(*restore, "--confirm", "wrong", fails="Review")
        assert cli(*restore, "--confirm", review["revision"])["restored"]
        restored = work / "workstation/copy--plc/logic/programs/Motor.st"
        assert "reviewed change" not in restored.read_text()
        assert not cli("vcs", "status", "copy")["enabled"]
        assert api("projects/active") == original
        print("PASS reviewed inactive restore, original active selection and no inherited GitHub binding")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        main(Path(directory))
