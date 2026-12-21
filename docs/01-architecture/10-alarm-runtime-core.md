# Portable alarm runtime core

> Status: Core state machine, host persistence, quality mapping, REST/MCP actions, telemetry
> observation, scanner-owned physical-tag evaluation, monotonic event sequence numbers, the
> workbench alarm banner and a faceplate's alarm view are implemented. Atomic durability failure
> reporting is implemented in the registry, while the signed audit trail and an alarm list or
> summary as a screen element of its own remain open.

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

## Reading alarms and acknowledging a condition

Open a project or start its full-window runtime. The workbench owns the controller-wide banner
above the project or module content. The alarm feed polls `GET /api/v1/alarms` and
`GET /api/v1/alarm-runtime/status` every two seconds, independently of the tag display stream.
When no alarms are configured and there is no warning, the banner stays hidden.

1. Read the alarm feed status and the active, unacknowledged and shelved counts. An alarm
   that cleared but still needs acknowledgement contributes to the unacknowledged count.
2. Choose **Show alarms** with the pointer or Tab and Enter. Inspect the alarm ID, severity,
   state, tag and quality. A bad reading stays visible even when the alarm was normal.
3. As an operator, engineer or administrator, choose **Acknowledge** on the matching active
   or cleared alarm. Shelved alarms cannot be acknowledged. A successful request refreshes the
   report. An unconfirmed action shows a warning. Check the next report before retrying.

| Indicator | What to do |
| --- | --- |
| LIVE | Both alarm endpoints answered. Read each tag's quality separately. |
| OFFLINE | No complete report has arrived. The current count is unknown. |
| STALE | The last complete response and its local receipt time are retained. Wait for both endpoints to recover. |
| BAD quality | Expand the list for the reported quality. Check the source before acting. |
| SIMULATION | The named I/O connection explicitly reports `manual_simulation`. Check its configuration before treating a sample as physical. |
| Alarm runtime degraded | Check scanner delivery counters at `/api/v1/alarm-runtime/status`. The controller has reported observation loss or failure. |

Each poll has a two-second response deadline. A failed, incomplete or overdue read disables
acknowledgement. The workbench also checks the report age again on click, blocking reports
four seconds old or older. An unknown I/O status or degraded alarm observer blocks every
acknowledgement. A simulated source or a quality other than `GOOD` blocks the affected row.
These are workbench controls. The controller enforces the operator role and alarm state.

## A faceplate's alarm view

A module UI reads the alarm report the banner shows through the workbench SDK (`host.alarms`):
the alarms, the last poll's error, whether the alarm runtime is degraded, and whether the report
is current. It polls none of its own, so it never contradicts the banner, and
`@mythos/workbench-sdk/alarms` counts and words alarms as the banner does.

A faceplate whose version's alarm view presents a key counts the alarms of the tags bound to
those keys on its card or symbol, and in the runtime and the preview **Alarms** lists them with
their severity, state, quality and the time each last changed. Another project's faceplate is
shown no alarm of the controller: the controller runs one project, and its alarms watch that
project's tags. The list reads only; acknowledge in the banner. See HIG §8.3.

## Safety and integration boundary

The state machine does not authorise writes, acknowledge users or persist history. Those operations
remain in the host service, where role checks, durable event sequence numbers and restart recovery
are available. A host must persist the event returned by `update` before exposing the new operator
state as durable history.

The remaining integration sequence is

1. add signed audit context and verify recovery behavior across an interrupted persistence write.
2. expose richer active, unacknowledged and shelved views in the runtime HMI. A faceplate counts
   and lists its alarms; an alarm list or summary as a screen element is not built.
3. extend fault-injection coverage for communication loss, recovery, force, rejected writes and safe
   outputs together with the logic runtime adapter.

