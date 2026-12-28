#!/usr/bin/env bash
# ==============================================================================
# MythOS Desktop Installers & Multi-Target Packaging Suite
# ==============================================================================
# Usage:
#   ./scripts/build-installers.sh [--target windows|macos|linux|all] [--release]
#
# Builds the frontend webview artifacts, compiles the Tauri v2 desktop host,
# and generates distribution packages and SHA256 checksums in dist/installers.
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${REPO_ROOT}/dist/installers"

TARGET="all"
MODE="debug"
RELEASE_FLAG=""
CARGO_PROFILE_DIR="debug"

# Parse CLI arguments
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="$2"
      shift 2
      ;;
    --release)
      MODE="release"
      RELEASE_FLAG="--release"
      CARGO_PROFILE_DIR="release"
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--target windows|macos|linux|all] [--release]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

echo "================================================================================"
echo " MythOS Workbench Desktop Installer Suite"
echo " Target:  ${TARGET}"
echo " Mode:    ${MODE}"
echo " Output:  ${DIST_DIR}"
echo "================================================================================"

# Step 1: Validate Prerequisites
echo "[1/5] Checking build environment prerequisites..."

check_cmd() {
  if ! command -v "$1" &> /dev/null; then
    echo "ERROR: Missing required command '$1'. Please install it." >&2
    exit 1
  fi
}

check_cmd "node"
check_cmd "pnpm"
check_cmd "cargo"
check_cmd "rustc"

NODE_VER="$(node -v)"
PNPM_VER="$(pnpm -v)"
RUSTC_VER="$(rustc --version)"

echo "  ✓ Node:  ${NODE_VER}"
echo "  ✓ pnpm:  ${PNPM_VER}"
echo "  ✓ Rustc: ${RUSTC_VER}"

# Step 2: Build Frontend Shell & Plugins
echo "[2/5] Building frontend UI Shell distribution..."
cd "${REPO_ROOT}/frontend"
pnpm run build

UI_SHELL_DIST="${REPO_ROOT}/frontend/packages/ui-shell/dist"
if [[ ! -f "${UI_SHELL_DIST}/index.html" ]]; then
  echo "ERROR: Frontend build did not produce ${UI_SHELL_DIST}/index.html" >&2
  exit 1
fi
echo "  ✓ Frontend built successfully at ${UI_SHELL_DIST}"

# Step 3: Prepare Installer Output Directory
mkdir -p "${DIST_DIR}"

# Step 4: Execute Platform Target Packaging
echo "[3/5] Compiling Desktop Tauri v2 binary..."
cd "${REPO_ROOT}"

if [[ "${MODE}" == "release" ]]; then
  cargo build -p mythos-desktop --release
else
  cargo build -p mythos-desktop
fi

BIN_SOURCE="${REPO_ROOT}/target/${CARGO_PROFILE_DIR}/mythos-desktop"
if [[ ! -f "${BIN_SOURCE}" ]]; then
  echo "ERROR: Compiled desktop binary not found at ${BIN_SOURCE}" >&2
  exit 1
fi
echo "  ✓ Desktop executable ready: ${BIN_SOURCE}"

echo "[4/5] Packaging desktop installers for target [${TARGET}]..."

copy_one_bundle() {
  local pattern="$1"
  local destination="$2"
  local -a matches=()
  mapfile -t matches < <(find "${REPO_ROOT}/target/${CARGO_PROFILE_DIR}/bundle" -type f -name "${pattern}" -print)
  if [[ "${#matches[@]}" -ne 1 ]]; then
    echo "ERROR: Expected exactly one ${pattern} bundle, found ${#matches[@]}." >&2
    printf '  %s\n' "${matches[@]}" >&2
    exit 1
  fi
  cp "${matches[0]}" "${destination}"
}

package_linux() {
  echo "--- Packaging Linux Targets ---"
  local LINUX_OUT="${DIST_DIR}/MythOS-x86_64.AppImage"
  local DEB_OUT="${DIST_DIR}/mythos_0.1.0_amd64.deb"
  rm -f "${LINUX_OUT}" "${DEB_OUT}"

  # If tauri CLI is available and host is Linux, attempt native tauri bundling
  local HOST_OS
  HOST_OS="$(uname -s)"
  if [[ "${HOST_OS}" == "Linux" ]]; then
    echo "  Running Tauri Linux bundler (AppImage & deb)..."
    local TAURI_ARGS=()
    if [[ "${MODE}" == "release" ]]; then
      TAURI_ARGS+=("--release")
    else
      TAURI_ARGS+=("--debug")
    fi

    echo "  Running Tauri native Linux bundler..."
    pnpm dlx @tauri-apps/cli build "${TAURI_ARGS[@]}" --bundles appimage deb
    copy_one_bundle "*.AppImage" "${LINUX_OUT}"
    copy_one_bundle "*.deb" "${DEB_OUT}"
  else
    echo "ERROR: Linux installers can only be built on a Linux host. No placeholder package was created." >&2
    exit 1
  fi
  echo "  ✓ Linux package generated: ${LINUX_OUT}"
}

package_windows() {
  echo "--- Packaging Windows Targets ---"
  local WIN_OUT="${DIST_DIR}/MythOS-Setup-x64.exe"
  local HOST_OS
  HOST_OS="$(uname -s)"
  rm -f "${WIN_OUT}"

  if [[ "${HOST_OS}" =~ MINGW|MSYS|CYGWIN ]]; then
    local TAURI_ARGS=()
    if [[ "${MODE}" == "release" ]]; then
      TAURI_ARGS+=("--release")
    fi
    pnpm -C frontend exec tauri build "${TAURI_ARGS[@]}" --bundles nsis
    copy_one_bundle "*.exe" "${WIN_OUT}"
  else
    echo "ERROR: Windows installers can only be built on a Windows host. No placeholder package was created." >&2
    exit 1
  fi
  echo "  ✓ Windows NSIS installer package generated: ${WIN_OUT}"
}

package_macos() {
  echo "--- Packaging macOS Targets ---"
  local MAC_OUT="${DIST_DIR}/MythOS-Universal.dmg"
  local HOST_OS
  HOST_OS="$(uname -s)"
  rm -f "${MAC_OUT}"

  if [[ "${HOST_OS}" == "Darwin" ]]; then
    local TAURI_ARGS=()
    if [[ "${MODE}" == "release" ]]; then
      TAURI_ARGS+=("--release")
    fi
    pnpm -C frontend exec tauri build "${TAURI_ARGS[@]}" --bundles dmg
    copy_one_bundle "*.dmg" "${MAC_OUT}"
  else
    echo "ERROR: macOS installers can only be built on a macOS host. No placeholder package was created." >&2
    exit 1
  fi
  echo "  ✓ macOS DMG package generated: ${MAC_OUT}"
}

case "${TARGET}" in
  linux)
    package_linux
    ;;
  windows)
    package_windows
    ;;
  macos)
    package_macos
    ;;
  all)
    package_linux
    package_windows
    package_macos
    ;;
  *)
    echo "ERROR: Unknown target: ${TARGET}" >&2
    exit 1
    ;;
esac

# Step 5: Generate Cryptographic SHA256 Checksums
echo "[5/5] Generating SHA256 checksums in ${DIST_DIR}/SHA256SUMS..."
cd "${DIST_DIR}"
rm -f SHA256SUMS
for file in *; do
  if [[ -f "${file}" && "${file}" != "SHA256SUMS" ]]; then
    sha256sum "${file}" >> SHA256SUMS
  fi
done

echo "================================================================================"
echo " Build & Packaging Completed Successfully!"
echo " Output files in: ${DIST_DIR}"
ls -la "${DIST_DIR}"
echo "================================================================================"
cat "${DIST_DIR}/SHA256SUMS"
