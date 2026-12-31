# Compile a portable HMI screen

HMI module and UI 0.1.5 provide a single-screen compiler. Engineers and administrators
can export a read-only `.mhmi` snapshot from a project stored on a controller. The project
does not have to be running. Compilation does not save the editor, release a draft, replace a
running screen or operate a field device.

## Workbench

1. Open **Project view → HMI screens** and open the screen.
2. Choose **Compile** beside **Preview**. Select **Released screen** for the last release
   or **Saved draft** for the draft stored on the controller. The released screen is selected
   first when available. Save or discard local edits before compiling a draft.
3. Choose **Compile screen**. Review the canvas size, element and field counts, file size,
   checksum and binding warnings. **Download .mhmi** saves this exact result. Changing the
   source or recompiling clears the previous download.

A successful build confirms that the portable reader accepts the file. It does not confirm
a tag is live. **NOT BOUND** counts fields with no tag assigned. **Missing from this
controller’s catalog** lists distinct nonempty URIs that must resolve on the target. This
can include a remote tag or a tag from an offline project. Correct the binding or provision
the target before use. No process values or controller-specific slot IDs are exported.

## CLI

Connect directly to the controller using `--controller HOST:PORT` or the default
`127.0.0.1:8443`. Supply the access token through `MYTHOS_TOKEN` and the verified
certificate fingerprint through `MYTHOS_FINGERPRINT`. Use the ID from the chosen list.

```sh
mythosctl hmi plant_a list --view active
mythosctl hmi plant_a list --view draft
mythosctl hmi plant_a compile "$SCREEN_ID" --view draft
mythosctl hmi plant_a compile "$SCREEN_ID" --view active --out boiler.mhmi
```

Listing defaults to draft. Compiling requires an explicit view. Omit `--out` for a report
only. With `--out`, the CLI checks the file using the portable reader and verifies its
project, screen, source, size and checksum before creating a new file. Existing files are
never overwritten. Add `--json` for machine-readable output.

## REST and MCP

Use `POST /api/v1/projects/{project_id}/hmi/screens/{screen_id}/compile` with a JSON body
of `{"view":"draft"}` or `{"view":"active"}`. The MCP tool `compile_hmi_screen` takes
`project_id`, `screen_id` and the same `body`. The response includes `artifact_b64`
(standard Base64), `bytes`, `crc32`, `elements`, `fields`, `faceplates`, `unbound` and
`unresolved`. A missing screen in the requested version returns 404. A duplicate screen ID
returns 409. Invalid geometry, unknown elements, sub-screens, unresolved faceplate views,
duplicate element IDs and exceeded limits return 422 without a partial artifact.

## MHMI v1 format

The following CDDL describes the definite-length CBOR records. The outer checksum is
CRC-32/ISO-HDLC over the exact payload bytes. It detects damage. It does not authenticate
the producer or grant any authority. The source flag records provenance only.

```cddl
mhmi = ["MHMI", 1, payload: bstr .cbor screen, crc32: 0..4294967295]
screen = [project: text, id: text, name: text, released: bool, root: bool,
          width: size, height: size, elements: [0*256 element]]
element = [id: text, x: pixel, y: pixel, width: size, height: size,
           kind: 0..3, caption: text, instance: text, version: 0..4294967295,
           fields: [0*128 field]]
field = [key: text, member: text, unit: text, uri: text]
pixel = 0..65535
size = 1..65535
text = tstr .size (0..4096)
```

The full file is limited to 256 KiB. A screen contains at most 256 elements and 128
fields in total, including unbound fields. Boxes use whole pixels and must fit the canvas.
An omitted canvas dimension uses the editor default of 1280 × 720. Strings are UTF-8.
The ordered elements are drawn from first to last.

| Kind | Caption | Instance and version | Fields |
| --- | --- | --- | --- |
| 0 | Fixed text | Empty and zero | None |
| 1 | I/O field label | Empty and zero | One, with empty key and member |
| 2 | Summary card instance name | Instance ID and resolved master version | Placed view bindings in order |
| 3 | P&ID symbol instance name | Instance ID and resolved master version | Placed view bindings in order |

A faceplate follows the active master at compile time unless pinned to a released version.
Recompile to pick up changes. Diagnostic popups and alarm lists remain desktop features.

The [portable reader](../../crates/mythos-hmi-runtime-core/src/screen.rs) borrows the
validated bytes. Iterate `Screen::elements()` and `Element::fields()` for the layout.
`Screen::load::<N>` resolves every nonempty URI through the target's resolver and assigns
widget slots in that order. An unanswered lookup or insufficient capacity fails the whole
load. Each widget starts at `UNKNOWN` with no sample and refuses writes. A renderer supplies
the pixels and the host supplies telemetry. The PC operator's existing guarded write route
remains separate. Physical displays, firmware transfer and artifact signing are outside v1.

The [150-byte reference file](../../crates/mythos-hmi-runtime-core/tests/fixtures/boiler.mhmi)
has payload CRC32 `7b9bd953`. It is checked against the compiler and exercised on both
instruction sets by `scripts/logic-vm-on-emulators.sh`.
