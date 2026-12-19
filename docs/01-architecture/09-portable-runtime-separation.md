# Portable runtime separation

> Status: MLAR validation is integrated into the PC runtime adapter. Revisioned PC activations
> persist active and known-good revision metadata atomically after successful start and output
> claim. Programs may opt into host-side Ed25519 verification through `artifact_auth` and the
> versioned `.mythos-system/artifact-keys.json` keyring. Build-time signing, keyring lifecycle,
> embedded adapter verification and rollback remain follow-up milestones. Unsigned legacy artifacts
> remain accepted only as an explicit migration policy.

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
It accepts legacy MLBC payloads and MLAR envelopes. MLAR artifacts are checked against the PC
target profile, their resource metadata is verified, and their declared cycle budget is passed to
the scheduler. A future device agent replaces that adapter with UART, CAN, Ethernet or a vendor
HAL.

The host runtime accepts an optional `artifact_revision` on each runtime instance. After a
revisioned artifact starts and its outputs are claimed, the PC adapter atomically persists the
active and known-good revision under the controller system directory. A lower revision is refused
before the next module start, including after process replacement. Replaying the exact accepted
revision is idempotent. A failed start does not replace the persisted active revision. Legacy
instances without this field retain their previous behavior.

`mythos-logic-runtime-core` exposes an opt-in, no-std monotonic activation check. The host runtime
instance can carry an optional numeric `artifact_revision`. Once a revisioned artifact has been
accepted, the driver refuses a missing or lower revision before module start, permits an exact
same-revision replay for idempotent restart, and records a newer revision only after the module
starts and its outputs are claimed. Legacy instances omit the field and keep their previous
behavior. Persistence of the accepted revision across process replacement is implemented. Signature
verification is implemented for opt-in host-side `artifact_auth` records, while producer signing,
keyring administration and rollback slots remain open. The MLAR v1 wire format is unchanged.

## HMI runtime

[`mythos-hmi-runtime-core`](../../crates/mythos-hmi-runtime-core) owns fixed-capacity widget
state, value quality, forced state, screen selection and operator intents. It does not draw pixels.

The desktop HMI service in [`plugins/hmi`](../../plugins/hmi) remains the authoring and storage
adapter. The React package remains an editor and browser renderer. Embedded targets can provide a
renderer adapter for LVGL, embedded-graphics or another display stack without carrying the editor
or service module.

The HMI service exposes a bounded host adapter in `plugins/hmi::runtime`. It reads released
`io_field` components, resolves their tag URI through a host-owned catalog, and binds the resolved
numeric IDs into the portable core. Unknown URIs fail the complete bind and empty tags remain
explicitly unbound. Telemetry quality and force state map to the portable quality enum. Operator
writes produce a single portable intent for the host to authorize and execute. The adapter never
writes the tag bus itself. Renderer integration, host authorization, range checks and audit
records remain separate gates.

All cross-module values use the canonical tag namespace. Compiled symbols expose public, local or
protected visibility in the logic check response. Public program inputs, outputs and published
values can cross the tag bus. Local variables remain inside their owning POU. Protected members
remain observable for diagnostics, while tag bindings cannot write them. External and internal
tags are public communication namespaces. Kernel tags are protected diagnostics.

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

The current host check provides monotonic ordering, persists PC revision metadata and verifies
opt-in Ed25519 signatures against the trusted keyring before a module starts. It does not provide
producer signing, keyring administration, an embedded active slot or rollback. Those remain
deployment milestones.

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
