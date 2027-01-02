# Call a function or edit a diagram

## In the editor

- In LD or FBD select an insertion point, then choose **Fn** or press **Shift+F5**.
  Search by name, FC, FB or package. The picker shows the input and output pins.
  Recent calls and stars are local to this browser and project. You can also drag a
  checked project FC or FB from the project tree onto the canvas.
- A function (FC) returns a value. A function block (FB) has state. For example,
  choose **TON** and use separate instance names for independent timers. In the
  picker, accept a new instance or reuse a compatible declaration deliberately.
  Creating an instance adds its declaration with the call. The picker excludes FBs
  in stateless functions.
- For ST, place the caret where the call belongs. Fill the arguments and review
  the expression or statement. In SFC an inline ST action can assign an FC result
  or call an FB. A transition offers functions returning BOOL.
- In LD select the first contact and choose **Branch**. Select the last contact on
  the same path, choose normally open or normally closed, enter the parallel
  operand and choose **Add path**. Leave both ends on one contact to bypass just
  that contact. On a desktop you can also drag between gaps. Tap the move controls
  to reorder on a touch screen. Use the network’s **…** for its label and actions.
- In SFC select the step or transition and open **Branch**. An alternative chooses
  one path. A simultaneous split activates all paths together. Check the conditions
  and actions before saving.

## Edit a saved diagram with an agent

Save any pending editor changes first. The API reads the stored program. It supports
one LD or SFC program per source, up to 1 MiB. Library bodies and nested graphical
actions do not have a structured editing route. You can start a program with MCP
`create_logic_program` and `{"project_id":"plant","body":{"name":"Main","language":"ld"}}`.

1. Read `get_logic_diagram` with `{"project_id":"plant","program":"Main"}`. A viewer
   can inspect declarations, nodes, incoming connections, the source revision and
   compiler results. Use the returned `local_id` values for edits to existing nodes.
2. As an engineer, call `edit_logic_diagram`. For example, this preview adds two
   parallel contacts feeding a timer in a new LD program. Replace `REVISION` with
   the value from the read.

```json
{
  "project_id": "plant",
  "program": "Main",
  "body": {
    "revision": "REVISION",
    "operations": [
      {"op": "declare", "scope": "input", "name": "Start", "type": "BOOL"},
      {"op": "declare", "scope": "input", "name": "Retry", "type": "BOOL"},
      {"op": "declare", "scope": "output", "name": "Run", "type": "BOOL"},
      {"op": "declare", "scope": "local", "name": "Delay", "type": "TON"},
      {
        "op": "rung", "paths": [[{"name": "Start"}], [{"name": "Retry"}]],
        "call": {
          "name": "TON", "instance": "Delay", "power_in": "IN",
          "power_out": "Q", "inputs": {"PT": "T#2s"}, "outputs": ["ET"]
        },
        "coil": "Run"
      }
    ]
  }
}
```

3. Review the candidate graph and `check`. Fix diagnostics, binding or project
   problems before saving. A valid preview includes a `preview` token and
   `saved: false`. To save, repeat the same request with that token in `body.apply`.
   Require `saved: true`. A conflict (409) means read again and review a new preview.
   A failed batch leaves the saved source intact. A rejected operation reports its
   zero-based `operation_index`. Use 1–32 operations per request.
4. Read the saved program again and verify what changed. Runtime deployment,
   start, online change and forcing are separate operations.

For CLI use the same **body only** as `edit.json`. The file must omit `apply`.

```sh
mythosctl --json diagram plant Main
mythosctl --json diagram plant Main --edit edit.json
mythosctl --json diagram plant Main --edit edit.json --apply "$PREVIEW"
```

HTTP clients use GET and POST on
`/api/v1/projects/plant/logic/programs/Main/diagram` with the same body as MCP.

### Operation examples

- `rung` accepts 1–12 parallel paths of 1–32 contacts in series, one optional call
  after the join and a coil. Set `negated: true` for a normally closed contact.
  Use `check_logic_library` to look up the saved project and package signatures.
- `{"op":"parallel","first":3,"last":3,"contact":{"name":"Run"}}` adds one
  alternative contact around existing contacts. The span must be in series and
  rejoin before another contact or a coil. Existing splits cannot be crossed.
- `{"op":"set","local_id":5,"pin":"PT","text":"T#3s"}` changes an unwired block
  input. Omit `pin` to replace a contact or coil operand, an inline ST action or
  an inline ST transition condition. Do not guess the node ID.
- For a new SFC with initial step `Start`, preview this operations array. A step
  or fork extends a terminal step. An optional `action` is inline ST with qualifier N.
  Use 2–8 paths. Simultaneous paths share one entry and one exit condition, so
  repeat the same expressions on each path.

```json
[
  {"op":"declare","name":"Count","scope":"local","type":"INT"},
  {"op":"step","after":"Start","name":"BeginCycle","condition":"Count < 10","action":"Count := Count + 1;"},
  {"op":"fork","after":"BeginCycle","mode":"alternative","join":"Done","paths":[
    {"name":"First","enter":"Count = 1","exit":"TRUE"},
    {"name":"Next","enter":"Count > 1","exit":"TRUE"}
  ]}
]
```

## Diagnose a running program

`check.power` (LD) and `check.chart` (SFC) map graphical elements to compiler
probes. They describe the checked build. Read `list_runtimes` and use
`watch_runtime` with the intended `project_id`, `runtime_id` and
`body.variables`. Select the variables named by those probes. For a runtime
with multiple programs use the program-qualified variable names.

Verify the program version against `check.version` before overlaying values.
Check run state, forces, sample age and scan age. A stopped program can show its
last values. Report mismatched or stale samples as STALE and unavailable values
as UNKNOWN. The watch reads a snapshot. It cannot reconstruct past transitions.
