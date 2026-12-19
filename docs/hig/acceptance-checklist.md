# MythOS UI acceptance checklist

> Status: Active. Use this checklist for every new or substantially changed engineering, HMI,
> runtime or module surface.

## Information architecture

- [ ] The object has one clear scope and the scope is visible in the header or inspector.
- [ ] The primary task is clear before the user opens a menu.
- [ ] Navigation follows Portal, project tree, work area, inspector and editor bar conventions.
- [ ] A module contribution uses the workbench SDK and does not create a competing shell.

## Data and safety

- [ ] Live values include quality, timestamp and connection context.
- [ ] `UNKNOWN`, `NOT BOUND`, `STALE`, `OFFLINE`, bad quality and forced states are explicit.
- [ ] No mock value, zero fallback or believable placeholder represents missing process data.
- [ ] Every write, force, deploy, activate, rollback, delete or acknowledge action names its target.
- [ ] The role requirement and current runtime state are visible before a live action.
- [ ] Confirmation and refusal copy explain the consequence and recovery path.

## Interaction

- [ ] Selection, opening, editing, saving and cancellation have distinct states.
- [ ] Dirty state appears in the tree or document surface and survives a failed save.
- [ ] Keyboard navigation reaches every primary action.
- [ ] Focus remains visible after opening a menu, dialog, drawer or editor.
- [ ] Escape closes transient UI without silently discarding edits.
- [ ] Pointer and keyboard paths produce the same command.

## Visual system

- [ ] Existing MythOS tokens are used before a new token is proposed.
- [ ] Text, numeric values, tag URIs and status badges use the correct type treatment.
- [ ] Alarm severity is not communicated by colour alone.
- [ ] Normal telemetry has no decorative animation.
- [ ] Dark and light themes remain legible if the surface supports both.
- [ ] Dividers, density and pane headers match the engineering shell.

## Responsive and accessibility

- [ ] 1440x900 keeps the work area usable with all desktop regions.
- [ ] 1024x768 does not create horizontal document overflow.
- [ ] 720px wide view collapses secondary regions into labeled strips with explicit reopen controls.
- [ ] All icon-only controls have accessible names.
- [ ] Tabs expose selected state and control a visible panel.
- [ ] Tables have meaningful labels and headers.
- [ ] Reduced motion preserves the same information.

## Evidence

- [ ] Focused component tests cover the changed state and accessible contract.
- [ ] `./scripts/check.sh --frontend` was run or the limitation is recorded.
- [ ] Browser E2E covers the primary workflow when the surface is user-facing.
- [ ] Screenshots include viewport, theme, state and source path.
- [ ] The PR includes a proof receipt and links to the relevant HIG section.
