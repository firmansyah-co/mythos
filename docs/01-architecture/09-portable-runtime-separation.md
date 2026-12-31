# Portable runtime separation

> Status: MLAR validation is integrated into the PC runtime adapter. Revisioned PC activations
> persist active and known-good revision metadata atomically after successful start and output
> claim. Programs may opt into host-side Ed25519 verification through `artifact_auth` and the
> versioned `.mythos-system/artifact-keys.json` keyring. Artifact Security Settings, REST, MCP and
> `mythosctl` administer the public keyring, generate one-use producer keys, set signed-only
> activation and sign project runtime configurations with an explicit monotonic revision. Private
> producer keys are never persisted by the controller. The portable verifier and slot selector
> support isolated, signed program trials. Board provisioning and flash recovery remain open.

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

The fixed-buffer runtime and the PC scheduler share `Lifecycle` from the portable crate. Each
successful start identifies a new run with a `ScanEpoch`. The PC retains its preemptible VM
instruction pieces and per-task process images. The scheduler checks the epoch under the same
lock that commits the images and shared blocks. Stop, a watchdog trip or a VM fault invalidates
outstanding work. Each program waits for its own task to complete in the new run before it
publishes. The host writes configured safe values and reports device confirmations separately.

A fixed-buffer runtime must reinitialize its image after a fault. Calling stop or restoring a
snapshot cannot clear that fault. The PC initializes each image before a warm restart and
overlays only compatible RETAIN values. Cold start uses initial values throughout. Both paths
release all forces and wait for the first input exchange. A zero MLAR instruction budget
permits zero instructions, and the fault names the actual budget.

### Operating a loaded PLC

Use **Settings → Runtimes** for state, task timings, safe output confirmations, Run, Stop,
Cold start and Release all. The Logic editor also provides live watch and individual force
controls. Cold start requires confirmation, a fresh status, a reachable runtime and a known
project. It resets RETAIN values even when already running. A command acknowledgement means
the controller accepted a request for its next exchange. Read the runtime state again to
confirm the outcome.

The equivalent CLI commands use a directly connected controller with `--controller HOST:PORT`,
`MYTHOS_FINGERPRINT` and `MYTHOS_TOKEN`. Use the project and identifier reported by
`mythosctl runtimes`. The controller rejects a mismatched project with HTTP 409. The command
`mythosctl start PROFILE` manages a server process separately from the PLC state.

```text
mythosctl runtimes
mythosctl runtime PROJECT ID watch VARIABLE [VARIABLE...]
mythosctl runtime PROJECT ID run
mythosctl runtime PROJECT ID stop
mythosctl runtime PROJECT ID cold-start --yes
mythosctl runtime PROJECT ID force VARIABLE VALUE --yes
mythosctl runtime PROJECT ID release VARIABLE --yes
mythosctl runtime PROJECT ID release --all --yes
```

A viewer can read the list and watch. Changes require an engineer or administrator. A force
accepts a JSON number or boolean and can affect outputs immediately. Watch returns a single
response with the controller's freshness metadata. The CLI refuses `--node` for PLC commands.

### PC artifact activation

The optional numeric `artifact_revision` belongs to a runtime instance. After a revisioned
artifact starts and claims its outputs, the PC adapter atomically persists the active and
known-good revision under the controller system directory. Later starts reject a missing or
lower revision even after process replacement. The same revision is allowed on restart.
This gate compares numbers only. A failed start leaves the stored revision intact.

### Signed MLAR programs

The host checks `artifact_auth` before saving a runtime configuration through the API and
again before starting its module. Each check reads one snapshot of the trusted keyring.
All programs in an instance must be signed if any one is signed. Fully unsigned instances
remain accepted for migration, including after signed configurations. This optional check alone
cannot enforce a signed-only deployment policy. The controller policy is stored in
`.mythos-system/artifact-security.json` and can be changed by an administrator through
`POST /api/v1/system/artifact-security`, `mythosctl artifact-policy` or Artifact Security Settings.
The same endpoint accepts `generate_key`, `add_key`, `revoke_key` and `remove_key`. Key generation
returns PKCS#8 private material once and stores only the public key. Engineers can sign the stored
project configuration with `POST /api/v1/projects/<id>/runtimes/sign` or `mythosctl sign-runtimes`.
The request must name the trusted key, the private PKCS#8 value and a positive `artifact_revision`.
The route derives the target profile from the installed runtime module, signs every program,
validates the complete configuration and saves it through the normal revision-guarded activation
path.

1. Provision `<controller-root>/.mythos-system/artifact-keys.json` on the host. Set `version`
   to `1` and supply a `keys` array. Each entry has a unique, nonblank `key_id`, a
   `public_key_b64` containing the raw 32-byte Ed25519 public key in standard Base64, and
   an optional `revoked` boolean that defaults to false. A revoked ID cannot authenticate a program.
   Keep private signing keys off the controller.
2. Use a compatible external producer to sign the output of
   `mythos_core::runtimes::artifact_signing_bytes`. Supply the MLAR program, the target
   profile from the selected module manifest (`0x50430001` for the PC VM), and the
   instance's optional revision. The MLAR envelope must match that target.
3. Set each program's `artifact_auth` to an object with `algorithm` set to `ed25519`,
   the trusted `key_id`, and `signature_b64` containing the signature in standard Base64.
   Re-sign every program when the instance revision changes.

The canonical message starts with the ASCII bytes `MYTHOS-ARTIFACT-AUTH-V1` and one
zero byte, followed by the little-endian u32 target profile. Revision presence is encoded
as one byte, either zero for absent or one followed by a little-endian u64 revision.
The next three fields are the exact UTF-8 program name, UTF-8 program version, and
decoded MLAR bytes, in that order. Each field starts with its byte length as a little-endian
u64. The host validates tag bindings separately. Tasks, bindings and symbols are outside
this signature. The MLAR v1 wire format is unchanged.

Run `cargo test -p mythos-core --lib artifact_signature` to check the signature contract,
target mismatch, key revocation, duplicate IDs and program identity changes.

### Signed program trials

Open a project, then **Settings → Artifact Security → Open trials**. Each project has a
separate pair of slots per target profile. A Viewer can inspect the slots. Engineers and
administrators can change them. Every trial requires a trusted signature, including when the
PC policy allows unsigned programs.

1. Select **RP2040** or **ESP32**. **Build & sign** uses a saved program that the Logic module
   can build on its own. Programs assigned to a configured task must be built with their
   runtime and cannot be used in this single-program trial. The saved program must compile
   with its configured profile and its bytecode must fit the selected trial profile.
2. Pick a trusted producer, a revision greater than the highest previously staged revision
   and a scan budget of 1 to 5,000,000 instructions. Supply the producer's Base64 PKCS#8 key.
   **Sign locally** uses WebCrypto Ed25519 in a secure browser context. Alternatively use
   **Import signed package** with the file created by the CLI. **Download** saves the same
   JSON format. Neither trial client sends the private key to the trial endpoint.
3. Review the program, revision, build and budget. **Stage package** replaces the inactive
   slot, including any previous fallback. **Discard** retires a staged candidate. **Test &
   activate** verifies it again and executes one cold scan at time zero. A successful scan
   confirms the candidate and preserves the old confirmed slot as the rollback option.
4. **Roll back** verifies and scans the previous slot before restoring it. **Test boot**
   discards an interrupted trial and tests the confirmed program. If the confirmed program
   fails, the controller can recover a previous slot only after it passes both checks.
   A blocked slot records the reason. A failed scan, discard or rollback never makes a
   revision reusable. The highest accepted revision is 9,007,199,254,740,991.

For the CLI, connect directly to the controller with the project's access token in
`MYTHOS_TOKEN` and the verified certificate fingerprint in `MYTHOS_FINGERPRINT`. Use
`--controller HOST:PORT` for a non-default address. The example assumes an empty trial,
a saved program named `Counter`, and a key file for a trusted producer named `release`.
The file may contain the Base64 PKCS#8 value or the private key generation response.

```sh
mythosctl embedded plant_a rp2040 status
mythosctl embedded plant_a rp2040 build Counter --revision 1 --budget 100000 \
  --key-id release --private-key /secure/release.key --out counter-1.json
mythosctl embedded plant_a rp2040 stage counter-1.json --yes
mythosctl embedded plant_a rp2040 activate 1
mythosctl embedded plant_a rp2040 boot 1
```

Use `discard STAGED_REVISION` before activation or `rollback PREVIOUS_REVISION` after
activating a second program. Pass `highest_revision` to `boot`, including after rollback.
Use `esp32` in place of `rp2040` for the other profile.

The REST endpoint is `/api/v1/projects/{id}/embedded/{target}`. GET reads the slots. POST
takes an `operation` of `prepare`, `stage`, `activate`, `discard`, `boot` or `rollback`.
MCP exposes `get_embedded_banks` and `manage_embedded_banks`. Sign the decoded
`message_b64` from `prepare` with Ed25519. The JSON package supplied as `artifact` to
`stage` contains only `key_id`, `message_b64` and `signature_b64`. The signed V1 message
above requires a revision here. The little-endian profile bytes are `RP20` and `ES32`.
They identify compiler resource limits, independent of any board identity.

The controller stores this trial under `.mythos-system/embedded/<project>/<profile-number>/`.
It reads back the signed slot before publishing the selector and persists a trial marker
before the first scan. A digest binds the selected revision to the exact signed bytes.
Each operation uses the current trust snapshot. Protect this directory as controller state.
The revision guard assumes trusted storage and cannot detect restoration of an entire older
directory. No live PLC, task scheduler, field I/O, retained memory or device flash participates.
An accepted trial reports only the result of that one scan.

## HMI runtime

[`mythos-hmi-runtime-core`](../../crates/mythos-hmi-runtime-core) owns fixed-capacity widget
state, value quality, forced state, screen selection and operator intents. It does not draw pixels.

The desktop HMI service in [`plugins/hmi`](../../plugins/hmi) remains the authoring and storage
adapter. The React package remains an editor and browser renderer. Embedded targets can provide a
renderer adapter for LVGL, embedded-graphics or another display stack without carrying the editor
or service module.

The [screen compiler](../guides/portable-hmi-screens.md) runs inside the HMI service.
The service selects the requested saved draft or release while holding its own edit lock,
resolves any placed faceplate views, then encodes a bounded MHMI v1 CBOR artifact. The
portable reader validates the checksum and the complete layout. It borrows labels and URI
strings from the file and binds a fixed-capacity read-only runtime using the target resolver.
A successful compilation on the workstation leaves the project and operator station unchanged.
The browser still renders the project canvas and continues to use the controller's guarded
write route. A physical display adapter and authenticated artifact transfer remain open.

The HMI service exposes a bounded host adapter in `plugins/hmi::runtime`. It reads released
`io_field` components, resolves their tag URI through a host-owned catalog, and binds the resolved
numeric IDs into the portable core. Unknown URIs fail the complete bind and empty tags remain
explicitly unbound. Telemetry quality and force state map to the portable quality enum. Operator
writes produce a single portable intent for the host to authorize and execute. The adapter never
writes the tag bus itself.

The PC renderer calls `PUT /api/v1/hmi/tags/:uri/value` with the active project directory,
released screen ID, field ID, proposed value and reason. The host resolves the public tag and
checks a GOOD sample, source mode, force state and freshness. It calls the HMI service's
`POST /runtime/prepare-write` with a controller sample. The service resolves the released
canvas (128 bound fields maximum) and returns the portable intent. The preview has no device
authority. Only the host can compare the returned target and value with the original command,
check ownership, dispatch and audit. It checks the poll deadline again as the command leaves
the driver queue. Project changes, screen releases and force commands wait for the driver reply.
A dropped HTTP response leaves the host responsible for completing the audit.

The UI reports driver confirmation separately from telemetry readback. Site-specific range
and interlock policy, TEXT controls and embedded rendering remain open.

All cross-module values use the canonical tag namespace. Compiled symbols expose public, local or
protected visibility in the logic check response. Public program inputs, outputs and published
values can cross the tag bus. Local variables remain inside their owning POU. Protected members
remain observable for diagnostics, while tag bindings cannot write them. Tags use owner-qualified
addresses. Explicit remote reads add a device prefix. Kernel tags are protected diagnostics.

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

The PC host checks revision ordering and signatures according to its trust policy. It supports
producer signing and keyring administration. The signed program trials exercise slot selection
and recovery in controller files. Physical flash and watchdog recovery remain deployment milestones.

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
- The HMI compiler matches an independent MHMI fixture byte for byte. The QEMU job loads
  it on Cortex-M0 and RV32IMC and checks initial, good and stale quality plus write refusal.
  `scripts/test-managed-deployment.py` checks both CLI sources against the HMI service.
- Check the no-std lifecycle with `cargo check -p mythos-logic-runtime-core --target thumbv6m-none-eabi --target riscv32imc-unknown-none-elf` with both target libraries installed.
- `plugins/runtime-vm/tests/tasks.rs` compares MLAR budget faults and output suppression on the PC adapter and fixed-buffer runtime. `scripts/test-managed-deployment.py` exercises the CLI against a local controller with no field bindings.
- `scripts/logic-vm-on-emulators.sh` signs fixtures on the host, rejects bad signatures, tests
  rollback and compares the instruction count and memory CRC on Cortex-M0 and RV32IMC with
  the host result. It also runs the VM's multi-language scan comparisons. Real board I/O,
  flash durability and watchdog behavior remain unverified.
- Fault injection covers bad artifacts, resource overflow, budget exhaustion, watchdog expiry,
  retained-state mismatch and rejected HMI intents.
