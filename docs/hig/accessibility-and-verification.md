# MythOS accessibility and UI verification

> Status: Active quality gate for UI work. This document turns the HIG into testable evidence.

## Keyboard path

The minimum keyboard path for the engineering shell is

1. Sign in
2. Choose a project in Portal
3. Enter the project tree
4. Move through tree items with arrows
5. Open an object with Enter
6. Switch editor tabs
7. Select Properties, Info or Diagnostics in the inspector
8. Close or return to Portal
9. Open a confirmation dialog and cancel it
10. Reach the same controls without pointer coordinates

Module UIs add their own path from the first focused control to every primary action.

## Responsive checks

Run visual and interaction checks at these sizes.

| Profile | Size | Required behaviour |
| --- | --- | --- |
| Desktop | 1440x900 | Five-region project view remains available |
| Tablet | 1024x768 | Task cards collapse without horizontal document overflow |
| Small | 720x800 | Secondary panes become labeled strips with explicit reopen controls |
| Narrow | 360x740 | The active side pane uses the center space. Escape returns to its strip. Selecting an editor tab restores the center. |
| Runtime | 1920x1080 | Operator surface remains readable at distance |

## State matrix

Every changed component must include evidence for the states it can reach.

| State | Screenshot or test evidence |
| --- | --- |
| Loading | Skeleton, progress or explicit loading message |
| Empty | Explanation and next action |
| Offline | Offline word and reason |
| Stale | Stale word and last-known timestamp when available |
| Bad quality | Quality word and reason |
| Dirty | Unsaved marker and close confirmation |
| Permission denied | Required role or policy explanation |
| Server error | Actionable error and retry path |
| Success | Result visible where the action occurred |

## Automated checks

- Component tests cover accessible names, selected state and error copy.
- Frontend lint and test gates run through `./scripts/check.sh --frontend`.
- Browser E2E covers Portal, project tree, online state, HMI runtime and critical dialogs.
- Visual captures use the GitHub Pages proof workflow or a local deterministic fixture. The
  [pane walkthrough](../../docs-site/panes.html) records the Chromium check for the Audit ledger
  workspace. Automated axe results and coverage of other editors remain `NOT MEASURED` for that fixture.
- Changes to tokens or shared shell styles include light and dark screenshots.

## Proof receipt

A UI PR includes a short receipt.

```text
Surface:
Viewport:
Keyboard path:
States exercised:
Automated command:
Result:
Screenshot paths:
```

A screenshot proves appearance at one point in time. It does not replace an interaction test.
A passing interaction test does not prove semantic visual hierarchy. Both forms of evidence belong
in a UI change that affects safety, navigation or operator workload.
