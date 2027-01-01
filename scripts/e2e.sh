#!/usr/bin/env bash
# End-to-end check: a real server, a simulated Modbus TCP device, and the workbench driven in a
# real headless browser. It adds a connection through the form, has the controller refuse a bad
# one, saves a good one, and reads live values off the page. It also loads a control program into
# a runtime over the API, and watches, stops and runs it on Settings → Runtimes.
#
# This is not part of scripts/check.sh and does not run in CI: it needs Chromium. If it cannot
# run it says so and exits non-zero. It never reports a pass for a check that did not execute.
#
# Usage: ./scripts/e2e.sh
#   MYTHOS_E2E_HTTP_PORT  server port          (default 18084)
#   MYTHOS_E2E_SIM_PORT   simulated device port (default 15040, use five digits for visual comparisons)
#   CHROMIUM              browser binary        (default: chromium, then chromium-browser, then google-chrome)
#   MYTHOS_E2E_KEEP=1     keep the screenshots, logs, storage and Chromium profile after a pass
#   MYTHOS_E2E_VISUALS=write  draw the visual regression set's pictures anew into
#                         frontend/e2e/visual/ instead of comparing with them: such a run
#                         verifies none of them, and says so with a failed check
#
# The temporary directory (often RAM) keeps nothing of a run unless it is asked to: after a pass
# the run's directory goes; after a failure or an interrupt its screenshots, logs and storage stay
# for whoever reads them and its path is printed, while the copies of the executables and the
# Chromium profile go.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Use exactly the binaries built by Cargo, including in a worktree with a separate target.
BUILD_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
if [[ "$BUILD_DIR" != /* ]]; then BUILD_DIR="$ROOT/$BUILD_DIR"; fi
BUILD_DIR="$BUILD_DIR/debug"
HTTP_PORT="${MYTHOS_E2E_HTTP_PORT:-18084}"
# The address is masked in screenshots. A shorter port shifts the unmasked Modbus unit text.
SIM_PORT="${MYTHOS_E2E_SIM_PORT:-15040}"

cannot_run() {
    printf 'FAIL e2e (not run): %s\n' "$1"
    exit 1
}

BROWSER="${CHROMIUM:-}"
if [ -z "$BROWSER" ]; then
    for candidate in chromium chromium-browser google-chrome; do
        if command -v "$candidate" >/dev/null; then BROWSER="$candidate"; break; fi
    done
fi
[ -n "$BROWSER" ] || cannot_run "no Chromium found; set CHROMIUM to a browser binary"
command -v "$BROWSER" >/dev/null || cannot_run "browser '$BROWSER' is not an executable on PATH"
command -v node >/dev/null || cannot_run "node is not installed"
node -e 'process.exit(typeof WebSocket === "function" ? 0 : 1)' \
    || cannot_run "node $(node --version) has no global WebSocket; Node 22 or newer is needed"
command -v cargo >/dev/null || cannot_run "cargo is not installed"
[ -d "$ROOT/frontend/node_modules" ] \
    || cannot_run "frontend/node_modules missing: run pnpm install --frozen-lockfile"

# Both ports must be free before anything starts. If one is taken, the readiness probe below
# would be answered by whatever holds it, and this run would go on to create a project on a
# server that is not its own.
port_in_use() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
port_in_use "$HTTP_PORT" && cannot_run "port $HTTP_PORT is already in use; set MYTHOS_E2E_HTTP_PORT"
port_in_use "$SIM_PORT" && cannot_run "port $SIM_PORT is already in use; set MYTHOS_E2E_SIM_PORT"

echo "=== build ==="
( cd "$ROOT" && cargo build --bin mythos-server \
    && cargo build -p driver-modbus --bin mythos-module-modbus \
    && cargo build -p mythos-hmi --bin mythos-module-hmi \
    && cargo build -p mythos-discovery --bin mythos-module-discovery \
    && cargo build -p mythos-runtime-vm --bin mythos-module-runtime-vm \
    && cargo build -p mythos-logic-compiler --example runtime_program \
    && cargo build -p mythos-logic --bin mythos-module-logic \
    && cargo build -p mythos-data --bin mythos-module-data \
    && cargo build -p mythos-module-tests --bin service-module-under-test \
    && cargo build -p driver-modbus --features sim --example modbus_sim ) \
    || cannot_run "the server or the simulator did not build"
( cd "$ROOT/frontend" && pnpm build ) >/dev/null || cannot_run "the workbench did not build"

WORK="$(mktemp -d -t mythos-e2e-XXXXXX)" && [ -d "$WORK" ] \
    || cannot_run "no temporary directory could be made for the run"
SHM="mythos_tagbus_e2e_$$"
# Chromium's profile, which workbench.mjs gives the browser.
PROFILE="$WORK/chromium-profile"
SRV=""; SIM=""; DRIVER=""
# What a run leaves behind is what somebody will read: nothing after a pass (set
# MYTHOS_E2E_KEEP=1 to keep the screenshots), the screenshots, logs and storage after a failure.
# The copies of the built executables and the Chromium profile go either way: they are the bulk,
# and nobody reads them (MYTHOS_E2E_KEEP=1 keeps the profile too).
KEEP_WORK=1
cleanup() {
    # A second interrupt does not cut the cleanup short.
    trap '' INT TERM HUP
    # workbench.mjs stops Chromium when it is stopped; a browser left by one that was killed
    # outright is found by its profile, which is this run's alone.
    [ -n "$DRIVER" ] && kill "$DRIVER" 2>/dev/null
    [ -n "$SRV" ] && kill "$SRV" 2>/dev/null
    [ -n "$SIM" ] && kill "$SIM" 2>/dev/null
    wait 2>/dev/null
    pkill -KILL -f -- "--user-data-dir=$PROFILE" 2>/dev/null
    rm -f "/dev/shm/$SHM"
    rm -rf "$WORK/install"
    if [ "${MYTHOS_E2E_KEEP:-0}" = 1 ] && [ -d "$PROFILE" ]; then
        echo "chromium profile kept: $PROFILE"
    else
        rm -rf "$PROFILE"
    fi
    [ "$KEEP_WORK" = 1 ] || rm -rf "$WORK"
    return 0
}
trap cleanup EXIT
# An interrupt ends the run through the cleanup above, as a failure does.
trap 'echo "e2e interrupted (SIGINT); screenshots and logs: $WORK"; echo "VERDICT: FAIL"; exit 130' INT
trap 'echo "e2e interrupted (SIGTERM); screenshots and logs: $WORK"; echo "VERDICT: FAIL"; exit 143' TERM
trap 'echo "e2e interrupted (SIGHUP); screenshots and logs: $WORK"; echo "VERDICT: FAIL"; exit 129' HUP

mkdir -p "$WORK/data" "$WORK/shots"
# The modules this server runs, laid out as an installation lays them out: the executables in
# one directory, each module's workbench UI in `modules-ui/<id>/` beside it (ADR-011 §2.3). The
# notes test module is a service module with a UI of its own.
mkdir -p "$WORK/install/bin" "$WORK/install/modules-ui/org.mythos.test.notes" \
    "$WORK/install/modules-ui/org.mythos.hmi" "$WORK/install/modules-ui/org.mythos.discovery" \
    "$WORK/install/modules-ui/org.mythos.logic" "$WORK/install/modules-ui/org.mythos.data"
# Keep the shell and its lazy chunks from the same build as the installed UIs.
# A concurrent frontend gate can otherwise remove files while Chromium navigates.
cp -R "$ROOT/frontend/packages/ui-shell/dist" "$WORK/install/shell"
cp "$BUILD_DIR/mythos-module-modbus" "$WORK/install/bin/"
# The HMI is a service module with its own UI (ADR-011 step 4), installed as a release installs it.
cp "$BUILD_DIR/mythos-module-hmi" "$WORK/install/bin/"
cp "$ROOT/frontend/packages/hmi-ui/dist/entry.js" "$ROOT/frontend/packages/hmi-ui/dist/hmi.css" \
    "$WORK/install/modules-ui/org.mythos.hmi/"
# Discovery (ADR-012 §2.2): always on, it announces this edge and lists others in the Portal.
cp "$BUILD_DIR/mythos-module-discovery" "$WORK/install/bin/"
cp "$ROOT/plugins/discovery/ui/entry.js" "$WORK/install/modules-ui/org.mythos.discovery/"
# The logic runtime (ADR-013 §2.4): a runtime module, with no UI of its own.
cp "$BUILD_DIR/mythos-module-runtime-vm" "$WORK/install/bin/"
# Logic authoring (ADR-013 §2.6): a service module with its own UI, the program editor.
cp "$BUILD_DIR/mythos-module-logic" "$WORK/install/bin/"
cp "$ROOT/frontend/packages/logic-ui/dist/entry.js" "$ROOT/frontend/packages/logic-ui/dist/logic.css" \
    "$WORK/install/modules-ui/org.mythos.logic/"
# User types and data blocks (ADR-014 §2.8): a service module with its own UI, the editors of
# user types and data blocks.
cp "$BUILD_DIR/mythos-module-data" "$WORK/install/bin/"
cp "$ROOT/frontend/packages/data-ui/dist/entry.js" "$ROOT/frontend/packages/data-ui/dist/data.css" \
    "$WORK/install/modules-ui/org.mythos.data/"
cp "$BUILD_DIR/service-module-under-test" "$WORK/install/bin/mythos-module-notes"
cp "$ROOT/crates/mythos-module-tests/ui/entry.js" "$WORK/install/modules-ui/org.mythos.test.notes/"
API="http://127.0.0.1:${HTTP_PORT}"

# The server starts with no account; this run creates the first administrator with a setup code
# only it knows, so it can only ever claim the server it started.
SETUP_CODE="e2e-$$-$RANDOM$RANDOM"
E2E_USER="e2e-admin"
E2E_PASSWORD="e2e password $RANDOM$RANDOM"
# The release feed is a port nothing listens on: Settings → Updates must say it cannot be read,
# and the run never depends on the internet.
MYTHOS_RELEASE_FEED="http://127.0.0.1:9/releases" \
MYTHOS_SETUP_CODE="$SETUP_CODE" \
MYTHOS_MODULE_PATH="$WORK/install/bin" MYTHOS_HTTPS_PORT=0 \
MYTHOS_STORAGE_ROOT="$WORK/data" MYTHOS_HTTP_PORT="$HTTP_PORT" MYTHOS_SHM_NAME="$SHM" \
MYTHOS_STATIC_DIR="$WORK/install/shell" \
    "$BUILD_DIR/mythos-server" >"$WORK/server.log" 2>&1 & SRV=$!
"$BUILD_DIR/examples/modbus_sim" "127.0.0.1:${SIM_PORT}" >"$WORK/sim.log" 2>&1 & SIM=$!

ready=""
for _ in $(seq 1 50); do
    # The process must still be ours: if the port was taken, our server has exited and whatever
    # answers on it is some other server, which this run must not go on to test.
    kill -0 "$SRV" 2>/dev/null \
        || cannot_run "the server exited at start; is port $HTTP_PORT in use? (see $WORK/server.log)"
    if curl -fs -m 1 -o /dev/null "$API/api/v1/health"; then ready=1; break; fi
    sleep 0.2
done
[ -n "$ready" ] || cannot_run "the server did not answer on $API (see $WORK/server.log)"
kill -0 "$SRV" 2>/dev/null \
    || cannot_run "the server exited at start; is port $HTTP_PORT in use? (see $WORK/server.log)"
kill -0 "$SIM" 2>/dev/null || cannot_run "the simulator did not start on port $SIM_PORT (see $WORK/sim.log)"

# Claim the server with this run's setup code. A server that is not ours refuses it (it has its
# own code, or an administrator already).
curl -fsS -m 10 -o /dev/null -c "$WORK/cookies" -X POST "$API/api/v1/auth/setup" \
    -H 'content-type: application/json' \
    -d "{\"setup_code\":\"$SETUP_CODE\",\"username\":\"$E2E_USER\",\"password\":\"$E2E_PASSWORD\"}" \
    || cannot_run "the server on $API did not accept this run's setup code: it is not the one this run started"
TOKEN="$(curl -fsS -m 10 -b "$WORK/cookies" -X POST "$API/api/v1/auth/me/tokens" \
    -H 'content-type: application/json' -d '{"name":"e2e"}' \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).secret))')"
[ -n "$TOKEN" ] || cannot_run "no access token could be made"
AUTH=(-H "Authorization: Bearer $TOKEN")

# Nothing is readable without signing in.
[ "$(curl -s -o /dev/null -w '%{http_code}' -m 3 "$API/api/v1/projects")" = "401" ] \
    || cannot_run "the server answered an anonymous request: accounts are not enforced"

# The server under test was started on an empty storage root. If the one answering has projects,
# it is not ours, and nothing may be written to it.
[ "$(curl -fsS -m 3 "${AUTH[@]}" "$API/api/v1/projects")" = "[]" ] \
    || cannot_run "the server on $API is not the one this run started (its storage is not empty)"

# Field I/O runs through driver modules. The server must have found the Modbus one beside it,
# as a module process and not anything compiled in.
curl -fsS -m 3 "${AUTH[@]}" "$API/api/v1/modules" | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
        const m = JSON.parse(s).drivers.find(d => d.name === "modbus");
        process.exit(m && m.source === "module" && m.module.manifest.id === "org.mythos.driver.modbus" ? 0 : 1);
    });' || cannot_run "the server did not find the Modbus driver module (see $WORK/server.log)"

curl -fsS -o /dev/null "${AUTH[@]}" -X POST "$API/api/v1/projects" -H 'content-type: application/json' \
    -d '{"id":"plant_a","name":"Boiler House","description":"Steam plant","author":"e2e"}' \
    || cannot_run "the test project could not be created"
[ -d "$WORK/data/plant_a" ] \
    || cannot_run "the test project was not created in this run's storage ($WORK/data)"
# A disposable Git source for the Recovery UI. It contains no repository credentials.
GIT_RECOVERY="$WORK/git-recovery"
mkdir -p "$GIT_RECOVERY"
cp -a "$WORK/data/plant_a" "$GIT_RECOVERY/plant_a"
mkdir -p "$GIT_RECOVERY/plant_a/logic"
cat > "$GIT_RECOVERY/plant_a/logic/ladder.xml" <<'XML'
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><pous><pou name="Pump" pouType="program"><interface/><body><LD>
    <leftPowerRail localId="1"><position x="0" y="0"/><connectionPointOut/></leftPowerRail>
    <contact localId="3"><position x="50" y="32"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><connectionPointOut/><variable>Start</variable></contact>
    <coil localId="4"><position x="230" y="32"/><connectionPointIn><connection refLocalId="3"/></connectionPointIn><connectionPointOut/><variable>PumpRun</variable></coil>
    <rightPowerRail localId="2"><position x="295" y="0"/><connectionPointIn><connection refLocalId="4"/></connectionPointIn></rightPowerRail>
  </LD></body></pou></pous></types>
</project>
XML
cat > "$GIT_RECOVERY/plant_a/logic/sequence.xml" <<'XML'
<project xmlns="http://www.plcopen.org/xml/tc6_0201" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <types><pous><pou name="Sequence" pouType="program"><interface/><body><SFC>
    <step localId="1" name="Idle" initialStep="true"><position x="14" y="0"/><connectionPointOut/></step>
    <transition localId="2"><position x="14" y="30"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><connectionPointOut/>
      <condition><inline name=""><ST><xhtml:p>Start</xhtml:p></ST></inline></condition>
    </transition>
    <step localId="3" name="Fill"><position x="14" y="55"/><connectionPointIn><connection refLocalId="2"/></connectionPointIn><connectionPointOut/></step>
  </SFC></body></pou></pous></types>
</project>
XML
printf 'PumpReady := Enabled;\n' > "$GIT_RECOVERY/plant_a/logic/pump.st"
git -C "$GIT_RECOVERY" init -q
git -C "$GIT_RECOVERY" config user.email e2e@mythos.invalid
git -C "$GIT_RECOVERY" config user.name MythOS-E2E
git -C "$GIT_RECOVERY" add plant_a
git -C "$GIT_RECOVERY" commit -qm "recovery baseline"
sed -e '/<coil localId="4"/s/refLocalId="3"/refLocalId="5"/' \
    -e '/<coil localId="4"/i\
    <contact localId="5"><position x="140" y="32"/><connectionPointIn><connection refLocalId="3"/></connectionPointIn><connectionPointOut/><variable>PressureOK</variable></contact>' \
    "$GIT_RECOVERY/plant_a/logic/ladder.xml" > "$WORK/ladder.xml"
mv "$WORK/ladder.xml" "$GIT_RECOVERY/plant_a/logic/ladder.xml"
sed -e 's/>Start</>Start AND Ready</' -e 's/name="Fill"/name="Prime"/' \
    "$GIT_RECOVERY/plant_a/logic/sequence.xml" > "$WORK/sequence.xml"
mv "$WORK/sequence.xml" "$GIT_RECOVERY/plant_a/logic/sequence.xml"
printf 'PumpReady := Enabled AND PressureOK;\n' > "$GIT_RECOVERY/plant_a/logic/pump.st"
curl -fsS -o /dev/null "${AUTH[@]}" -X POST "$API/api/v1/projects/plant_a/activate" \
    || cannot_run "the test project could not be activated"
curl -fsS -o /dev/null "${AUTH[@]}" -X PUT "$API/api/v1/projects/plant_a/notes/notes/shift-log" \
    -H 'content-type: application/json' -d '{"text":"Boiler 1 inspected"}' \
    || cannot_run "the notes module did not take a note"

# The control program the run loads into a runtime (ADR-013 §2.5), compiled here for the PC
# profile by the compiler itself: this step is of the Runtimes page, not of the logic module.
"$BUILD_DIR/examples/runtime_program" "$ROOT/frontend/e2e/fan.st" pc >"$WORK/fan.json" \
    || cannot_run "the control program frontend/e2e/fan.st did not compile"

echo "=== workbench, in $BROWSER ==="
# In the background and waited for, so that an interrupt is acted on at once rather than when
# the browser run ends.
MYTHOS_E2E_USER="$E2E_USER" MYTHOS_E2E_PASSWORD="$E2E_PASSWORD" MYTHOS_E2E_TOKEN="$TOKEN" \
MYTHOS_E2E_PROGRAM="$WORK/fan.json" MYTHOS_E2E_PROFILE="$PROFILE" MYTHOS_E2E_GIT_REPO="$GIT_RECOVERY" \
    node "$ROOT/frontend/e2e/workbench.mjs" "$WORK/shots" "$API" "$SIM_PORT" "$BROWSER" & DRIVER=$!
wait "$DRIVER"
status=$?
DRIVER=""

echo
if [ "$status" -ne 0 ]; then
    echo "screenshots and logs: $WORK"
    echo "VERDICT: FAIL"
    exit 1
fi
if [ "${MYTHOS_E2E_KEEP:-0}" = 1 ]; then
    echo "screenshots and logs: $WORK"
else
    KEEP_WORK=0
    echo "screenshots and logs removed (MYTHOS_E2E_KEEP=1 keeps them)"
fi
echo "VERDICT: PASS"
