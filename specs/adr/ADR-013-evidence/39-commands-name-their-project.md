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
- The workbench sends no `project_id` yet (the callers slice).
- Not run: Windows and macOS other than by CI; the workbench in a browser (it does not change).
