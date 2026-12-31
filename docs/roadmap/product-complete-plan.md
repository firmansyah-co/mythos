# MythOS product-complete delivery plan

> This is the execution plan for a reliable, portable MythOS product. It is checked against the
> historical product-foundation snapshot at commit `9644e0e` on 2026-12-19. The feature reference,
> `docs/PROJECT_STATE.md`, `docs/DECISIONS.md`, and the ADR evidence remain
> the source of truth for individual behavior.

## Product goal

MythOS will be a modular automation workbench and runtime with a TIA Portal style engineering
workflow, a compact edge runtime, and an open source extension model. The desktop editor, the
supervisory core, the PC runtime, and an embedded device agent are separate deliverables that
share versioned contracts and artifacts.

The product promise has four parts.

1. **Engineering workflow**. A user can model a plant, configure I/O, author ST, LD, FBD and SFC,
   create data types and blocks, configure runtime tasks, build, validate, preview, deploy and
   observe a project.
2. **Operator workflow**. A released HMI presents current values, quality, alarms, trends and
   safe operator commands. It remains honest when the controller, project or field connection is
   unavailable.
3. **Edge workflow**. A signed, bounded artifact can run on a PC or a small controller without
   the editor, Axum, Tokio, JSON, a filesystem or a heap on the scan path.
4. **Lifecycle workflow**. Install, upgrade, rollback, backup, restore, audit and recovery are
   testable on every supported platform.

## Current baseline after synchronization

The historical baseline had a strong core slice. Current support status is maintained in `docs/PROJECT_STATE.md`.

- The historical Rust receipt passed 1,584 tests across 171 binaries.
- The historical frontend receipt passed 1,105 tests across 71 files. These are provenance totals, not a current gate.
- ST, LD, FBD and SFC compiler paths exist with runtime task configuration.
- Data types, data blocks, library packages and cross-program data flow exist.
- The VM is `no_std`, allocation-free, bounded and already suitable as a firmware foundation.
- The host runtime and HMI remain service modules that the core supervises.
- Modbus TCP, project storage, field I/O, node pairing, MCP, update and rollback paths exist.

The snapshot has a working alarm core, host registry, quality gating, persistence, API, MCP
actions, telemetry integration and workbench alarm banner. It now also has bounded historian
storage, REST/MCP history queries and an initial trend/alarm-history workspace. It still has no
complete alarm audit workspace, recipes, full HMI graphics and faceplate workflow, field-device
discovery catalog, embedded device agent, or published release. The remaining work is tracked below and in
`docs/PROJECT_STATE.md`.

## Delivery rules

- A feature is complete only when its contract, implementation, tests, failure behavior, UI state,
  documentation and upgrade behavior are present.
- A runtime artifact is immutable after signing. Activation validates format, limits, checksum,
  signature, target profile and monotonic version before the old artifact is replaced.
- The scan path does not allocate, block on the network, parse JSON or access a filesystem.
- Every live value carries a quality word. Colour and icons are secondary cues.
- Draft, preview and active runtime states are separate. Promotion is explicit and atomic.
- The core supervises modules and transports. It does not compile editor sources or render HMI
  widgets.
- Every release candidate must pass clean builds, cross-platform tests, module restart tests,
  artifact compatibility tests, E2E browser tests, accessibility checks and recovery drills.

## Architecture target

```text
                         mythos-desktop / web workbench
                                      |
                         versioned HTTP and module SDK
                                      |
       +------------------------------+------------------------------+
       |                              |                              |
   mythos-core                    service modules              device agent
   supervisor/API                 HMI authoring                  host adapter
   storage/auth/I/O               logic authoring                UART/CAN/TCP
       |                              |                              |
       +------------------------------+------------------------------+
                                      |
                              signed runtime artifacts
                                      |
                   +------------------+------------------+
                   |                                     |
           mythos-logic-runtime-core             mythos-hmi-runtime-core
           fixed VM lifecycle                     fixed widget state
           safe-output latch                      quality and intents
                   |                                     |
             mythos-logic-vm                      target renderer/HAL
             no_std, no heap                       LVGL, web, native UI
```

The first portable runtime milestone is implemented in
[`mythos-logic-runtime-core`](../../crates/mythos-logic-runtime-core) and
[`mythos-hmi-runtime-core`](../../crates/mythos-hmi-runtime-core). The existing PC processes are
adapters. Future device agents must depend on the portable crates rather than on
[`mythos-module`](../../crates/mythos-module), Axum or Tokio.

## Milestones and acceptance criteria

### M0 — baseline and release gates

**Status**. Complete for the synchronized branch.

- Rust and frontend checks are green.
- The E2E harness covers project, field I/O, HMI, logic and settings paths.
- CI runs workspace, frontend, release build and package checks.
- ADR evidence identifies which requirements are implemented, partial or removed.

**Exit gate**. A clean checkout reproduces the green gates without relying on a stale target
directory. Any warning that affects release confidence is recorded as a tracked issue.

### M1 — portable runtime contracts

**Status**. The portable core types, bounded lifecycle state, PC-side MLAR validation, opt-in
monotonic policy contract, revision gate in the PC runtime driver, persisted PC active/known-good
revision metadata, Ed25519 verification, producer signing, trusted key administration, signed-only
policy and the HMI host adapter are implemented.
The PC operator renderer and controller use the adapter to check released tag bindings and
numeric or BOOL write intents. Physical flash recovery, embedded rendering and full firmware conformance remain open.

- `mythos-logic-runtime-core` validates a VM artifact against fixed memory, stack and call limits.
- It exposes load, start, stop, cold restart, bounded scan, fault state, metrics, snapshot and
  restore without heap allocation.
- A fault or stop engages a safe-output latch. The host adapter owns the tag map and safe values.
- `mythos-hmi-runtime-core` stores fixed-capacity widget state, quality, forced state, screen
  selection and one pending operator intent.
- Extend the current MLAR envelope with signature and rollback metadata. The runtime driver now
  enforces optional per-instance revisions with an atomic persisted active/known-good activation
  record. It verifies opt-in `artifact_auth` records against a versioned Ed25519 keyring before
  API save and again before module start. Producer signing, trusted key administration and a
  signed-only activation policy are exposed through the controller, `mythosctl`, MCP and the
  workbench.
- The portable verifier checks signed, revisioned VM programs. The controller hosts isolated
  A/B trials through the GUI, CLI, REST and MCP. Emulator checks compare the recovered scan
  against the same signed fixture on the host. The [trial guide](../01-architecture/09-portable-runtime-separation.md#signed-program-trials)
  describes the storage and single-scan limits.
- The PC scheduler and the fixed-buffer runtime share the portable lifecycle. A host comparison
  covers MLAR scan budgets and the safe-output latch. Settings and `mythosctl` expose PLC state
  and restart commands. Full firmware scan conformance remains open.
- The [HMI compiler and reader](../guides/portable-hmi-screens.md) support one read-only
  screen at a time, including text, I/O fields and the placed view of a faceplate. The IDE,
  CLI, REST and MCP compile saved drafts and released screens. The emulator job checks
  loading, sample quality and write refusal on both instruction sets.
- Add the target renderer. Exercise host-authorized writes separately from read-only files.

**Exit gate**. `cargo build -Zbuild-std` or an equivalent target check succeeds for a supported
bare-metal target. A deterministic test proves that the same artifact has the same scan result on
the PC adapter and the firmware harness.

### M2 — reliable field I/O and alarms

**Status**. Field I/O, quality propagation, the portable alarm state machine, host quality mapping,
bounded event persistence, REST/MCP actions, telemetry evaluation, the workbench alarm banner and
an initial alarm-history workspace and scanner-owned physical-tag alarm evaluation are implemented.
The scanner handoff preserves post-apply values and exposes explicit degraded state for overflow and
observer failure. Signed event audit and site-specific interlocks remain open. Runtime
TEXT tags also need a source-owned observation path.

- Keep alarm classes, priorities, deadbands, delays, latching, shelving and acknowledgement covered
  by the runtime and host tests. Scanner tests prove transitions occur with no telemetry client,
  source order is preserved, and BAD samples retain the last GOOD process value. Atomic durability
  failure reporting is covered. Add signed event audit context and recovery behavior to the persisted
  alarm history.
- The host banner now reports OFFLINE, STALE, SIMULATION and BAD quality in both the
  engineering shell and full-window module views. See the [operator guide](../01-architecture/10-alarm-runtime-core.md).
- Add a `PhysicalHardware` versus `ManualSimulation` mode with an amber status marker and audit
  record. The host now enforces this per connection. `manual_simulation` is engineer-only, accepts
  explicit typed tag samples through `POST /api/v1/io/simulation/:connection`, marks them
  `UNCERTAIN_SUBSTITUTE` plus `SIMULATION_ACTIVE`, and refuses physical writes. Disconnect never
  silently switches to simulation. HMI scenario controls and embedded-device parity remain open.
- HMI fields now expose a confirmed-write flow only for operator-or-higher users, active online
  projects, `READ_WRITE` metadata, GOOD samples and non-forced tags. The host verifies the released
  binding and portable intent, records the reason and outcome and rechecks freshness before
  dispatch. Add site-specific interlocks and engineering ranges.
- Operator write attempts and outcomes now use a durable hash-chain ledger exposed through REST,
  MCP and the Audit ledger editor. The active file fails closed at 16 MiB or 100,000 records.
  Engineers can rotate a reviewed segment through these interfaces. Rotation stores the validated
  bytes in a local archive and links the new segment to the previous terminal hash. Archive
  retention and backup require operator management. Add external signing and broader lifecycle
  coverage for login, configuration, force, deployment, acknowledgement, update and rollback.

**Exit gate**. A simulator test covers communication loss, recovery and alarm acknowledgement with
no SSE or tag-values client, then forced values, rejected writes, stale values and safe output
behavior. The receipt includes scanner sink ordering, BAD-value preservation and explicit degraded
behavior for overflow or observer failure.

### M3 — historian, trends and recipes

- The core historian now stores timestamped typed scanner samples with quality, CRC framing,
  crash-tail recovery, cross-process locking and byte/record retention quotas.
- `GET /api/v1/history` and MCP `read_history` expose bounded URI and time-window queries.
- The initial workbench trend/alarm-history editor is implemented with explicit unavailable,
  degraded, empty and bad-quality states.
- Add a data module, overflow-focused UX and richer trend/alarm-history widgets to the HMI.
- Add recipe definitions, validation, versioning, preview and transactional apply.

**Exit gate**. Power-loss and restart tests show no corrupt index, no silent sample reordering and
clear UI behavior when history is unavailable.

### M4 — TIA-style workbench experience

- Use a five-zone desktop workbench with title/menu/toolbar, project tree, document host, inspector
  and task deck.
- Expand the project taxonomy to plant, devices and networks, controller, PLC tags, data types,
  programs, runtimes, HMI screens, faceplates, libraries, diagnostics and updates.
- Add true tab semantics, keyboard navigation, focus restoration, accessible tree navigation and
  custom confirmation dialogs for live actions.
- Add MythOS dark control-room theme and retain the clean light theme. Alarm colours keep their
  semantic meaning in both themes.
- Support 1440x900 desktop and 1024x768 tablet layouts without horizontal overflow. Small screens
  collapse secondary panes into drawers.
- Add HMI edit, preview and release lifecycle. Draft, save and release exist. The screen editor
  supports select, multi-select, move, resize, duplicate, delete, undo, redo, clipboard,
  alignment, distribution and grid snapping. A non-actuating preview shows the drafts as the
  runtime draws them.
- Add faceplate library and instances with explicit bindings and version propagation. The
  workbench edits faceplate types and their views, releases them to the instances that follow
  them, and binds each instance's keys to tags. A screen places an instance as its summary card or
  its P&ID symbol, drawn read only in the editor, the preview and the runtime, where it also opens
  its diagnostic popup, read only. Its alarm view counts the alarms of the tags bound to it on the
  card or the symbol, and lists them, read only. Writes from a faceplate remain.
- Add runtime fullscreen, `fullscreenchange` fallback and credential-protected exit. The runtime
  fills the screen, offers it again after the browser leaves it, and holds its session to operator
  actions until an engineer or an administrator signs in to leave.

**Exit gate**. Keyboard-only Portal to tree to editor to inspector works. Axe checks pass for the
  shell and HMI. A visual regression set covers both themes and both target sizes.

  The browser e2e checks every screen it photographs with axe-core (WCAG 2.1 A and AA), the
  shell's and the HMI's among them, in each theme the screen can be drawn in, and all pass. It
  also goes from the Portal through the tree and an editor to the inspector with the keyboard
  alone, and every step passes. A visual regression set of twelve screens, the shell's and the
  HMI's, is drawn at both target sizes in each theme the screen has. Each drawing is compared
  with the 46 pictures kept of them, and every comparison passes. The three checks of the exit
  gate pass. Of M4's scope, writes from a faceplate remain.

### M5 — protocols, discovery and device agent

- Keep Modbus TCP as the reference driver.
- Add Modbus RTU and a capability-scoped driver contract for MQTT, OPC UA and future protocols.
- Add field-device discovery with cancellation, timeouts and explicit user approval before writes.
- Build a `mythos-device-agent` for PC first, then ESP32-class targets. The agent embeds the
  portable logic and HMI cores, watchdog, retained storage and a small transport adapter.
  Connect the signed program selector to flash and test power interruption during each write.
- Keep telemetry and updates off the deterministic scan path.

**Exit gate**. An ESP32 or equivalent board can load a signed artifact, run a bounded cycle, report
  health, survive a watchdog restart and roll back an invalid update.

### M6 — release, security and operations

- Replace placeholder installer hosts with published release feeds.
- Sign bundles and artifacts. Verify checksums and signatures before writing anything.
- Add durable audit records for login, configuration, writes, forces, simulation, deployment,
  acknowledgement, update and rollback.
- Add encrypted backup and restore with schema migration and dry-run validation.
- Run soak, fault-injection, power-loss, process-restart and network-partition tests.
- Publish support matrix for Linux, Windows, macOS, ARM64 and the first embedded target.

**Exit gate**. A release candidate can be installed, upgraded, rolled back, restored and audited
by a clean operator runbook on every supported host.

## Immediate execution queue

The next implementation slices are intentionally small and independently verifiable.

1. Complete source-owned alarm evaluation for runtime TEXT tags, add signed event audit
   context and exercise faults end to end. Physical tags already use the scanner callback.
2. Extend emulator conformance to full runtime traces and test the device agent on a board.
   Verify signed program transfer, physical slot writes, watchdog resets and power interruption.

## Definition of product complete

MythOS may use the label **product complete** only when all M0 through M6 exit gates pass, the
feature reference has no unowned “not built” entry that affects the supported release profile, and
the published support matrix names the exact limits. “Product complete” does not require every
possible protocol or renderer. Each omitted capability must have a documented extension point,
clear UI state and a supported fallback.
