# 39. A runtime command names its project; a save states whether its runtime runs

Pull request #212, head `1b1d2ed` plus this note. Stages S1, S2 and S6 of the work that began
with the "Left" of [`37-c8d-2.md`](37-c8d-2.md).

**What.** `RuntimeStatus.project`; six commands take `?project_id=` and are refused with 409
inside the lock when it is not the runtime's project (`runtimes.rs` `command`, `cold_start`);
the MCP tools take `project_id`, no new route or tool. Asks are numbered, and a driver whose
configuration differs from the one reporting drops the asks numbered before its start.
`DriverRegistry::create_for` gives a driver its project at creation; `start()` no longer reads
the active-project marker.

**Review.** First review: three findings (F1 a driver relabelled by the marker on a start in
place; F2 the last RETAIN save of the project before lost; F3 a Run asked before a save with
`run:false` overriding it, and a start in place losing Run and Stop), fixed in `c225d46`,
`77c4fe4`, `dbb7091`. Second review of `1b1d2ed`: ACCEPT. It executed, on a full server with
the VM module and the Modbus simulator: a Stop kept through a start in place after a write
timeout (never wrote 300) and through a module process killed; a Run kept the same way; a save
changing only a binding replacing a Stop; a Stop racing a save in four rounds, where every Stop
answered after the save's answer held. Negative control: with `put_back_asks` made a no-op the
start-in-place test failed with `mode "run" seen [Some(7), Some(300), Some(300)]`.

**Run by the author after the merge of dev.** `cargo test -p mythos-core --lib runtimes`: 60
passed. `--test raw_value_files_tests`: 7 passed. clippy clean. The full gate is CI's; the
machine was loaded.

**Left.**

- M1, LATENT, reproduced at driver level: a module update whose new driver starts inside the
  roughly 100 ms of another driver's start in place is taken for a save, and a Stop answered
  200 before it is dropped (`REVIEW (g) control stop; racing run`). Before `dbb7091` every
  start in place dropped a Stop. Fix direction: decide "same configuration" from the
  configuration the I/O runtime replaces, not from who reports.
- LATENT, not executed: an unchanged save with `run:false` keeps a Run asked earlier, while
  the workbench's words say it is loaded in STOP; a connection of `io.json` whose driver is
  `runtime:<module>` runs with no project; a new driver that fails after it reported takes the
  running runtime's asks with it (older than this slice); for one exchange the old driver can
  answer an ask admitted for the new project.
- After the merge of #213 the project a command names is resolved to the directory it is
  stored as before it is compared (`stored_name`, unit test), so ids that differ only in case
  are one here too. Not executed against a loaded runtime.
- The workbench sent no `project_id` (done by the callers slice, below).
- Not run: Windows and macOS other than by CI; the workbench in a browser (it does not change).
- Closed by [`41-retain-aside-and-asks.md`](41-retain-aside-and-asks.md): M1; a connection of
  `io.json` whose driver is `runtime:<module>` (now refused); the old driver answering for one
  exchange an ask admitted for the new project.

## The callers (S4, S5)

Branch `feat/callers-name-their-project`, on #212's tip. Frontend only; logic 0.15.2 and data
0.3.1, each with its UI at the same version.

**What.** logic-ui and data-ui send `?project_id=<open project>` with every run, stop, force,
release and watch. A runtime is the open project's by the `project` the core lists it under
(compared exactly since the review: both are stored directory names, and two directories that
differ only in case are two projects); only when it lists none (`null`, or a core before the field) by the
controller's active project, as before. A 409 is shown in the core's words. A save that was not
applied says `why_not_applied` as the core gave it, or that the reason is UNKNOWN when it gave
none (four places said "the controller runs another project" for every `applied: false`). The
workbench opens a project by `project_id` (the file's `id` only from a core that gives none) and
shows `id_problem` in the overview and on the Portal's list. Settings → Runtimes shows each
runtime's project (UNKNOWN when not known) and names it only when it is known.

**Tests, each seen red on the slice's base with the new tests in place.** logic-ui
`commands-name-project.test.tsx`: 6 of 7 red (the 7th, a core with no `project` field falling
back to the active project, is a guard, green on both); the two UNKNOWN cases in
`programs.test.tsx` and `runtime-load.test.tsx` red. data-ui `block-live.test.tsx`: 3 red. ui-shell
`project-address.test.tsx` 2 of 3 red and `runtimes.test.tsx` 2 of 3 new red (the old-core
fallback and the 409 words are guards, green on both). The fake cores take `?project_id=` as
`CommandQuery::from_pairs` and `may_ask` do, word for word.

**Run.** `pnpm lint` 0; `pnpm test` 69 files, 1039 tests passed; `pnpm build` 0.
`scripts/e2e.sh` on ports 18431/15431: `VERDICT: PASS`, 395 checks. New in it: a Run from the
program editor leaves the page as `POST /api/v1/runtimes/Doubler/run?project_id=plant_a` and the
controller runs it, listed as plant_a's; a Stop naming plant_b is refused 409 in the core's words
and the program runs on; with plant_b open while a runtime of plant_a runs, plant_b's program of
that name is NOT LOADED, Run is not offered and says whose the runtime is, nothing is sent to it,
and a Run naming plant_b is refused in the core's words; Settings → Runtimes shows `plant_a` and
names it on Stop and Run. The first run failed five checks on the path shape alone (recorders
that took no query); fixed in the script, the second run is the one above.
`cargo test -p mythos-data --lib the_manifest_declares…` and `-p mythos-core --test
version_agreement_tests`: passed.

**Left.** The load plan of a configured runtime (`planLoad`'s `elsewhere`/`notKnown`, which says
what runs now and in which mode) still judges by the controller's active project, not by each
runtime's `project`: during an activation it may describe the other project's runtime (LATENT).
Not run: Windows and macOS other than by CI.

**Review of `7621b0d`: CHANGES NEEDED, small; fixed in the next commit.** (1) The workbench
folded letter case where the core compares stored names exactly: with `plant` and `Plant` both
stored it took the other's runtime as its own (probe `attributionOf(undefined,'plant','Plant')`
answered `mine`); now exact, with tests in logic-ui and data-ui. (3) data-ui said no loaded
runtime holds a block that another project's runtime held; it now says none of this project
does, with the test that the reviewer's surviving mutation (the per-runtime filter removed)
needed. (4) The e2e recorder counted only requests ending `?project_id=plant_a`; it records
every watch, force and release, and two checks require that none went out unnamed. (5) "The
controller runs another project" while it runs none now says it runs no project. Nine reviewer
mutations red, by test name, in the review. After the fixes: `pnpm lint` exit 0; `pnpm test`
69 files, 1042 tests passed; `pnpm build` exit 0; `scripts/e2e.sh` `VERDICT: PASS`, 395 checks.
The fixes were not reviewed again.

**Left from the review.** (2) A runtime the core lists with `project: null` falls back to the
controller's active project and is shown as this project's, though the core refuses every
command naming a project for it, Stop included (LATENT: production runtimes always carry their
project).

**The two items left above, closed (branch `fix/workbench-says-retain-unread`, logic 0.15.4,
data 0.3.3).**

- (2) A runtime listed with `project: null` is `unknown` in `attributionOf` (logic-ui) and
  `whoseRuntime` (data-ui), whatever the controller runs: nothing of it is shown as the open
  project's, and no Run, Force, Release or watch is sent to it. Stop stays offered, as while
  whose a runtime is is not known; it names the project, and the core's refusal is shown in its
  words. The reason given is the core's state, not the active project's: "the controller does
  not say which project runtime Line is of, so it is not taken as this project's" (program
  editor `runtime-project-unsaid`, the card's `runtime-status-why`, the titles of Run and Stop,
  the Unload question; data-ui's `live-none`). The fallback to the active project stays only
  for a list without the field (`listedProjectOf` answers `undefined`; data-ui tells `null`
  from absent the same way).
- (3) The load plan (`runningOf`, `modeAfter`, `planLoad`) takes `StatusView { runtimes, error,
  active, projectId }` and, for a list that names each runtime's project, says what runs now
  and its mode only from this project's runtimes: another project's runtime of the same id is
  not what the load replaces ("none: the controller runs no build of it", no mode now), one
  listed with `null` makes it "not known (…)", and one listed as this project's is said while
  the controller is said to run another. Whether the save is put in force now is still said by
  the active project, since the core applies a save only for it. A list without the field is
  judged as before.

Two existing tests rested on the old fallback (a Run sent to a runtime listed with `null` while
the controller runs the open project, program editor and card): they now assert Run is not
offered and keep the core's refusal in its words through a Stop. New tests: in
`commands-name-project.test.tsx` (program editor, card, `attributionOf`), `runtime-load.test.tsx`
(three load questions, by line with `toBe`) and data-ui `block-live.test.tsx` (two components,
`whoseRuntime`). Against the parent commit's source: 3 logic-ui attribution tests, 3 load-plan
tests and 3 data-ui tests red; the field-absent control (`a core that lists no project at all`)
green on both.

**Run (this branch, both entries above and evidence 40's).** From `frontend/`: `pnpm lint` exit
0; `pnpm test` exit 0, 69 files, 1056 tests passed; `pnpm build` exit 0. `cargo metadata
--locked` exit 0 after the version bumps. `scripts/e2e.sh` on ports 18441/15441: exit 0, `VERDICT: PASS`,
395 checks, none failed (no new check: the e2e loads no runtime listed with `null`, nor a
retain file that is not read). Not run: the Rust suites (nothing Rust changed but two
versions and the data module's pinned version test).

**Review of `8c7c690`: ACCEPT.** Ten mutations, each red by test name, none green. Its one
finding, acted on in the next commit: the Stop kept for a runtime listed with no project named
the open project, and the core refuses every command that names a project for such a runtime,
so the button could never take effect. That Stop is now sent naming no project (the core takes
it; Stop is the safe direction), and its title says so; the two tests that pinned the refusal
now pin `POST /runtimes/<id>/stop` with no query and no error, and went red with the query put
back. After it: `pnpm lint` exit 0, `pnpm test` exit 0, `pnpm build` exit 0. The e2e was run on
`05c5a15`, before this change, and not again: it loads no runtime listed with no project. Not
reviewed again.
