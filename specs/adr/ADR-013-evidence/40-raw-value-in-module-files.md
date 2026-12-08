# 40. serde_json's raw-value key in the files a module reads; a retain file not read is said

Branch `fix/raw-value-scanner-for-modules`, cut from `dev` at `ddcd1eb`; commits `ff254d1`,
`3405342`, `592cb1e`, `f45aa57` and this note. It follows #208 (the door) and #211 (the core's
files).

**Why.** serde_json's `raw_value` feature is on in every server build and every release module
build (cargo unifies it through axum). With it, `{"$serde_json::private::RawValue": "<json>"}`
read into a `serde_json::Value`, or a field of that type, becomes the value its string holds.
Request bodies pass the core's door and the core's own files are checked where they are read;
the files a service module reads from disk were not.

**What.**

- The scanner (`Scanner`, `holds_raw_value_key`, `refusal_words`, `refuse_in_file`) and its
  unit tests move unchanged to `mythos_module::raw_value`. The core keeps the body-stream
  wrapper and the middleware and re-exports the rest; no caller's path changed. `mythos-module`
  has no axum or tokio-stream dependency; its tests take `raw_value` as a dev-dependency.
- Every project file a service module reads from disk is checked before it is parsed, and a
  file holding the key is refused with words naming it, the way that reader already says that a
  file does not read:

  | Reader | File | Holds a `Value` | Now |
  | :--- | :--- | :--- | :--- |
  | `plugins/logic/src/lib.rs` `load` | `logic/programs.json` | yes, `OutputBinding.safe` | refused, 500 |
  | `plugins/logic/src/lib.rs` `read_project` | `data/blocks.json` | no | a problem of the project |
  | `plugins/logic/src/runtimes.rs` `load` | `logic/tasks.json` | no | refused, 500 |
  | `plugins/logic/src/packages.rs` `load` | `logic/packages.json` | no | refused, 500 |
  | `mythos-logic-package` `json_value` | a package's `manifest.json`, `checksums.json` | parsed as a `Value` | already refused by its `KeysOnce` walk; unchanged |
  | `plugins/hmi/src/screens.rs` `read` | `screens/{draft,active}/screens.json` | yes, `canvasData` | refused, 500 |
  | `plugins/hmi/src/faceplate.rs` `read_list` | `faceplates/{draft,active}/types.json`, `faceplates/instances.json` | no | refused, 500 (`FaceplateError::Unreadable`) |
  | `plugins/data/src/lib.rs` `read_blocks` | `data/blocks.json` | no | refused, 500 |

  The files that cannot hold a `Value` are checked anyway, so every project file a module reads
  follows one rule. `plugins/hmi/src/udt.rs` reads no file (a `UdtDefinition` is read inside
  the faceplate types). The data module's type files are Structured Text, not JSON. The other
  `serde_json::from_*` calls in `plugins/` and `crates/mythos-module` read a request body that
  the module's protocol reader already parsed (`from_value(call.body)`), a configuration the
  core sent, or a protocol line between the core and a module; none of them reads a file.
- A body sent to a module route reaches the module through `project_route`/`global_route`
  (`crates/mythos-core/src/api/services.rs`), which read it as `Bytes` behind the
  `raw_value::refuse` layer of `create_router`, so it has passed the door. No second door is
  added.
- A retain file that cannot be read, is of no form known or holds the key was logged while the
  load answered a warm start. `RetainStore::read` now gives `Kept::Unread` with words naming
  the file, and the runtime's entry in `changes.runtimes` carries them as `retain_unread`
  (null otherwise). The wire change is one new field; `save_runtimes_config` says it.
- `DeviceCatalog::from_json_str` had no caller, test or otherwise, and is removed with
  `CatalogError::Json`, which only it made.
- logic 0.15.3, data 0.3.2, hmi 0.1.1 (Cargo.toml, Cargo.lock, each UI's package.json, the
  data module's pinned version test).

**Tests.** One per guarded reader, each writing the key into that file, asserting the refusal
names the file, and reading the same content without the key:
`a_programs_file_holding_serde_json_s_own_key_is_refused_naming_it`,
`a_blocks_file_holding_serde_json_s_own_key_is_a_problem_of_the_project_naming_it` (logic),
`a_task_configuration_holding_serde_json_s_own_key_is_refused_naming_the_file`,
`a_packages_json_holding_serde_json_s_own_key_is_a_500_naming_it`,
`a_blocks_file_holding_serde_json_s_own_key_is_refused_naming_it` (data),
`a_screens_file_holding_serde_json_s_own_key_is_refused_naming_it`,
`a_faceplate_file_holding_serde_json_s_own_key_is_refused_naming_it`. They assert what the
scanner finds, so they hold whether or not the test build has `raw_value`. End to end, in
`mythos-module-tests` (which has the feature):
`a_programs_file_holding_serde_json_s_own_key_is_refused_by_the_module_naming_it` (GET of the
list, GET of the program and POST build each answer 500 naming the file) and
`a_retain_file_holding_serde_json_s_own_key_is_not_read_and_the_load_says_so` (`retain_unread`
names the file, and the RETAIN counter starts from 0, not from the 42 the string holds). In
the existing `a_retain_file_of_today_is_given_as_before…`, `retain_unread` is null.

**Seen red.** With `refuse_in_file` made to return `Ok` (`if false && …`), all seven module
tests failed; the programs.json one failed at `unwrap_err` because the file was read. With
the logic module's `load` guard taken out and `retain_unread` never set, both end-to-end tests
failed; the logic module then answered `"outputs":[{"safe":3,…}]` for a file whose text shows
an object, and the load answered `"retain_unread":null`. Every mutation was reverted, and the
two end-to-end tests pass again.

**Run by the author.** `cargo fmt --all --check`: exit 0. `cargo clippy -p mythos-module -p
mythos-core -p mythos-logic -p mythos-hmi -p mythos-data -p mythos-module-tests --all-targets
-- -D warnings`: exit 0. `cargo test -p mythos-module -p mythos-logic -p mythos-hmi -p
mythos-data`: 34, 130, 9 and 23 passed. `cargo test -p mythos-core`: everything passed except
two `pairing_tests` that need the module binaries; after `cargo build -p driver-modbus -p
mythos-runtime-vm`, `pairing_tests` passed 6 of 6. The three module-tests named above passed.
`win-clippy.sh`: GREEN, 21 crates. The rest of `mythos-module-tests` and the frontend were not
run on this machine (loaded and throttled); CI is the wide gate.

**Left.**

- LIVE: the workbench does not show `retain_unread`. `programs.ts` still writes "Its RETAIN
  variables start from the values kept for them" for a warm start that read none.
- ~~LATENT: the core reads a module's stdout (answers, events, `--manifest`) into `Value`s
  without the scanner. A module of ours has no source for the key once what it reads is
  checked, but a third-party module could.~~ Closed below, "A module's output".
- The first keep after an unread retain file writes the module's values over it, as before.
  The words in the answer and the log are all that is left of what the file held.

**Review of `97f73db`: CHANGES NEEDED, one defect, fixed in the next commit.** The words of
`retain_unread` said the RETAIN variables took their initial values; after an online change
they did not (the reviewer's run: `"start":"online","carried":2`, the RETAIN `total` from 52 to
55 beside words saying it was reset). The words now say only what is so in every start, "no
value kept was given to it", and the tool's description says what that means warm and online.
A retain path that cannot be read at all (a directory in its place) had no test (the
reviewer's mutation of that branch stayed green); `a_retain_file_of_an_unknown_form_gives_nothing`
now covers it. The reviewer's other mutations (a to e) went red by test name; the scanner was
found byte-identical after the move and no core call site lost its guard. The fix was not
reviewed again.

**Left from the review.** The first save after a retain file was not read overwrites it (LIVE,
older than this slice): what it held is lost but for the one answer and a log line; moving it
aside first is a follow-up. Closed by [`41-retain-aside-and-asks.md`](41-retain-aside-and-asks.md),
together with the third item of "Left" above: the file is moved aside, and never written over.


**Workbench: `retain_unread` shown (branch `fix/workbench-says-retain-unread`, logic 0.15.4).**
The LIVE item left above is closed. `RuntimeLoad` has `retain_unread`; where a load's result is
worded for a program (`describeStart`, the program editor) and for a configured runtime (its
"how it started" lines), the core's words are shown verbatim (`program-retain-unread`,
`runtime-retain-unread`), and the sentence never says the values kept were given: a warm start
says "The values kept for its RETAIN variables were not read, so none was given: every variable
starts from its initial value, RETAIN ones included."; an online change claims no reset, and its
variables that took no value of the running version are "each its initial value, as the values
kept were not read". Without the field, or with `null`, a load is worded as before, except one
correction found on the way: an online change no longer says such variables "started from their
initial values", since the VM lays the carried values over the initial and the kept ones
(`plugins/runtime-vm/src/lib.rs` `start`), so a RETAIN one has the value kept for it ("or a RETAIN
one the value kept for it"). The fake core answers `retain_unread` in the core's form
(`retainUnreadWords`: `RetainStore::read` over `refuse_in_file("the retain file", …)`).

Tests, by test id with `toBe`: `programs.test.tsx` (warm, online, and `null` as before) and
`runtime-load.test.tsx` (warm, online, and `null`). Against the parent commit's source the four
warm/online tests and the changed online sentence went red; the two `null` controls stayed green.

**A module's output (branch `fix/module-stdout-scanner-and-e2e-hygiene`, cut from `dev` at
`965e431`).** The LATENT item above is closed. What a module process prints is scanned before it
is parsed, as a body is at the door:

| Host-side parse | Reads | Now |
| :--- | :--- | :--- |
| `host.rs` `read_manifest` → `manifest_of` | `--manifest` output (`config_schema`, `profile` are `Value`s) | guarded: the module is a problem of the discovery, "its manifest is refused: " + `refusal_words()`, as a manifest that is not valid already is |
| `host.rs` `Session` reader → `read_responses`/`response_of` | each line a driver or runtime module writes (`Response.result`) | guarded: the line ends the stream, as a line that is not a response already does; nothing is taken from it, the waiting calls fail with "module <label> wrote a line that is refused: " + `refusal_words()` and the driver starts the process again as after any such end |
| `service.rs` `ServiceSession` reader → `read_outgoing`/`outgoing_of` | each line a service module writes (answers forwarded to a client, events' `data`) | guarded the same way; a forwarded request is answered 502 "module '<name>' did not answer: …" |
| `host.rs` `from_value` (hello, `start`, `describe`, `poll`) and `service.rs` `from_value` (greeting, `http`) | a `Value` taken from a line above | read after the line was scanned |
| `protocol.rs` `DataSupport::of`, `TaskSupport::of` | a manifest's `profile` | read after the manifest was scanned (or `module.json`, refused in the file since #215) |
| `serve.rs`, `service.rs` `from_str::<Request>` | the core's request, on the module's side | not module output |
| `mythos-core` `modules.rs` (`modules.json`, `module.json`, `checksums.json`) | files of the core | not module output; the package files are refused in the file (#215), `modules.json` is typed with no `Value` |

What the core sends a module needs no scan: the `Value`s of `Call` are a configuration (from a
file read with `refuse_in_file` or a body passed at the door), a write's or a force's value and an
HTTP body (bodies passed at the door), and module answers, now scanned; `params` and `query` are
`String` to `String` maps, read typed, where the key means nothing.

Cost: one pass of the byte scanner per line before the parse. Measured with a throwaway `Instant`
loop (release, 2000 lines each, three runs, on the throttled dev machine, so the ratio is the
figure that carries): an exchange answer of 100 samples (7.8 KB) scans in 67 µs beside a 102 µs
parse; 10 samples (0.8 KB) 8 µs beside 11 µs; 1000 samples (79 KB) 0.67 ms beside 1.06 ms. The
scan costs about two thirds of the parse it guards. A watch was not measured on its own (NOT
MEASURED); its answer is a line of the same kind.

Tests, each seen red with the reader parsing unguarded and green with the guard:
`a_manifest_printed_with_serde_json_s_key_is_refused_and_an_ordinary_one_is_read` (it also shows
the unguarded read takes the profile the string holds),
`a_response_line_with_serde_json_s_key_ends_the_stream_and_nothing_is_taken_from_it` (the answer
before is given, the keyed one and the one after are not; written out, all three are given),
`a_line_with_serde_json_s_key_from_a_service_ends_the_stream_and_nothing_is_taken` (a keyed event
and a keyed answer; written out, both events and the answer pass). End to end in
`mythos-module-tests` (feature on), with the existing `module-fixture` printing the manifest:
`a_module_printing_serde_json_s_key_in_its_manifest_is_reported_not_adopted`, red with the
manifest guard made `if false && …` (the module was adopted), green with it. No end-to-end test
of a serving line: the fixture prints only a manifest, and one that serves would be a new binary.

