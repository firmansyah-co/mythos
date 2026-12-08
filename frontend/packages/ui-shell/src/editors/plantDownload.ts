import type { DeviceDownload } from '../api/client';

/** How a download's report is shown: `good` only when the node said it runs what was sent. */
export type DownloadTone = 'good' | 'warn' | 'bad';

const WORST: Record<DownloadTone, number> = { good: 0, warn: 1, bad: 2 };

/**
 * What a download did to one device, in words. "Running" is said only when the node said so
 * (`in_force: true`); installed and not running is never worded as downloaded.
 */
export function downloadWords(download: DeviceDownload, here = false): { text: string; tone: DownloadTone } {
  // `here`: the plant says the device is on this node, which the answer names only "this".
  const node = here ? 'this node' : (download.node ?? 'its node');
  const also = download.id_problem ? ` (${download.id_problem})` : '';
  switch (download.state) {
    case 'done':
      // A problem said beside a success is not shown in the tone of a success.
      if (download.in_force === true) {
        return { text: `downloaded, and ${node} runs it${also}`, tone: download.id_problem ? 'warn' : 'good' };
      }
      if (download.in_force === false) {
        return { text: `downloaded to ${node}, which says it does NOT run it${also}`, tone: 'bad' };
      }
      return {
        text: `downloaded to ${node}, which did not say whether it runs it${also}`,
        tone: 'warn',
      };
    case 'not_in_force':
      return {
        text: `installed on ${node} but NOT RUNNING: ${download.why_not_in_force ?? download.error ?? 'it did not say why'}${also}`,
        tone: 'bad',
      };
    case 'skipped':
      return { text: `skipped${download.error ? ` (${download.error})` : ''}`, tone: 'warn' };
    case 'refused':
    case 'unreachable':
      return { text: `${download.state}${download.error ? ` (${download.error})` : ''}`, tone: 'bad' };
    default:
      // A state this page does not know is shown as it came, never as a success.
      return { text: `${String(download.state)}${download.error ? ` (${download.error})` : ''}`, tone: 'bad' };
  }
}

/**
 * A download-all, in one sentence per device, and the worst of their tones. `here` holds the
 * ids of the devices the plant says are on this node. `complete` is the controller's own
 * verdict: when it is false the result is never good and never headed as every device running,
 * whatever each row says.
 */
export function downloadAllWords(
  devices: DeviceDownload[],
  here: ReadonlySet<string> = new Set(),
  complete = true
): { text: string; tone: DownloadTone } {
  const each = devices.map((d) => ({ device: d.device, ...downloadWords(d, here.has(d.device)) }));
  const rows = each.reduce<DownloadTone>((worst, d) => (WORST[d.tone] > WORST[worst] ? d.tone : worst), 'good');
  const tone: DownloadTone = !complete && rows === 'good' ? 'warn' : rows;
  const words = each.map((d) => `${d.device}: ${d.text}`).join('; ');
  if (each.length === 0) return { text: 'No device was downloaded: the plant reported none.', tone: 'warn' };
  const head =
    tone === 'good'
      ? 'Every device downloaded and running.'
      : !complete
        ? 'The controller says the download is not complete:'
        : tone === 'warn'
          ? 'Not every device is confirmed downloaded and running:'
          : 'Not every device downloaded and running:';
  return { text: `${head} ${words}`, tone };
}
