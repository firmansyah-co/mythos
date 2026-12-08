# 41. A retain file not read is moved aside; asks hold through a module update

Branch `fix/retain-aside-and-asks-through-a-module-update`, cut from `dev` at `1ef4ffe`. Core
only (`crates/mythos-core`), tests in `crates/mythos-module-tests`; no module version changes.
It closes items left by [`39-commands-name-their-project.md`](39-commands-name-their-project.md)
and [`40-raw-value-in-module-files.md`](40-raw-value-in-module-files.md).

**What.**

- **A. A retain file not read is moved aside (LIVE before).** The first keep after a load that
  did not read the file (`Kept::Unread`) wrote over it. Now, once the runtime's driver has
  started (after its outputs are claimed, so a start that fails moves nothing), the file is
  moved by a rename, in its own directory, to `<id>.json.unread-<UTC time>` (ISO 8601 basic
  form, no `:`; `-<n>` added while that name is taken; a name that exists is never written
  over; a directory in the file's place goes the same way). The store reads `<id>.json` alone,
  so the copy is never read as a retain file. `retain_unread` goes on to say where the file
  now is. When it cannot be moved, nothing is written over it: the driver keeps no file, and
  `retain_unread` and the log say why and that the RETAIN values are not kept on disk while that
  build runs. Beneath both, `RetainStore::write` writes only over nothing or a file that reads.
  The moment chosen is the load: the answer then states what was done, not what will be. A
  cold load reads the file too, only to find one that does not read: it gives nothing, as
  before, and a file that does not read is said and moved aside the same way (without that the
  write guard would leave a cold-loaded runtime keeping nothing). Wire shape: unchanged, the
  words of `retain_unread` are longer.
- **B. A module update inside a start in place (evidence 39, M1).** `RuntimeStates::started`
  decided "same configuration" against the driver reporting at that instant; between the stop
  and the start of a start in place none reports, so a new build of the same configuration was
  taken for a save and dropped a Stop answered 200 before it. It now compares with the newest
  driver of the instance started before it that the I/O runtime still holds: each driver's
  configuration is kept until the driver is dropped (`impl Drop for RuntimeDriver` →
  `RuntimeStates::dropped`), no longer only until its stop. Chosen over keeping the status
  entry through a start in place because the status is what every client lists and every
  command is compared against; the configurations are internal to `started`. The rules of 39
  hold, their tests unchanged.
- **C. One exchange of a replaced driver (evidence 39, LATENT).** Once another project's
  runtime of the same id has started and reports, a command naming that project is admitted for
  it, while the I/O runtime still exchanges with the driver it replaces until the swap. That
  driver now carries out nothing asked of the id (Run, Stop, a cold start, forces and releases,
  watches; `RuntimeStates::answers_for`, by the project of the one that reports). It cannot
  write outputs either way: its replacement's claim took them. Stamping each ask with a driver
  generation was not needed: a newer driver of the same project must take the asks (the rules
  of B), and the project is what decides whose an ask is.
- **D. An `io.json` connection with a runtime driver.** `IoConfig::validate` refused an id with
  the runtime prefix but not a driver `runtime:<module>`, which ran a program of no project.
  Refused now, naming the connection. `validate` is called on the user's `io.json` only
  (`IoConfig::load`, `IoManager::check_with` for `PUT …/io`, the plant's slice check); the
  reload adds the runtimes' connections (`connections_of`) after it, never checked by it.

**Tests, each seen red with its fix taken out and green with it.**

- Core, `runtimes.rs`: `a_retain_file_not_read_is_moved_aside_as_it_was_and_the_answer_says_where`
  (bytes intact aside, the next keep writes a new file, a second unread file goes to `-1` and
  leaves the first, a directory goes to `-2`), `a_retain_file_not_read_that_cannot_be_moved_aside_is_never_written_over`
  (every name taken: the words, no file to keep in, `write` refused, the file and the taken names
  untouched; a directory in place: refused, no panic), `the_time_of_a_move_aside_is_utc_with_no_colon`,
  `a_new_build_of_the_same_configuration_started_inside_a_start_in_place_is_no_save`,
  `a_driver_replaced_by_another_projects_runtime_answers_none_of_its_asks`. `io/config.rs`:
  `an_io_json_connection_whose_driver_is_a_runtime_module_is_refused_naming_it`,
  `a_stored_io_json_with_a_runtime_driver_is_refused_at_load`.
- `runtime_vm.rs` (the VM module, driver level, as the reviewer reproduced M1):
  `a_stop_holds_when_a_new_build_of_the_same_configuration_starts_inside_a_start_in_place`
  (Stop; `d1.stop`, `d2.start`, `d1.start`, `d1.stop`, 10 exchanges of `d2`: mode stop) and
  `a_driver_replaced_by_another_projects_runtime_carries_out_none_of_what_is_asked_of_it`.
- `runtime_api.rs` (full server): `a_retain_file_holding_serde_json_s_own_key_is_not_read_and_the_load_says_so`
  now also asserts the copy aside, its bytes, the words naming it and the new file;
  `a_retain_file_not_read_at_a_cold_load_is_moved_aside_and_the_values_kept_anew` is new. Every
  `runtime_api` test loads a project with runtimes, most with an `io.json`, so D's refusal does
  not touch the runtimes' own connections.

How red was seen: the fixes were taken out in place, the tests run, the file restored from a
copy and compared with `cmp`. With the old `started`, the write guard off, the move skipped
and the `validate` check off, the five core tests that cover them failed (the B test at
`statement.is_none()`, the D tests at the refusal, the two A tests at their words); with the
write guard alone off, the cannot-be-moved test failed at
`unwrap_err`. With the old `started`, `answers_for` always true and the move skipped, both
`runtime_vm` tests failed (M1: `mode: "run"` after 10 exchanges; C: plant_a's driver answered
plant_b's release, its program already put in STOP by plant_b's Stop) and the `runtime_api`
unread test failed (no file aside). With the cold branch alone off, the cold-load test failed
(no file aside). `the_time_of_a_move_aside…` and `a_driver_replaced…answers_none…` test new
functions and were not run against a tree without them.

**Run by the author** (on the final tree, after every mutation was restored):
`cargo fmt --all --check` exit 0. `cargo clippy -p mythos-core -p mythos-module-tests
--all-targets -- -D warnings` exit 0. `cargo test -p mythos-core`: 29 test binaries, 287
passed, 0 failed (module binaries built first: `cargo build -p driver-modbus -p
mythos-runtime-vm`). `cargo test -p mythos-module-tests --test runtime_vm`: 32 passed;
`--test runtime_api`: 28 passed. `win-clippy.sh`: GREEN, 21 crates. Not run here: the rest of
`mythos-module-tests`, the frontend, macOS and Windows test runs; CI is the wide gate (the
machine is thermally throttled).

**Left.**

- The workbench does not show `retain_unread` (evidence 40, LIVE, unchanged).
- A file made unreadable by hand while a runtime runs is not written over; each keep is refused
  and logged (every two seconds while the values change) until it is removed or the runtime
  is loaded again, which moves it aside.
- Between a load's read of a retain file and its move, a driver of the same runtime still
  running could write a new file that the move then takes aside (LATENT, not executed: it needs
  the file to become unreadable after that driver last wrote it).
- The other LATENT items of evidence 39's "Left" (an unchanged save with `run:false` keeping a
  Run; a new driver that fails after it reported taking the running runtime's asks) are not
  touched here.
