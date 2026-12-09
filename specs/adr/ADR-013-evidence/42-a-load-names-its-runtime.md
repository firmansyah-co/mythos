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
  replaced in place by the same build (changed online, or from its initial values with
  `start=cold`), and put in RUN or left in STOP as its `run` says, like a runtime the save
  changed (`RuntimeStates::started` gives such a start the standing of a statement).
- Every other runtime nobody changed is kept as before, `start=cold` or not: a save carries the
  whole of a project's runtimes, and a cold load of one must not restart the others.
- An id that is no instance of the body is refused with 400 and nothing is written.
- The workbench names the runtime with every Load (program editor and runtime editor). A save
  that only takes a runtime out names none.

Decided, not measured: a Load of a build that already runs now swaps the runtime's process
(online, every value carried) where it did nothing before, and says its `run` again. That is
what the Load's question has said all along.

A workbench of 0.15.5 on a core before this change is refused every Load (400, "'load' is not
something this save takes"): the two are released together.

## What holds it

- `crates/mythos-module-tests/tests/runtime_api.rs`,
  `a_save_of_the_configuration_that_runs_loads_only_the_runtime_it_names`: the real server and
  the real VM module. Saved again cold without a name: kept, both counters go on. Named and
  cold: swapped, `start: cold`, both counters start again. Named and not cold: swapped,
  `start: online`, both go on. Stopped by hand and saved again: kept, still stopped. Named: in
  RUN again, as its configuration says. A name that is no instance: 400, the stored revision
  unchanged.
- `crates/mythos-core/src/mcp.rs`, `the_runtime_tools_say_what_they_take_and_report_of_data_blocks`:
  the tool's query keys are the route's, and say what happens to a runtime nobody changed.
- `frontend/packages/logic-ui`: the tests' fake server keeps an instance saved as it was stored
  unless `load` names it, as the core does, and refuses a `load` that names none. Eight tests
  pin the save's path with `load=`; a second Load of the same build still says how it started.
- `frontend/e2e/workbench.mjs`: Load cold of the build that already runs, in a real browser
  against the real server, says "Loaded cold" because the controller said so.

## Left

- Item (a) of evidence 39 as the API has it: a save that names no runtime keeps one nobody
  changed in the mode it is in, whatever its `run` says. That is the contract now, said in the
  route's and the tool's words (`changes.kept`). An agent that wants it loaded names it.
- The second LATENT item of evidence 39 (a new driver that fails after it reported takes the
  running runtime's asks with it) is not touched.
