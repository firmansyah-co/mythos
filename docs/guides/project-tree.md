# Project tree and POU files

Open a project and choose a tab at the bottom of its tree. The IDE shows each view when
its modules are installed. Changing tabs keeps the open documents and folded branches.

| View | What belongs here |
| --- | --- |
| Devices | Configured runtimes, task schedules, program calls, device connections and project tools |
| POUs | Program definitions, functions, function blocks, user types and data blocks |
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

Each source holds one top-level POU. Keep local variables and the interface with that object.
Define shared types under **POUs → Data → User types**. Package declarations are read-only.
If the library check fails, open the affected project source under **Library → Source files**.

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
