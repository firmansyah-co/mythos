// What two checks of workbench.mjs decide, kept apart from the page so that each can be fed
// samples and seen to fail (`node --test frontend/e2e/judge.test.mjs`).

/** The time a step has been active, from the "T <n> ms" drawn on it; null for any other text. */
export const stepMs = (text) => {
  const m = /^T (\d+(\.\d+)?) ms$/.exec(text ?? '');
  return m ? Number(m[1]) : null;
};

/**
 * busy, the N action of the step Run, against the steps of the chart, over samples
 * `{ run, pause, runT, pauseT, busy }` (a step's state, its time in ms, busy's Q as drawn):
 * FALSE in every sample where Pause has been active longer than the scan that activated it, and
 * TRUE in some sample where Run has. A scan runs the actions with the steps as they are and only
 * then clears transitions (ADR-013 §2.17), so after the one scan that activates a step (its time
 * 0 ms) the action of the step just left still shows the Q of that scan: such a sample says
 * nothing of what busy does while Pause is active, and is not judged. At least one sample of a
 * settled Pause is needed: none judges nothing, and fails.
 */
export function busyFollowsRun(seen) {
  const settled = (step) => seen.filter((s) => s[step] === 'active' && typeof s[`${step}T`] === 'number' && s[`${step}T`] > 0);
  const pause = settled('pause');
  return pause.length > 0 && pause.every((s) => s.busy === 'FALSE') && settled('run').some((s) => s.busy === 'TRUE');
}

/**
 * Whether a task row of Settings → Runtimes shows runs that were measured: a count above 0.
 * The page reads the list once a second, and a listing read before the task's first run says
 * "0", which is a measurement and not yet the one waited for.
 */
export const taskHasRun = (row) => !!row && /^\d+$/.test(row.runs ?? '') && Number(row.runs) > 0;
