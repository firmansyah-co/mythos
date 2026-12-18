# Portable alarm runtime core

> Status: Core state machine implemented. Host persistence, quality mapping and HMI presentation
> remain part of the M2 integration milestone.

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

The intended integration sequence is

1. map field samples and quality into the alarm bank;
2. persist transition events with a monotonic sequence and wall-clock timestamp;
3. expose active, unacknowledged and shelved states in the runtime HMI;
4. test communication loss, recovery, force, rejected writes and safe outputs together with the
   logic runtime adapter.

