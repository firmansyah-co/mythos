#!/usr/bin/env bash
# Run compiled programs on the logic VM inside emulated microcontrollers, and require what they
# give there to be what they give on this machine, scan by scan (ADR-013 §2.9).
#
#   scripts/logic-vm-on-emulators.sh
#
# For each program in crates/mythos-logic-compiler/tests/differential/ (Structured Text),
# crates/mythos-logic-compiler/tests/ladder/ (Ladder Diagram, TC6 XML), tests/fbd/ (Function
# Block Diagram, TC6 XML) and crates/mythos-logic-graphic/tests/sfc/ (Sequential Function Chart,
# TC6 XML), and each machine:
#   1. compile it and run it here (`expected_scans`): the expected lines;
#   2. build the `on_target` firmware around its bytecode for the machine's instruction set;
#   3. run that in QEMU and compare what it prints with the expected lines.
# A line is `scan <n> <crc32 of the VM's whole memory> <instructions>`.
#
# Needs: rustup target add thumbv6m-none-eabi riscv32imc-unknown-none-elf
#        qemu-system-arm and qemu-system-riscv32 (QEMU_ARM, QEMU_RISCV to name them)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
WORK="$TARGET_DIR/logic-on-emulators"
QEMU_ARM="${QEMU_ARM:-qemu-system-arm}"
QEMU_RISCV="${QEMU_RISCV:-qemu-system-riscv32}"
for tool in "$QEMU_ARM" "$QEMU_RISCV"; do
    command -v "$tool" >/dev/null || { echo "FAIL: $tool not found"; exit 1; }
done
mkdir -p "$WORK"

cargo build --quiet -p mythos-logic-runtime-core --example slot_recovery

# name | rust target | linker script | profile | emulator command (the firmware is appended)
# What the firmware prints goes to the file @OUT@: semihosting's console on the Arm machine,
# the UART on the RISC-V one. The emulator's own messages stay on its stdout and stderr.
QUIET="-display none -monitor none"
MACHINES=(
    "cortex-m0|thumbv6m-none-eabi|cortex-m0.ld|rp2040|$QEMU_ARM -M microbit $QUIET -serial none -chardev file,id=out,path=@OUT@ -semihosting-config enable=on,target=native,chardev=out -kernel"
    "rv32imc|riscv32imc-unknown-none-elf|riscv-virt.ld|esp32|$QEMU_RISCV -M virt -bios none $QUIET -serial file:@OUT@ -kernel"
)

build_firmware_example() {
    local package="$1" example="$2" triple="$3" script="$4"
    RUSTFLAGS="-C link-arg=-T$ROOT/crates/mythos-logic-vm/examples/on_target/$script" \
    CARGO_PROFILE_RELEASE_OPT_LEVEL=s \
    CARGO_PROFILE_RELEASE_LTO=true \
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1 \
    CARGO_PROFILE_RELEASE_PANIC=abort \
        cargo build --quiet -p "$package" --example "$example" --release --target "$triple"
}

# Validate signed program selection on both instruction sets. A rejected trial, a
# clean activation, a rollback and replay refusal must leave the same scan as the PC.
for machine in "${MACHINES[@]}"; do
    IFS='|' read -r mname triple script profile emulator <<<"$machine"
    fixture="$WORK/recovery.$mname.bin"
    expected="$WORK/recovery.$mname.expected"
    actual="$WORK/recovery.$mname.actual"
    "$TARGET_DIR/debug/examples/slot_recovery" "$profile" "$fixture" >"$expected"
    MYTHOS_SLOT_FIXTURE="$fixture" \
        build_firmware_example mythos-logic-runtime-core slot_recovery "$triple" "$script"
    firmware="$TARGET_DIR/$triple/release/examples/slot_recovery"
    rm -f "$actual"
    # shellcheck disable=SC2086
    timeout 120 ${emulator//@OUT@/$actual} "$firmware" </dev/null
    cmp "$expected" "$actual"
    echo "ok   signed slot recovery on $mname: instructions and memory CRC $(cat "$actual") equal the host"

    # The portable HMI uses the same bare-metal targets. Decode, bind, sample and
    # refuse writes against the screen fixture shared with the compiler tests.
    build_firmware_example mythos-hmi-runtime-core screen_on_target "$triple" "$script"
    firmware="$TARGET_DIR/$triple/release/examples/screen_on_target"
    actual="$WORK/screen.$mname.actual"
    rm -f "$actual"
    # shellcheck disable=SC2086
    timeout 120 ${emulator//@OUT@/$actual} "$firmware" </dev/null
    grep -qx 'MHMI OK' "$actual"
    echo "ok   portable HMI on $mname: decoded, bound, checked quality and refused a write"
done

cargo build --quiet -p mythos-logic-compiler --example expected_scans
EXPECTED_SCANS="$TARGET_DIR/debug/examples/expected_scans"
FAILED=0
RAN=0
for st in "$ROOT"/crates/mythos-logic-compiler/tests/differential/*.st \
    "$ROOT"/crates/mythos-logic-compiler/tests/ladder/*.xml \
    "$ROOT"/crates/mythos-logic-compiler/tests/fbd/*.xml \
    "$ROOT"/crates/mythos-logic-graphic/tests/sfc/*.xml; do
    name="$(basename "$st")"
    name="${name%.*}"
    for machine in "${MACHINES[@]}"; do
        IFS='|' read -r mname triple script profile emulator <<<"$machine"
        bytecode="$WORK/$name.$mname.mlbc"
        expected="$WORK/$name.$mname.expected"
        actual="$WORK/$name.$mname.actual"
        "$EXPECTED_SCANS" "$st" "$profile" "$bytecode" >"$expected"
        MYTHOS_LOGIC_PROGRAM="$bytecode" \
            build_firmware_example mythos-logic-vm on_target "$triple" "$script"
        firmware="$TARGET_DIR/$triple/release/examples/on_target"
        status=0
        rm -f "$actual"
        # shellcheck disable=SC2086
        timeout 120 ${emulator//@OUT@/$actual} "$firmware" </dev/null >"$actual.log" 2>&1 || status=$?
        [ -f "$actual" ] || : >"$actual"
        RAN=$((RAN + 1))
        lines="$(grep -c '^scan ' "$actual" || true)"
        if [ "$status" = "0" ] && cmp -s "$expected" "$actual"; then
            echo "ok   $name on $mname: $lines scans, every one equal to this machine's"
        else
            echo "FAIL $name on $mname (emulator exit $status, $lines scans printed)"
            { diff "$expected" "$actual" || true; } | head -n 10 | sed 's/^/       /'
            head -n 5 "$actual.log" | sed 's/^/       /'
            FAILED=1
        fi
    done
done
[ "$RAN" -gt 0 ] || { echo "FAIL: nothing was run"; exit 1; }
if [ "$FAILED" = "0" ]; then echo "all $RAN runs equal"; else echo "FAILED"; fi
exit "$FAILED"
