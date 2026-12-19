# MythOS HIG and UIUX guideline

> Status: Active product guideline. This document describes the design contract for new MythOS
> surfaces and the review criteria for existing surfaces. It is grounded in the current
> `frontend/packages/ui-shell`, `hmi-ui`, `logic-ui`, `data-ui`, and `workbench-sdk` packages.

MythOS follows the task clarity of TIA Portal and the composable engineering workflow of CODESYS.
The product keeps its own character through open module contracts, portable runtime boundaries,
fast keyboard interaction, explicit data quality, and a restrained control-room visual language.

## Read this first

- [MythOS HIG](mythos-hig.md) defines the information architecture, visual language, interaction
  states, safety rules and review criteria.
- [Component contracts](component-contracts.md) defines the reusable patterns for shell regions,
  editors, data grids, alarms, forms, faceplates and module contributions.
- [Accessibility and verification](accessibility-and-verification.md) defines keyboard, contrast,
  responsive and test requirements.
- [Current project state](../PROJECT_STATE.md) remains the authority for what is implemented.
  This guideline describes the target contract and marks gaps explicitly.

## Reference products

The references are interaction patterns rather than visual assets or implementation dependencies.

- [TIA Portal project tree and workbench views](https://docs.tia.siemens.cloud/r/en-us/v20/introduction-to-the-tia-portal/user-interface-and-operation/layout-of-the-user-interface/project-tree/function-and-structure-of-the-project-tree)
- [TIA Portal portal and project views](https://docs.tia.siemens.cloud/r/simatic_s7_1200_g2_manual_collection_enus_20/plc-concepts-configuration-and-programming/different-views-in-the-tia-portal)
- [CODESYS visualization editor](https://content.helpme-codesys.com/en/CODESYS%20Visualization/_visu_editor.html)
- [CODESYS visualization toolbox](https://content.helpme-codesys.com/en/CODESYS%20Visualization/_visu_view_toolbox.html)
- [CODESYS properties view](https://content.helpme-codesys.com/en/CODESYS%20Visualization/_visu_view_element_properties.html)

## Non-negotiable MythOS rules

1. Process data is never fabricated. Unknown, stale, offline, bad and unsupported states are shown
   as explicit words with a reason.
2. Quality is first-class data. Colour, motion and icons are secondary cues.
3. Engineering mode and operator runtime are separate mental models. Engineering chrome never
   appears in the released operator runtime.
4. A module contributes through the workbench SDK. It must inherit the shell's density, focus,
   state vocabulary and keyboard behaviour.
5. Every destructive or live action states its target, current state, required role and outcome.
6. The fastest path is visible. Common engineering actions have a menu command, a button and a
   keyboard path where the platform allows it.
7. A surface is complete when it has loading, empty, offline, stale, bad-quality, error, success,
   dirty and permission-denied states where those states can occur.
