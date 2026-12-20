import { refusalText } from '../../api/client';

/** A Unix time in seconds as a local date and time. */
export function formatTime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleString();
}

/** A failure as a person reads it: the controller's own words when it gave any (`refusalText`). */
export function describeError(cause: unknown): string {
  return refusalText(cause);
}
