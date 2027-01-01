# MythOS decision register

This register is the short operational memory for humans and agents working on MythOS. It
records decisions that affect implementation, review, compatibility, and release work. The
linked ADRs and source files remain the detailed authority for each decision.

## How to use this file

Read this file together with `CLAUDE.md` and `CONTRIBUTING.md` before editing code. Use the
current status document and feature reference to determine whether a decision is implemented.
An older design document can describe a rejected or superseded approach. It must not be treated
as a live contract when the register or current code says otherwise.

Each entry has one of these states.

| State | Meaning |
| --- | --- |
| Adopted | The decision is the current product contract. |
| Implemented | The adopted contract is present in the current code and covered by tests. |
| Partial | The boundary is adopted, but one or more integration pieces remain. |
| Design only | The idea is recorded for later work and must not be presented as available. |
| Superseded | A later decision replaces it. Keep the old document for historical context. |

## Current implementation invariants

| Decision | State | Authority |
| --- | --- | --- |
| `origin/dev` is the source branch for new work. One slice uses one branch and one worktree. | Adopted | [`CLAUDE.md`](../CLAUDE.md), [`CONTRIBUTING.md`](../CONTRIBUTING.md) |
| Pull requests target `dev` and enter GitHub merge queue through auto-merge. Direct pushes and direct merge API calls are not the release path. | Adopted | [`CONTRIBUTING.md`](../CONTRIBUTING.md) §5 |
| The macOS workspace suite is skipped in pull-request and merge-queue workflows because GitHub hosted capacity can cancel the job before a runner starts. It runs on branch pushes after merge, while arm64 packaging remains covered by the release workflow. | Implemented | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) |
| Every claim of correctness needs a current gate receipt. A missing tool or gate is a failure, never an implicit pass. | Adopted | [`CLAUDE.md`](../CLAUDE.md), [`scripts/check.sh`](../scripts/check.sh) |
| Missing process data remains explicit as `UNKNOWN`, `NOT MEASURED`, `NO DATA`, or a quality state. The UI never substitutes zero or a believable default. | Implemented | [`CLAUDE.md`](../CLAUDE.md), tag and runtime UI tests |
| Modules are separate supervised processes. Drivers, HMI, logic, discovery, data, and runtimes communicate through versioned module contracts. | Implemented | [ADR-010](../specs/adr/ADR-010-modules-are-processes.md), [ADR-011](../specs/adr/ADR-011-the-core-and-service-modules.md) |
| The core owns supervision, API, storage, auth, field I/O coordination, and the tag bus. It does not compile editor sources or render widgets. | Adopted | [ADR-011](../specs/adr/ADR-011-the-core-and-service-modules.md) |
| Logic uses the MythOS compiler and portable VM. The former STruC++ runtime bridge is not a dependency. | Implemented | [ADR-003](../specs/adr/ADR-003-openplc-v4-runtime-bridge.md), [ADR-013](../specs/adr/ADR-013-logic-compiler-and-vm.md) |
| Runtime logic and runtime HMI are separate portable cores. Their scan and render state paths do not depend on Tokio, Axum, JSON, filesystems, React, or a heap. Host adapters resolve tags and authorize intents at the boundary. | Partial | [`09-portable-runtime-separation.md`](01-architecture/09-portable-runtime-separation.md), `crates/mythos-logic-runtime-core`, `crates/mythos-hmi-runtime-core`, `plugins/hmi/src/runtime.rs` |
| MythOS is distributed as separate IDE, Logic Runtime, HMI Runtime, connector and device-tools profiles. The IDE is runtime-free by default. Its Deployment Center and the headless `mythosctl` command share one signed component manifest and installer/deployment library. Local simulation and combined IDE + Runtime installs are explicit compositions. Microcontrollers receive signed target artifacts through device adapters, not OS installers. | Partial. Profile archives include the shared `mythosctl` deploy surface. The Tauri host is runtime-free by default, local simulation is explicit, and the Deployment Center plus `mythosctl` use the same verified profile transport with atomic activation and module rescan. Administrators manage isolated runtime processes locally or on an explicitly paired controller. The IDE artifact, manifest signing, unattended boot and bare-host provisioning remain open. | [`11-product-profiles-and-deployment.md`](01-architecture/11-product-profiles-and-deployment.md), `src-tauri/src/lib.rs`, `crates/mythos-update/src/profile.rs`, `crates/mythos-cli/src/mythosctl.rs`, `scripts/package-release.py`, `crates/mythos-core/src/api/deployment.rs` |
| Deployment operates on a pinned controller identity. The controller supervises one server per installed runtime profile. Updates, rollback and package removal require a stopped runtime and retain its independent data directory. Closing the supervisor stops its children. Connector packs alone activate in the host directory. | Implemented for controller-managed processes | [Deployment management](01-architecture/11-product-profiles-and-deployment.md), `crates/mythos-core/src/managed.rs`, `crates/mythos-update/src/profile.rs` |
| Project deployment uses the assignments in Plant. A target selected for package or service operations cannot override them. The IDE sends the reviewed device list for a controller-side check before the first deployment. Each device reports its own activation and successful changes survive failures elsewhere. | Implemented for device assignments. The optional guard preserves older clients. | [Project deployment](01-architecture/11-product-profiles-and-deployment.md#deploying-a-multi-device-project), `crates/mythos-core/src/api/plant.rs` |
| Communication between IDE, runtime, HMI and device tools uses standard open protocols by boundary. HTTPS/OpenAPI is the management plane, OPC UA or WebSocket is the live-value plane, MQTT 5/Sparkplug B is the event and integration plane, gRPC/protobuf is the local service plane, mDNS/DNS-SD is discovery, and COSE/CBOR or signed OCI metadata protects artifacts. A MythOS protocol is allowed only when no suitable standard exists and must ship with a public versioned specification, schemas, reference implementation and compatibility fixtures. | Adopted in design, implementation pending | [`11-product-profiles-and-deployment.md`](01-architecture/11-product-profiles-and-deployment.md), `crates/mythos-core/src/api`, `crates/mythos-module/src/protocol.rs`, `crates/mythos-discovery` |
| MLAR artifacts are validated before the PC runtime starts. The envelope has checksums and resource metadata. Revisioned PC activations persist active and known-good revision metadata atomically after process start and output claim. If any program supplies `artifact_auth`, the host verifies every program in that instance against the selected target and a snapshot of the versioned Ed25519 keyring before API save and again before start. Key IDs must be unique and nonblank. The controller now supports authenticated key administration, one-use producer key generation, signed-only activation and project signing through REST, MCP, `mythosctl` and Artifact Security Settings. Private producer keys are never persisted. Legacy MLBC remains a migration path. | Partial | [`09-portable-runtime-separation.md`](01-architecture/09-portable-runtime-separation.md), `plugins/runtime-vm`, `crates/mythos-core/src/runtimes.rs`, `crates/mythos-module/src/protocol.rs` |
| Embedded trials always require a signed, revisioned VM program. The portable selector reserves every staged revision and promotes a verified candidate only after a bounded scan. The controller stores a separate pair of files per project and profile. Firmware provisioning stays separate, by cable. | Implemented on the controller and in instruction-set emulators. Flash storage, board transport and watchdog recovery remain open. | [Signed program trials](01-architecture/09-portable-runtime-separation.md#signed-program-trials), [ADR-013 §2.18](../specs/adr/ADR-013-logic-compiler-and-vm.md), `crates/mythos-logic-runtime-core/src/banks.rs` |
| Logic runtime stops and faults require safe outputs. A single portable lifecycle governs all tasks of a PC runtime. Only tasks completed in its current RUN may publish. Restart initializes every program before the scheduler resumes. A warm restart overlays compatible RETAIN values. The host owns transport, authorization, interlocks, scheduling and safe values. | Implemented for the PC VM and fixed-buffer lifecycle | `crates/mythos-logic-runtime-core`, `plugins/runtime-vm`, runtime tests |
| There is no shared memory area for program variables. Data blocks use per-program copies and bounded hand-over semantics inside a runtime. Cross-runtime and cross-device data blocks remain future tiers. | Implemented for tier 1, design for tiers 2 and 3 | [ADR-014](../specs/adr/ADR-014-data-blocks-and-the-data-module.md) |
| Tags are the shared communication contract. Public inputs, outputs, and published values may cross module boundaries. Local variables stay in their owner. Protected members remain diagnostic and cannot be written through bindings. | Implemented | [`tag-namespace-rules.md`](02-data-and-addressing/tag-namespace-rules.md), `crates/mythos-module/src/namespace.rs`, `plugins/logic` |
| Symbols use owner-based addresses such as Logic_Line1.Main.Running and VFD_Conveyor.ActualSpeed. Connector protocols never appear in a symbol key. Kernel diagnostics remain protected, and the retired external.* and internal.* prefixes are rejected. | Implemented | crates/mythos-module/src/namespace.rs, crates/mythos-module/src/symbols.rs, plugins/drivers/driver-modbus/src/config.rs |
| Alarm definitions bind to canonical tag URIs. A canonical URI may be authored before the tag is registered. Its initial quality is `UNKNOWN`. | Implemented | `crates/mythos-core/src/alarms.rs` |
| Runtime pairing and third-party access are separate grants. A supervisor can arrange mutual viewer access between its verified Logic and HMI nodes with admin confirmation. A device exports only its own selected public tags over OPC UA. The owner checks each command. The publication interval leaves the source scan unchanged. | Implemented for one managed pair and a standalone server | [Deployment](01-architecture/11-product-profiles-and-deployment.md), [Gateway](../plugins/opcua/README.md) |
| Only `GOOD` samples drive alarm transitions. Bad, stale, simulation, and communication qualities update alarm quality and preserve the last process value. | Implemented | `crates/mythos-core/src/alarms.rs`, telemetry tests |
| Physical I/O and manual simulation are explicit per-connection modes. Simulation is engineer-authenticated, typed by the injection request, marked `UNCERTAIN_SUBSTITUTE` plus `SIMULATION_ACTIVE`, and refuses physical writes. | Implemented at the host I/O boundary | `crates/mythos-core/src/io/config.rs`, `crates/mythos-core/src/io/runtime.rs`, `/api/v1/io/simulation/:connection` |
| Physical alarm observations originate at the scanner after the tag image applies a sample. The asynchronous handoff preserves source order, and queue overflow, observer errors and task failure are operator-visible degraded state. A dropped alarm sample is never silently treated as a successful runtime. | Implemented for physical tags | `crates/mythos-core/src/io/runtime.rs`, `crates/mythos-core/src/alarms.rs`, [`10-alarm-runtime-core.md`](01-architecture/10-alarm-runtime-core.md) |
| Alarm events use `/api/v1/alarm-events`. This avoids collision with `/api/v1/alarms/:id`. | Implemented | `crates/mythos-core/src/api/mod.rs`, `auth/policy.rs`, `mcp.rs` |
| Alarm acknowledgement, shelving, unshelving, persistence, API, MCP tools, scanner-owned physical-tag evaluation, telemetry fallback for runtime TEXT tags and the operator banner are implemented. Runtime TEXT tags still need a source-owned path. Signed alarm audit history and the full HMI alarm workspace remain open. | Partial | [`10-alarm-runtime-core.md`](01-architecture/10-alarm-runtime-core.md), `crates/mythos-core`, `frontend/packages/ui-shell` |
| Persisted alarm transition records carry a monotonic sequence. Legacy records without a sequence are normalized on load, and the bounded history continues from the highest retained sequence. | Implemented | `crates/mythos-core/src/alarms.rs`, alarm registry tests |
| Alarm state changes are exposed only after their bounded JSON persistence succeeds. Storage failures roll back the in-memory alarm and event mutation, and sequence exhaustion is rejected explicitly. | Implemented | `crates/mythos-core/src/alarms.rs`, alarm registry tests |
| Host tag-write attempts and outcomes are appended to a tamper-evident hash-chain ledger before a write is exposed. The ledger is read-only for records through REST/MCP, while engineers may explicitly archive and rotate it with a continuity record. It remains unsigned until a trust-anchor design lands. | Implemented for tag writes, partial lifecycle coverage | `crates/mythos-core/src/audit.rs`, `/api/v1/system/audit`, `frontend/packages/ui-shell/src/editors/AuditWorkspace.tsx` |
| Alarm core semantics are deterministic and host-independent. It does not decide quality, authorize users, persist history, or draw UI. | Implemented | [`10-alarm-runtime-core.md`](01-architecture/10-alarm-runtime-core.md), `crates/mythos-alarm-runtime-core` |
| Discovery must not fabricate or silently commission plant equipment. A discovered device is a candidate until an authorized commissioning action records it. | Implemented for MythOS mDNS candidates. General field equipment remains open. | [ADR-009](../specs/adr/ADR-009-discovery-yields-candidates.md) |
| Leaving the operator runtime takes an engineer's or an administrator's sign-in. Showing the runtime locks the browser session on the controller: it acts as an operator at most and cannot manage its account, so another tab or a typed address gains nothing. Only a new sign-in ends the lock, and it ends the locked session. Access tokens have no session to lock. | Implemented | `crates/mythos-core/src/auth`, `frontend/packages/ui-shell/src/data/kiosk.ts`, `auth_tests.rs`, `kiosk.test.tsx` |
| The actual role set is `viewer`, `operator`, `engineer`, and `admin`. Older design text that names Guest, Supervisor, or five roles is not an implementation contract. | Implemented | `crates/mythos-core/src/auth`, frontend role checks |
| The HMI service compiles one explicit saved screen version to MHMI v1. The CBOR file holds a read-only layout and URI references. It never supplies live samples, host slot IDs or write grants. The target must resolve every nonempty URI before exposing the runtime. The desktop release and write paths stay independent. | Implemented for the compiler and portable reader. Physical displays and provisioning remain open. | [Format and workflow](guides/portable-hmi-screens.md), [ADR-011](../specs/adr/ADR-011-the-core-and-service-modules.md), `plugins/hmi/src/compiler.rs`, `crates/mythos-hmi-runtime-core/src/screen.rs` |
| Only the controller dispatches HMI writes. A preview cannot grant permission. Resolve the active project, released screen, unique field and exact public URI on the server. Take quality, freshness and force state from the host, record the reason and wait for device confirmation. | Implemented for numeric and BOOL fields on the PC | `api/hmi.rs`, `plugins/hmi/src/runtime.rs`, `runtime_api.rs` |
| HMI and runtime values carry quality and live state together. A color, icon, or alarm severity is secondary to the explicit word and quality code. | Implemented | `frontend/packages/ui-shell`, `frontend/packages/hmi-ui`, quality tests |
| Pane visibility belongs to workbench state. Toolbar, View menu, strips and module diagnostics reflect the same state. Narrow layouts preserve desktop choices and keep a keyboard path to each pane. | Implemented | `frontend/packages/ui-shell/src/data/workbench.ts`, [HIG](hig/mythos-hig.md) |
| The shell owns canvas layout and stores its Inspector height separately on desktop and narrow screens. A module opts in with the optional `Editor.layout` value `canvas`. The module owns zoom, selection and placement. View controls leave saved screen geometry and history intact. | Implemented for HMI screen authoring | [HIG §7.3](hig/mythos-hig.md#73-hmi-screen-editor), [Workbench SDK](../frontend/packages/workbench-sdk/src/index.ts) |
| Project object creation starts from one Project View Add drawer with category, object type, name and location. Logic uses one executable Program (PRG) with ST/LD/FBD/SFC language choices. Function (FC) and Function Block (FB) use the same Logic command and persist ST or PLCopen TC6 graphical library sources for all four languages. Every ST, FC and FB source has one Variables panel with Table and IEC Script modes above its executable or graphical body. FC return, input, output and internal rows are editable, and FB `VAR` rows are labelled static instance state. Graphical POU sections that the compiler does not support yet, such as `VAR_IN_OUT` and `VAR_TEMP`, remain preserved and visibly read-only. | Partial | `frontend/packages/ui-shell/src/shell/AddProjectDrawer.tsx`, `frontend/packages/ui-shell/src/shell/ProjectView.tsx`, `frontend/packages/logic-ui/src/entry.tsx`, `frontend/packages/logic-ui/src/LibraryEditor.tsx`, `frontend/packages/logic-ui/src/LibraryVariablesPanel.tsx`, `frontend/packages/logic-ui/src/pouinterface.ts`, `frontend/packages/logic-ui/src/ProgramEditor.tsx`, `frontend/packages/logic-ui/src/stinterface.ts`, `plugins/logic/src/lib.rs` |
| Human-facing documentation is published from `docs-site/`, while repository Markdown remains the canonical source for agents and code review. The Pages site may summarize evidence but cannot upgrade a partial feature to implemented. | Adopted | `.github/workflows/pages.yml`, `docs-site/README.md`, `AGENTS.md` |

## Deliberately unfinished product areas

These items must not be described as available in a release note or agent answer.

| Area | State | Next contract owner |
| --- | --- | --- |
| Physical flash recovery, program transfer and embedded device agent | Pending board implementation | M1, M5, M6 in [`product-complete-plan.md`](roadmap/product-complete-plan.md) |
| Historian storage, bounded query and initial trend/alarm-history workspace are partial. Recipes, power-loss integration proof, backup, and restore remain design only. | Partial | M3 and M6, `crates/mythos-core/src/historian.rs`, `frontend/packages/ui-shell/src/editors/HistoryWorkspace.tsx` |
| Full HMI graphics, faceplate runtime presentation, and guarded tag writes | Partial | M2/M4. HMI writes require operator-or-higher role, `READ_WRITE` metadata, active online GOOD quality and no force. Confirmed, unknown and refused outcomes remain explicit. |
| Operator write attempts and outcomes are appended to a durable SHA-256 hash chain before and after the device command, and shown as read-only rows in the Audit ledger editor. Each unsigned active segment fails closed at 16 MiB or 100,000 records. Engineer-authorized rotation checks the reviewed hash under a stable lock and saves a local archive before replacing the active file with a linked segment. Lifecycle coverage is incomplete. | Partial | `crates/mythos-core/src/audit.rs`, `crates/mythos-core/src/api/mod.rs` |
| Modbus RTU, OPC UA, MQTT, DCP, and general device discovery catalog | Partial or design only | M5 and the relevant ADRs |
| Cross-runtime and cross-device data block tiers | Design only | ADR-014 tiers 2 and 3 |
| Published installers and release feeds | Partial | M6 |

## Superseded or historical decisions

| Document | Current interpretation |
| --- | --- |
| ADR-003 | Superseded by ADR-013. It describes the removed STruC++ bridge. |
| ADR-004 | Historical DCP design. The current discovery implementation is mDNS based. Do not claim DCP support. |
| ADR-008 | Superseded by ADR-010. Modules are processes, not loaded libraries. |
| ADR-007 | Broad future design for alarms, recipes, historian, RBAC, and disaster recovery. Only the implemented subset in this register is current. |
| ADR-014 tiers 2 and 3 | Designed and intentionally not implemented. Tier 1 data-block hand-over is implemented. |
| ADR-015 P2 and P3 | Designed and not implemented. Only the current library package slice may be claimed. |

## Milestone evidence

These tags identify the historical product-foundation milestones.

- `v0.1.0-milestone-product-foundation`
- `v0.1.0-milestone-runtime-alarm-contracts`
- `v0.1.0-milestone-alarm-ui`
- `v0.1.0-milestone-project-memory`

The product foundation merged through [#255](https://github.com/firmansyah-co/mythos/pull/255)
as [`0bebc48`](https://github.com/firmansyah-co/mythos/commit/0bebc48).
Use the checks on each new commit and the merge queue for its verification status.
A pull request body should retain its own gate output and remaining limitations.
