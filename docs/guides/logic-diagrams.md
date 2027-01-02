# Call a function or edit a diagram

## In the editor

- LD, FBD and SFC share vector IEC 61131-3 symbols across the canvas, favourites
  bar, Instructions card and moving-branch previews. Static symbols follow theme
  tokens and keep live power, forced and fault colours distinct.
- LD and FBD use a compact TIA Portal straight-pin layout on the 10-unit TC6 grid:
  FBD spaces operand pins at 30 units and stretches parent inputs for nested boxes
  so wires run horizontally into every pin; LD keeps power paths horizontal across
  blocks and expands paired rows to 30 units where external variable tags attach.
- Diagram canvases stay uncluttered across LD, FBD and SFC: selecting an element
  shows its structured properties (operands, pins, actions, branch tools and
  parameters) in **Inspector → Properties** instead of below each network or chart.
  Double-click an operand, step or ST condition (or press **Enter**) to edit it
  inline on the canvas; right-click any element for a contextual popover.
- Function blocks can declare compile-time parameters with `VAR_INPUT CONSTANT`
  (ST) or `<inputVars constant="true">` (TC6 XML). Click a block's **P** badge
  (or use **Inspector → Properties → Parameters**) to configure per-instance
  values on local instances without editing the FB source. Instance Data Blocks
  (`VAR_EXTERNAL`) use the FB's declared defaults.
- In LD and FBD, unused optional pins can be hidden individually or in one step
  (**Hide unused**) and restored in declaration order from **Inspector → Properties**
  or by clicking the block's **+N** badge / right-click pin checklist. Power pins,
  wired/assigned pins and a block's sole output cannot be hidden.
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

## Route a branch

In a program or library, select a node and choose **Branch**. The dashed line is a
draft. Tap a highlighted socket, drag the **+** handle to it, or use the **Join**
list. Change the start by dragging the other handle or choosing **From**.

- In LD, enter a contact operand and use **Add to branch** to keep building the open
  path. **Fn** adds a call. Pick the join and choose **Add path**. A branch ending
  at the right rail needs an output. To add a parallel output select a coil, then
  **Open branch** and **Coil** in the toolbar. Dragging between insertion points sets both ends.
  When the preview shows a count such as **×4**, the instructions share a short
  span. Review their names in the draft bar before joining.
  **Shift+F8** opens a branch. **Shift+F9** can mark its join before the first instruction.
- In SFC, **Alternative** chooses one path between steps. **Simultaneous** runs paths
  together between transitions. Set the new condition or step name. **+ Step** adds a
  step and transition pair. Use **Join** or press Enter in the field to confirm the
  suggested endpoint. Hover over a shortened condition or step name in the draft
  to read its full text. Review any new transitions, which start with condition `FALSE`.
- To move a whole path, select an instruction inside it and choose **Move branch**.
  The path leaves its old position and appears in the dashed preview. Short spans
  show a count. In SFC, expand **Path contents** to review nested paths, complete
  conditions and actions with their qualifiers. Change either endpoint
  on the same sequence and choose **Apply move**. The instructions keep their IDs.
  Use the jump target field for paths that end in jumps.
- To reorder an LD contact or call, drag it with the mouse to a highlighted gap
  in the same series. A contact cannot cross an output or branch. Use **Move branch**
  to move a whole path. Escape or releasing away from a valid gap puts it back.
- To disconnect one edge, select the line and choose **Disconnect** or press Delete.
  On a branch, tap or drag the loose end to a compatible socket to reconnect. On a
  serial link, tap both sockets or drag between them. A serial connection cannot skip
  intervening instructions. In LD, a block's data wire (for example, `ton1.ET`
  to `elapsed`) reconnects only to its own sockets. Select a wire carrying the
  rung's power (for example, `ton1.Q`) to move a parallel path.

While routing, **DRAFT · NOT CHECKED** replaces the source check result.
**Cancel** or Escape restores the original wiring. Finish or cancel before saving or
loading. Leaving the editor discards the open draft. A completed change takes one
Undo. The source, CLI and MCP only see complete connections.

## Reconnect an FBD wire

In an editable FBD network, select a wire and choose **Disconnect** or press
**Delete**. The endpoints stay visible. Tap both ends, drag between them, or
choose **Reconnect** to restore the original connection without an Undo entry.

- For an operand or nested block, tap a **+** or drag a socket to it to move
  the whole source to a free input. The old input becomes empty.
- For an assignment, jump or return, choose a **+** at another output. Other
  connections from the original output stay in place.
- To use the keyboard in LD, SFC or FBD, focus the diagram. **Alt+W** selects
  the next wire and **Alt+Shift+W** selects the previous one. In FBD, after
  disconnecting, choose an input or output from the list. The dashed line previews
  the highlighted pin. Choose **Move wire** to apply it. If no other compatible pin
  is available, reconnect the original wire or cancel.

Targets stay within this network. The editor skips occupied inputs, loops and
known type conflicts. Use **Join with OR** for two Boolean signals feeding one
input. Run **Check** after a move to find missing required inputs and confirm
types. **Escape** cancels a draft. Save and Load stay unavailable while it is
open. A move takes one Undo. Imported networks marked as kept are read-only
for wire editing.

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
