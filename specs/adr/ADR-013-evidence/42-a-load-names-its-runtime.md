# Evidence 42: a load names its runtime

Branch `fix/cold-load-of-a-running-build`, logic 0.15.5. Found while reading the items left by
[`39-commands-name-their-project.md`](39-commands-name-their-project.md) ("an unchanged save
with `run:false` keeps a Run asked earlier, while the workbench's words say it is loaded in
STOP").

## The defect (LIVE)

The core's field I/O keeps a connection whose configuration is the one that runs
(`io/runtime.rs`, `report.kept`), whatever `?start=cold` says. That is by design and was
written in ADR-013 §2.5: "one the load leaves unchanged is not touched". The logic module's
build is a function of the saved program, so a Load of a program nobody changed sends the core
the very instance it runs. So in the workbench:

- **Load cold** of a build that already runs did nothing. Its question had said "Every variable
  starts from its initial value, RETAIN variables included, and nothing the running version
  holds is carried over", and afterwards the log said "was loaded" and the panel "The
  controller did not say how it started."
- **Load** of such a build did nothing either, while the question of a configured runtime said
  "It is put in RUN" or "It is loaded in STOP" from the instance's `run`: a runtime an engineer
  had stopped, or put in RUN by hand, stayed as it was.

Executed at the core before any change (a test written for it, the same `counter("v1")` saved
twice, the second time with `?start=cold`):

```
PROOF first load: {"failed":[],"kept":[],"restarted":[],"runtimes":[{"carried":null,"dropped":[],"initialized":[],"not_given":[],"retain_unread":null,"runtime":"counter","start":"warm","why":"no build of it was loaded"}],"started":["runtime:counter"],"stopped":[],"swapped":[]}
PROOF before the cold load: total 201, n 201
PROOF cold load of the same: applied true changes {"failed":[],"kept":["runtime:counter"],"restarted":[],"runtimes":[],"started":[],"stopped":[],"swapped":[]}
PROOF after the cold load: total 277, n 277, mode run
PROOF verdict: NOT restarted: n went on
```

The workbench half was read, not run, before the change: `build` in `plugins/logic/src/lib.rs`
takes the entry, its source and the project, and nothing of the moment.

## The change

A save can name the runtime it loads: `PUT /api/v1/projects/:id/runtimes?load=<instance id>`
(MCP `save_runtimes_config`, query `load`).

- The runtime named is loaded even when what is saved for it is the configuration it runs:
  replaced in place by the same build and started as a new build of it is. In RUN it is changed
  online, its values carried. Not in RUN it restarts warm ("the running build was not in RUN"):
  RETAIN variables from the values kept, every other from its initial value. With `start=cold`
  every variable starts from its initial value. In each case every variable forced in it is
  released, since the process that held the forces is replaced, and it is put in RUN or left in
  STOP as its `run` says, like a runtime the save changed (`RuntimeStates::started` gives such a
  start the standing of a statement).
- Every other runtime nobody changed is kept as before, `start=cold` or not: a save carries the
  whole of a project's runtimes, and a cold load of one must not restart the others.
- An id that is no instance of the body is refused with 400 and nothing is written.
- The workbench names the runtime only in a load that asks the engineer first: the program
  editor's **Load cold**, and the runtime editor's **Load** and **Load cold**. Their questions
  say that what is forced is released and which mode the runtime is in afterwards.
- The program editor's plain **Load** asks nothing, so it names none: a program that changed is
  changed online as before, and a build the controller already runs is kept. The editor then
  says "was built and is the version the controller already runs" and "The controller already
  runs this version and left it as it is: nothing was loaded, started or stopped, and it is in
  the mode it was in", where it said "was built and loaded" and "The controller did not say how
  it started" before.
- A save that only takes a runtime out names none.

Decided, not measured: a load of a build that already runs, by a button that asks first, now
replaces the runtime's process where it did nothing before, releases its forces and says its
`run` again. The question says each of these.

A workbench of 0.15.5 on a core before this change is refused every Load (400, "'load' is not
something this save takes"): the two are released together.

## What holds it

- `crates/mythos-module-tests/tests/runtime_api.rs`,
  `a_save_of_the_configuration_that_runs_loads_only_the_runtime_it_names`: the real server and
  the real VM module. The first save names a runtime not yet stored and is taken. Saved again
  cold without a name: kept, both counters go on. Named and cold: swapped, `start: cold`, both
  counters start again. Named and not cold: swapped, `start: online`, both go on. Stopped by
  hand and saved again: kept, still stopped. Named: `start: warm`, "the running build was not
  in RUN", in RUN again as its configuration says, the plain counter from zero and the RETAIN
  one ahead of it by what it had. A variable forced, then named: `start: online`, the counter
  counts past the forced value and the runtime lists nothing forced. A name that is no
  instance: 400, the stored revision unchanged.
- `crates/mythos-core/src/mcp.rs`, `the_runtime_tools_say_what_they_take_and_report_of_data_blocks`:
  the tool's query keys are the route's, and say what happens to a runtime nobody changed.
- `frontend/packages/logic-ui`: the tests' fake server keeps an instance saved as it was stored
  unless `load` names it, as the core does, and refuses a `load` that names none. Tests pin the
  save's path of each button: with `load=` for the program editor's Load cold and the runtime
  editor's loads, without it for the program editor's Load and for every unload. One test gives
  the editor the core's `kept` answer and reads the two sentences above; the cold question is
  read for the forces and the mode.
- `frontend/e2e/workbench.mjs`: in a real browser against the real server, Load cold of the
  build that already runs says "Loaded cold" because the controller said so, and a Load of it
  right after asks nothing and says the controller left it as it is.
- Not pinned by a test: the log line of a kept Load ("was not loaded again"). The tests bind no
  host, so nothing reads the log.

## Review

One independent review of `cdfaad3`, with its own probes on the real server and six mutations:
ACCEPT WITH FIXES. The fixes are in this change.

- **F1 (LIVE).** The program editor's Load has no question, and named, it ran a program an
  engineer had stopped, released every force and stopped a program run by hand. Probe: stopped
  at `(84, 84, stop)`, after the named load `(159, 75, run)`; `n` forced to 5, after a named
  online load `(143, 65, run)` and `forced: []`. Fixed as said above: that Load names no
  runtime, and the loads that do ask first and say it.
- **F2 (LIVE).** The route's comment, the tool's description, ADR-013 §2.5 and this file said
  a named load of the same build is changed online. Not in RUN it is a warm restart. The texts
  say so now and the contract test reads `start: warm`.
- **F3 (test gap).** Checking `load` against the stored configuration instead of the body
  stayed green (the reviewer's M4), though it would refuse the first Load of every new program.
  The contract test's first save is named now.
- The reviewer's other mutations: `begin_loads` ignoring the name, the manager passing the bare
  id, and each unload sending `load` were red. `end_loads` not clearing the name stayed green
  and is an equivalent mutant: `begin_loads` writes it at every load, and no first start
  happens outside that lock.
- Not run by the reviewer or here: a named load of a runtime in FAULT or of one whose module is
  missing, and a runtime of several tasks (by construction the whole process is replaced).

## Left

- Item (a) of evidence 39 as the API has it: a save that names no runtime keeps one nobody
  changed in the mode it is in, whatever its `run` says. That is the contract now, said in the
  route's and the tool's words (`changes.kept`). An agent that wants it loaded names it.
- ~~The second LATENT item of evidence 39 (a new driver that fails after it reported takes the
  running runtime's asks with it) is not touched.~~ Closed after this slice, on branch
  `fix/a-failed-replacement-takes-no-asks`: a driver that stops while the one it was to replace
  is still held leaves the run, the stop and the cold start asked
  (`RuntimeStates::take_asks`, `forget`; unit test
  `a_replacement_that_fails_after_it_reported_takes_none_of_what_was_asked`). LATENT still, and
  held at the level of the states only: the one place a new driver stops after it reported
  while the old one runs is the declared-tags check of `prepare` (`io/runtime.rs`), which
  `RuntimesConfig::validate` keeps a runtime from reaching. Watches and forces still waiting
  are let go as before: a watch is asked again by whoever reads it, a force is answered as
  unloaded and not lost in silence.
