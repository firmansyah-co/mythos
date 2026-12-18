# Portable runtime separation

> Status: Implemented foundation. The unsigned, checksummed envelope contract is now available
> in the portable logic crate. Signature verification and PC adapter lifecycle integration remain
> follow-up milestones.

## Decision

The editor and supervisory core never become dependencies of a deployed scan runtime. Runtime
logic and runtime HMI are portable cores with host adapters.

The portable crates must not depend on Tokio, Axum, JSON, a filesystem, a process supervisor,
React or a heap on their scan or render state path.

## Logic runtime

[`mythos-logic-vm`](../../crates/mythos-logic-vm) remains the instruction engine. It is `no_std`,
allocation-free, bounded by a scan budget and validates bytecode before execution.

[`mythos-logic-runtime-core`](../../crates/mythos-logic-runtime-core) owns the portable lifecycle.
It fixes resource budgets at compile time, owns VM working buffers, exposes deterministic scans,
tracks faults and metrics, and engages a safe-output latch when stopped or faulted. It also owns
retained-memory snapshot and restore operations.

The PC runtime module in [`plugins/runtime-vm`](../../plugins/runtime-vm) remains a protocol adapter.
It translates module messages and tag-bus exchanges into the portable lifecycle. A future device
agent replaces that adapter with UART, CAN, Ethernet or a vendor HAL.

## HMI runtime

[`mythos-hmi-runtime-core`](../../crates/mythos-hmi-runtime-core) owns fixed-capacity widget
state, value quality, forced state, screen selection and operator intents. It does not draw pixels.

The desktop HMI service in [`plugins/hmi`](../../plugins/hmi) remains the authoring and storage
adapter. The React package remains an editor and browser renderer. Embedded targets can provide a
renderer adapter for LVGL, embedded-graphics or another display stack without carrying the editor
or service module.

## Deployment contract

The portable logic crate currently provides a versioned `MLAR` envelope with a target profile,
resource metadata, cycle budget, payload length, payload CRC and envelope CRC. The envelope is
validated without allocation before the runtime is created. Every deployed artifact will carry
the following metadata before this separation is considered complete.

- artifact format and compatibility range
- target profile and CPU architecture
- memory, stack, call and widget limits
- cycle budget and watchdog policy
- compiler and source revision
- content hash and signature
- monotonic version and rollback slot
- required capabilities and I/O bindings

Activation validates the complete envelope before changing the active slot. A failed validation,
watchdog restart or boot failure keeps the last known-good artifact active.

## Safety boundary

The portable cores intentionally do not know project roles or field-device protocols. The adapter
performs authorization, interlock and transport checks. The portable runtime then guarantees that
no scan runs while stopped, a VM fault transitions to `Faulted`, and the host is told that safe
outputs are required.

The HMI intent queue is single-entry by design. An adapter must acknowledge or reject an intent
before another operator command is accepted. The queue is not an authorization mechanism. Every
write must still be checked by the host and recorded in the audit stream.

## Verification

- Portable crates have unit tests that run on the host.
- The next gate adds a bare-metal compile check for the smallest supported target.
- A conformance fixture will compare PC adapter and firmware harness scans from identical bytecode
  and inputs.
- Fault injection covers bad artifacts, resource overflow, budget exhaustion, watchdog expiry,
  retained-state mismatch and rejected HMI intents.
