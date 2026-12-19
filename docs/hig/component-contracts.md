# MythOS component contracts

> Status: Active implementation guidance. These contracts describe the reusable behaviours that
> modules and core UI components must share.

## Shell regions

| Component | Required contract |
| --- | --- |
| Title bar | Product identity, project name and no process data hidden in the title |
| Menu bar | Global commands grouped by project, view, online state and help |
| Toolbar | Frequent actions with disabled reasons and keyboard focus |
| Project tree | `role=tree`, `role=treeitem`, selection, expansion and keyboard traversal |
| Work area | One active document with scope and online indicator |
| Task cards | Context actions only, never a second navigation spine |
| Inspector | Properties, information and diagnostics tabs with selection context |
| Editor bar | Open document identity, active document and close behaviour |
| Alarm banner | Severity, state, quality, acknowledgement and explicit count |

## Data display contract

A component that renders a tag sample receives the value, quality, timestamp, stream state and
forced state together. It uses `QualityBadge`, `TagValue` or the equivalent shared component and
never makes a local fallback value.

```ts
type MythosDisplayState =
  | { kind: 'live'; quality: 'GOOD'; timestampNs: number }
  | { kind: 'stale'; quality: string; lastTimestampNs?: number; reason: string }
  | { kind: 'bad'; quality: string; lastTimestampNs?: number; reason: string }
  | { kind: 'offline'; reason: string }
  | { kind: 'unknown'; reason: string }
  | { kind: 'not-bound'; reason: string }
  | { kind: 'forced'; quality: string; timestampNs?: number };
```

The exact TypeScript type may evolve. The state vocabulary is stable and must be preserved.

## Forms

- Labels precede controls and include units when relevant.
- Validation is inline and keeps the input value available for correction.
- Server refusal appears beside the action and in the session log.
- A disabled control has a visible explanation through supporting text or a title.
- Numeric controls show range and precision before submission.
- Live writes require role, target, current value and reason where configured.

## Tables and grids

- Use sticky headers for scrollable engineering grids.
- Keep tag URIs and addresses monospace.
- Right align numeric values and preserve tabular digits.
- Keep a local horizontal scroll region for wide diagnostic data.
- Row selection is distinct from hover.
- A zero-row table explains whether there is no data, no connection or no permission.

## Dialogs and confirmations

A confirmation dialog contains the action title, target, consequence, cancel action and primary
action. The primary action uses a verb. Destructive actions use the destructive semantic colour
and do not rely on a generic `OK` label.

## Module contributions

Modules use the `@mythos/workbench-sdk` registration points.

- `treeSection` adds project navigation.
- `editor` adds a document surface.
- `inspector` adds object properties.
- `diagnostics` adds validation or runtime problems.
- `view` adds a full-window runtime or specialist view.

A module owns its content and lifecycle. The shell owns theme tokens, scope, telemetry, auth,
keyboard conventions and the contribution registry.

## States every component should model

```text
loading -> ready -> dirty -> saving -> saved
                    \-> error
online -> stale -> offline -> reconnecting -> online
unknown -> bound -> live
live -> forced -> released
```

Not every component uses every transition. A component should make impossible transitions
unrepresentable in its local state model.
