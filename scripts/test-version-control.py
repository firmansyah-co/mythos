"""Exercise the installed CLI, pinned HTTPS and real Git. Never contacts GitHub."""
import runpy
import secrets
import urllib.error
import urllib.parse
import urllib.request
import tempfile
from pathlib import Path

controller = runpy.run_path("scripts/test-managed-deployment.py")["controller"]


def browser_login(work):
    secret = work / "browser-secret"
    secret.write_text(secrets.token_hex(20))
    secret.chmod(0o600)
    callback = "http://127.0.0.1:9090/api/v1/vcs/github/callback"
    config = {
        "MYTHOS_GITHUB_CLIENT_ID": "Iv1.test-registration",
        "MYTHOS_GITHUB_CLIENT_SECRET_FILE": str(secret),
        "MYTHOS_GITHUB_CALLBACK_URL": callback,
    }
    with controller(work, "workstation", server_env=config) as (cli, _, _, _, api):
        assert api("vcs", {"action": "auth", "command": "status"})["browser"]
        pending = cli("vcs", "auth", "login", "--browser", "--no-browser")
        assert pending["flow"] == "browser" and pending["state"] == "pending"
        assert secret.read_text() not in str(pending) and "code_verifier" not in str(pending)
        url = urllib.parse.urlsplit(pending["authorization_uri"])
        query = urllib.parse.parse_qs(url.query)
        assert url.netloc == "github.com" and query["code_challenge_method"] == ["S256"]
        assert query["client_id"] == [config["MYTHOS_GITHUB_CLIENT_ID"]]
        assert query["redirect_uri"] == [callback] and len(query["code_challenge"][0]) == 43
        assert api("vcs", {"action": "auth", "command": "poll"})["state"] == "signed_out"
        assert cli("vcs", "auth", "poll")["state"] == "pending"
        # Use a cookie-free browser. No live GitHub call or bearer credentials.
        host = api("node")
        def respond(state, status):
            address = "http://127.0.0.1:" + str(host["listening"]).rsplit(":", 1)[1]
            endpoint = address + "/api/v1/vcs/github/callback?error=access_denied&state=" + state
            try:
                with urllib.request.urlopen(endpoint, timeout=8) as reply:
                    assert reply.status == status and reply.headers["Cache-Control"] == "no-store"
                    assert state not in reply.read().decode()
            except urllib.error.HTTPError as exc:
                assert exc.code == status
        state = query["state"][0]
        respond("0" * 43, 400)
        respond(state, 200)
        respond(state, 400)
        cli("vcs", "auth", "poll", fails="declined")
        assert cli("vcs", "auth", "status")["state"] == "signed_out"
        print("PASS GitHub browser login, PKCE, isolated sessions, callback refusal and replay protection")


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
    with tempfile.TemporaryDirectory() as directory:
        browser_login(Path(directory))
