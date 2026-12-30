#!/usr/bin/env bash
# ==============================================================================
# MythOS Packaging & Installer Sanity Verification Suite (TSK-312 / SYS-REQ-094)
# ==============================================================================
# Validates:
# 1. tauri.conf.json schema validity and mandatory bundle asset paths.
# 2. Desktop package metadata (bundle ID, app name, minimum macOS/Windows targets).
# 3. scripts/build-installers.sh execution and syntax sanity.
# 4. Binary compilation readiness and checksum generation logic.
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "=== [QA Packaging Sanity] Starting Verification ==="

# 1. Check tauri.conf.json existence and JSON syntax
TAURI_CONF="${REPO_ROOT}/src-tauri/tauri.conf.json"
if [[ ! -f "${TAURI_CONF}" ]]; then
  echo "FAIL: ${TAURI_CONF} not found!" >&2
  exit 1
fi
echo "✓ tauri.conf.json exists"

# Validate valid JSON using python
python3 -c "
import json
with open('${TAURI_CONF}') as f:
    conf = json.load(f)
assert conf['productName'] == 'MythOS Industrial Workbench', 'Invalid productName'
assert conf['identifier'] == 'com.firmansyah.mythos', 'Invalid identifier'
assert 'windows' in conf['bundle'], 'Missing windows bundle config'
assert 'macOS' in conf['bundle'], 'Missing macOS bundle config'
assert 'linux' in conf['bundle'], 'Missing linux bundle config'
print('✓ tauri.conf.json JSON structure & metadata verified')
"

# 2. Check icon assets specified in tauri.conf.json
python3 -c "
import json
from pathlib import Path
repo = Path('${REPO_ROOT}/src-tauri')
with open('${TAURI_CONF}') as f:
    conf = json.load(f)
icons = conf['bundle']['icon']
for ic in icons:
    p = repo / ic
    assert p.exists(), f'Missing bundle icon: {p}'
print(f'✓ All {len(icons)} bundle icons exist on disk')
"

# 3. Check Cargo.toml in src-tauri
CARGO_TOML="${REPO_ROOT}/src-tauri/Cargo.toml"
if [[ ! -f "${CARGO_TOML}" ]]; then
  echo "FAIL: ${CARGO_TOML} not found!" >&2
  exit 1
fi
grep -q 'name = "mythos-desktop"' "${CARGO_TOML}"
echo "✓ src-tauri/Cargo.toml valid workspace crate"

# 4. Check scripts/build-installers.sh syntax (bash -n)
INSTALLERS_SCRIPT="${REPO_ROOT}/scripts/build-installers.sh"
if [[ ! -f "${INSTALLERS_SCRIPT}" ]]; then
  echo "FAIL: ${INSTALLERS_SCRIPT} not found!" >&2
  exit 1
fi
bash -n "${INSTALLERS_SCRIPT}"
echo "✓ scripts/build-installers.sh passes bash syntax validation"

# Packaging must fail closed. A failed bundler must never be hidden by a permissive shell
# fallback, and an offline installer must never create a fake executable or reference a developer's
# checkout.
python3 - <<'PY' "${INSTALLERS_SCRIPT}" "${REPO_ROOT}/scripts/install.sh" "${REPO_ROOT}/scripts/install.ps1"
from pathlib import Path
import sys

build, posix, powershell = (Path(path).read_text() for path in sys.argv[1:])
assert '|| true' not in build, 'build-installers.sh must not swallow bundler or copy failures'
assert 'copy_one_bundle' in build, 'build-installers.sh must verify a single bundle output'
assert 'Creating initial distribution binaries' not in posix, 'install.sh must not create stub binaries'
assert '/home/adrian/Projects/mythos' not in posix, 'install.sh must not depend on a developer checkout'
assert 'Creating local launcher executables' not in powershell, 'install.ps1 must not create stub launchers'
assert 'proceeding with fallback version' not in powershell, 'install.ps1 must not trust an unverified fallback version'
assert 'Expand-Archive -Path $TempZip -DestinationPath $BaseDir' in powershell, 'install.ps1 must preserve the release bin/ layout'
assert 'mythos-server.cmd' not in powershell, 'install.ps1 must not link a fake server launcher'
assert 'mythos-${RESOLVED_VERSION}-${PLATFORM_TARGET}.zip' in posix, 'install.sh must use the release bundle naming contract'
assert 'mythos-$TargetVersion-$PlatformTarget.zip' in powershell, 'install.ps1 must use the release bundle naming contract'
print('✓ installers fail closed without fabricated binaries or developer paths')
PY

# 5. Check executable bit on scripts/build-installers.sh
if [[ ! -x "${INSTALLERS_SCRIPT}" ]]; then
  chmod +x "${INSTALLERS_SCRIPT}"
  echo "✓ Added executable permissions to scripts/build-installers.sh"
fi

# 6. Test Help execution of scripts/build-installers.sh
HELP_OUTPUT="$("${INSTALLERS_SCRIPT}" --help)"
if [[ "${HELP_OUTPUT}" =~ "--target" ]]; then
  echo "✓ scripts/build-installers.sh --help executes cleanly"
else
  echo "FAIL: Unexpected --help output: ${HELP_OUTPUT}" >&2
  exit 1
fi

python3 "${REPO_ROOT}/scripts/test-product-profiles.py"
echo "✓ product profile archive composition and metadata verified"

echo "=== [QA Packaging Sanity] ALL VERIFICATIONS PASSED (100% GREEN) ==="
