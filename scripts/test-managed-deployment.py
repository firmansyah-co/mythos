"""Linux integration smoke for real controller, discovery, pairing and runtime packages.

Run from the root after cargo build --workspace --bins and the frontend build. No existing service, project or
account is used. Only the two fixture nodes are paired. Requires multicast for discovery.
"""

import base64
import contextlib
import functools
import hashlib
import http.cookiejar
import http.server
import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

BIN = Path("target/debug").resolve()
PROFILE = "logic-runtime"


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return str(sock.getsockname()[1])


def package(work, version, profile=PROFILE):
    subprocess.run(
        [
            "python3",
            "scripts/package-release.py",
            "--profile",
            profile,
            "--target",
            subprocess.check_output(["rustc", "-vV"], text=True)
            .split("host: ")[1]
            .splitlines()[0],
            "--version",
            version,
            "--bin-dir",
            work / "bin",
            "--out",
            work / "feed",
            "--modules-ui",
            work / "ui",
            "--web",
            "frontend/packages/ui-shell/dist",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    path = next((work / "feed").glob(f"mythos-{profile}-{version}-*.zip"))
    return path.name, hashlib.sha256(path.read_bytes()).hexdigest()


def wait_for(check):
    end = time.monotonic() + 25
    while time.monotonic() < end:
        try:
            result = check()
            if result:
                return result
        except OSError:
            pass
        time.sleep(0.25)
    raise TimeoutError("fixture did not become ready")


def local_api(http_port):
    client = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
    )

    def api(path, body=None, method=None):
        req = urllib.request.Request(
            f"http://127.0.0.1:{http_port}/api/v1/{path}",
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json"},
        )
        with client.open(req, timeout=10) as response:
            return None if response.status == 204 else json.load(response)

    return api


@contextlib.contextmanager
def controller(work, role, *, server_env=None):
    storage = work / role
    http_port, https_port = port(), port()
    setup = secrets.token_hex(12)
    shm = "mythos_test_" + secrets.token_hex(5)
    env = {k: v for k, v in os.environ.items() if not k.startswith("MYTHOS_")}
    env.update(
        HOME=str(work),
        MYTHOS_STORAGE_ROOT=str(storage),
        MYTHOS_ROLE=role,
        MYTHOS_SETUP_CODE=setup,
        MYTHOS_SHM_NAME=shm,
        MYTHOS_HTTP_PORT=http_port,
        MYTHOS_HTTPS_PORT=https_port,
        MYTHOS_BIND="127.0.0.1",
        MYTHOS_MODULE_PATH=str(work / "bin"),
    )
    proc = subprocess.Popen(
        [BIN / "mythos-server"],
        cwd=work,
        env={**env, **(server_env or {})},
        start_new_session=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    api = local_api(http_port)
    try:
        wait_for(lambda: api("health"))
        api(
            "auth/setup",
            {
                "username": "fixture",
                "password": secrets.token_hex(16) + "Aa1!",
                "setup_code": setup,
            },
        )
        node = api("node")
        pin = node["https"]["fingerprint"]
        token = api("auth/me/tokens", {"name": "fixture"})["secret"]
        address = "127.0.0.1:" + https_port

        def cli(*args, code="", fails=None):
            output = subprocess.run(
                [BIN / "mythosctl", "--controller", address, "--json", *args],
                env=dict(env, MYTHOS_TOKEN=token, MYTHOS_FINGERPRINT=pin),
                capture_output=True,
                check=False,
                input=code,
                text=True,
                timeout=40,
            )
            if not output.stdout:
                raise RuntimeError(output.stderr[:300])
            data = json.loads(output.stdout)
            if fails:
                assert output.returncode and fails in data["error"], data.get("error")
            elif output.returncode:
                raise RuntimeError(data.get("error", "unexpected failure"))
            return data

        yield cli, address, pin, node["id"], api
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        Path("/dev/shm", shm).unlink(missing_ok=True)


def prepare(work):
    (work / "bin").mkdir()
    (work / "feed").mkdir()
    for name in (
        "mythos",
        "mythosctl",
        "mythos-server",
        "mythos-module-logic",
        "mythos-module-discovery",
        "mythos-module-runtime-vm",
        "mythos-module-hmi",
        "mythos-module-data",
    ):
        subprocess.run(["strip", "-o", work / "bin" / name, BIN / name], check=True)
    for module in ("discovery", "hmi", "data"):
        source = (
            Path("plugins/discovery/ui")
            if module == "discovery"
            else Path(f"frontend/packages/{module}-ui/dist")
        )
        dest = work / "ui" / f"org.mythos.{module}"
        dest.mkdir(parents=True)
        for asset in [source / "entry.js", *source.glob("*.css")]:
            shutil.copyfile(asset, dest / asset.name)


def logic_lifecycle(cli, api):
    """Run a PLC with no field bindings. Check the deployed VM through the pinned CLI."""
    project = "scheduler_test"
    api("projects", {"id": project, "name": "Lifecycle", "description": "", "author": "fixture"})
    root = f"projects/{project}"
    api(f"{root}/activate", method="POST")
    programs = f"{root}/logic/programs"
    api(programs, {"name": "Counter", "language": "st"})
    source = """PROGRAM Counter
VAR RETAIN saved : DINT := 42; END_VAR
VAR count : DINT; END_VAR
count := count + 1;
END_PROGRAM"""
    api(f"{programs}/Counter/source", {"source": source}, "PUT")
    instance = api(f"{programs}/Counter/build", method="POST")["instance"]
    instance["run"] = False
    applied = api(f"{root}/runtimes", {"instances": [instance]}, "PUT")
    assert applied["applied"], applied
    runtime_id = instance["id"]
    command = functools.partial(cli, "runtime", project, runtime_id)

    def reported(mode):
        return any(
            r["project"] == project and r["id"] == runtime_id and r["mode"] == mode
            for r in cli("runtimes")["runtimes"]
        )

    def observed(value, forced):
        watch = command("watch", "saved", "count")
        assert watch["age_ms"] <= watch["fresh_ms"]
        values = {v["variable"]: v for v in watch["values"]}
        return (
            watch["state"]["mode"] == "run"
            and values["count"]["value"] > 0
            and values["saved"]["value"] == value
            and values["saved"]["forced"] is forced
        )

    wait_for(lambda: reported("stop"))
    cli("runtime", "another_project", runtime_id, "run", fails="HTTP 409")
    assert command("run")["asked"] == "run"
    wait_for(lambda: reported("run"))
    wait_for(lambda: observed(42, False))
    command("force", "saved", "9", "--yes")
    wait_for(lambda: observed(9, True))
    command("release", "saved", "--yes")
    wait_for(lambda: observed(9, False))
    command("stop")
    wait_for(lambda: reported("stop"))
    command("run")
    wait_for(lambda: reported("run"))
    wait_for(lambda: observed(9, False))
    command("cold-start", fails="--yes")
    assert command("cold-start", "--yes")["asked"] == "cold start"
    wait_for(lambda: observed(42, False))
    command("stop")
    wait_for(lambda: reported("stop"))
    print("PASS PLC project guard, run, watch, force, release, stop, warm and cold restart")


def embedded_lifecycle(cli, work):
    """The Counter created in logic_lifecycle stays stopped throughout the isolated trials."""
    project = "scheduler_test"
    generated = cli("artifact-key-generate", "bench")
    private = work / "producer.key"
    with private.open("x") as f:
        private.chmod(0o600)
        f.write(generated["private_key_pkcs8_b64"])
    for profile in ("rp2040", "esp32"):
        bench = functools.partial(cli, "embedded", project, profile)
        assert bench("status")["highest_revision"] == 0
        for revision, budget in [(1, 100000), (2, 1), (3, 100000)]:
            package = work / f"{profile}-{revision}.json"
            bench(
                "build", "Counter", "--revision", str(revision), "--budget", str(budget),
                "--key-id", "bench", "--private-key", private, "--out", package,
            )
            assert generated["private_key_pkcs8_b64"] not in package.read_text()
            bench("stage", package, fails="--yes")
            assert bench("stage", package, "--yes")["other"]["verified"]
            if budget == 1:
                bench("activate", str(revision), fails="BudgetExceeded")
                assert bench("status")["active"]["revision"] == 1
            else:
                result = bench("activate", str(revision))
                assert result["result"]["instructions"] > 0
                assert result["active"]["revision"] == revision
        assert bench("rollback", "1")["active"]["revision"] == 1
        assert bench("boot", "3")["result"]["outcome"] == "booted"
        bench("stage", package, "--yes", fails="HTTP 409")
    private.unlink()
    assert cli("runtimes")["runtimes"][0]["mode"] == "stop"
    print("PASS local signing, two target profiles, rejected scan, rollback and replay refusal")


def hmi_compile(cli, api, work):
    """Check both compiler sources and actual files over the pinned client."""
    project = "hmi_test"
    api("projects", {"id": project, "name": "HMI compiler", "description": "", "author": "fixture"})
    root = f"projects/{project}/hmi"
    screen = api(f"{root}/screens", {"name": "Boiler", "is_root": True})["id"]
    path = f"{root}/screens/{screen}"
    hmi = functools.partial(cli, "hmi", project)
    assert hmi("list")["screens"][0]["id"] == screen
    assert not hmi("list", "--view", "active")["screens"]
    hmi("compile", screen, "--view", "active", fails="HTTP 404")
    hmi("compile", "../other", "--view", "draft", fails="invalid HMI screen id")
    field = {
        "type": "io_field", "id": "temp", "x": 8, "y": 8, "width": 200, "height": 56,
        "tag": "remote:Boiler.Steam", "label": "Steam", "unit": "°C",
    }
    api(f"{path}/draft", {"components": [field]}, "PUT")
    api(f"{root}/commit", method="POST")
    active = api(f"{root}/screens?view=active")
    api(f"{path}/draft", {"components": [dict(field, tag="")]}, "PUT")
    for view in ("active", "draft"):
        file = work / f"boiler-{view}.mhmi"
        args = ("compile", screen, "--view", view, "--out", file)
        result = hmi(*args)
        assert result["view"] == view and result["fields"] == 1
        assert result["unresolved"] == ([field["tag"]] if view == "active" else [])
        assert result["unbound"] == int(view == "draft")
        reference = api(f"{path}/compile", {"view": view})
        expected = base64.b64decode(reference["artifact_b64"], validate=True)
        assert result["bytes"] == len(expected)
        hmi(*args, fails="cannot create")
        assert file.read_bytes() == expected
    api(f"{path}/draft", {"components": [dict(field, type="unknown")]}, "PUT")
    hmi("compile", screen, "--view", "draft", fails="HTTP 422")
    assert api(f"{root}/screens?view=active") == active
    print("PASS HMI screen list, draft and release files, catalog diagnostics and refusal paths")


def smoke(work):
    prepare(work)
    hmi, hmi_sha = package(work, "1.0.0", "hmi-runtime")
    packages = [package(work, v) for v in ("1.0.0", "1.1.0")]
    handler = functools.partial(
        http.server.SimpleHTTPRequestHandler, directory=str(work / "feed")
    )
    with (
        http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as feed,
        controller(work, "workstation") as (a, _, _, _, _),
        controller(work, "edge") as (b, address, pin, node, edge_api),
    ):
        threading.Thread(target=feed.serve_forever, daemon=True).start()
        inventory = a("discover")
        assert inventory["discovery"]["network"] == "listening", inventory["discovery"][
            "reason"
        ]
        candidate = wait_for(
            lambda: next(
                (n for n in a("discover")["discovery"]["nodes"] if n["id"] == node),
                None,
            )
        )
        assert candidate["candidate"] and candidate["fingerprint"] == pin
        print("PASS mDNS candidate and fingerprint")
        logic_lifecycle(b, edge_api)
        embedded_lifecycle(b, work)
        hmi_compile(b, edge_api, work)
        remote = functools.partial(a, "--node", node)
        remote("status", fails="not paired")
        for role in ["viewer", "admin"]:
            code = b("pair-code", "--role", role)["code"]
            a(
                "pair",
                "--address",
                address,
                "--peer-fingerprint",
                "0" * 64,
                code=code,
                fails="HTTP",
            )
            result = a(
                "pair", "--address", address, "--peer-fingerprint", pin, code=code
            )
            assert result["peer"]["id"] == node
            assert remote("status")["target"]["id"] == node
            if role == "viewer":
                remote("start", PROFILE, fails="403")
                a("unpair", node)
        print("PASS unpaired, wrong fingerprint, viewer denied, admin paired")
        login = {
            "username": "operator_admin",
            "password": secrets.token_hex(14) + "Aa1!",
        }
        for index, (name, digest) in enumerate(packages):
            url = f"http://127.0.0.1:{feed.server_port}/{name}"
            args = ("--profile", PROFILE, "--source", url, "--sha256", digest)
            if index:
                remote("update", *args, fails="busy")
                remote("stop", PROFILE)
            result = remote("update" if index else "install", *args)
            assert result["module_activation"]["status"] == "on_start"
            assert remote("status")["managed"][0]["state"] == "stopped"
            started = remote("start", PROFILE)
            first = started["runtime"]
            assert first["state"] == "running"
            child = local_api(first["endpoint"]["http_port"])
            if index:
                assert not started["setup_code"]
                child("auth/login", login)
                assert "retain_me" in child("projects")
            else:
                child("auth/setup", {**login, "setup_code": started["setup_code"]})
                child(
                    "projects",
                    {
                        "id": "retain_me",
                        "name": "Retention",
                        "description": "",
                        "author": "fixture",
                    },
                )
                assert not child("modules")["problems"]
                assert "setup_code" not in remote("status")["managed"][0]
                remote("uninstall", PROFILE, "--yes", fails="busy")
                second = remote("restart", PROFILE)["runtime"]
                assert (
                    first["pid"] != second["pid"]
                    and first["endpoint"] == second["endpoint"]
                )
                print("PASS install, start, health, restart and live removal guard")
                b(
                    "install",
                    "--profile",
                    "hmi-runtime",
                    "--source",
                    str(work / "feed" / hmi),
                    "--sha256",
                    hmi_sha,
                )
                operator = b("start", "hmi-runtime")["runtime"]
                assert operator["endpoint"]["id"] != second["endpoint"]["id"]
                assert (
                    len(
                        [
                            r
                            for r in remote("status")["managed"]
                            if r["state"] == "running"
                        ]
                    )
                    == 2
                )
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{operator['endpoint']['http_port']}/", timeout=5
                ) as page:
                    assert b"MythOS Workbench" in page.read()
                b("stop", "hmi-runtime")
                b("uninstall", "hmi-runtime", "--yes")
                print(
                    "PASS concurrent HMI and Logic with isolated identities, HTTP ports and web assets"
                )
        assert first["version"] == "1.1.0" and first["previous"] == "1.0.0"
        remote("stop", PROFILE)
        assert remote("rollback", PROFILE)["runtime"]["version"] == "1.0.0"
        restored = remote("start", PROFILE)
        assert not restored["setup_code"] and restored["runtime"]["version"] == "1.0.0"
        child = local_api(restored["runtime"]["endpoint"]["http_port"])
        child("auth/login", login)
        assert "retain_me" in child("projects")
        remote("stop", PROFILE)
        remote("uninstall", PROFILE, "--yes")
        projects = work / "edge/.mythos-system/runtime-data" / PROFILE / "projects"
        assert (projects / "retain_me").is_dir() and not remote("status")["managed"]
        a("unpair", node)
        remote("status", fails="not paired")
        print(
            "PASS update, stop, rollback, uninstall, retained data and revoked pairing"
        )
        feed.shutdown()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        smoke(Path(directory))
