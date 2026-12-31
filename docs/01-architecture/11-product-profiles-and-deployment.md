# Product profiles and deployment

> **Status: Partial implementation.** Profile-aware packaging, one-line profile selection,
> Deployment Center inventory, shared verified profile transport, `mythosctl deploy`, and the
> runtime-free desktop startup contract are implemented. IDE artifact publication, remote target
> transport, signed manifests and service lifecycle activation remain open.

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
| `connector-opcua` | Future OPC UA connector capability | No service by itself | Runtime node |
| `ide-sim` | IDE plus an explicitly selected local simulation runtime | User chooses Run or Stop | Engineer PC |
| `controller` | Logic runtime, HMI runtime and selected connectors | Explicit service choice | Integrated edge/controller node |
| `device-tools` | Target capability discovery, artifact transfer and recovery tools | No PLC scan runtime | Engineer PC or CI host |

`controller` is a convenience profile. It remains a composition of signed components, not a new
monolithic product contract.

## One deployment door

The IDE contains a Deployment Center. It is the primary user interface for installing or removing
a profile, discovering a remote target, reading target capabilities, installing a signed runtime
component, choosing its data directory and service policy, starting or stopping a component,
rolling back, compiling and deploying a project artifact, and viewing target health.

The same operations are available through a headless `mythosctl` command. GUI and TUI consume one
signed component manifest with dependencies, capabilities, platform, architecture, version,
checksums and service metadata. They call one installer/deployment library and never implement
separate installer logic.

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

Example commands are illustrative until the CLI contract is implemented.

```text
mythosctl install --profile ide
mythosctl install --profile logic-runtime --target local
mythosctl install --profile hmi-runtime --target 10.0.0.20
mythosctl deploy project.mythosproj --target controller-01
mythosctl rollback --target controller-01
```

The GUI is the normal path for desktop users. The TUI is the normal path for SSH, CI, recovery
and headless controllers. Installation never starts a service silently. The user or an explicit
headless flag chooses whether to start it and whether it starts on boot.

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

Microcontrollers do not receive an OS installer. The IDE or `device-tools` produces a signed,
target-specific program artifact and uses a target adapter to transfer it over USB, serial or a
network protocol supplied by the device agent.

Firmware, bootloader and the portable logic artifact are separate lifecycle objects. A future
device agent must report its target profile, memory limits, supported artifact format, active
revision and recovery capabilities before deployment. Firmware update, OTA and dual-bank rollback
remain separate milestones. Current RP2040 and ESP32 target profiles and emulator checks do not
prove a physical-board deployment.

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
   checksum/profile validation and module activation are now present. Remote transport remains.
6. Add target capability negotiation and signed artifact deployment.

Until these steps land, the existing bundle and installer must not be described as IDE-only or as
separate runtime products.

## Current implementation gap

The Tauri desktop host defaults to an unconfigured runtime-free workbench. It connects to an
external controller through `MYTHOS_IDE_CONTROLLER_URL`; local simulation starts the embedded
controller only with `MYTHOS_IDE_LOCAL_CONTROLLER=1`. Runtime profile archives include the shared
`mythosctl` deploy binary. The release packager still emits a compatibility controller bundle,
and the IDE artifact, remote transport, signed manifest and server service activation remain the
next implementation owners for this decision.
