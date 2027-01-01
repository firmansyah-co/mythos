# MythOS HIG and UIUX guideline

> Status: Active. This is the normative UI and interaction contract for MythOS engineering and
> operator surfaces. It complements the implementation matrix in `docs/PROJECT_STATE.md`.

## 1. Product character

MythOS is an engineering workbench and a runtime surface for industrial automation. The product
must feel precise, calm and inspectable. It should reward experienced engineers without making the
first task opaque.

The visual character combines four qualities.

| Quality | What the user should feel | Design consequence |
| --- | --- | --- |
| Industrial precision | The tool knows what object is selected and what state it has | Stable regions, exact labels, predictable keyboard focus |
| Operational calm | Normal operation does not compete with alarms | Muted process graphics, restrained motion, semantic alarm emphasis |
| Open modularity | Modules belong to one coherent workbench while remaining replaceable | SDK contribution contracts, shared tokens, common empty and error states |
| Runtime honesty | Every value has a known provenance | Value, quality, timestamp and source stay together |

MythOS does not imitate vendor branding. It uses familiar engineering patterns while keeping its
own dark obsidian and orange brand accent, permissive module model and portable runtime story.

## 2. Mental model

The workbench has two modes.

### Engineering mode

Engineering mode is project-oriented. The user configures the plant, writes logic, authors HMI
screens, reviews diagnostics and prepares a runtime artifact. The project is the anchor and every
editor is scoped to a project object.

### Operator runtime

Operator runtime is outcome-oriented. The user observes released screens, acknowledges alarms and
executes authorized commands. It contains only the runtime surface, quality indicators, alarm
context and the minimum navigation needed for safe operation.

The transition between modes is explicit.

```mermaid
flowchart LR
  P[Portal] --> E[Project view]
  E --> D[Draft engineering]
  D --> V[Validate and preview]
  V --> R[Release]
  R --> O[Operator runtime]
  O --> A[Observe and act]
  A --> Q[Audit and return to engineering]
```

A draft is never presented as active runtime state. A preview is never described as live control.

## 3. Information architecture

### 3.1 Portal view

Portal view is the task-oriented entry point. It answers what the engineer wants to do next.

- Open an existing project
- Create a project
- Open a module contribution such as Logic, HMI or Data
- Open settings
- See controller reachability and the active project state

The portal should stay lightweight. It must not load project editors or poll runtime data before a
project is selected.

### 3.2 Project view

The current MythOS shell uses five stable regions. Their names are the contract even when a
responsive layout collapses one into a labeled strip. A module-owned drawer requires its own documented focus and escape behavior.

| Region | Current shell surface | Responsibility |
| --- | --- | --- |
| Title and menu | `titlebar`, `menubar` | Product, project and global commands |
| Project tree | `ProjectTree` | Scope, navigation and object selection |
| Work area | `WorkArea` | Active editor or module contribution |
| Task cards | `ModuleTaskCards`, `OnlineTools` | Contextual tools and quick actions |
| Inspector | `Inspector` | Properties, session information and diagnostics |
| Editor bar | `editorbar` | Open documents and active document switching |
| Alarm banner | `AlarmBanner` | Current alarm attention and acknowledge action |

The editor bar is part of the project view's lower chrome. It must preserve document identity,
dirty state and active state when the work area changes. When more documents are open than it
holds, at any window width, its tabs scroll sideways by the scrollbar or the wheel, the active tab
is scrolled into view, and Portal view keeps its width and its one line. A tab closes with Delete.
The tab list holds tabs only: a tab's X is the mouse's, out of the tab order and of what a screen
reader reads in the list. Closing a tab leaves focus on the tab of the editor shown, or on Portal
view when none is left.

### 3.3 Object scope

Every object shown in the tree has a scope. The scope must be visible in the work area header or
inspector and must remain stable when the user changes tabs.

- Project scope
- Plant scope
- Device or connection scope
- Runtime scope
- Program or HMI screen scope
- Tag scope
- Module scope

A module contribution receives the project id and target from `workbench-sdk`. It must not infer
scope from a global singleton or invent a second project selector.

### 3.4 Settings view

Settings is a focused configuration surface with one navigation spine and one content surface.
The navigation follows these task groups in order.

| Group | Sections | Purpose |
| --- | --- | --- |
| General | Account, Node | Identity, access and this controller's identity |
| Connectivity | Pairing, Fleet | Trust relationships and paired-node reachability |
| Deployment | Deployment Center, Runtime Management, Device Discovery | Project deployment and packages, installed services, network discovery |
| Runtime | Runtimes, Modules | Loaded programs, measured tasks and installed modules |
| System | Users, Updates | Accounts, roles, release channel and installed versions |

Each section has a short description in the navigation. Short desktop windows hide these
descriptions to keep the destinations in reach. The content header names the active section
and its scope once before the detailed form or table. A section may be hidden for the current
role, while the controller remains the authority for authorization.

Each deployment workspace owns its actions. Keep per-target package and service commands
separate from project-wide deployment. A project review lists the exact destinations and
skipped devices, then reports each outcome. Discovery candidates stay visually separate
from paired nodes until their identity has been verified.

At 720 CSS pixels and below, the navigation becomes a labeled drawer opened by `Settings menu`.
The drawer has an accessible name, closes through its close button, backdrop or Escape, and returns
the user to the content surface without changing the selected section. The content surface stays
mounted while the drawer is open. Editing a multi-field setting uses the implemented
`SettingsEditDrawer` right-side surface when the flow needs page context. The page keeps its
read-only facts and tables visible, while the drawer owns the draft, validation feedback and primary
action. It has a named dialog, description, local scrolling, a sticky action region with consistent
header, field and action spacing, a contextual operation label, focus placement, Tab wrapping,
body-scroll locking and focus restoration. At 720 pixels and below
it fills the width. Dismissal never saves a draft. A destructive action uses a confirmation dialog
with a named target and verb. Both transient surfaces must expose a visible focus path and preserve
the same keyboard and pointer commands.

The reviewable visual reference for these rules is the [HIG visual gallery](../../docs-site/hig.html).

## 4. Layout and density

### 4.1 Desktop baseline

The engineering baseline is 1440 by 900 CSS pixels. The layout keeps the work area usable while
retaining the project tree and inspector.

- Title bar and menu remain one-line regions.
- Project tree starts at 280 pixels and can be resized within its safe range.
- Task cards remain available at the right on desktop.
- Inspector is docked below the work area and may collapse to reclaim vertical space.
- Splitters expose a visible hover state and a keyboard-accessible alternative where possible.

### 4.2 Tablet baseline

At 1024 by 768 CSS pixels the task-card and inspector panes collapse and the work area takes the
remaining width. The responsive toolbar exposes Tree, Inspector and Tasks controls so the user can
reopen any hidden pane. One side pane can be open at a time at this width. Widening past 1024
pixels restores the desktop pane choices. The work area must never gain horizontal overflow
from a collapsed pane. The browser e2e draws the visual regression set's screens at this size
too (§9), and checks each for a control past an edge.

### 4.3 Small screens

Small screens are for observation and lightweight edits. They must not expose an unsafe live write
without a clear target and confirmation. At 720 pixels wide and below, the project tree also
collapses. Open one pane at a time. At 600 pixels wide and below, an open side pane uses the
editor space temporarily. Choosing an editor restores that space. The editor stays mounted.
Keep a labeled reopen control for each collapsed region. Enter on the Project tree strip focuses
the first item, while Escape inside a side pane returns focus to its strip. A module-owned drawer
requires its own focus and escape contract. Data tables scroll locally within the available width.

### 4.4 Density scale

The default engineering density is compact. Controls remain readable and touch targets remain
large enough for operator runtime.

| Token family | Default | Use |
| --- | --- | --- |
| `--row-h` | 24px | Tree and dense data rows |
| `--bar-h` | 26px | Title and editor chrome |
| `--toolbar-h` | 34px | Toolbars and editor action strips |
| `--pane-header-h` | 26px | Pane headers |
| `--gap-1` to `--gap-6` | 4 to 24px | Consistent spacing steps |
| `--radius` | 2px | Industrial surfaces and controls |

A new component uses an existing token before introducing a new one.

## 5. Visual language

### 5.1 Surfaces

Use three surface levels.

1. Chrome frames navigation and toolbars.
2. Surface hosts editor content and data.
3. Sunken surface separates empty states, background workspaces and secondary content.

Borders provide structure. Shadows are reserved for dialogs and floating palettes. Rounded cards,
large gradients and decorative glass effects do not belong in the engineering shell.

### 5.2 Typography

- UI labels use the system UI stack.
- Tag URIs, addresses, register identifiers, timestamps and code use the monospace stack.
- Values use tabular numerals.
- Labels use sentence case. Use title case only for product names and document titles.
- A heading describes the object and state. Avoid generic headings such as `Details` when the
  object name is available.

### 5.3 Colour semantics

Colour carries meaning consistently across engineering and runtime views.

| Semantic | Token | Meaning |
| --- | --- | --- |
| Accent | `--c-accent` | Selection, focus and primary action |
| Online | `--c-online` | Live connection or live work area |
| Good | `--c-good` | Valid measured state |
| Warning | `--c-warn` | Operator attention or recoverable problem |
| Bad | `--c-bad` | Fault, invalid state or unsafe condition |
| Neutral | `--c-neutral` | Unknown, inactive or not measured |
| Brand | `--c-brand` | MythOS identity and non-process decoration |

The orange brand colour never means process severity by itself. Alarm severity uses the alarm
semantic palette and always includes a text label.

Every colour drawn as text meets WCAG 2.1 AA, 4.5:1, on the surface it is drawn on, in both themes.
`--c-text-faint` is for disabled controls only, which WCAG exempts, and the brand colour is never a
background under text. `tokens.test.ts` checks each pair of tokens drawn as text, in both themes.
The browser e2e checks each screen it photographs with axe-core, against WCAG 2.1 A and AA, in
each theme the screen can be drawn in: both for the workbench, the light one for the sign-in page.

### 5.4 Motion

Motion explains state transitions. It never decorates normal process values.

- Use short transitions for drawers and selection changes.
- Do not continuously animate normal telemetry.
- Acknowledged alarms stop attention motion.
- Respect `prefers-reduced-motion` and provide the same information without animation.

## 6. Interaction contract

### 6.1 Selection

Single click selects. Double click opens the default editor or action. The keyboard does the same
in every list a click selects in: the project tree, the Portal's projects, the tag table, Devices
& networks, a connection's tags not read and the inspector's problems.

- Tab enters the list once, on the item selected, else the one last focused, else the first. The
  next Tab leaves it.
- The up and down arrows move. Home and End go to the first item and the last.
- Space selects, as a click does. Enter opens, as a double click does.
- In the tree, the right arrow opens a closed node and goes from an open one to the first node
  under it. The left arrow closes an open node and goes from any other to the node it is under.

A row of tabs is one stop too, on the tab shown. The left and right arrows move round it, and Home
and End go to its ends. An inspector tab shows its panel as the arrows reach it. An editor tab is
shown with Enter or Space, because an editor takes longer to draw than a panel.

Selection is not an action. A selected item may be inspected without changing the controller.

### 6.2 Editing

- Draft edits are local until the user applies or saves them.
- Dirty state is visible in the tree, editor title and close confirmation.
- Invalid input keeps the user's text visible and explains the correction.
- Validation errors link back to the exact object or source location where possible.
- A failed save does not clear dirty state.

### 6.3 Live actions

Every live action displays its scope and current connection state.

- `Go online` is disabled when the runtime is not active.
- `Go offline` explains that live values will stop updating.
- Force, write, deploy, activate, rollback, delete and acknowledge actions show target and role.
- Confirmation dialogs name the irreversible consequence in plain language.
- A command response is shown in the same region as the command, with a durable session log entry.

### 6.4 Data states

A value rendering must be able to show the following states.

| State | Required visible text | Example treatment |
| --- | --- | --- |
| Live and good | Quality and timestamp | Normal value with `GOOD` badge |
| Stale | `STALE` | Muted value, reason and last timestamp |
| Bad quality | Quality name | Bad badge and preserved last value when available |
| Offline | `OFFLINE` | No believable substitute value |
| Unknown | `UNKNOWN` | Neutral badge and explanation |
| Not bound | `NOT BOUND` | Binding guidance |
| Forced | `FORCED` | Explicit forced badge and release action |
| Permission denied | `NOT AUTHORIZED` | Explain required role |
| Cut off | `CUT OFF` | Dashed warning edge on the element's box, the word in its corner |

The UI must not convert missing process values to zero, empty success or a normal green state.

An element of a screen draws in the box the engineer gave it, and its box holds all it draws. A
box too small for it says `CUT OFF`, in the editor, the preview and the runtime alike. The box gets
a dashed warning edge, and the word sits in the bottom right corner, where what does not fit is cut
off. Without the word, a row past the box, a value or a state cut short, or a control pushed out
would be lost silently, and a value cut short reads as another value. A press on the word reaches
the element. A label is the one exception: it gives way to its value, with an ellipsis. The
engineer makes the box larger in the screen editor.

In a table, and in a faceplate's row, a value keeps one width, at least ten characters, so a value
whose length changes as it updates never moves what is beside it: the columns of a table, the
label of a faceplate's row. A value longer than that widens its place.

A refusal from the controller is shown in the controller's own words, which are written for a
person: a sign-in shows "unknown user or wrong password", not "401 Unauthorized: unknown user or
wrong password". The HTTP status line is shown only when the controller gave no words (a proxy's
page, an answer that is not JSON), and a request nothing answered says so.

## 7. Engineering editor patterns

### 7.1 Tree and document workflow

The tree is the navigation spine. The work area is the document surface. The inspector is the
object context. This relationship remains consistent across Logic, HMI, Data and I/O modules.

Place runtime assignments, connections and project tools in **Devices**, reusable definitions
and data in **POUs**, and screens and faceplates in **HMI**. Register a module section with
`TreeSection.view`. A section without a view appears in Devices. Only show a secondary tab
when a module contributes to it. Keep expansion state across tabs.

Within POUs, list editable objects together by user folder and display kind and language as
badges. Keep the optional kind filter and New folder control outside the ARIA tree. Let the
user add into the chosen folder, move by drag or keyboard menu, rename with F2 and remove
empty folders. Include the destination in Add. Show failed placement separately from a
failed save. Keep installed versions and read-only sources in Library Manager. Show the
source selection and every exclusion before downloading a checked package.

Use the same editor for a call and its definition. Show both paths in search, even when a parent
is collapsed. Provide a way to reveal the active editor without taking focus away while typing.
Keep each contextual Add action accessible by pointer, Insert and the Shift+F10 menu.
A missing reference must remain visibly unresolved. Offer **Find references** on stored POU
definitions and resolved program calls through Shift+F12 and the context menu, including for
viewers. Keep results in a document tab so opening a caller preserves the route back. Label
the saved scope and distinguish a read failure from an empty list and a filter with no matches.

Offer Rename on a stored, editable POU
and on its resolved task calls through F2 and the context menu. Before applying the change,
show the source and destination, affected files and any symbol or instance changes. Invalidate
the preview when the proposed name changes. Keep errors and the proposed name in the dialog.
The dialog must survive the automatic collapse of the tree at phone widths.

Keep the variable toolbar visible above the editor, with the count, disclosure and view
selector together. Show one surface at a time. Put runtime values and binding actions in
Monitor. Keep force and stale indicators visible when declarations are folded. Empty
declarations occupy only the toolbar. Default to three compact table rows, with the column
headings fixed while scrolling. Support keyboard navigation, filtering and resizing.
Stack fields in labelled pairs when the six-column table would exceed the pane. Keep
keyboard help available on demand and show unsupported sections without opening help.

A module should expose:

- A tree section for its project objects
- An editor for each editable object
- A properties panel for the current selection
- Diagnostics for validation and runtime problems
- A task-card action only when it is useful in the current scope

A module's tree nodes are part of the one project tree. Each is a `treeitem` with its
`aria-level`, the module's section at level 2. A node opens its editor on Enter, and opens and
closes itself on the right and left arrows. The workbench gives it the rest of the tree's keyboard
(§6.1).

### 7.2 Logic editors

Structured Text, Ladder, FBD and SFC editors share these behaviours.

- The source or diagram is the primary surface.
- Diagnostics appear at the source element and in the inspector.
- Online values are clearly separated from draft source.
- A read-only view is available for roles that can inspect but cannot edit.
- Build and load actions disclose the target runtime and artifact state.

### 7.3 HMI screen editor

The HMI editor follows the CODESYS toolbox and properties pattern with MythOS contracts.

- A module can request the canvas layout through its editor registration. The project tree
  marks the active screen. The document actions stay separate from selection and alignment.
  Keep discard and deletion under **More screen actions**. Keep the release state visible.
- **Fit** shows the whole screen within the available width and height, up to actual size.
  Manual zoom stays fixed when the panes resize. **Grid** controls visibility. Snapping
  remains at eight pixels even when only every second or fourth dot is shown.
- On a focused canvas, H selects Pan, V selects the pointer, 0 fits and 1 restores actual size.
  Pan and zoom change only the view. A middle-button drag can pan while using the pointer.
- The canvas Inspector has a separate remembered height for wide and narrow layouts.
  When the selection clears, the Properties tab shows a screen summary and an element picker.
  A hidden Inspector remains available through the pane controls. **Insert** works with the
  toolbox collapsed. Keep the selection and draft intact when users reopen a pane.
- Toolbox items are grouped by semantic category.
- Dragging an item to the canvas creates a draft element.
- Selecting an element opens its properties and binding inspector.
- A binding field accepts canonical tags and displays visibility and quality expectations.
- Preview uses the same runtime state vocabulary as operator mode.
- Preview opens from the editor and shows the project's draft screens full window, unsaved edits
  included. Its mode label reads PREVIEW, never RUNTIME. A blue banner names it a non-actuating
  preview of the draft and shows the screen's unsaved and release state. It has no write
  controls and no toolbar button of its own. Escape or **Exit preview** returns to the editor.
- Release is explicit and reports the generated screen model.
- Every change of a draft is one step of an undo history. A pointer gesture such as a drag or a
  resize is a single step. A change that alters nothing, such as a nudge against the canvas
  edge, creates no step. Discard can be undone.
- Shift-click or Ctrl/Cmd-click adds an element to the selection or removes it. The first
  selected element is the one the inspector shows, and it is outlined differently. A press on a
  selected element without movement selects that element alone.
- A selection moves as a group. At a canvas edge the group stops as a whole and keeps its
  spacing, and it is never squeezed. Resizing keeps the top left corner fixed and stops at the
  canvas edge rather than moving the element.
- Icon tools in the arrange toolbar have accessible names and shortcut hints, and they are at
  least 24 pixels square. A tool pressed with the pointer leaves keyboard focus on the canvas,
  so shortcuts keep working. Keyboard users still reach every tool with Tab.
- Elements the workbench cannot draw are kept as stored. They are never selected, copied,
  aligned or removed by these tools.

### 7.4 Faceplates

Faceplates are reusable typed components. Their public interface is visible before placement.
Instances show source type, version and binding status. A master change creates a reviewable
migration plan. It does not silently mutate active runtime screens.

## 8. Operator runtime patterns

Operator runtime is optimized for scanning and deliberate action.

- The primary process state occupies the visual hierarchy.
- Alarm banner stays available without covering critical values.
- Quality and connection state are visible on every process value group.
- Writes use a dedicated control affordance and disclose current value, requested value, range,
  unit, reason and authorization.
- The runtime fills the screen. When the browser leaves the full screen, the runtime stays and
  offers **Full screen** again. Leaving the runtime asks for an engineer's or an administrator's
  sign-in on a controller with accounts. A refused or cancelled sign-in leaves the runtime and its
  live values on screen, and says why.
- Runtime navigation cannot expose draft engineering state as active control state.

### 8.1 Changing one released I/O field

- Keep draft and preview canvases free of write controls. On a released screen, name the
  action **Set value** and include the field label or URI in its accessible name.
- Open one native modal outside the scaled canvas. Show the URI, current value, unit, quality,
  sample time and signed-in operator. Put focus in the blank proposed value. A blank numeric
  field is invalid. For BOOL show the choices TRUE and FALSE.
- Tab order is value, reason, **Cancel**, **Confirm write**. Escape cancels and restores focus.
  Changing the active project, release, binding or permission invalidates the open dialog.
- Announce the pending state once and suppress repeat submissions. **WRITTEN** requires driver
  confirmation. Keep the displayed reading tied to telemetry. On **NOT CONFIRMED** ask the
  operator to check the device before retrying. For **REFUSED** show the controller's reason.
- Engineering ranges are a target for sites with declared limits. The current host has no
  configurable process limits. Never infer them from a numeric type or a previous reading.

### 8.2 Opening a faceplate's diagnostic popup

- A faceplate whose version's diagnostic popup presents at least one key offers **Details** in the
  runtime and the preview, named with the instance. A popup that presents nothing is not offered:
  the controller starts every type with an empty one. The screen editor offers none: a click there
  chooses the element.
- Open one native modal outside the scaled canvas, focus on **Close**. List each key of the popup
  view: its UDT member, value and unit, quality, the time of the reading, the bound tag and the
  key's access. An unbound key says **NOT BOUND**. A time is shown only beside a value.
- The popup reads only. A read-write key is listed, never offered as a control, and the popup says
  that nothing is written from a faceplate.
- The open popup follows the library: a saved instance or a release is drawn at once. When the
  library cannot be read again, or the version no longer presents the view, it says why and shows
  no value.
- Escape and **Close** close it and give focus back to **Details**. Escape closes only the popup,
  never the preview behind it.

### 8.3 A faceplate's alarm view

- A faceplate whose version's alarm view presents at least one key counts the alarms of the tags
  bound to those keys, in one line under its name, in the editor, the preview and the runtime. It
  counts them as the alarm banner does, from the report the banner shows: active, unacknowledged,
  shelved, BAD quality, and uncertain or unknown quality. An alarm on a tag bound to two keys is
  counted once. A view that presents nothing draws no line: no type starts with one.
- With nothing to count, the line says why: **NONE ACTIVE**, **NONE DEFINED** (the controller
  defines no alarm on those tags), **NOT BOUND** (no key has a tag), **NOT RUNNING** (the
  controller runs another project, so no alarm and no value is shown) or **UNKNOWN** (the alarm
  feed has not answered, or the controller has not said what it runs). A report that is no
  longer current is marked **LAST KNOWN**, and one from a degraded alarm runtime **DEGRADED**.
- Colour is kept for what is not normal. A line with nothing active is drawn neutral. An alarm
  waiting for acknowledgement, an active CRITICAL or MAJOR alarm, or a BAD quality is drawn bad,
  and anything else that is not normal is drawn warn. The words carry the meaning, the colour
  repeats it.
- In the runtime and the preview the faceplate offers **Alarms**, named with the instance. It opens
  one native modal outside the scaled canvas, focus on **Close**. The modal names the alarm feed's
  state as the banner does: LIVE, STALE with the time of the last report, OFFLINE or CONNECTING.
  For each key it lists the UDT member, the bound tag, and each alarm defined on the tag: id,
  severity, state, quality and the time it last changed. An unbound key says **NOT BOUND**, and a
  tag with no alarm says so.
- The list reads only. An alarm is acknowledged in the controller's alarm banner, and the list
  says so. The list follows the library and the alarm report while open. Escape and **Close**
  close it and give focus back to **Alarms**.

## 9. Accessibility and safety heuristics

- Every icon button has an accessible name.
- Every selected tab exposes `aria-selected` and controls a visible panel.
- Focus remains visible in light and dark themes.
- Tables keep a text header and a meaningful accessible label.
- Status never relies on colour alone.
- Live regions announce alarm changes and command outcomes without repeatedly announcing telemetry.
- Keyboard operation covers portal, tree, editor tabs, inspector tabs, dialogs and module controls.
  A list a click selects in, and a row of tabs, is one stop in the Tab order (§6.1). The browser
  e2e goes from the Portal through the tree and an editor to the inspector with the keyboard alone.
- A tab list holds tabs only. A tab closes with Delete.
- A control's visible text is part of its accessible name (WCAG 2.5.3). A symbol that pictures a
  control is drawn by the style sheet, like an icon.
- A region that scrolls and holds no control of its own is named and focusable, so the keyboard
  scrolls it.
- A field is drawn on the theme's surface. Each theme sets the colour scheme of the browser's own
  widgets.
- The browser e2e keeps a picture of twelve screens, the shell's and the HMI's, at 1440×900 and
  1024×768 in each theme, and compares every run with them (`frontend/e2e/visual/`). A change
  that moves a picture redraws it on purpose and says why (CONTRIBUTING §6).
- Critical actions are reachable without a pointer and have a reversible path where the process
  permits one.

## 10. Review checklist

A UI change is ready for review when the author can answer yes to all applicable questions.

- Does the surface have a clear project or runtime scope?
- Does it use existing tokens and shared shell patterns?
- Are loading, empty, offline, stale, bad, error, dirty and denied states handled?
- Can a keyboard user select, open, edit, cancel and recover?
- Does the surface show quality and provenance for live values?
- Does a live or destructive action name its target and outcome?
- Does the module work when mounted through `workbench-sdk`?
- Are light and dark themes legible?
- Does the responsive layout avoid horizontal overflow at 1024 by 768?
- Are tests or screenshots included for the changed interaction?
