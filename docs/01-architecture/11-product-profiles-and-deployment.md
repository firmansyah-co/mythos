# Product profiles and deployment

> **Status: Partial implementation.** Profile-aware packaging, one-line profile selection,
> Deployment Center inventory, shared verified profile transport, `mythosctl deploy`, and the
> runtime-free desktop startup contract are implemented. The controller manages local and paired
> runtime processes. IDE artifact publication, bare-host provisioning and signed manifests remain open.

## Decision

MythOS is one product family with separate installable products. The engineering IDE is the
default PC install. Logic execution, HMI/SCADA execution, connector drivers and device
provisioning are optional components installed on the node that needs them.

The IDE owns project authoring, compilation, symbol inspection, HMI design and deployment. A
runtime owns live values, execution, retained state, device communication and operator actions.
The IDE does not create a tag bus, start a driver, or auto-start a runtime service merely because
it is installed.

## Product profiles

| Profile | Contains | Runs by default | Intended node |
| --- | --- | --- | --- |
| `ide` | Engineering Studio, compiler, editors, design-time symbol catalog and deployment client | No runtime service | Engineer PC |
| `logic-runtime` | Headless controller host, logic runtime adapter, deployment API and retained state | Explicit service choice | PC, IPC or edge controller |
| `hmi-runtime` | Operator HMI/SCADA host, alarm, historian, audit and remote-runtime client | Explicit service choice | Operator PC, panel or server |
| `connector-modbus` | Modbus connector capability | No service by itself | Runtime node |
| `connector-mqtt` | Future MQTT connector capability | No service by itself | Runtime node |
| `connector-opcua` | Planned package for OPC UA (standalone server available separately) | No service by itself | Runtime node |
| `ide-sim` | IDE plus an explicitly selected local simulation runtime | User chooses Run or Stop | Engineer PC |
| `controller` | Logic runtime, HMI runtime and selected connectors | Explicit service choice | Integrated edge/controller node |
| `device-tools` | Target capability discovery, artifact transfer and recovery tools | No PLC scan runtime | Engineer PC or CI host |

`controller` is a convenience profile. It remains a composition of signed components, not a new
monolithic product contract.

## Deployment workspaces

Settings groups three workspaces under **Deployment**. Open **Deployment Center** from the
Project menu, or **Runtime Management** and **Device Discovery** from the Online menu.
The selected controller carries over between Packages, Inventory and Runtime Management
during the same visit. Project deployments always follow the assignments saved in Plant.

- **Deployment Center** opens on **Project devices** when a project is open. **Packages**
  lists installable profiles and their supported platforms. **Inventory** shows the selected
  target's modules, runtimes and connectors.
- **Runtime Management** shows service health, identity, ports, versions and lifecycle actions.
  Settings → Runtimes separately shows the programs the connected controller executes.
- **Device Discovery** separates unverified mDNS announcements from established pairings.
  Search by name, address, role or node ID. A changed certificate requires checking the pairing.

The online `mythosctl` command shares discovery, pairing, package and runtime operations with
the GUI. The plant API and the MCP `download_plant` tool handle project-wide deployment.

## Deploying a multi-device project

1. Open **Project → Deployment Center → Project devices → Manage devices** to edit Plant.
   Give each device a project configuration and assign it to this controller or a paired
   node. A managed runtime has its own identity. Pair the runtime that should run a
   configuration separately from its parent when they are different endpoints.
2. Save edits. In **Project devices**, choose **Compare** to refresh assignments and compare
   saved configurations against their destinations. Resolve conflicting or unpaired targets.
3. Choose **Deploy all** as an engineer or administrator. Review each destination and confirm
   once. The IDE rechecks assignments and sends `confirm: true` and `expected_devices` to
   `POST /api/v1/projects/:id/plant/download`. The optional ordered array contains each
   device's `id`, `name`, `project` and `node` (node ID or null), including unassigned devices.
   The controller returns HTTP 409 before any deployment if that list has changed.
   Older controllers only check confirmation. This guard covers assignments, not file contents.
4. Read the result for each device. The controller processes devices sequentially, skips
   unassigned devices and retains successful changes if another target fails. Only an
   explicit `in_force: true` confirms activation. Check any failed target before retrying.

An active plant can read other paired devices' tags over pinned HTTPS. The Plant editor
shows link health. See [Tags across devices](../guides/feature-reference.md) for scope
and quality semantics. Remote tag writes are unsupported.

## Connecting Logic to HMI

On a supervisor managing both nodes, assign each running runtime once and grant the supervisor
admin access on each. In the **Deploy all** review, an administrator can select **Connect Logic
and HMI after deployment**. The option starts off. Both devices must confirm activation.
The supervisor checks the assigned projects and certificate pins before requesting a one-use
Logic code. This replaces any pending Logic code. Each runtime gains viewer access to the
other, including the other viewer APIs. Existing pairings keep their grants. Check a partial
pairing or a changed certificate on both runtimes before retrying. A failed pairing leaves
successful deployments intact. Pair nodes managed by different supervisors manually.

Open **Project → Global Tag Browser** to filter the plant's saved I/O mappings and published
program tags. Go online with the active project for live values, quality and link status.
The HMI editor also offers public peer addresses while online. Runtime links use SSE over
pinned HTTPS. OPC UA export rules are independent of these viewer grants.

With the supervisor's `MYTHOS_TOKEN` and `MYTHOS_FINGERPRINT`, use these commands against the
direct controller. Substitute the actual plant ID, reviewed node IDs, owning device project
and local URI. Omit `--yes` to avoid issuing a pairing request.

```sh
mythosctl --controller "$supervisor" connect-runtimes "$plant" --logic "$logic" --hmi "$hmi" --yes
mythosctl --controller "$supervisor" tags
mythosctl --controller "$supervisor" tag-exports "$project"
mythosctl --controller "$supervisor" share-tag "$project" "$uri" --access R --interval-ms 250
mythosctl --controller "$supervisor" share-tag "$project" "$uri" --access off
```

The IDE and CLI save one entry at a time in `tag-exports.json` in the owning project.
Choose `R`, `W`, `RW` or `off`. An active owner's local rules apply there. Deploy edits
made on an engineering copy to the owner. A rule by itself never starts a network listener.
See [OPC UA commissioning](../../plugins/opcua/README.md) for certificates, timing, write
conditions, data quality and revocation.

## Communication protocol policy

Runtime, IDE, HMI and device tools use standard open protocols whenever one covers the contract.
The protocol choice follows the boundary rather than the product name.

| Boundary | Preferred protocol | Contract |
| --- | --- | --- |
| IDE to runtime management | HTTPS with OpenAPI | target discovery, capability negotiation, install, deploy, start, stop, rollback and diagnostics |
| IDE/HMI live values | OPC UA client or WebSocket over HTTPS | symbols, values, quality, timestamps, freshness and write outcomes |
| Runtime event delivery | MQTT 5, with Sparkplug B where a Sparkplug model fits | telemetry, alarms, state changes and retained availability |
| Local service supervision | gRPC with protobuf over a Unix socket, named pipe or localhost TLS | bounded module lifecycle and versioned service contracts |
| Local target discovery | mDNS/DNS-SD | target identity and management endpoint bootstrap |
| Artifact metadata and schemas | JSON Schema, OpenAPI and protobuf descriptors | capability, symbol, deployment and diagnostic contracts |
| Artifact integrity | COSE/CBOR signatures or an OCI artifact with signed metadata | target profile, resources, revision, content hash and signer |
| Embedded update transport | Device-specific adapter, with MCUboot/MCUmgr or USB DFU where supported | firmware and application transfer, progress, verification and recovery |

MythOS may define a protocol only when an open standard does not express a required safety or
deployment contract. A new protocol must have a public specification, version negotiation,
reference implementation, schema fixtures, compatibility tests and at least one independent
client before it becomes a product dependency. A proprietary wire format without those artifacts
is not an acceptable shortcut.

The existing REST, MCP, SSE and MLAR contracts are migration inputs. They need explicit version
headers, OpenAPI or protobuf schemas, capability negotiation and compatibility tests before they
are called stable industry-facing interfaces. The runtime API remains the authoritative control
plane. MQTT and OPC UA are data or integration planes and never bypass runtime ownership, quality,
authorization or audit checks.

## Managing installed runtimes

An existing MythOS controller is the management endpoint. The selected machine must already
run a compatible controller. In Settings → Device Discovery, **Scan again** refreshes the
local discovery module's mDNS results. A missing listener is reported separately from an
empty network. The target list offers the connected controller and paired nodes only.

1. On the target open Settings → Pairing and create a one-use code granting **admin** for
   deployment. Compare the SHA-256 fingerprint in Settings → Node on that machine.
2. On the management controller choose **Review & pair** for the candidate. Verify its
   fingerprint independently before entering the code. For a manual address use Settings →
   Pairing. A reverse grant of viewer is sufficient. The pairing stays pinned until revoked.
3. In **Deployment Center → Packages**, select the target. Install a Logic Runtime, HMI Runtime or Controller ZIP and provide its
   SHA-256 obtained from the publisher. For a paired target the source must be an HTTP(S)
   URL reachable from that machine. Prefer HTTPS. The target downloads and verifies the ZIP.
4. In **Runtime Management**, choose **Start**, check the target and confirm. Save the setup code for the first admin.
   The process has its own node identity and ports. **Runtime identity** shows its certificate
   fingerprint and ports. Its HTTP port is local by default. A running server has answered a
   pinned HTTPS health check. Inspect program execution separately in Runtimes.
5. **Stop** before **Update**, **Roll back** or **Uninstall**. **Restart** performs a normal
   stop followed by start. Update selects a different version without starting it. Rollback
   exchanges the two most recent selections. Uninstall removes the profile's packages and
   retains its accounts, projects, ports and node identity in
   `.mythos-system/runtime-data/<profile>`. Check process safety before interrupting field I/O.

### Online CLI

Set `MYTHOS_TOKEN` privately to an access token issued under Settings → Account. Set
`MYTHOS_FINGERPRINT` to the independently verified controller fingerprint. The default HTTPS
address is `127.0.0.1:8443`. Use `--controller host:port` for another address. Add `--json` for
machine-readable output. The one-use pairing code is read from stdin.

```sh
# On the controller to be managed, with its own local credentials
mythosctl pair-code --role admin

# On the managing controller
mythosctl discover
mythosctl pair --address "$ADDRESS" --peer-fingerprint "$PIN"
mythosctl --node "$NODE_ID" status
mythosctl --node "$NODE_ID" install --profile logic-runtime --source "$URL" --sha256 "$SHA256"
mythosctl --node "$NODE_ID" start logic-runtime
mythosctl --node "$NODE_ID" restart logic-runtime
mythosctl --node "$NODE_ID" stop logic-runtime
mythosctl --node "$NODE_ID" update --profile logic-runtime --source "$NEW_URL" --sha256 "$NEW_SHA256"
mythosctl --node "$NODE_ID" rollback logic-runtime
mythosctl --node "$NODE_ID" uninstall logic-runtime --yes
mythosctl unpair "$NODE_ID"
```

Omit `--node` for local controller actions. The separate offline `mythosctl deploy --target-dir`
command stages files at a filesystem root. Use the controller's `.mythos-system` directory for
its inventory. Running profiles hold a file lock against concurrent replacement.

The management routes are `GET /api/v1/deployment/discovery`, `POST /api/v1/deployment/install`,
`POST /api/v1/deployment/runtime` and `POST /api/v1/deployment/peer`. The last route relays
only supported actions to an existing pairing over pinned TLS or its authenticated call-home
connection. Both controllers check permissions. After a timeout, refresh status before retrying.
Managed servers exit on controller shutdown. Installation does not register an OS service or
start one at boot. Packages built before support for managed startup require an update.

On Linux, run `python3 scripts/test-managed-deployment.py` after the frontend build and
`cargo build --workspace --bins` to exercise two temporary controllers with real packages.
The test needs local multicast. Set `MYTHOS_E2E_RUNTIME_BUNDLE` to an absolute path to a
trusted locally built Logic Runtime ZIP when running `scripts/e2e.sh` to exercise the GUI
installation and subsequent start, stop and uninstall.

## Project and runtime artifacts

The project is portable and does not contain live tag values. It contains source, global symbols,
POU interfaces, data-block declarations, HMI screens, target requirements and external mapping
intent. A deployment produces target-specific artifacts.

```text
IDE project
  -> compile and validate
  -> signed logic artifact and HMI artifact
  -> capability check on target
  -> transfer and activate
  -> runtime reports revision, state, quality and diagnostics
```

The HMI runtime may connect to a MythOS Logic Runtime or to a supported external controller. It
does not require the IDE or compiler. A local IDE preview without a runtime is a design preview.
It shows `UNKNOWN` or `NOT CONNECTED` for process data and never invents live values.

## Desktop and target installation

The desktop installer offers `IDE` first. The component manager can add `Logic Runtime`, `HMI
Runtime`, or `IDE Simulation` after an explicit choice. A combined `IDE + Runtime` installation is
convenience only and keeps the components independently upgradeable.

Runtime nodes receive a headless package and a capability manifest. The installer does not need a
browser or the engineering editor on the target. The operator HMI package can be installed on a
separate machine and connect to the controller over the authenticated runtime API.

## Microcontroller path

The IDE and `mythosctl embedded` can sign a target-specific program and exercise A/B
recovery on the controller. See [signed program trials](09-portable-runtime-separation.md#signed-program-trials).
The board still needs a device agent and a program transfer adapter. ADR-013 §2.18 reserves
the network for programs and debugging. Board firmware is provisioned by cable.

Firmware, bootloader and the portable logic artifact are separate lifecycle objects. A future
device agent must report its target profile, memory limits, supported artifact format, active
revision and recovery capabilities before deployment. RP2040 and ESP32 profile checks leave
physical flash durability, watchdog resets and device provisioning unverified.

## Migration from the current bundle

The current release bundle remains a compatibility profile while the split is implemented. The
migration steps are:

1. Add the signed component manifest and profile resolver.
2. Make the desktop host an IDE product that does not call `bootstrap_as` for runtime services by
   default.
3. Move headless runtime startup into the Logic Runtime and HMI Runtime profiles.
4. Make `package-release.py`, `install.sh` and `install.ps1` consume profiles. Tauri bundles and
   the IDE artifact still need their own profile.
5. Add Deployment Center and the shared `mythosctl` command. Inventory, local target installation,
   checksum/profile validation, connector activation and remote deployment to paired controllers are present.
6. Add target capability negotiation and signed artifact deployment.

Until these steps land, the existing bundle and installer must not be described as IDE-only or as
separate runtime products.

## Current implementation gap

The Tauri desktop host defaults to an unconfigured runtime-free workbench. It connects to an
external controller through `MYTHOS_IDE_CONTROLLER_URL`; local simulation starts the embedded
controller only with `MYTHOS_IDE_LOCAL_CONTROLLER=1`. Runtime profile archives include the shared
`mythosctl` deploy binary. The release packager still emits a compatibility controller bundle,
and the IDE artifact, signed manifests, bare-host provisioning and OS service policy remain open.
