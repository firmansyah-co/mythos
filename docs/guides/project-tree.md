# Project tree and POU files

Open a project and choose a tab at the bottom of its tree. The IDE shows each view when
its modules are installed. Changing tabs keeps the open documents and folded branches.

| View | What belongs here |
| --- | --- |
| Devices | Configured runtimes, task schedules, program calls, device connections and project tools |
| POUs | Program definitions, functions, function blocks, interfaces, global lists, user types, data blocks and Variable Explorer |
| HMI | Screens, faceplate types and their instances |

Under **Devices → Runtimes**, expand a runtime and **Task configuration** to see the programs
assigned to each task. Double-click a call to edit its program. Right-click it and choose
**Go to definition in POUs** to find the source. **Show call** on the definition goes back to
a specific assignment. The two entries share one document. Edit assignments in the Runtime
editor. A configured schedule alone provides no evidence that a runtime is loaded.

Use the arrow keys to navigate, Enter to open, and Shift+F10 for the context menu. On rows
with a **+**, Insert starts the same action. Press `/` from a tree row to search all views,
including collapsed branches. A result includes its path. Escape clears the search. Use
**Reveal active editor** to find your document again.

## Creating a program, function or function block

Choose **Add → Logic** and select the object and language. Give it a single IEC identifier.
The IDE uses that spelling for the declaration, file and tree entry.

| Object | Structured Text | Graphical LD, FBD or SFC |
| --- | --- | --- |
| Program (PRG) | `logic/programs/Main.st` | `logic/programs/Main.xml` |
| Function (FC) | `logic/library/Scale.st` | `logic/library/Scale.xml` |
| Function block (FB) | `logic/library/Valve.st` | `logic/library/Valve.xml` |

Each source holds one named declaration. Keep local variables and the interface with that object.
Define shared types with **Add → Data**. Package declarations are read-only.
If the library check fails, open the affected project source under **Project objects**.

## Variable declarations and monitoring

Use **Variables** above the editor to fold the panel. Its count stays visible. An empty
table needs only the toolbar. Use **+** to add a row and type over the selected name.
The magnifier filters by variable name, type or IEC section. Escape closes the filter.

- **Table** edits the declaration fields. Tab moves across a row. ↑, ↓ and Enter move
  between text fields in the same column. Insert adds a row.
- **Script** edits the IEC declarations. Switching views does not save or deploy a POU.
- **Monitor** on an ST program shows compiled values, forces and tag bindings. Graphical
  programs open on this view. A stale indicator means the last compiled list may differ
  from the current source or project. Use **Check** to refresh it.

Drag the lower edge to adjust the height limit. With the divider focused, use ↑ or ↓ to
change it, Home or End to reach a limit, and Enter to reset. A double-click also resets
the height. The workbench remembers the limit and collapsed state in local browser storage.
Use **?** for keyboard hints and guidance specific to the interface.

## Interfaces and global variable lists

Choose **Add → Logic → Interface** or **Global variable list**. Both open as ST
declarations. Edit their rows in **Table** or switch to **Script**. Keep one declaration
per file. For example, save these three objects separately.

```iecst
INTERFACE IValve
VAR_INPUT Enable : BOOL; END_VAR
VAR_OUTPUT Opened : BOOL; END_VAR
END_INTERFACE
```

```iecst
FUNCTION_BLOCK Valve IMPLEMENTS IValve
VAR_INPUT Enable : BOOL; END_VAR
VAR_OUTPUT Opened : BOOL; END_VAR
Opened := Enable;
END_FUNCTION_BLOCK
```

```iecst
VAR_GLOBAL ProcessData RETAIN
  Enabled : BOOL;
  Count : DINT;
END_VAR
```

Select **Implements** on a local ST function block or enter the clause in its source.
The compiler checks one interface per FB. Each required pin must have the declared
direction, name and type. Extra pins are allowed. This MythOS subset supports pin
contracts only. Methods, properties, interface variables and dynamic dispatch remain
unsupported.

The name after `VAR_GLOBAL` identifies the list. `RETAIN` applies to the entire list.
Read and write members in an ST program with `ProcessData.Count`. The compiler creates
a typed data block in the build for each referenced list. Programs in a runtime share
its data under the existing single-writer rule per member. Each runtime has independent
storage. For an FB or FC, pass values through the declared pins. Publishing a value to a
device needs a separate binding and grant.

```sh
mythosctl import-pou plant_a IValve.st
mythosctl import-pou plant_a Valve.st
mythosctl import-pou plant_a ProcessData.st
mythosctl folders plant_a list --kind gvl
mythosctl library plant_a source ProcessData
mythosctl library plant_a update ProcessData ProcessData.st
mythosctl library plant_a validate
```

## Variable Explorer

Open **POUs → Variable Explorer**, select a loaded runtime and switch between
**POU variables** and **System & tasks**. The latter shows reported scan times,
overruns, run counts, mode and task details. The path filter searches the loaded
program symbols before array expansion. Use **Next** to read another page.
An unloaded project has no live variables. Save, rebuild and load after editing.

```sh
mythosctl runtimes
mythosctl --json runtime plant_a Line1 monitor
mythosctl --json runtime plant_a Line1 monitor --filter Valve --offset 0 --limit 16
mythosctl --json runtime plant_a Line1 watch Main.v.Opened
```

The same request uses `POST /api/v1/runtimes/Line1/watch?project_id=plant_a` or
MCP `watch_runtime` with `{"monitor":{"filter":"Valve","offset":0,"limit":16}}`.
A page includes `system`, `values` and the total matching variable count. Each request
reads 1–64 names (32 by default), subject to the controller's shared 256-name watch
limit. Stop other watches or let old pages expire after five seconds if a page is refused.

Program locals, instance members, GVL copies and array elements use the VM
watch image. On builds made by Logic 0.19.0 with VM 0.6.2, `__FC.Scale.x` reads
the last call of Scale in the program's last completed scan. A skipped call reports
`NOT CALLED`. Multiple calls in a scan share the snapshot. Diagnostic frames cannot
be forced, bound or retained. With several programs, prefix watch paths with the
program name. A stopped scan shows its last image, and delayed or missing readings
are marked stale or unknown. New builds expose scalar members of composite array elements such as
`bank[2].Opened`. Older builds require a rebuild to discover these paths. Monitoring grants no external tag access.

## Importing one file

Save pending logic edits. Choose **Add → Import POU**, select a UTF-8 ST or PLCopen XML file
and click **Import**. For example, a file named `draft.st` containing the following declaration
creates `logic/library/FeedValve.st` and opens the FB editor.

```iecst
FUNCTION_BLOCK FeedValve
END_FUNCTION_BLOCK
```

With the controller fingerprint and engineer access token configured, run the same operation
from the CLI. Replace `plant_a` with the project ID.

```sh
mythosctl --controller 127.0.0.1:8443 --json import-pou plant_a draft.st
```

The HTTP endpoint is `POST /api/v1/projects/<id>/logic/pous`. Send the file text as the
JSON field `source`. The equivalent MCP tool is `import_logic_pou`. The response identifies
the name, kind, language and project-relative file path. Import creates an object without
running or deploying it. Run **Check** before building.

An invalid identity or multiple declarations give HTTP 400. A name already used by a project
program or library file gives HTTP 409 when it belongs to a different object. A case-only
rename of the selected object is supported as a spelling change and uses a staged move that
works on case-sensitive and case-insensitive filesystems. Saving an existing object must keep
its name and kind. Editing the header alone cannot rename references or
convert an FC to an FB.

Older sources stay untouched when opened. Before editing a file with several declarations,
keep a backup and separate them into individual files. A legacy name mismatch must also be
resolved before saving. Review references and run **Check** after reorganizing a project.

## Mixed project folders

Open **POUs → Project objects**. Programs, functions, function blocks, interfaces, global lists, user types and data
blocks can share a folder, including at the root. The badges identify PRG, FC, FB, ITF, GVL, DUT and
DB. Use **All object types** to filter the view. A source whose declaration cannot be
identified appears as **Source**. Open its editor to repair it.

1. Click **New folder** above the tree. Right-click a folder or use Shift+F10 to create a
   subfolder. Use F2 on the folder to change its spelling.
2. Use **+** or Insert on a folder to open **Add to project**. Choose the object type,
   language and **Project folder**. Data drafts acquire a stored placement on first save.
3. Drag an object or folder onto its destination. **Move to folder** offers the same
   operation by keyboard. Move to **Project objects** to return to the root.
4. Only empty folders can be removed. If another engineer changes the tree, review the
   refreshed placement before trying again. A failed placement after a successful save
   leaves the object available. Move it again without creating a duplicate.

Paths use `/` between segments. Create the parent first. Each segment has 1–64 characters.
The maximum depth is 12. The project stores display paths in `logic/folders.json`. Folder
moves preserve source paths, task assignments, tag addresses and POU references. Renaming
a POU updates its placement in the same reviewed change. An unplaced object belongs at the
root. Installed packages have their own read-only source view in **Library Manager**.

With controller access configured, the following commands organize existing objects.
Use the exact keys reported by `list`. For a new file, `mythosctl import-pou plant_a draft.st --folder Line` imports and places the object after `Line` exists. `move` takes a full new path including the folder's
name. `place` takes an existing folder or an empty argument for the root.

```sh
mythosctl folders plant_a list
mythosctl folders plant_a create Line
mythosctl folders plant_a create Line/Drives
mythosctl folders plant_a place library:Valve Line/Drives
mythosctl folders plant_a place program:Main Line
mythosctl folders plant_a place type:Recipe Line
mythosctl folders plant_a place block:Batch Line
mythosctl folders plant_a move Line/Drives Line/Motion
mythosctl folders plant_a list --kind function-block
mythosctl folders plant_a place library:Valve ''
mythosctl folders plant_a remove Line/Motion
mythosctl folders plant_a place library:Valve Line
```

`GET /api/v1/projects/<id>/logic/folders` returns the folders, placements, objects and a
revision. `POST` to that route with the revision and an action. Use `path` for `create`
or `remove`, `path` and `destination` for `move`, and `object` and `destination` for
`place`. The CLI reads the current revision automatically unless supplied with
`folders plant_a --revision REVISION …`. MCP exposes `list_logic_folders` and
`edit_logic_folders`.

## Library Manager

Choose **Export as library** on a folder, or open **POUs → Library Manager → Export folder**.
Save edits first. Specify a package ID, name, version and license. Select installed
dependencies to pin their exact versions. **Check export** compiles the saved FC, FB, interface and GVL
copies with those dependencies. The check fails if the selection needs a missing definition.
Review the included files and excluded programs, types and data blocks before **Download ZIP**.

Enter a namespace such as `Plant.Motion` on export. Use `Plant.Motion.Valve` as a
type, `Plant.Motion.Scale(x)` as a call or `Plant.Motion.ProcessData.Count` as a
global in a consuming ST program. Each namespace segment is an IEC identifier.
The archive keeps flattened identifiers such as `Plant_Motion_Valve` so the block
palette and PLCopen tools can use them. Conflicting flattened names are rejected.
Format 2 supports one declaration per file, including graphical FCs and FBs. Format 1 remains readable with its
original ST and dependency rules.

In the receiving project open **Check & install** and select the ZIP. Review the
manifest, checksum and any diagnostics. **Install in project** adds the checked bytes.
**Installed** shows the pinned version, sources, dependencies and known dependents.
Review callers before confirming removal. A required package or a package with a known
consumer cannot be removed. Check and build the receiving project before deployment.
Checking or installing a library never loads a runtime.

```sh
mythosctl library plant_a export Line --id org.example.motion --name Motion \
  --version 1.0.0 --license MIT --namespace Motion
mythosctl library plant_a export Line --id org.example.motion --name Motion \
  --version 1.0.0 --license MIT --namespace Motion --allow-excluded --out motion.zip
mythosctl library plant_b check motion.zip
mythosctl library plant_b install motion.zip
mythosctl library plant_b list
mythosctl library plant_b show org.example.motion
mythosctl library plant_b remove org.example.motion --yes
```

Run the export example with at least one FC or FB under `Line`. Repeat `--depend ID` for
each direct dependency. Omitting `--out` previews the manifest and exclusions. Writing a
mixed selection requires `--allow-excluded`. The CLI refuses to overwrite a file.

The same project Logic API exposes `POST /folders/export` with `path`, `id`, `name`,
`version`, `license`, optional `namespace` and an optional `depends` array of installed
IDs. It returns the manifest, exclusions, SHA-256 and base64 ZIP. Use `GET /packages`,
`GET /packages/<id>`, `POST /packages/check`, `POST /packages` and `DELETE /packages/<id>`
for package operations. Both POSTs take a base64 `file` and optional `file_name`.
MCP offers `export_logic_folder`, `list_logic_packages`, `get_logic_package`,
`check_logic_package`, `add_logic_package` and `remove_logic_package`. Viewers may
list, inspect and check packages. Mutations and export require engineer access.

## Finding direct references

In **POUs**, select a saved program, function or function block. A resolved program call
under **Devices** works too. Press **Shift+F12** or right-click and choose **Find references**.
The References tab is available to viewers. Filter by name, language or symbol, then open
the definition, a source file, a configured task or a data block. Block navigation requires
the Data editor. Return to the tab to inspect another caller. Use **Refresh** after changes
from another client.

The CLI uses the same controller and token as import. The POU name is case-insensitive.

```sh
mythosctl --controller 127.0.0.1:8443 --json find-references plant_a FeedValve
```

The read-only route is `GET /api/v1/projects/<id>/logic/pous/<name>/references`. The MCP tool
`find_logic_pou_references` takes `project_id` and `name`. The report identifies the definition
and lists three groups.

| Group | Contents |
| --- | --- |
| `files` | Each saved caller and its `sites`. ST lines and columns start at 1 and include declarations. Graphical sites give an XML line and, for blocks, the element's `local_id` when available. |
| `tasks` | Configured runtime and task names that assign the program. |
| `blocks` | Data blocks declared as instances of the FB. |

Sites include FC calls, FB type references, direct calls through named FB variables,
graphical blocks, ST in SFC actions and conditions, and qualified reads of published program
symbols. Comments, quoted strings and shadowed names are excluded. The lookup follows
direct project references only. It does not trace nested instance calls, dependencies of
callers, library package internals or HMI consumers. Use Project Symbols for tag consumers.

Only saved files participate. A running build or an unsaved draft may differ from the report.
For a program, Logic compiles the stored source to identify automatic publications. Repair
reported errors before using the result. An unknown name returns HTTP 404. Ambiguous
declarations or a failed publication check return HTTP 409. A successful lookup with three
empty groups means no direct references were found.

## Renaming a POU and updating references

1. Save pending work. In **POUs**, select a program, function or function block. A resolved
   program call in **Devices** works too.
2. Press **F2** or right-click and choose **Rename**. Enter a different IEC name and select
   **Preview changes**. You need engineer or administrator access.
3. Review the source and destination paths, affected files, FB instances and published names.
   Select **Rename and update references**. The editor opens the renamed object. If a file in
   the preview has changed, review a fresh preview before applying.

The controller updates the declaration and file together. It follows function calls, the FC
result, FB type declarations, graphical block types, ST actions and conditions, program task
assignments and qualified program reads. Local instance names, pin names, comments and string
literals keep their spelling. A data block typed by the FB keeps its name and retention setting.
Installed packages are read-only. Resolve malformed sources or name collisions first. Names
that differ only by letter case are treated as the same name.

An automatic publication such as `Line.Writer.result` can appear in engineering code as
`Line.Produce.result` after renaming Writer to Produce. Its tag address remains
`Line.Writer.result`, so existing HMI bindings, alarms, history, export permissions and remote
consumers keep their keys. Explicit aliases stay independent of the POU name.

Use a direct controller connection for the CLI. The first command returns a revision. Use
that value in the second command to apply only the reviewed changes.

```sh
mythosctl --json rename-pou plant_a Writer Produce --preview
mythosctl --json rename-pou plant_a Writer Produce --revision "$REVISION"
```

The REST route is `POST /api/v1/projects/<id>/logic/pous/rename`. Send
`{"name":"Writer","new_name":"Produce","preview":true}`. To apply, send the same names,
`preview` set to false, and the returned `revision`. MCP exposes the same body through
`rename_logic_pou` with `project_id`. Omitting both optional fields applies the current plan
directly. A stale revision or conflict returns HTTP 409 without applying it.

This operation edits the saved project. It leaves deployed binaries, running tasks and
RETAIN snapshots untouched. Review the updated configuration, rebuild and load separately.
The host stages replacements and restores originals on an install error. Keep a project
backup for process or power loss during a multi-file change.
