# Owner-based symbol addressing

MythOS addresses process data by the engineering owner and variable path.

    <owner>.<variable>
    <owner>.<block>.<variable>
    <owner>.<block>.<member>.<field>

Examples include Logic_Line1.Main.Running, Logic_Line1.Motor01.Speed,
VFD_Conveyor.ActualSpeed, and PowerMeter01.Voltage.

## Rules

- owner is the runtime, equipment, connector, or plant device name.
- Every path segment is an identifier containing letters, digits, underscore, or hyphen in the owner.
- Names are case-preserving. Duplicate checks and lookups are case-insensitive.
- kernel.<subsystem>.<metric> is reserved for protected controller diagnostics.
- external.* and internal.* are retired names. New projects reject them.
- A protocol name never appears in a symbol address. modbus, opcua, mqtt, profinet, and similar names are rejected as owners.
- Transport details remain in connector configuration.

The immutable binding key is saved in the project. A display name can be changed in
symbol-rules.json without rewriting HMI bindings, alarms, history, or OPC UA rules.

## Ownership and visibility

The catalog discovers symbols from runtime programs, data blocks, HMI files, and connector mappings.

| Scope | Meaning |
| --- | --- |
| Private | Local POU state. It is absent from the cross-runtime catalog. |
| Runtime | Visible to programs on the owning runtime. It is not exported to peer nodes. |
| Public | Visible to an allowed consumer. A consumer list can restrict paired node IDs. |

A public symbol still needs an explicit write contract. The owner checks type, quality, force
state, active project, and access mode for every write.

## Connectors

A connector assigns its own owner name to each mapped value.

    { "driver": "modbus", "config": { "mappings": [
      { "uri": "VFD_Conveyor.ActualSpeed", "address": 0, "function_code": 3 },
      { "uri": "VFD_Conveyor.SpeedSetpoint", "address": 10, "function_code": 6 }
    ] } }

Register address, function code, scaling, word order, unit ID, and poll rate are connector
metadata. A program refers to VFD_Conveyor.ActualSpeed, never to a Modbus register.

## Cross-device links

A receiver stores an explicit route such as line_a:Logic_Line1.Main.Running in
symbol-links.json. The receiver chooses its local display name. A link is read-only and only
works when the source symbol is public and the destination node is an allowed consumer.

## Automatic Logic bindings

The Logic compiler discovers a qualified public symbol used in Structured Text. It creates a
typed read input for the scan and reports an ambiguity or write attempt as a diagnostic.
Assignments still use explicit output or published bindings.

The Global Tag Browser and Symbols view show owner, type, source, scope, consumers, mappings,
and cross-references. mythosctl symbols exposes the same catalog.
