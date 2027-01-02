# MythOS project state

This is the current product-status reference for MythOS. It is intentionally short and must be
updated whenever an implementation milestone changes the supported behavior of the product.

## Source-of-truth order

When documents disagree, use these sources in order.

1. Compiled code, tests, and route definitions
2. This document and [DECISIONS.md](DECISIONS.md)
3. The feature reference
4. ADRs and subsystem design documents
5. The original product specification and sprint notes

Design documents can describe a future capability. They do not prove that the capability exists.
Every design document must carry a status line.

## Historical baseline

The last recorded product-foundation receipt has these results. It is retained for provenance and is not a current gate for the historian or UI slices.

| Area | Result |
| --- | --- |
| Rust workspace | 1,584 passed, 0 failed, 6 ignored across 171 test binaries |
| Frontend | 1,105 passed across 71 test files |
| Browser E2E | `ALL CHECKS PASSED` |
| Release lint | Workspace lints and unused SDK dependency cleaned |
| Git branch | Historical `codex/product-foundation` snapshot |
| Pull request | Historical [#255](https://github.com/firmansyah-co/mythos/pull/255) into `dev` |

This baseline was measured at commit `9644e0e`. These totals must not be used as proof for later changes. The current branch requires a fresh gate before completion.

### Historical reliability receipt

A later reliability slice was verified locally at commit `4f3dec9`. Rust passed with `1,616 passed, 0 failed, 6 ignored` across 169 test binaries. Frontend passed with 73 test files and 1,113 tests, plus typecheck and production builds. These receipts apply only to that revision. Browser E2E, accessibility, visual regression, power-loss recovery and embedded-board gates remain unmeasured.

### Current repository cleanup receipt

The repository cleanup and hardening slice was verified locally at commit
`176500f31a1111490955e110da588e2751d40398`. `./scripts/check.sh` passed with Rust at
`1,641 passed, 0 failed, 6 ignored` across 169 test binaries, frontend at 87 passed test files and
1,331 passed tests, plus typecheck and production builds. `scripts/test-packaging-sanity.sh` passed.
The browser gate `scripts/e2e.sh` completed with `ALL CHECKS PASSED` on Chromium 159, including
accessibility and visual regression checks at both target sizes. The receipt commit names the code
tree that was tested. The follow-up documentation-only commit records this receipt.

## Implemented product slices

### Core and module platform

- Rust core API, project storage, authentication, roles, MCP, telemetry and field I/O
- Process-isolated driver, service and runtime modules
- Hot replacement and restart handling for module processes
- Modbus TCP reference driver
- Project, plant, pairing, fleet, update and rollback workflows

### Logic and data

- Structured Text, Ladder Diagram, Function Block Diagram and Sequential Function Chart
- Compiler, bounded VM, runtime tasks, watchdogs, safe outputs and online change
- User types and data blocks with per-member writer ownership
- Library sources and function block instances
- Runtime forcing with explicit `FORCED` state

### Portable runtime foundation

- `crates/mythos-logic-runtime-core` provides the no-std lifecycle shared by the fixed-buffer
  runtime and PC VM scheduler. STOP and FAULT invalidate unfinished scans across all tasks.
  Each program publishes only after its task completes in the current RUN. The host owns
  preemption, watchdog timing, RETAIN selection and field output confirmation.
- Settings → Runtimes and [`mythosctl runtime`](01-architecture/09-portable-runtime-separation.md#operating-a-loaded-plc)
  control loaded PLC programs. Run from STOP or FAULT initializes fresh memory and restores
  compatible RETAIN values. Cold start discards them and releases forces. The CLI requires the
  project and runtime ID, and rejects a paired-node override. `mythosctl runtimes` lists live
  status. Watch, force and release use the same controller routes as the Logic editor.
- `crates/mythos-hmi-runtime-core` provides fixed-capacity HMI state, operator intents and
  a no-std reader for [portable HMI screens](guides/portable-hmi-screens.md). The MHMI v1
  CBOR file carries layout and URI references. The host supplies tag IDs at load time.
  Widgets start with unknown quality and no value. The file grants no write authority.
- `plugins/hmi::runtime` binds released `io_field` models through a host tag resolver and maps
  quality, force state and guarded write intents without performing host writes
- `crates/mythos-alarm-runtime-core` provides deterministic alarm transitions
- MLAR envelope validation is integrated into the PC runtime adapter
- Runtime instances accept an optional monotonic `artifact_revision`. The host refuses lower
  revisions before start and commits the accepted revision only after successful start and output
  claim. The PC host now persists active and known-good revision metadata atomically under the
  controller system directory. Signed MLAR programs may opt into host-side Ed25519 verification
  through `artifact_auth` and the trusted `.mythos-system/artifact-keys.json` keyring. The host
  checks every signed program before API save and module start. Verification binds the program
  name, build version, optional revision, selected module target and MLAR bytes. Duplicate or
  blank key IDs and mixed signed/unsigned instances fail validation. The controller now exposes
  authenticated key administration, one-use producer key generation, a signed-only activation
  policy and an API signing flow. The same operations are available in the Artifact Security
  Settings page, `mythosctl`, REST and MCP Code Mode. Private producer keys are never persisted.
- [Signed Logic program trials](01-architecture/09-portable-runtime-separation.md#signed-program-trials)
  use the no-std Ed25519 verifier and two-slot selector for the RP2040 and ESP32 profiles.
  Settings → Artifact Security → Open trials, `mythosctl embedded`, REST and MCP share the
  controller's project-specific slots. Browser and CLI signing is local. A revision must exceed
  every previously staged revision. Activation and rollback recheck trust, program bytes and
  resource limits and require a successful cold scan. A failed or interrupted trial leaves the
  previous confirmation intact. These file-backed trials run without field I/O or live PLC changes.
- `scripts/logic-vm-on-emulators.sh` compares the recovered scan's instruction count and memory
  checksum on the host, Cortex-M0 and RV32IMC using the same signed program for each profile.
  Flash, watchdog and power-loss behavior on physical boards remain unverified.
- Legacy MLBC payloads remain accepted as a migration path

The PC lifecycle changes at `e7feb04e` passed Windows GNU Clippy and the two-controller
deployment smoke test, including the project guard, watch, force, release and both restart
modes. The portable crate compiled for `thumbv6m-none-eabi` and `riscv32imc-unknown-none-elf`.
At `351692bd`, `./scripts/check.sh --all` passed with 1,676 Rust tests, 0 failures and 6 ignored
across 172 binaries, plus 1,400 frontend tests across 98 files, lint and production builds.
After refreshing the four Settings navigation pictures for [#308](https://github.com/firmansyah-co/mythos/pull/308),
Chromium passed 754 checks at `4f9e8bae`, including all 46 visual comparisons and a locally
packaged Logic Runtime. Physical boards and firmware rollback remain unverified.

The portable HMI changes at `7b5e553f` passed 1,689 Rust tests with 0 failures and
6 ignored across 173 binaries, plus 1,407 frontend tests across 98 files, typechecking,
production builds and Windows GNU Clippy. The first workspace receipt marked the tree
dirty during concurrent cross-compilation. The PR includes the final verification receipt.
Chromium passed 775 checks including all 46 visual comparisons. The four editor references
changed for the Compile button. A separate 390 px check and a pinned CLI run compared the
same released screen byte for byte. The Cortex-M0 and RV32IMC QEMU tests decoded the
same 150-byte file, bound a tag, checked quality transitions and refused a write.
Physical display hardware and firmware delivery were not tested.

### Product profiles and deployment

- [Version Control](guides/version-control.md) in the project workspace and
  `mythosctl vcs` manage local Git history per saved plant, including owned devices,
  reviewed commits, file and diagram diffs, and inactive restore. Tree marks, editor
  file history, per-line blame for saved files and inline ST annotations use the
  same saved revisions as `vcs log --path`, `vcs diff --path` and `vcs blame`.
  File history is path-based. Shared JSON and graphical XML have file-level
  history without object-level attribution. Administrators
  can sign in with the built-in FirmansyahCo MythOS GitHub App, link or publish
  a private or public repository, fetch, compare, push, open a PR or pull as a
  copy. Private repository access requires a separate GitHub App installation
  for the destination account. The IDE,
  CLI and host also accept custom client IDs. Trusted hosts can configure
  browser authorization with PKCE.
  Session credentials stay in memory by default. Explicit opt-in permits reuse
  via the host OS credential store for up to eight hours. At `89ac52e3`,
  the Firefox workbench and CLI both completed live GitHub device authorization,
  private repository creation, link, push, fetch, comparison, pull as an
  inactive copy, unlink and sign-out on Linux. Pulling preserved the original
  files and active project selection. The run covered PR preview only.
  Public uploads, live PR creation and cross-platform credential storage
  remain unverified.
- Administrators can inspect and restore a commit from a trusted standalone SHA-1 Git
  checkout on the connected host. Deployment Center and `mythosctl recovery git` compare
  tracked working files or two commits, including device projects. Recovery separates
  searchable archives from Git source selection, file-by-file review and a restore
  drawer that requires preview before confirmation. Explicit GitHub fetch
  uses a separate cache. It requires existing access for private sources. OAuth login on this recovery route,
  linked worktrees and recursive submodules are unsupported. When the logic UI is
  available, the file review can draw both sides of a single-POU LD, FBD or SFC
  change with symbol-level highlights and an XML fallback.
  See [Git recovery](guides/plant-recovery.md#git-and-github-recovery-source).
- [Plant recovery](guides/plant-recovery.md) is available in Deployment Center and
  `mythosctl recovery`. Administrator-configured full saved plant archives use age
  encryption, pinned Ed25519 signatures, offline exports and optional paired replicas.
  A required pre-download backup blocks on missing copies. Verified restore creates
  new inactive projects for a plant or one device with assignments cleared and RUN
  disabled. Format 1 covers one plant level. Live state, failover, schema migration
  and automated repository retention remain outside this slice. The three-server
  exercise is `python3 scripts/test-plant-recovery.py` after building the server and CLI.
- The target product split is documented as IDE, Logic Runtime, HMI Runtime, connector packs,
  optional local simulation, controller convenience profile and device tools.
- A first product-profile slice is implemented. `package-release.py`, `install.sh` and
  `install.ps1` emit and consume profile metadata plus release SHA-256 checksums for controller, Logic Runtime, HMI
  Runtime and Modbus connector packages. The controller profile remains the compatibility bundle.
- The Deployment group has separate Deployment Center, Runtime Management and Device
  Discovery workspaces. Project and Online menus open them directly. Packages, Inventory
  and managed services retain one target while switching workspaces. The same discovery,
  profile and install contracts are available through REST and MCP Code Mode.
- The Project devices tab compares the open plant and offers one confirmed deployment of its saved
  configurations. The IDE blocks conflicting assignments and pending edits. Both deployment
  views send the reviewed device list to the controller, which rejects changed assignments
  before the first download. Deployment is sequential and reports per-device activation.
  Administrators can opt into a mutual viewer pairing for an assigned Logic and HMI pair
  managed by the same supervisor after both confirm activation. Across hosts, pair manually.
- Project Symbols discovers runtime declarations, connector mappings, HMI references and cross-references. Owner-based addresses replace the retired external.* and internal.* forms. The IDE, CLI, REST and MCP can rename display names, set Runtime/Public scope, restrict consumers and create explicit read-only device links.
- Project → Global Tag Browser combines saved device mappings, published variables and active
  telemetry. Remote tags are read-only over pinned HTTPS. Open streams check for revoked
  pairings. Public remote tags can be selected in the online HMI editor.
- A [standalone OPC UA server](../plugins/opcua/README.md) supports an approved X.509 client,
  reads, subscriptions and explicitly enabled numeric/Boolean writes. Engineers configure
  R/W/RW and 100–60,000 ms publication intervals per owner tag in the IDE, CLI, REST or MCP.
  Installation from the profile catalog, an OPC UA client for inter-device links, automatic
  cross-host commissioning and hard real-time delivery remain unsupported.
- The IDE is runtime-free by default. The Tauri host renders an unconfigured workbench unless
  `MYTHOS_IDE_CONTROLLER_URL` names an external controller. Local simulation uses the explicit
  `MYTHOS_IDE_LOCAL_CONTROLLER=1` opt-in. The shared `mythosctl deploy` command and the HTTP
  profile transport verify the same archive, checksum, target and component manifest, install
  under `profiles` and switch the selected version atomically. Only connector packs are copied
  into the host module directory. Discovery ignores byte-identical legacy profile mirrors and still reports independent duplicate providers.
- The deployment workspaces and online `mythosctl` expose mDNS candidates, paired target
  inventory, install/update, start, stop, restart, rollback and uninstall. The controller checks
  each managed server over pinned HTTPS. The first start returns its one-time setup code to
  the administrator. Each runtime profile has separate ports, identity, tag bus and persistent
  project data. Stop before changing versions or uninstalling. Managed servers exit with their
  controller. These operations are also available through REST and MCP Code Mode.
- The [deployment guide](01-architecture/11-product-profiles-and-deployment.md) covers
  project deployment, CLI usage, one-use pairing and the two-node integration test. Remote
  package installation needs an admin pairing and a target-accessible package URL.
  Project download requires engineer access on the destination.
- The two-controller plant test exercises both rejection of a stale device list and a
  successful download to two nodes. The GUI tests cover partial results, skipped devices,
  duplicate assignments, certificate mismatches, revoked pairings and unsaved module changes.
- Verification for [runtime management and discovery](https://github.com/firmansyah-co/mythos/pull/304)
  used `51448ff9` for the workspace and Windows GNU lint
  (1,664 Rust tests passed, 0 failed, 6 ignored in 172 binaries). The final frontend
  check at `4b15f79a` passed 1,376 tests in 96 files, typechecking and the production build.
  The Linux two-controller integration test covered pinned pairing, role denial, concurrent
  Logic and HMI, and a project opened after update and rollback. Chromium 159 passed
  712 browser checks with a real Logic Runtime archive, including 46 visual comparisons
  against the set recorded at `805c2bfe`. Native Windows and macOS process control and
  physical controllers were not measured in this run.
  A separately packaged IDE artifact and bare-host provisioning remain incomplete.
- RP2040 and ESP32 target profiles, no-std VM checks and MLAR validation exist. Physical-board
  firmware, device agent, flash transport, firmware lifecycle and rollback remain incomplete.
- The IDE profile remains unavailable in the catalog until the desktop artifact is built and
  published. Runtime-free startup and local profile deployment are implemented independently.

### Alarms

- Durable alarm definitions and bounded event history
- Owner-based symbol catalog and automatic qualified Logic bindings
- GOOD-quality gating for alarm transitions
- High, low and boolean triggers
- Deadband, on-delay, off-delay and latching
- Acknowledge, shelve and unshelve actions
- REST routes under `/api/v1/alarms` and `/api/v1/alarm-events`
- MCP tools for alarm definitions, events and operator actions
- The controller alarm banner is visible in the project and full-window module views. Failed
  or incomplete reads show `OFFLINE` or `STALE` with last-known records. Acknowledgement is
  disabled when the report is stale or degraded, I/O status is unknown, the tag is simulated
  or quality is not `GOOD`. See [alarm operation](01-architecture/10-alarm-runtime-core.md).
- A faceplate's alarm view counts and lists, read only, the alarms of the tags bound to it,
  from the banner's report (HIG §8.3)

Physical field-tag observation is now owned by the scanner after `SlotImage::apply`, so alarm
transitions do not depend on an SSE stream or a `GET /api/v1/tags/values` caller. The handoff preserves
the last GOOD value and source timestamp when quality becomes BAD. `/api/v1/alarm-runtime/status`
reports accepted observations, queue drops, observer errors, task failures and degraded state. Runtime
TEXT tags remain a separate host boundary until they have an equivalent source-owned observation path.

The core also persists a tamper-evident hash-chain ledger for tag write attempts and outcomes,
exposes read-only records at `GET /api/v1/system/audit`, and provides an operator-facing Audit ledger
editor. The ledger is explicitly unsigned and does not cover every lifecycle action. It has a
16 MiB or 100,000-record retention quota and fails closed when the quota is reached. Engineers
can archive and rotate the validated ledger through `POST /api/v1/system/audit/rotate`. The
archive preserves the prior bytes. The new ledger starts with the archive name, terminal
sequence/hash and an explicit reason. The workbench and MCP `rotate_audit` both require a
reviewed terminal hash. Archives remain on the controller and need separate backup and
retention management.

### Historian

- A bounded CRC-framed historian store persists typed scanner samples with source timestamps,
  quality codes and explicit null values for failed reads.
- The I/O scanner admits samples through a non-blocking bounded handoff, so browser SSE and HMI
  polling are never the historian source and cannot stall control scans.
- `GET /api/v1/history` and MCP `read_history` provide bounded URI/time-window queries.
- Crash-tail recovery, cross-process file locking and byte/record retention are covered by unit
  tests.
- The workbench exposes an initial Trends & alarm history editor with URI filtering, bounded trend
  preview, source-ordered samples, alarm events, availability counters and explicit unavailable,
  degraded, empty and bad-quality states.
- Recipe workflows, power-loss integration proof, richer engineering charts and signed audit
  context remain incomplete.

### HMI and workbench

- Portal, project view, inspector and task cards
- The [project tree](guides/project-tree.md) separates **Devices** (runtime tasks, program calls,
  connections and project tools), **POUs** (programs, library declarations and data) and **HMI**
  (screens and faceplates). Modules contribute through the workbench SDK. Search covers folded
  nodes and all available views. A program call and its definition open the same editor.
- Logic 0.15.6 enforces one named PRG, FC or FB per project source on write. **Add → Import POU**,
  `mythosctl import-pou` and MCP `import_logic_pou` take the name and language from ST or
  PLCopen XML and refuse overwrites. Saving must preserve the object's name and kind. Opening
  an older project leaves its files alone. Multi-declaration sources require manual separation
  before saving. Automatic migration remains unavailable.
- Logic 0.16.0 adds **Rename** (F2) to stored program and library definitions and program calls.
  The IDE previews the file set, data block instances and engineering aliases. The same operation
  is available through `mythosctl rename-pou`, the Logic REST route and MCP `rename_logic_pou`.
  The service resolves references in ST, LD, FBD and SFC. The host checks the reviewed revision,
  stages files and rolls them back on an install failure. Task assignments and FB instance types
  follow the rename. Published wire addresses, released HMIs and running builds stay in place.
  A new build and load is a separate operation. Case-only spelling changes use the same staged
  move, including on case-insensitive filesystems. Ambiguous legacy declarations are refused.
  No power-loss recovery guarantee is made for the multi-file move.
- Logic 0.17.0 adds [Find references](guides/project-tree.md#finding-direct-references) to
  stored POU definitions and resolved task calls. Viewers can use Shift+F12 in the IDE,
  `mythosctl find-references`, `GET /api/v1/projects/<id>/logic/pous/<name>/references`
  or MCP `find_logic_pou_references`. The report covers direct references in saved ST,
  LD, FBD and SFC sources, configured tasks and FB data blocks. Nested instance calls,
  transitive dependencies and live state are outside this lookup. A case-only rename
  now follows assigned programs and qualified reads while retaining published wire keys.
- Logic 0.24.0 adds CODESYS-style function block parameters (`VAR_INPUT CONSTANT`),
  hide/show unused pins in LD and FBD, and a clean canvas layout across LD, FBD
  and SFC. Function blocks declare compile-time parameters in ST
  (`VAR_INPUT CONSTANT`) or PLCopen TC6 (`<inputVars constant="true">`); local
  instances override them via ST named initialiser lists or TC6 `<structValue>`
  without editing the FB source, while the compiler refuses runtime writes,
  call-site writes and retention on constant parameters. LD and FBD omit hidden
  unused optional pins in TC6 XML with preserved `urn:mythos:logic:hidden-pins`
  metadata to avoid false drift warnings while keeping wired, power and sole
  outputs protected. All element property forms move out from underneath networks
  and SFC charts into **Inspector → Properties**, paired with floating on-canvas
  `P` (Parameters), `+N` (Pin visibility) and right-click context popovers and
  double-click inline operand editing. Instance Data Blocks (`VAR_EXTERNAL`)
  continue to use FB declared defaults until Data module per-block initial values
  are implemented.
- Logic 0.23.1 adopts compact TIA Portal straight-pin layout in LD and FBD.
  FBD lays out blocks on the 10-unit TC6 grid with 30 px pin spacing and
  stretches receiving inputs for nested subtrees so every operand, nested block
  and assignment wire stays horizontal. LD aligns block power pins on the rung
  line and expands paired rows to 30 px whenever an external variable tag
  attaches, keeping data wires horizontal without overlapping tags or live
  readouts.
- Logic 0.23.0 standardizes IEC 61131-3 vector symbols across the LD, FBD and SFC
  canvases, instruction palettes, favourites toolbars and moving-branch previews.
  Contacts, coils, blocks, directional variable tags, jumps, returns, labels,
  folded-corner comments, LD junction/fork nodes, connected SFC transition stems
  and tinted qualifier action blocks share token-based light and dark styling
  while preserving live power, force and fault states.
- Logic 0.22.2 separates LD data pins from power paths when disconnecting wires.
  LD filters incompatible drop targets and branch joins. Escape works directly
  after clicking Disconnect or Move branch in LD and SFC. SFC shows the contents
  of moving paths on request. FBD previews the chosen pin and explains missing
  destinations. Program and library editors mark [open connections](guides/logic-diagrams.md#route-a-branch)
  as unchecked drafts until routing ends.
- Logic 0.22.1 shows a single [moving path](guides/logic-diagrams.md#route-a-branch)
  in LD and SFC. The original instructions and their links return on cancel.
  LD contacts and calls follow the mouse during a reorder. Branch handles and loose
  wire ends follow the pointer, including when reconnecting FBD pins.
- Logic 0.22.0 adds [FBD wire editing](guides/logic-diagrams.md#reconnect-an-fbd-wire)
  in programs and library bodies. Move a source to a free input or redirect a single
  assignment, jump or return to another output within the same editable network.
  The layout reserves space for assignments from nested blocks. The editor excludes
  occupied inputs, loops and known type conflicts. Check the
  program after moving a wire because the old pin may require an operand.
  LD, FBD and SFC share keyboard wire selection. LD groups crowded draft symbols,
  and SFC keeps condition text clear of the preview line.
- Logic 0.21.0 adds [open LD and SFC branches](guides/logic-diagrams.md#route-a-branch)
  in the program and library editors. Drag or tap to choose the endpoints, move a branch
  with its contents, or disconnect one edge. A draft stays local to the editor. A serial
  connection can only reconnect its original sockets. Jump targets keep their own editor.
- Logic 0.20.0 adds [Fn and diagram editing](guides/logic-diagrams.md). LD and FBD share a call
  picker with ST and SFC inline ST. LD has contact path selection, drag and tap controls. SFC
  distinguishes alternative from simultaneous branches. MCP `get_logic_diagram` and
  `edit_logic_diagram`, HTTP and `mythosctl diagram` read, preview, check and save bounded
  changes to saved LD and SFC programs. The tools return probe mappings for monitoring.
  They do not edit library bodies, deploy, control a running program or collect scan history.
- Logic 0.19.0 and Data 0.3.5 contribute a [mixed project tree](guides/project-tree.md#mixed-project-folders).
  Nested folders organize PRG, FC, FB, interface, GVL, DUT and DB objects. Add, drag and drop, keyboard move,
  rename and empty-folder removal share the revisioned metadata used by `mythosctl folders`
  and MCP. Folder moves preserve source identity and deployment state.
- [Library Manager](guides/project-tree.md#library-manager) and `mythosctl library` list, inspect,
  check, install and remove pinned source ZIPs. Folder export checks saved FC/FB copies in
  ST, LD, FBD and SFC with optional dotted namespace and explicit versioned dependencies.
  PRGs, user types and DBs are shown as exclusions. Export also supports named GVLs,
  interface pin contracts and dotted package namespaces. General NAMESPACE/USING syntax,
  remote feeds and compiled libraries remain unsupported.
- Logic 0.19.0 supports [ST interface contracts and named global lists](guides/project-tree.md#interfaces-and-global-variable-lists)
  through Add, Table/Script, the Library editor, import-pou, library source/update/validate
  and the existing Logic API and MCP tools. One ST FB may implement one pin contract.
  GVLs share data within one runtime through the existing data-block handover. Methods,
  dynamic dispatch and automatic cross-runtime sharing remain unsupported.
- [Variable Explorer](guides/project-tree.md#variable-explorer), `mythosctl runtime PROJECT ID monitor`
  and `watch_runtime` expose loaded system/task metrics and paged variable snapshots.
  VM 0.6.2 reports the last call per user FC in each completed scan after a rebuild.
  Composite arrays expose member paths such as `bank[2].Opened`. Detailed call history remains unsupported.
- Verification for library scopes and monitoring at `2b513488` passed Windows GNU Clippy,
  formatting, Clippy, 1,715 Rust tests with 0 failures and 6 ignored across 173 binaries,
  1,443 frontend tests in 102 files, typechecking and production builds. The pinned CLI
  test at `24b57003` covered two projects, a GVL-only dependency, shared runtime data,
  conflicting writers, private array members and project isolation. With the 12 updated
  editor images at `b17f7ba8`, Chromium 159 passed 837 checks including 46 visual
  comparisons. Physical devices and native Windows execution were not measured locally.
- Project View has a centralized **Add to project** drawer available from the toolbar, Project
  menu, and Project Tree header. It groups the implemented project object families by category,
  exposes the object type before the name is entered, offers folder placement for Logic and Data, and keeps
  the flow responsive at phone widths with keyboard focus trapping, Escape, backdrop close and
  focus restoration. Field connections create a core-owned draft, retain the requested name, and
  open their editor from the drawer. Logic presents one executable **Program (PRG)** with ST, LD,
  FBD or SFC as its language. **Function (FC)** and **Function Block (FB)** use the same Logic
  drawer command and support ST, LD, FBD and SFC library sources. ST declarations are stored as
  `.st`, graphical declarations as PLCopen TC6 `.xml`, then opened in the Library editor. They are
  not standalone `ProgramEntry` objects. Every ST, FC and FB source now has a dedicated Variables
  panel above its executable body or graphical canvas. Engineers can switch that panel between a
  structured Table mode and an IEC declaration Script mode. The [compact panel](guides/project-tree.md#variable-declarations-and-monitoring)
  folds into a single toolbar on desktop, filters by name, type or section and supports
  keyboard row navigation and resizing. ST programs put values and bindings in Monitor.
  Graphical programs keep the same compiled monitor above their canvas.
  FC return, input, output and internal
  rows are kept in the interface, while an FB's `VAR` rows are labelled as static instance state.
  Graphical sources expose the sections currently supported by the graphic compiler and preserve
  `VAR_IN_OUT` or `VAR_TEMP` sections read-only with an explicit unsupported status. The ST program
  editor contains executable logic only and composes declarations back into the stored source on
  save or check. Library ST sources keep their full IEC text editor for source diagnostics, while
  the Variables panel stays synchronized with the same declarations. Runtime tasks appear in
  Devices and are edited in the Runtime editor. The drawer delegates runtime, data, screen and
  faceplate type creation to their modules. Add instances under a released faceplate type.
- Light and dark themes. Every text colour meets WCAG 2.1 AA in both: `tokens.test.ts` checks the
  token pairs drawn as text. The browser e2e checks each screen it photographs with axe-core
  (WCAG 2.1 A and AA), in each theme the screen can be drawn in (the sign-in page has only the
  light one), and every check passes. Fields are drawn on the theme's surface: the dark theme no
  longer puts its light text on the browser's white.
- Responsive pane state with named strips. At 1024 pixels or less, task cards and the inspector
  start collapsed. At 720 pixels or less, the tree also collapses. Desktop visibility is restored
  on return to a wide viewport. [Chromium evidence](../docs-site/panes.html) covers the Audit
  ledger fixture in light and dark themes.
- Keyboard operation from the Portal through the tree and an editor to the inspector. The browser
  e2e checks it with the keyboard alone. Every list a click selects in is one stop in the Tab order:
  the project tree with the modules' nodes, the Portal's projects, the tag table, Devices &
  networks, a connection's tags not read, and the inspector's problems. In each, the arrows, Home
  and End move, Space selects, and Enter opens. In the tree, the right and left arrows also open,
  close and move by level. The inspector's tabs and the editor bar's tabs are one stop each, and
  the arrows move between them. An editor tab closes with Delete, and focus stays in the editor bar.
- A visual regression set. The browser e2e draws twelve screens at 1440×900 and at 1024×768, in
  each theme the screen can be drawn in, and compares each with the picture kept of it in
  `frontend/e2e/visual/` (46 pictures).
  - The screens are the sign-in page, a connection's form, the tag table, the HMI screen editor,
    its preview, the operator runtime, the LD, FBD and SFC editors, a faceplate type, its
    diagnostic popup, and Settings → Users.
  - A picture is a quarter of the screen's size. What changes from run to run is covered in
    magenta before the picture is taken: live values, clock times, dates, process ids, and the
    device port the run is given.
  - At 1024×768 the same screens are also checked for a control past an edge.
- HMI screen authoring and release. The screen editor keeps a 100-step undo and redo history per
  screen for the session, in which a drag or a resize is one step. It selects several elements
  with Shift-click or Ctrl+A, moves a selection as a group that stops whole at the canvas edge,
  resizes with a corner handle or Shift+arrow keys, and duplicates, cuts, copies and pastes
  elements between the open project's screens. Align and distribute tools are available. Every
  position and size stays on the 8-unit grid, and elements that the workbench cannot draw are
  never selected, moved or dropped. An element whose box is too small for what it draws says
  `CUT OFF` in the editor, the preview and the runtime (HIG §6.4). **Preview** shows the open project's draft screens full
  window, unsaved edits included, as the operator runtime draws them. It uses the runtime's words
  for the link and the controller, and live values. A blue banner says it is a non-actuating
  preview of the draft and gives the screen's save and release state. No field offers a write.
  Escape or **Exit preview** returns to the editor.
- The HMI screen workspace fits both axes and offers manual zoom, pan and a dot grid.
  The selection controls which arrangement tools are visible. The toolbox supports dragging
  onto the canvas, and Insert works with the task cards collapsed. With no element selected,
  the Inspector offers a list of drawable elements. With a selection, the binding and
  geometry appear together. The canvas has separate desktop and narrow Inspector sizes.
  Navigating the view leaves the draft, history and release unchanged. An unsaved screen
  participates in the project-close warning even after its editor tab closes.
  At `4c6f5322`, `./scripts/check.sh --all` passed 1,689 Rust tests with 0 failures and
  6 ignored across 173 binaries, plus 1,413 frontend tests across 98 files, lint and builds.
  After replacing fixed sign-in delays in the browser test, Chromium at `2bbb4a36` passed
  787 checks including all 46 visual comparisons and a 390 px canvas and Inspector check.
  A separate simulator run covered 320 to 1,440 px. Touch hardware remains unverified.
- HMI module and UI 0.1.5 add **Compile** next to **Preview**. Engineers can compile a
  saved draft or released screen without changing either one. `mythosctl hmi` lists screen
  IDs and compiles the selected view. `POST /api/v1/projects/{id}/hmi/screens/{screen}/compile`
  and MCP `compile_hmi_screen` expose the same operation. The compiler checks dimensions,
  handles text, I/O fields and the placed view of a resolved faceplate, and reports unbound
  fields separately from URIs absent from the controller catalog. The reader requires all
  nonempty URIs to resolve at the target. See the [operator guide](guides/portable-hmi-screens.md).
- The operator runtime is a kiosk (SYS-REQ-085). **Start runtime** fills the screen. When the
  browser leaves the full screen (Escape), the runtime stays and offers **Full screen** again. On
  a controller with accounts, the browser session is locked to operator actions while the runtime
  is shown (`POST /api/v1/auth/lock`), and it cannot change its account's password or tokens.
  **Exit runtime** asks for an engineer's or an administrator's sign-in. The workbench then runs as
  that account, and the locked session ends. A second tab of a locked session, or an address other
  than the runtime's, shows only a locked screen. The lock is the controller's, not a browser lockdown: a site that wants no
  browser chrome at all also runs the browser in its own kiosk mode. A session still ends 12 hours
  after sign-in, in the runtime or not.
- Released I/O fields use a keyboard-accessible confirmation dialog with a reason. The PC host
  checks the active project, field binding, public read/write access, poll health and force state.
  The module (0.1.3) runs the portable intent check for up to 128 bound fields per screen.
  The controller records attempts and results and waits for driver confirmation. The next
  telemetry sample supplies readback. See [operator instructions](../docs-site/hmi-writes.html).
- Faceplate library. The **Faceplates** section of the project tree lists the open project's
  faceplate types with their release state, and the instances placed from each. The type editor
  edits a type's draft: its name, the members of its STRUCT UDT, and what each view (P&ID symbol,
  summary card, diagnostic popup, alarm) presents, as a key, a UDT member, read-only or read-write
  access, and a unit. **Release** gives the saved draft a new version. The instances that follow the
  type draw it from then on, and the release names the frozen instances it left on their versions.
  The instance editor follows the released version or freezes the instance to one, and binds to
  each key the version presents a tag that a connection or a program of the project provides. A
  screen places an instance as a **Faceplate** element, drawn as its summary card or its P&ID
  symbol. The editor, the preview and the operator runtime draw the version the instance draws,
  with the live value of the tag bound to each key, and say why when they draw nothing: no
  instance chosen, one the project does not have, a type never released, a view that version does
  not present, or a library whose last reading failed. A faceplate only reads. An instance has no
  draft: its save is announced on the telemetry stream (`FACEPLATE_INSTANCE_SAVED`), and an open
  runtime draws it at once. In the runtime and the preview, a faceplate whose version's diagnostic
  popup presents at least one key offers **Details**: a modal, read only, listing each key of that
  view with its UDT member, the tag bound to it, its value, quality and time, and the key's access.
  It follows the library while open. A faceplate whose version's alarm view presents a key counts
  the alarms of the tags bound to it in a line under its name, as the alarm banner counts them and
  from the same report, and in the runtime and the preview offers **Alarms**: a modal, read only,
  listing each alarm defined on those tags with its severity, state, quality and time (HIG §8.3).
  An alarm is acknowledged in the banner. Module UIs read the banner's report through the
  workbench SDK (`host.alarms`).
- Custom confirmation dialog for the critical project and plant actions
- Active HIG and UIUX contract in `docs/hig/` covering shell regions, module contributions,
  quality states, accessibility and proof receipts
- Settings now uses grouped navigation for General, Connectivity, Runtime and System, with a
  breadcrumb and section summary above one focused content surface. At 720 CSS pixels and below,
  the navigation becomes an Escape/backdrop-dismissible drawer. The drawer moves focus to its close
  control, traps the navigation context, and restores focus to the menu trigger on close. Multi-field
  edits for Node, Account, Pairing, Modules, Users and Updates use the reusable `SettingsEditDrawer`.
  It keeps page context visible, owns local draft state, traps focus, closes through Escape, backdrop
  or its close control without saving, restores focus, locks body scrolling and fills the viewport on
  small screens. The [HIG visual gallery](../docs-site/hig.html) shows this information architecture,
  the editing drawer and confirmation dialog, state vocabulary, tokens and responsive examples.
- The Settings edit-drawer slice was verified locally with `./scripts/check.sh --all` at 1,641
  Rust tests passed, 1,337 frontend tests passed, typechecks and production builds passed. The
  browser E2E gate completed with `ALL CHECKS PASSED` on Chromium 159, including axe-core in both
  themes, no-overflow checks, and the Settings Users visual regression set at 1440x900 and
  1024x768. Page validation passed for 113 HTML pages with 5,896 links and assets.
- The follow-up Settings drawer polish keeps the same interaction contract while standardizing
  HIG token spacing, field/control sizing, contextual drawer labels, CTA hierarchy and the sticky
  action footer across Node, Account, Pairing, Modules, Users and Updates.
- Dependency-free GitHub Pages documentation site source in `docs-site/`, with checked-in
  screenshots and a verification chart. The Pages workflow publishes it from `dev` to
  <https://firmansyah-co.github.io/mythos/>.

## Partial or intentionally incomplete

| Area | Current state | Next required slice |
| --- | --- | --- |
| Signed runtime artifacts | MLAR checksum and target/resource validation exist. Runtime instances enforce monotonic revisions with persisted active/known-good PC metadata. The host verifies Ed25519 `artifact_auth` records against a versioned trusted keyring before module start. Artifact Security Settings, REST, MCP and `mythosctl` can generate or administer public keys, require signed-only activation and sign a project's runtimes with an explicit monotonic revision. The signed program trial uses local signing, two slots, repeat verification and recovery on the controller. | Verify the portable selector on physical flash and extend external signature lifecycle coverage |
| PC runtime adapter | VM module 0.6.2 uses the portable lifecycle and honors the MLAR instruction budget. The host validates revisions and signatures and keeps active and known-good metadata. | Compare full PC and firmware traces and verify embedded recovery on a physical target |
| HMI portable core | Single-screen MHMI v1 artifacts load in the portable core. The desktop renderer and authorized write path continue to use the released project. | Add a display adapter, navigation, signed transfer and physical board conformance |
| Alarm host integration | Persistence, atomic rollback on storage failure, quality mapping, UI, scanner-owned physical-tag evaluation and monotonic event sequence numbers exist. Runtime TEXT tags still use a telemetry fallback, and delay timing uses a host monotonic clock while signed audit context remains incomplete. | Complete TEXT source handoff and full signed audit trail |
| Tag visibility | Logic checks expose public, local and protected metadata. | Add visibility to all binding wire structs without breaking legacy artifacts |
| Quality and simulation modes | Each I/O connection explicitly declares `physical_hardware` (default) or `manual_simulation`. Engineer-only typed sample injection writes `UNCERTAIN_SUBSTITUTE` with `SIMULATION_ACTIVE`, blocks physical writes, and records an audit attempt/result. Disconnect and driver failure never switch modes. | Add HMI controls and scenario persistence. Simulation remains host-side until an embedded device agent supports the same contract |
| HMI controls | Runtime fields offer guarded operator writes only for active, online, GOOD, non-forced tags with `READ_WRITE` metadata. The controller verifies a released field, requires a reason and records the target and result. Results distinguish confirmed, unknown and refused writes. | Add server-side range/interlock policy and portable embedded intent execution |
| Write audit integrity | Operator write attempts and outcomes are persisted in a durable SHA-256 hash chain and exposed through REST, MCP and the Audit ledger editor. The chain is tamper-evident but unsigned, bounded to 16 MiB or 100,000 records, and has incomplete lifecycle coverage. New audited actions fail closed at the quota. Engineers can archive and rotate the validated ledger through `POST /api/v1/system/audit/rotate`, which preserves a byte-for-byte archive and starts a continuity record. | Add external signature or trust anchor and lifecycle coverage |
| Historian and trends | Scanner-sourced bounded durable samples, CRC recovery, retention quotas, REST/MCP query and an initial trend/alarm-history workspace exist. | Add power-loss integration proof, overflow-focused UX, richer engineering charts and recipe workflows |
| Data blocks | Tier-one intra-runtime handover is implemented. | Cross-runtime and cross-device publication after security foundation |
| Project Add taxonomy | The shared drawer creates executable PRG objects and FC/FB library declarations in ST, LD, FBD or SFC. Graphical library declarations persist as PLCopen TC6 XML, are checked with the compiler, and open the editable LD, FBD or SFC canvas with undo, palettes, network/chart editing and a collapsible XML source. ST program and FC/FB library declarations use Variables panels with Table and Script modes, while the executable or graphical body remains separate. The graphical editor supports `VAR_INPUT`, `VAR_OUTPUT`, `VAR` and FC return rows, and preserves unsupported `VAR_IN_OUT` or `VAR_TEMP` rows read-only. Device catalog/type selection, connection simulation-mode editing, HMI sub-screen/faceplate-kind choices, data alias/FB-instance choices, and library package import are not exposed there. | Complete the remaining owning-module forms and extend graphic compiler support for `VAR_IN_OUT` and `VAR_TEMP` |
| Product profiles and installer split | Partial. Separate runtime bundles, explicit Tauri startup, discovery, pairing, remote installs and managed server lifecycle are available on compatible controllers. A process health check does not establish PLC program state. | Publish the standalone IDE, add signed manifests, bare-host provisioning and OS boot policy |
| Microcontroller provisioning | The no-std VM verifies program signatures and exercises A/B recovery in emulators. Physical-board firmware, transfer and flash recovery remain unverified. | Add a target capability handshake, signed artifact transfer and board conformance before claiming provisioning |

## Not started for the supported product profile

- Recipe workflows, power-loss historian integration proof and richer historian analytics
- Full HMI graphics, and writes from a faceplate
- Field-device discovery and a broad device catalog
- ESP32-class device agent and durable program slots on physical flash
- Encrypted backup, restore and schema migration workflow
- Complete IEC 62443 security hardening
- Published release feed and installers for the supported matrix

These are tracked in [the product-complete plan](roadmap/product-complete-plan.md). Do not describe
the product as product complete until every required milestone exit gate passes.

## Maintenance rules

- Update this file in the same pull request as a product behavior change.
- Record exact test counts and the verification commit. Do not copy old counts forward.
- Mark a feature as partial when any host adapter, persistence, authorization or UI path is missing.
- Keep removed designs marked as superseded. Do not silently restore fictional modules or routes.
- When a route changes, update the route definition, policy table, MCP tool, tests and this file.
- When a decision changes, update [DECISIONS.md](DECISIONS.md) and the affected ADR.
