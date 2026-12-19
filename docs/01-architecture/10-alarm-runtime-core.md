# Portable alarm runtime core

> Status: Core state machine, host persistence, quality mapping, REST/MCP actions, telemetry
> observation, scanner-owned physical-tag evaluation, monotonic event sequence numbers and
> workbench alarm banner are implemented. Atomic durability failure reporting is implemented in
> the registry, while the monotonic delay clock, signed audit trail and richer HMI alarm views
> remain open.

[`mythos-alarm-runtime-core`](../../crates/mythos-alarm-runtime-core) provides the deterministic
alarm semantics shared by the PC runtime and future device agents. It is `no_std`, forbids unsafe
code and uses fixed-size state. It has no clock, storage, transport, JSON or UI dependency.

## Contract

An adapter supplies an engineering-unit sample and a monotonic millisecond timestamp. Each alarm
then evaluates its configured trigger and reports one bounded event.

- `High` and `Low` triggers support configurable deadband to avoid chatter.
- On-delay requires the condition to remain true for the configured duration.
- Off-delay requires the condition to remain clear for the configured duration.
- A latched alarm enters `ClearedUnacknowledged` until an operator acknowledges it.
- Shelving suppresses state changes for a finite duration or until explicit unshelving.
- `Severity` is carried with the alarm for presentation and prioritisation.
- `Bank<N>` keeps the number of configured alarms explicit for small targets.

The core does not decide whether a value is `GOOD`, `STALE`, `BAD` or `SIMULATION`. The field-I/O
adapter maps quality into alarm policy and records that decision in the host audit/event stream.
An HMI must render the state and quality word together. A colour is a secondary cue.

## Safety and integration boundary

The state machine does not authorise writes, acknowledge users or persist history. Those operations
remain in the host service, where role checks, durable event sequence numbers and restart recovery
are available. A host must persist the event returned by `update` before exposing the new operator
state as durable history.

The remaining integration sequence is

1. add a monotonic host clock for delay evaluation while retaining the source timestamp for API
   display and audit context.
2. add signed audit context and verify recovery behavior across an interrupted persistence write.
3. expose richer active, unacknowledged and shelved views in the runtime HMI.
4. extend fault-injection coverage for communication loss, recovery, force, rejected writes and safe
   outputs together with the logic runtime adapter.

