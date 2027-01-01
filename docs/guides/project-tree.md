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
program or library file gives HTTP 409, including case-only differences. Saving an existing
object must keep its name and kind. Editing the header alone cannot rename references or
convert an FC to an FB.

Older sources stay untouched when opened. Before editing a file with several declarations,
keep a backup and separate them into individual files. A legacy name mismatch must also be
resolved before saving. Review references and run **Check** after reorganizing a project.
