# 41. A retain file not read is moved aside; asks hold through a module update

Branch `fix/retain-aside-and-asks-through-a-module-update`, cut from `dev` at `1ef4ffe`. Core
only (`crates/mythos-core`), tests in `crates/mythos-module-tests`; no module version changes.
It closes items left by [`39-commands-name-their-project.md`](39-commands-name-their-project.md)
and [`40-raw-value-in-module-files.md`](40-raw-value-in-module-files.md).

**What.**

- **A. A retain file not read is moved aside (LIVE before).** The first keep after a load that
  did not read the file (`Kept::Unread`) wrote over it. Now, once the runtime's driver has
  started (after its outputs are claimed, so a start that fails moves nothing), the file is
  moved, in its own directory, to `<id>.json.unread-<UTC time>` (by a hard link and the removal of
  its old name since the review below, F6) (ISO 8601 basic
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
  driver now takes nothing asked of the id (Run, Stop, a cold start, forces and releases,
  watches), by the project of the one that reports: decided under the lock of each take since
  the review below (F1); at `ed3f8be` it was `RuntimeStates::answers_for`, read once before the
  exchange waited. It cannot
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
  `a_driver_replaced_by_another_projects_runtime_answers_none_of_its_asks` (replaced by F1's
  test below). `io/config.rs`:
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
  is loaded again, which moves it aside. See F7 below.
- Between a load's read of a retain file and its move, a driver of the same runtime still
  running could write a new file that the move then takes aside (LATENT, not executed: it needs
  the file to become unreadable after that driver last wrote it).
- The other LATENT items of evidence 39's "Left" (an unchanged save with `run:false` keeping a
  Run; a new driver that fails after it reported taking the running runtime's asks) are not
  touched here.

## Review of `ed3f8be` and its fixes

An independent review of `ed3f8be` (PR #217) gave **CHANGES NEEDED** (small). Its mutations 1 to 5
and 7 went red, each by a test it names; 6 and 8 stayed green. The two mutations its findings
describe as leaving every test green are the `impl Drop for RuntimeDriver` call removed (F3)
and the set-aside moved above the claim of outputs (F4). The test names for the red ones are in
the review and are not repeated here. Each finding below names the commit that closes it, the
test, and how the test was seen red. Every red was seen with the fix taken out in a copy of
`runtimes.rs` (or before the fix was written, for F2 and F8), and the file was restored from
that copy afterwards.

- **F1 (LATENT), `f39a247`.** `answers` was worked out once, before the exchange waited on the
  tag read and the module call, and the asks were taken later. If another project's runtime
  reported in between, its force, release, run, stop, cold start or watch was taken by the
  driver it replaced and carried out on the old project's program. Now each take decides whose
  the ask is under its own lock (`StatesInner::asked_of_another`): `wanted_for`,
  `take_cold_for`, `forcing_wanted_for` and `watch_wanted_for` give and take nothing when
  another project reports for the id, and `watch_answer` / `watch_failed` keep nothing then.
  `answers_for` is gone. Test (core, deterministic):
  `an_ask_admitted_for_another_projects_runtime_is_left_for_it_by_the_driver_it_replaces`. It is
  red when `asked_of_another` always answers false, which is the old unconditional take: plant_a's
  driver took plant_b's release. The ADR sentence "carries out nothing asked … in the exchanges
  it still makes" was not true as written: an ask the driver took before the other runtime
  reported was admitted for its own project, and it carries that out. The ADR and the feature
  reference now say that the driver *takes* nothing once the other runtime reports, and that it
  carries out what it took before that report.
- **F2 (LATENT, executed by the reviewer), `9900c16`.** Two drivers of one runtime read the same
  unreadable file. The second one's move failed with NotFound, so it kept no file for its whole
  run, and its words said "it is left as it was", which was false. `set_aside` now answers
  `Ok(None)` when nothing is there to move: the values are kept in the file's place as usual,
  and the words say the file "is no longer there (it was moved aside or removed after it was
  read, by another start of this runtime or by hand)", naming no place for it. Test:
  `a_retain_file_already_moved_aside_by_another_start_leaves_its_values_kept_and_says_so`. It
  was red before the fix with the reviewer's words: "could not be moved aside (No such file or
  directory (os error 2)), so it is left as it was".
- **F3 (missing test), `5efe2d1`.** `RuntimeStates::configurations_held` (doc-hidden, for tests)
  counts the configurations held for an id. The runtime_vm test
  `a_dropped_driver_s_configuration_is_let_go_and_a_later_change_is_a_save` starts real drivers
  from the registry. A save of v2 is started and thrown away, and its configuration is let go
  when it is dropped. The same save made again is compared with the running v1, so it is a save
  and the Stop asked before it goes. Nothing is held once every driver is dropped. With the
  `impl Drop` call removed the test is red:
  `(1, 2, 2, 3, "stop", 3)` where `(1, 2, 1, 1, "run", 0)` is expected. The Stop held because
  the new driver was compared with the one thrown away.
- **F4 (LATENT), `77e5a06`.**
  1. Test for "a start that fails moves nothing":
     `a_start_refused_at_the_claim_of_its_outputs_leaves_a_retain_file_not_read_as_it_was`
     (runtime_vm). Another runtime holds an output, so the claim fails after the file was read.
     The file is still in place byte for byte, and nothing is beside it. Red with the set-aside
     moved above the claim (the read of the file fails with NotFound).
  2. **Reachable.** `IoRuntime::add` (`io/runtime.rs`, the staging of tags) throws away a
     runtime driver whose `start` succeeded, and stops it before any exchange, when:
     - the tag bus is full (`capacity` is the SHM writer's `max_tags`; a runtime's published
       tags take slots like any connection's);
     - a published tag is already provided by another source;
     - the scanner has stopped, or the I/O runtime was shut down.

     `prepare` also stops a started driver when it declares a tag twice. That driver had already
     moved an unread file aside, and its stop wrote its initial values in the file's place. The
     next load gave those as kept values, which silently resets a totalizer. **Rule chosen:** a
     driver keeps nothing at its stop until an exchange with its module has completed since its
     start (`RuntimeDriver::exchanged`, set on an answered exchange and reset at each start). The
     rule is not "in RUN": a program loaded in STOP that the I/O runtime exchanges with holds its
     own values (those it was given, or its initial values after a file that was not read, which
     its load said). Test: `a_driver_thrown_away_before_its_first_exchange_writes_no_retain_file_at_its_stop`
     (runtime_vm). The driver is started and stopped with no exchange: no file is in place and the
     copy aside is intact. A driver that exchanges still keeps its values at its stop. Red with the
     check removed: the stop wrote the file.

     Left: the next load then finds no file and starts as at a first load, without words. The
     file is aside, and the earlier load's `retain_unread` and the log named it.
- **F5 (upgrade note, not changed).** A project whose stored `io.json` already names a
  `runtime:<module>` driver is now refused whole. The reload goes idle with "Field I/O
  configuration rejected…", and that project's field I/O and runtimes stop. `GET …/io` answers
  500, so the editor cannot load it; a corrected `PUT …/io` works. The workbench never offered
  such a driver: only a file written by hand or through the API holds one.
- **F6 (nit), `bb35eda`.** The aside name was checked and then taken by `std::fs::rename`, which
  replaces an existing file on Linux and Windows. A file now gets its new name by
  `std::fs::hard_link`, which is refused with AlreadyExists on Linux, macOS and Windows, so the
  next name is tried. Then its old name is removed; if that fails, the new name is taken back.
  A directory in the file's place, or a file on a file system without hard links, keeps the
  checked rename. No portable std primitive renames without replacing, and that residual is said
  in the doc comment and the ADR. The "every name taken" and "second file beside the first" tests
  go through the AlreadyExists branch, and both go red when that branch renames over the name.
- **F7 (not changed).** A file that becomes unreadable *while* the runtime runs refuses every
  later keep, including the one at stop. For the rest of that run only a log line, every 2 s
  while the values change, says so. The next load says it through `retain_unread` and moves the
  file aside.
- **F8 (nit), `56b15f9`.** At a cold load the words said the file "was not read, so no value kept
  was given", but a cold load gives none whatever the file holds. They now say "the RETAIN values
  kept in <file> were not read: <why>; a cold load gives no value kept in any case", followed by
  where the file was moved. The MCP description of `save_runtimes_config` and its pinned test say
  the cold case. They also say (F2) that `retain_unread` may report the file as no longer there to
  move. Test: runtime_api `a_retain_file_not_read_at_a_cold_load_is_moved_aside_and_the_values_kept_anew`
  asserts the cold words exactly at both ends and refuses "so no value kept was given". It was red
  before the change.

**Run on the fixes' tree** (`56b15f9` plus this evidence, which is text only), on a thermally
throttled machine with `nice -n 10 … -j 6`, one cargo job at a time:
- `cargo fmt --all --check`: exit 0.
- `cargo clippy -p mythos-core -p mythos-module-tests --all-targets -- -D warnings`: exit 0.
- `cargo build -p driver-modbus -p mythos-runtime-vm`: exit 0.
- `cargo test -p mythos-core`: exit 0, 29 test binaries, 288 passed, 0 failed.
- `cargo test -p mythos-module-tests --test runtime_vm --test runtime_api`: exit 0, with
  `runtime_api` 28 passed and `runtime_vm` 35 passed.
- `win-clippy.sh`: exit 0, "GREEN, 4 mythos crates checked or built in this run" (incremental).

Not run here: the rest of `mythos-module-tests`, the frontend, and the macOS and Windows test
runs. CI is the wide gate.
