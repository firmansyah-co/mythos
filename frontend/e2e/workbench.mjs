// End-to-end check of the workbench, run by scripts/e2e.sh.
//
// Drives headless Chromium over the DevTools protocol against a real mythos-server and a real
// (simulated) Modbus TCP device: real elements are clicked and typed into, and what is asserted
// is what the page shows and what the controller reports. Nothing is stubbed.
//
// usage: node workbench.mjs <screenshot dir> <server base URL> <simulator port> [chromium]
//
// Chromium's profile is the directory MYTHOS_E2E_PROFILE names, which e2e.sh removes when the run
// ends. Without it, the script makes one of its own in the system's temporary directory and
// removes it however the run ends (a pass, a failure, SIGINT, SIGTERM or SIGHUP), unless
// MYTHOS_E2E_KEEP=1, when it says where it is.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { busyFollowsRun, stepMs, taskHasRun } from './judge.mjs';
import {
  ALLOWED, DELTA, FRAMES, MASK_OFF, MASK_ON, SCALE, SIZES, STILL_OFF, STILL_ON, VISUAL_SET,
  compare, diffPicture, pictureName, pngOf, pngPixels, shrink,
} from './visual.mjs';

// axe-core, put into each tab the first time it is needed: every screenshot is also checked
// against the WCAG 2.1 A and AA rules (the M4 exit gate).
const AXE_SOURCE = createRequire(import.meta.url)('axe-core').source;
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

const [outDir, base, simPort, chromium = 'chromium'] = process.argv.slice(2);
if (!outDir || !base || !simPort) {
  console.error('usage: node workbench.mjs <screenshot dir> <server base URL> <simulator port> [chromium]');
  process.exit(2);
}
// The account e2e.sh created: the browser signs in with it, and the checks made from here
// directly against the API carry its access token.
const { MYTHOS_E2E_USER: user, MYTHOS_E2E_PASSWORD: password, MYTHOS_E2E_TOKEN: token } = process.env;
if (!user || !password || !token) {
  console.error('workbench.mjs: MYTHOS_E2E_USER, MYTHOS_E2E_PASSWORD and MYTHOS_E2E_TOKEN are required');
  process.exit(2);
}
// The control program e2e.sh compiled (frontend/e2e/fan.st): its name, bytecode and symbols.
if (!process.env.MYTHOS_E2E_PROGRAM) {
  console.error('workbench.mjs: MYTHOS_E2E_PROGRAM is required (the compiled control program)');
  process.exit(2);
}
const fanProgram = JSON.parse(readFileSync(process.env.MYTHOS_E2E_PROGRAM, 'utf8'));
const api = (url, init = {}) =>
  fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` } });
const port = 9400 + Math.floor(Math.random() * 400);
const ownProfile = !process.env.MYTHOS_E2E_PROFILE;
const profile = process.env.MYTHOS_E2E_PROFILE || mkdtempSync(join(tmpdir(), 'e2e-'));
// Chromium's own temporary files (its singleton socket's directory, which a browser stopped by
// SIGKILL leaves behind) go inside the profile, and with it.
const chromeTmp = join(profile, 'tmp');
mkdirSync(chromeTmp, { recursive: true });
const chrome = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--window-size=1440,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMPDIR: chromeTmp } });
// The end of what Chromium printed, which says why it did not start. A TMPDIR so deep that its
// singleton socket's path passes 107 bytes stops it at once ("Socket path too long").
let chromeSaid = '';
chrome.stderr.on('data', (chunk) => { chromeSaid = (chromeSaid + chunk).slice(-4000); });
const chromeGone = new Promise((r) => chrome.once('exit', r));
// Chromium is stopped, and the profile this script made removed, however the run ends.
const removeOwnProfile = () => {
  if (!ownProfile) return;
  if (process.env.MYTHOS_E2E_KEEP === '1') { console.log(`chromium profile kept: ${profile}`); return; }
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } catch (e) { console.log(`the chromium profile ${profile} could not be removed: ${e.message}`); }
};
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => {
    console.log(`FAIL  the run was interrupted (${signal})`);
    chrome.kill('SIGKILL');
    chromeGone.then(() => { removeOwnProfile(); process.exit(code); });
    setTimeout(() => { removeOwnProfile(); process.exit(code); }, 3000).unref();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function http(path, init) {
  for (let i = 0; i < 50; i++) { try { return await fetch(`http://127.0.0.1:${port}${path}`, init); } catch { await sleep(200); } }
  const lines = chromeSaid.split('\n').map((line) => line.trim()).filter(Boolean);
  const why = lines.find((line) => line.includes('FATAL')) ?? lines.at(-1);
  throw new Error(`chromium did not start${why ? ` — it said: ${why}` : ''}`);
}
let failures = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); if (!ok) failures++; };
// The visual regression set (visual.mjs) is compared with the pictures kept in e2e/visual/.
// MYTHOS_E2E_VISUALS=write draws them anew instead, and such a run verifies none of them.
const visualDir = join(dirname(fileURLToPath(import.meta.url)), 'visual');
const writingVisuals = process.env.MYTHOS_E2E_VISUALS === 'write';
const visualsDrawn = new Set();
let visualsWritten = 0;

try {
  const browserVersion = (await (await http('/json/version')).json()).Browser;
  // A tab of the browser, opened at `url` and driven over its own connection.
  const open = async (url) => {
    const target = await (await http(`/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    let id = 0; const pending = new Map();
    socket.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
    await new Promise((r) => { socket.onopen = r; });
    const send = (method, params = {}) => new Promise((r) => { const n = ++id; pending.set(n, r); socket.send(JSON.stringify({ id: n, method, params })); });
    const evaluate = async (expression) => {
      const m = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description ?? 'page error');
      return m.result?.result?.value;
    };
    return { target, socket, send, evaluate };
  };
  const mainTab = await open(base + '/#/project/plant_a/devices');
  const { socket: ws, send, evaluate } = mainTab;
  // A control pushed past an edge is invisible to a DOM test: every screenshot measures them all.
  const OVERFLOW = `(() => { const out = [];
      for (const c of document.querySelectorAll('button, input, select, textarea, a, [role="tab"]')) {
        const r = c.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
        if (getComputedStyle(c).visibility === 'hidden') continue;
        // Collapsed source disclosures keep their controls in the DOM but do not expose them on
        // the photographed screen. Do not report their off-screen text editor as a layout fault.
        if (c.closest('details:not([open])')) continue;
        // A row of tabs that scrolls keeps its selected tab in view and reaches the others by
        // scrolling (HIG §3.2): those, and their close buttons, may lie past its edge.
        const row = c.closest('[role="tablist"]');
        if (row && /auto|scroll/.test(getComputedStyle(row).overflowX) && c.getAttribute('aria-selected') !== 'true') continue;
        let worst = 0, kind = '';
        const test = (b, k) => { const dx = Math.max(r.right - b.right, b.left - r.left); if (dx > worst) { worst = dx; kind = k; } };
        test({ left: 0, right: innerWidth }, 'viewport');
        for (let p = c.parentElement; p; p = p.parentElement) { const st = getComputedStyle(p);
          if (st.overflowX !== 'visible') test(p.getBoundingClientRect(), ((p.className && String(p.className).split(' ')[0]) || p.tagName) + '/' + st.overflowX);
          // A viewport-fixed layer escapes its parent's scroll box. Its controls
          // still have to fit the viewport and every clipping box inside it.
          if (st.position === 'fixed' && p.offsetParent === null) break;
        }
        if (worst > 0.5) out.push((c.getAttribute('data-testid') || c.getAttribute('aria-label') || c.textContent.trim().slice(0, 30)) + ' @' + kind + ' ' + Math.round(worst) + 'px');
      } return out; })()`;
  // The screens of the visual set (visual.mjs) are drawn again at both target sizes and in each
  // theme, at rest and with what changes from run to run covered, and compared with the picture
  // kept of each. At the tablet size their controls are measured against the edges too.
  const visualOf = async ({ send, evaluate }, name, drawn) => {
    const themes = drawn === null ? ['light'] : [drawn, drawn === 'dark' ? 'light' : 'dark'];
    await evaluate(`window.__e2eFocus = document.activeElement; ${STILL_ON}`);
    try {
      for (const size of SIZES) {
        const desktop = size.width === 1440 && size.height === 900;
        await send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: false });
        await sleep(desktop ? 100 : 700);
        if (!desktop) {
          const survey = await evaluate(OVERFLOW);
          check(`${name} at ${size.width}×${size.height}: no control is past the edge of the window or of a box that cuts it off`, survey.length === 0, JSON.stringify(survey));
        }
        // Taken right after the window changed size, a picture drew a table's headers a pixel
        // lower in some runs and not in others. A picture taken after a change of theme never
        // did, so the first theme is set after a round trip through the other.
        if (drawn !== null) {
          await evaluate(`document.documentElement.dataset.theme = '${themes[1]}'; true`);
          await evaluate(FRAMES);
        }
        for (const theme of themes) {
          if (drawn !== null) await evaluate(`document.documentElement.dataset.theme = '${theme}'; true`);
          // The picture is of a screen at rest: taken again until two in a row are alike, as a
          // layout still settling after the window changed size draws each one apart.
          let m = null, covered = 0, takes = 0, rested = false;
          for (let previous = null; takes < 8 && !rested; takes++) {
            if (previous !== null) await sleep(150);
            await evaluate(FRAMES);
            covered = await evaluate(MASK_ON);
            m = await send('Page.captureScreenshot', { format: 'png' });
            await evaluate(MASK_OFF);
            rested = previous === m.result.data;
            previous = m.result.data;
          }
          const small = shrink(pngPixels(Buffer.from(m.result.data, 'base64')), SCALE);
          const file = pictureName(name, size, theme);
          if (writingVisuals) {
            mkdirSync(visualDir, { recursive: true });
            writeFileSync(join(visualDir, file), pngOf(small));
            visualsWritten++;
            console.log(`WROTE ${file} (${covered} covered, ${rested ? `at rest after ${takes} pictures` : 'NOT AT REST after 8 pictures'})`);
            continue;
          }
          let kept = null;
          try { kept = pngPixels(readFileSync(join(visualDir, file))); } catch { kept = null; }
          const result = kept && compare(kept, small, DELTA);
          const same = Boolean(result?.sameSize && result.differing <= ALLOWED);
          check(`${name} at ${size.width}×${size.height} in the ${theme} theme looks as its picture in e2e/visual/ shows`, same,
            result ? JSON.stringify({ ...result, covered, takes, rested, browser: browserVersion }) : `there is no picture ${file}: MYTHOS_E2E_VISUALS=write draws one`);
          if (!same) {
            writeFileSync(join(outDir, `visual-${file}`), pngOf(small));
            writeFileSync(join(outDir, `visual-full-${file}`), Buffer.from(m.result.data, 'base64'));
            if (result?.sameSize) writeFileSync(join(outDir, `visual-diff-${file}`), pngOf(diffPicture(kept, small, DELTA)));
          }
        }
        if (drawn !== null) await evaluate(`document.documentElement.dataset.theme = '${drawn}'; true`);
      }
    } finally {
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(700);
      await evaluate(`${STILL_OFF}; (() => { const was = window.__e2eFocus; delete window.__e2eFocus;
        if (was && was.isConnected && document.activeElement !== was) was.focus({ preventScroll: true }); return true; })()`);
    }
    visualsDrawn.add(name);
  };
  // A screenshot of a tab, named `name`.
  const shotOf = async (tab, name) => { const { send, evaluate } = tab; const m = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(outDir, `${name}.png`), Buffer.from(m.result.data, 'base64'));
    const survey = await evaluate(OVERFLOW);
    check(`${name}: no control is past the edge of the window or of a box that cuts it off`, survey.length === 0, JSON.stringify(survey));
    // An element of a screen whose box is too small for what it draws says CUT OFF (HIG §6.4). Every
    // screen photographed gives its elements the room they need, so none says it.
    if (await evaluate(`!!document.querySelector('.element-fit')`)) {
      const cut = await evaluate(`[...document.querySelectorAll('[data-testid="element-cut-off"]')].map((t) => {
        const e = t.closest('[data-element-type]'), drawn = t.parentElement.firstElementChild;
        return e?.getAttribute('data-element-type') ?? drawn?.getAttribute('data-testid') ?? drawn?.className ?? '?'; })`);
      check(`${name}: no element of the screen cuts off what it draws`, cut.length === 0, JSON.stringify(cut));
    }
    // What the screenshot shows meets WCAG 2.1 A and AA as axe-core checks it, in the theme it is
    // drawn in and, where the workbench sets one, in the other: the title bar switches them. The
    // sign-in page sets none and is drawn light only.
    if (!(await evaluate(`typeof window.axe === 'object'`))) await evaluate(`${AXE_SOURCE}\n;true`);
    const audit = () => evaluate(`axe.run(document, { runOnly: { type: 'tag', values: ${JSON.stringify(AXE_TAGS)} }, resultTypes: ['violations'] })
      .then((r) => r.violations.map((v) => ({ rule: v.id, impact: v.impact, help: v.help, count: v.nodes.length,
        nodes: v.nodes.slice(0, 4).map((n) => ({ target: n.target.join(' '), html: n.html.slice(0, 160), why: (n.failureSummary || '').slice(0, 300) })) })))`);
    const drawn = await evaluate(`document.documentElement.dataset.theme ?? null`);
    const shown = await audit();
    check(`${name}: axe-core finds no WCAG 2.1 A or AA violation in the ${drawn ?? 'light'} theme`, shown.length === 0, JSON.stringify(shown));
    if (drawn !== null) {
      const other = drawn === 'dark' ? 'light' : 'dark';
      await evaluate(`document.documentElement.dataset.theme = '${other}'; true`);
      const swapped = await audit();
      await evaluate(`document.documentElement.dataset.theme = '${drawn}'; true`);
      check(`${name}: axe-core finds no WCAG 2.1 A or AA violation in the ${other} theme`, swapped.length === 0, JSON.stringify(swapped));
    }
    if (VISUAL_SET.includes(name)) await visualOf(tab, name, drawn);
  };
  const center = (query) => evaluate(`(() => {
    const r = (${query}).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  const drag = async (from, to, beforeRelease) => {
    const move = (point, buttons) => send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', ...point, buttons, button: buttons ? 'left' : 'none',
    });
    await move(from, 0);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
    await move({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, 1);
    await move(to, 1);
    if (beforeRelease) {
      await sleep(100);
      await beforeRelease();
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1 });
    await move({ x: 2, y: 2 }, 0);
    await sleep(250);
  };
  // Use the real focus chain: a DOM click followed by editor.focus() masks
  // lost focus when a toolbar button is replaced by a routing draft.
  const clickDiagramButton = async (selector) => {
    const node = `document.querySelector(${JSON.stringify(selector)})`;
    await evaluate(`${node}.scrollIntoView({block:'nearest',inline:'nearest'}); true`);
    await sleep(150);
    const pos = await center(node);
    if (!await evaluate(`${node}.contains(document.elementFromPoint(${pos.x}, ${pos.y}))`)) throw new Error('Unreachable control ' + selector);
    await drag(pos, pos);
  };
  const tapVisible = async (selector) => {
    const point = await evaluate(`(() => {
      const b = document.querySelector(${JSON.stringify(selector)});
      if (!b) return null;
      b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = b.getBoundingClientRect();
      const x=r.left+r.width/2, y=r.top+r.height/2;
      return b.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
    })()`);
    if (!point) return false;
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(280);
    return true;
  };
  const shot = (name) => shotOf(mainTab, name);

  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.enable');
  await sleep(2500);

  // Helpers that live in the page. `type` sets the value the way a keystroke does for React.
  await evaluate(`
    window.__t = {
      click(text) {
        const b = [...document.querySelectorAll('button')].find((el) => el.textContent.trim().includes(text));
        if (!b) throw new Error('no button: ' + text);
        if (b.disabled) throw new Error('button is disabled: ' + text);
        b.click();
      },
      type(label, value, index = 0) {
        const el = document.querySelectorAll('[aria-label="' + label + '"]')[index];
        if (!el) throw new Error('no field: ' + label);
        const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
        el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      },
      dblclick(testId, index = 0) {
        const el = document.querySelectorAll('[data-testid="' + testId + '"]')[index];
        if (!el) throw new Error('no element: ' + testId);
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      },
      press(label, key) {
        const el = document.querySelector('[aria-label="' + label + '"]');
        if (!el) throw new Error('no field: ' + label);
        el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      },
      clickTestId(testId) {
        const el = document.querySelector('[data-testid="' + testId + '"]');
        if (!el) throw new Error('no element: ' + testId);
        el.click();
      },
      rect(sel) {
        const el = document.querySelector(sel);
        if (!el) throw new Error('no element: ' + sel);
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      },
      text(sel) { return [...document.querySelectorAll(sel)].map((el) => el.textContent.trim()); },
      has(sel) { return document.querySelector(sel) !== null; },
    }; true`);

  // Signing in. The address names a project, and nothing of it is shown until the controller
  // knows who is asking.
  check('the workbench asks to sign in before showing anything',
    await evaluate(`__t.has('[data-testid="sign-in"]') && !__t.has('[data-testid="connection-editor"]')`));
  await evaluate(`(() => {
    const set = (sel, value) => {
      const el = document.querySelector(sel);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('input[autocomplete="username"]', ${JSON.stringify(user)});
    set('input[type="password"]', 'not the password');
    return true; })()`);
  await evaluate(`__t.click('Sign in')`); await sleep(800);
  const signInRefusal = await evaluate(`__t.text('[role="alert"]')`);
  check('a wrong password is refused, in the controller’s words and without an HTTP status line',
    JSON.stringify(signInRefusal) === '["unknown user or wrong password"]', JSON.stringify(signInRefusal));
  // The page every session starts on, with its refusal shown.
  await shot('e2e_0_sign_in_refused');
  await evaluate(`(() => {
    const el = document.querySelector('input[type="password"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(password)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true; })()`);
  await evaluate(`__t.click('Sign in')`); await sleep(2500);
  check('signing in opens the project the address names', !(await evaluate(`__t.has('[data-testid="sign-in"]')`)));

  check('the project opens on Devices & networks with nothing configured',
    await evaluate(`__t.has('[data-testid="no-connections"]')`));

  // 1. Add a connection and try to save it empty.
  await evaluate(`__t.click('Add connection')`); await sleep(300);
  check('adding a connection opens its configuration editor', await evaluate(`__t.has('[data-testid="connection-editor"]')`));
  await evaluate(`__t.click('Save configuration')`); await sleep(400);
  const errs = await evaluate(`__t.text('.field__error')`);
  check('saving it empty is refused in the form, field by field', errs.includes('A name is required') && errs.includes('Host is required'), errs.join(' | '));
  await shot('e2e_1_field_errors');

  // 2. Fill it in against the simulator, with one tag the device does not have.
  await evaluate(`
    __t.type('Name', 'boiler-plc'); __t.type('Poll interval (ms)', '250');
    __t.type('Host', '127.0.0.1'); __t.type('Port', '${simPort}');
    __t.type('Tag', 'BoilerHouse.Unit1.runtime_s'); __t.type('Address', '0'); true`);
  await evaluate(`__t.click('Add tag')`); await sleep(150);
  await evaluate(`__t.type('Tag', 'BoilerHouse.Unit1.steam_temp', 1); __t.type('Address', '2', 1); __t.type('Data type', 'f32', 1); true`);
  await evaluate(`__t.click('Add tag')`); await sleep(150);
  await evaluate(`__t.type('Tag', 'BoilerHouse.Unit1.feed_flow', 2); __t.type('Address', '99', 2); true`);
  await sleep(200);
  check('the draft is marked unsaved', await evaluate(`__t.has('[data-testid="unsaved"]')`));
  const leftover = await evaluate(`__t.text('.field__error')`);
  check('no field error is left beside a field that has been filled in', leftover.length === 0, leftover.join(' | '));
  await shot('e2e_2_filled_form');

  // 3. A configuration the controller refuses: the same tag twice.
  await evaluate(`__t.type('Tag', 'BoilerHouse.Unit1.runtime_s', 2)`);
  await evaluate(`__t.click('Save configuration')`); await sleep(900);
  const refused = await evaluate(`__t.text('[data-testid="server-problems"]').join(' ')`);
  check('a tag mapped twice is refused by the controller and the reason is shown', /mapped more than once/.test(refused), refused.slice(0, 160));
  check('nothing was saved on the controller', (await (await api(base + '/api/v1/projects/plant_a/io')).json()).config === null);
  check('the reason is shown once, not twice', (await evaluate(`document.querySelectorAll('.notice--bad').length`)) === 1);
  await shot('e2e_3_refused_by_controller');

  // 4. Fix it and save.
  await evaluate(`__t.type('Tag', 'BoilerHouse.Unit1.feed_flow', 2)`);
  await evaluate(`__t.click('Save configuration')`); await sleep(2500);
  check('after a successful save the draft is no longer unsaved', !(await evaluate(`__t.has('[data-testid="unsaved"]')`)));
  const stored = (await (await api(base + '/api/v1/projects/plant_a/io')).json()).config;
  check('the controller stored the connection with its three tags', stored?.connections?.[0]?.id === 'boiler-plc' && stored.connections[0].config.mappings.length === 3);
  const status = await (await api(base + '/api/v1/io/status')).json();
  check('the controller is running it, without a restart', status.connections?.[0]?.state === 'RUNNING' && status.connections[0].tags.length === 3, JSON.stringify(status.connections?.[0]?.state));

  // 5. The tree now has runtime nodes; open the live tag table from it.
  await sleep(2500);
  check('the tree shows the connection’s live tags node', await evaluate(`__t.has('[data-testid="tree-runtime-tags"]')`));
  await evaluate(`__t.dblclick('tree-runtime-tags')`); await sleep(2500);
  const rows = await evaluate(`[...document.querySelectorAll('[data-testid="tag-row"]')].map((tr) => ({
    uri: tr.getAttribute('data-uri'),
    state: tr.querySelector('[data-testid="tag-value"]').getAttribute('data-state'),
    value: tr.querySelector('[data-testid="tag-value"]').textContent,
    badge: tr.querySelector('[data-testid="quality-badge"]').textContent }))`);
  const by = Object.fromEntries(rows.map((r) => [r.uri.split('.').pop(), r]));
  check('runtime_s is live with a whole number', by.runtime_s?.state === 'live' && /^\d+$/.test(by.runtime_s.value), JSON.stringify(by.runtime_s));
  check('steam_temp is live with a REAL in the simulator’s range', by.steam_temp?.state === 'live' && Number(by.steam_temp.value) >= 20 && Number(by.steam_temp.value) <= 80, JSON.stringify(by.steam_temp));
  check('feed_flow (a register the device lacks) has no value and says CONFIG ERROR', by.feed_flow?.state === 'never-read' && by.feed_flow.value === '—' && by.feed_flow.badge === 'BAD CONFIG ERROR', JSON.stringify(by.feed_flow));
  const first = by.runtime_s?.value; await sleep(2200);
  const later = await evaluate(`document.querySelector('[data-uri="BoilerHouse.Unit1.runtime_s"] [data-testid="tag-value"]').textContent`);
  check('the value on screen follows the device', later !== first, `${first} -> ${later}`);
  await shot('e2e_4_live_tags_after_save');
  // A live value's length never moves the columns beside it: the value that updates from 74.2705
  // to 74.27051 would make every column right of it jitter. Its own text is set short, then long,
  // and put back, and the headers must not move.
  const columns = await evaluate(`(() => {
    const text = document.querySelector('[data-testid="tag-row"] [data-testid="tag-value"][data-state="live"]')?.firstChild;
    if (!text || text.nodeType !== 3) return null;
    const lefts = () => [...document.querySelectorAll('.grid thead th')].map((th) => Math.round(th.getBoundingClientRect().left));
    const was = text.nodeValue, shown = lefts();
    text.nodeValue = '7.1'; const short = lefts();
    text.nodeValue = '-1234.567'; const long = lefts();
    text.nodeValue = was;
    return { shown, short, long };
  })()`);
  check('a live value’s length does not move the tag table’s columns, short or long',
    columns !== null && columns.shown.length > 3 && JSON.stringify(columns.short) === JSON.stringify(columns.shown)
      && JSON.stringify(columns.long) === JSON.stringify(columns.shown), JSON.stringify(columns));

  // 6. Select a tag: its properties appear in the inspector.
  await evaluate(`document.querySelector('[data-uri="BoilerHouse.Unit1.steam_temp"]').click()`); await sleep(300);
  const props = await evaluate(`__t.text('[data-testid="tag-properties"]').join(' ')`);
  check('selecting a tag shows its properties, including where it is read from', /holding register 2/.test(props) && /REAL/.test(props), props.slice(0, 200));

  const until = async (expression, ms = 20000) => {
    const end = Date.now() + ms; let value;
    do { value = await evaluate(expression); if (value) return value; await sleep(250); } while (Date.now() < end);
    return value;
  };
  const treeView = async (view) => {
    const tab = `document.querySelector('#tree-tab-${view}')`;
    await until(`!!${tab}`, 5000);
    await evaluate(`${tab}.click()`);
    await until(`${tab}.getAttribute('aria-selected') === 'true'`, 1500);
  };
  const expandTree = async (id) => {
    await evaluate(`(() => {
      const row = document.querySelector('[data-testid="${id}"]');
      if (row.getAttribute('aria-expanded') === 'false') row.querySelector('.tree__twisty').click();
    })()`);
    await sleep(100);
  };
  // 7. HMI screens: create one from the tree, place an I/O field, bind it, and watch it read.
  await treeView('hmi');
  await evaluate(`__t.clickTestId('tree-add-screen')`); await sleep(200);
  await evaluate(`__t.type('Screen name', 'Boiler overview'); __t.press('Screen name', 'Enter'); true`); await sleep(900);
  check('a screen created from the tree opens in the screen editor', await evaluate(`__t.has('[data-testid="screen-editor"]')`));
  check('a new screen is reported as not released', (await evaluate(`__t.text('[data-testid="release-state"]')[0]`)) === 'NOT RELEASED');

  await evaluate(`__t.click('I/O field')`); await sleep(300);
  check('a new I/O field says NOT BOUND and shows no value',
    (await evaluate(`document.querySelector('[data-testid="io-field"]').getAttribute('data-state')`)) === 'not-bound');
  await evaluate(`__t.type('Tag', 'BoilerHouse.Unit1.steam_temp'); __t.type('Label', 'Steam temperature'); __t.type('Unit', '°C'); true`);
  await sleep(1200);
  const field = await evaluate(`(() => { const el = document.querySelector('[data-testid="io-field"]'); return {
    state: el.getAttribute('data-state'), value: el.querySelector('[data-testid="tag-value"]').textContent, text: el.textContent }; })()`);
  check('bound to a tag, the field shows the live value with its unit',
    field.state === 'live' && Number(field.value) >= 20 && Number(field.value) <= 80 && field.text.includes('°C') && field.text.includes('Steam temperature'),
    JSON.stringify(field));

  await evaluate(`__t.click('Text field')`); await sleep(200);
  await evaluate(`__t.type('Text', 'Boiler 1')`); await sleep(200);
  check('a text field shows what was typed', (await evaluate(`__t.text('.textfield')[0]`)) === 'Boiler 1');

  // Drag the text field with the mouse (it is the selected element, and on top), and read
  // where it ended up from its properties.
  const box = await evaluate(`__t.rect('[data-element-type="text"]')`);
  const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 });
  for (let step = 1; step <= 6; step++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + step * 40, y: from.y + step * 20, button: 'left', buttons: 1 });
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: from.x + 240, y: from.y + 120, button: 'left', clickCount: 1 });
  await sleep(300);
  const moved = await evaluate(`__t.rect('[data-element-type="text"]')`);
  const position = await evaluate(`[document.querySelector('[aria-label="X"]').value, document.querySelector('[aria-label="Y"]').value]`);
  check('dragging an element with the mouse moves it', moved.x - box.x > 150 && moved.y - box.y > 70, `${Math.round(box.x)},${Math.round(box.y)} -> ${Math.round(moved.x)},${Math.round(moved.y)}`);
  check('and it lands on the grid', Number(position[0]) % 8 === 0 && Number(position[1]) % 8 === 0, position.join(','));
  check('the screen is marked unsaved', await evaluate(`__t.has('[data-testid="screen-unsaved"]')`));

  // 7a. The editing tools with real input: the resize handle, Shift-click, a tool pressed with the
  // mouse, Ctrl+D and Ctrl+Z. Each is taken back, so the screen is saved as it was dragged.
  const CTRL = 2, SHIFT = 8;
  const mouseAt = async (x, y, modifiers = 0) => {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, modifiers });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, modifiers });
  };
  const chord = async (key, code, keyCode, modifiers) => {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers });
    await sleep(300);
  };
  const elementRects = () => evaluate(`[...document.querySelectorAll('[data-testid="screen-element"]')].map((el) => {
    const r = el.getBoundingClientRect(); return { type: el.getAttribute('data-element-type'), x: r.x, y: r.y, width: r.width, height: r.height }; })`);
  const near = (a, b) => Math.abs(a - b) < 1;

  const dragged = await evaluate(`__t.rect('[data-element-type="text"]')`);
  const handle = await evaluate(`__t.rect('[data-testid="resize-handle"]')`);
  const grip = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: grip.x, y: grip.y, button: 'left', clickCount: 1 });
  for (let step = 1; step <= 4; step++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x + step * 20, y: grip.y + step * 10, button: 'left', buttons: 1 });
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: grip.x + 80, y: grip.y + 40, button: 'left', clickCount: 1 });
  await sleep(300);
  const grown = await evaluate(`__t.rect('[data-element-type="text"]')`);
  const size = await evaluate(`[document.querySelector('[aria-label="Width"]').value, document.querySelector('[aria-label="Height"]').value]`);
  check('the resize handle makes the element larger and keeps its top left corner',
    grown.width - dragged.width > 40 && grown.height - dragged.height > 16 && near(grown.x, dragged.x) && near(grown.y, dragged.y),
    `${JSON.stringify(dragged)} -> ${JSON.stringify(grown)}`);
  check('and the new size is on the grid', Number(size[0]) % 8 === 0 && Number(size[1]) % 8 === 0, size.join(','));
  await chord('z', 'KeyZ', 90, CTRL);
  const unresized = await evaluate(`__t.rect('[data-element-type="text"]')`);
  check('Ctrl+Z takes the resize back', near(unresized.width, dragged.width) && near(unresized.height, dragged.height),
    JSON.stringify(unresized));

  const ioBox = await evaluate(`__t.rect('[data-element-type="io_field"]')`);
  await mouseAt(ioBox.x + ioBox.width / 2, ioBox.y + ioBox.height / 2, SHIFT); await sleep(300);
  check('Shift-click adds the I/O field to the selection', (await evaluate(`__t.text('[data-testid="selection-count"]')[0]`)) === '2 selected');
  const topTool = await evaluate(`__t.rect('[data-action="top"]')`);
  await mouseAt(topTool.x + topTool.width / 2, topTool.y + topTool.height / 2); await sleep(300);
  const aligned = await elementRects();
  check('Align top edges, pressed with the mouse, lines both up', aligned.length === 2 && near(aligned[0].y, aligned[1].y), JSON.stringify(aligned));
  await shot('e2e_5a_hmi_arrange');
  await chord('z', 'KeyZ', 90, CTRL);
  const unaligned = await elementRects();
  check('the canvas kept the keyboard focus, so Ctrl+Z after the tool takes the alignment back',
    near(unaligned.find((r) => r.type === 'text').y, dragged.y) && near(unaligned.find((r) => r.type === 'io_field').y, ioBox.y),
    JSON.stringify(unaligned));

  await chord('d', 'KeyD', 68, CTRL);
  check('Ctrl+D duplicates both selected elements', (await elementRects()).length === 4);
  await chord('z', 'KeyZ', 90, CTRL);
  check('and Ctrl+Z removes the copies again', (await elementRects()).length === 2);
  const restored = await evaluate(`__t.rect('[data-element-type="text"]')`);
  check('every edit is taken back: the text is where and as large as it was dragged',
    near(restored.x, dragged.x) && near(restored.y, dragged.y) && near(restored.width, dragged.width) && near(restored.height, dragged.height),
    `${JSON.stringify(dragged)} vs ${JSON.stringify(restored)}`);

  // 7b. The preview: the unsaved draft as the runtime draws it, full window, with nothing that
  // acts, and Escape back to the editor with the draft as it was.
  await evaluate(`document.querySelector('[data-testid="preview-screens"]').click()`); await sleep(1200);
  check('Preview shows the draft full window, in place of the workbench',
    (await evaluate(`__t.has('[data-testid="preview-view"]')`)) && !(await evaluate(`__t.has('[data-testid="project-view"]')`)));
  const previewed = await evaluate(`(() => ({
    mode: document.querySelector('[data-testid="preview-view"] .rt__mode')?.textContent,
    banner: document.querySelector('[data-testid="preview-banner"]')?.textContent,
    unsaved: !!document.querySelector('[data-testid="preview-unsaved"]'),
    release: document.querySelector('[data-testid="preview-release-state"]')?.textContent,
    elements: document.querySelectorAll('[data-testid="preview-view"] [data-testid="runtime-element"]').length,
    text: document.querySelector('[data-testid="preview-view"] .textfield')?.textContent,
    hash: location.hash }))()`);
  check('it is marked as a non-actuating preview of the draft, never as the runtime',
    previewed.mode === 'PREVIEW' && previewed.banner?.includes('PREVIEW OF THE DRAFT — NON-ACTUATING'), JSON.stringify(previewed));
  check('it shows the unsaved draft and says it is unsaved and not released',
    previewed.unsaved && previewed.release === 'NOT RELEASED' && previewed.elements === 2 && previewed.text === 'Boiler 1', JSON.stringify(previewed));
  check('the address is the preview of this screen', previewed.hash.startsWith('#/preview/plant_a/'), previewed.hash);
  check('the preview offers no Set value', !(await evaluate(`__t.has('[data-testid="preview-view"] [data-testid="io-field-write"]')`)));
  await shot('e2e_5b_hmi_preview');
  await chord('Escape', 'Escape', 27, 0);
  check('Escape returns to the editor, and the draft is still unsaved',
    (await evaluate(`__t.has('[data-testid="screen-editor"]')`)) && (await evaluate(`__t.has('[data-testid="screen-unsaved"]')`)));
  const back = await evaluate(`__t.rect('[data-element-type="text"]')`);
  check('and the text is where it was dragged',
    near(back.x, dragged.x) && near(back.y, dragged.y), `${JSON.stringify(dragged)} vs ${JSON.stringify(back)}`);

  await evaluate(`__t.click('Save screen')`); await sleep(900);
  check('after saving it is no longer unsaved', !(await evaluate(`__t.has('[data-testid="screen-unsaved"]')`)));
  const drafts = await (await api(base + '/api/v1/projects/plant_a/hmi/screens?view=draft')).json();
  const savedText = drafts[0]?.canvasData?.components?.find((c) => c.type === 'text');
  check('the controller stored the screen with both elements, at the dragged position',
    drafts[0]?.name === 'Boiler overview' && drafts[0].canvasData.components.length === 2 &&
    String(savedText?.x) === position[0] && String(savedText?.y) === position[1],
    JSON.stringify(savedText));
  check('saving does not release', (await (await api(base + '/api/v1/projects/plant_a/hmi/screens?view=active')).json()).length === 0);

  await evaluate(`__t.click('Release screens')`); await sleep(900);
  check('after releasing, the screen is reported as released', (await evaluate(`__t.text('[data-testid="release-state"]')[0]`)) === 'RELEASED');
  const active = await (await api(base + '/api/v1/projects/plant_a/hmi/screens?view=active')).json();
  check('the released version on the controller is the saved one', JSON.stringify(active[0]?.canvasData) === JSON.stringify(drafts[0]?.canvasData));
  check('the editor canvas exposes no operator writes', !(await evaluate(`__t.has('[data-testid="io-field-write"]')`)));
  await shot('e2e_5_hmi_screen');

  // Compile without changing the release. Check the actual browser download against
  // a second build of that revision made directly through the HMI module.
  {
    const id = drafts[0].id;
    const route = base + '/api/v1/projects/plant_a/hmi/screens/' + id + '/compile';
    await evaluate(`__t.clickTestId('compile-screen')`);
    await until(`__t.has('[data-testid="screen-compiler"][open]')`);
    check('the HMI compiler starts with the released screen', await evaluate(`document.querySelector('[aria-label="Screen source"]')?.value === 'active'`));
    await evaluate(`__t.clickTestId('run-compiler')`);
    const compiled = await until(`__t.text('[data-testid="screen-compile-result"]')[0] || __t.text('.hmi-compile [role="alert"]')[0]`);
    check('the released screen compiles with both elements', compiled?.includes('MHMI v1') && compiled.includes('Elements2'), compiled);
    await shot('e2e_5c_hmi_compiler');
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: outDir });
    await evaluate(`__t.click('Download .mhmi')`);
    const file = join(outDir, id + '-active.mhmi');
    for (let n = 0; n < 40 && !existsSync(file); ++n) await sleep(125);
    await send('Browser.setDownloadBehavior', { behavior: 'default' });
    const report = await (await api(route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ view: 'active' }),
    })).json();
    check('the downloaded MHMI file equals the controller build byte for byte',
      report.id === id && report.view === 'active' && report.fields === 1 && report.unbound === 0 &&
      existsSync(file) && readFileSync(file).toString('base64') === report.artifact_b64);
    await evaluate(`__t.type('Screen source', 'draft')`);
    check('switching source clears the previous download', !!await until(`!__t.has('[data-testid="screen-compile-result"]')`));
    await evaluate(`__t.clickTestId('run-compiler')`);
    check('the saved draft also compiles', !!await until(`__t.has('[data-testid="screen-compile-result"]')`));
    await evaluate(`document.querySelector('button[aria-label="Close compiler"]').click()`);
    await until(`!__t.has('[data-testid="screen-compiler"]')`);
    check('compilation leaves the release unchanged',
      JSON.stringify(active) === JSON.stringify(await (await api(base + '/api/v1/projects/plant_a/hmi/screens?view=active')).json()));
    check('closing the compiler restores focus to Compile',
      !!await until(`document.activeElement?.dataset.testid === 'compile-screen'`, 2000));
  }

  // View controls manipulate the viewport only. Exercise them after a save so
  // that even a single stray model edit is visible as an unsaved draft.
  {
    const clickTool = async (selector) => {
      const rect = await evaluate(`__t.rect(${JSON.stringify(selector)})`);
      await mouseAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
      await sleep(200);
    };
    const fits = `(() => {
      const v = document.querySelector('.screen__viewport');
      const c = document.querySelector('[data-testid="screen-canvas"]').getBoundingClientRect();
      const r = v.getBoundingClientRect();
      return c.width > 0 && c.height > 0 && c.left >= r.left && c.top >= r.top &&
        c.right <= r.right && c.bottom <= r.bottom && v.scrollWidth <= v.clientWidth && v.scrollHeight <= v.clientHeight;
    })()`;
    check('Fit shows all four canvas edges without scrolling', await evaluate(fits));
    const fieldId = await evaluate(`document.querySelector('[data-element-type="io_field"]').dataset.elementId`);
    await evaluate(`__t.type('Select screen element', ${JSON.stringify(fieldId)})`);
    check('the screen outline selects the I/O field and opens its binding',
      !!await until(`document.querySelector('[aria-label="Tag"]')?.value === 'BoilerHouse.Unit1.steam_temp'`));
    await clickTool('[aria-label^="Actual size,"]');
    const actual = await evaluate(`__t.rect('[data-testid="screen-canvas"]')`);
    check('actual size restores one pixel per canvas unit', actual.width === 1280 && actual.height === 720);
    await clickTool('[aria-label="Pan canvas"]');
    const pane = await evaluate(`__t.rect('.screen__viewport')`);
    const point = { x: pane.x + pane.width / 2, y: pane.y + pane.height / 2 };
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x - 64, y: point.y - 48, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x - 64, y: point.y - 48, button: 'left', clickCount: 1 });
    await sleep(200);
    const panned = await evaluate(`__t.rect('[data-testid="screen-canvas"]')`);
    check('pan moves the paper and preserves the selected field',
      near(panned.x, actual.x - 64) && near(panned.y, actual.y - 48) &&
      await evaluate(`__t.has('[data-element-type="io_field"][data-selected]')`), JSON.stringify({ actual, panned }));
    await chord('v', 'KeyV', 86, 0);
    await chord('0', 'Digit0', 48, 0);
    check('V and 0 return to selection and fit without editing',
      await evaluate(`${fits} && __t.has('[aria-label="Select and move"][aria-pressed="true"]') && !__t.has('[data-testid="screen-unsaved"]')`));
    // Drag over a blank area at the fitted scale. Deliver a final move at the
    // target so the browser has both dragenter and dragover before release.
    const tool = await evaluate(`__t.rect('.toolbox__item')`);
    const paper = await evaluate(`__t.rect('[data-testid="screen-canvas"]')`);
    const start = { x: tool.x + 60, y: tool.y + 16 };
    const end = { x: paper.x + paper.width * 0.75, y: paper.y + paper.height * 0.5 };
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 });
    for (let n = 1; n <= 8; ++n) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1,
        x: start.x + (end.x - start.x) * n / 8, y: start.y + (end.y - start.y) * n / 8 });
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', clickCount: 1 });
    check('the toolbox places a text field at the scaled drop point',
      !!await until(`document.querySelectorAll('[data-element-id]').length === 3 &&
        document.querySelector('[aria-label="X"]')?.value === '880' &&
        document.querySelector('[aria-label="Y"]')?.value === '344'`));
    await chord('z', 'KeyZ', 90, CTRL);
    check('one Undo takes the drop back to the saved draft',
      await evaluate(`document.querySelectorAll('[data-element-id]').length === 2 && !__t.has('[data-testid="screen-unsaved"]')`));
    await clickTool('[data-element-type="io_field"]');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
    await sleep(500);
    await clickTool('#inspector-tab-properties');
    check('the compact editor keeps the canvas and binding inspector reachable',
      await evaluate(`${fits} && __t.has('[data-testid="element-properties"]')`));
    await shot('e2e_5d_hmi_mobile');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 });
    await sleep(500);
  }

  // 8. The operator runtime: the released screen, full screen, with live values. It is opened with
  // a real click, since a browser fills the screen only on a user's gesture (SYS-REQ-085).
  const buttonRect = (text) => evaluate(`(() => { const b = [...document.querySelectorAll('button')]
    .find((el) => el.textContent.trim().includes(${JSON.stringify(text)})); if (!b) return null;
    const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const me = () => evaluate(`fetch('/api/v1/auth/me').then((r) => r.json())`);
  const start = await buttonRect('Start runtime');
  check('the project toolbar offers Start runtime', start !== null);
  if (start) await mouseAt(start.x, start.y);
  await sleep(1800);
  check('Start runtime opens the operator runtime', await evaluate(`__t.has('[data-testid="runtime-view"]')`));
  check('the engineering workbench is no longer on screen', !(await evaluate(`__t.has('[data-testid="project-view"]')`)));
  check('the runtime fills the screen', await evaluate(`document.fullscreenElement === document.documentElement`));
  const lockedAs = await me();
  check('the session is locked to operator actions while the runtime is shown',
    lockedAs.role === 'operator' && lockedAs.locked === true, JSON.stringify(lockedAs));
  const rtField = await evaluate(`(() => { const el = document.querySelector('[data-testid="runtime-view"] [data-testid="io-field"]'); return el && {
    state: el.getAttribute('data-state'), value: el.querySelector('[data-testid="tag-value"]').textContent }; })()`);
  check('the runtime shows the live value on the released screen', rtField?.state === 'live' && Number(rtField.value) >= 20 && Number(rtField.value) <= 80, JSON.stringify(rtField));
  check('and the released text', (await evaluate(`__t.text('[data-testid="runtime-view"] .textfield')[0]`)) === 'Boiler 1');
  check('it reports the stream as online', (await evaluate(`__t.text('[data-testid="runtime-stream"]')[0]`)) === 'ONLINE');
  check('the address is the runtime, so a reload returns to it', (await evaluate(`location.hash`)) === '#/runtime/plant_a');

  // Exercise the real operator dialog against the simulator's writable register 10.
  // Keep the live temperature measurement unchanged and restore the original project below.
  {
    const setpoint = 'BoilerHouse.Unit1.fan_speed';
    const ioPath = base + '/api/v1/projects/plant_a/io';
    const draftPath = base + '/api/v1/projects/plant_a/hmi/screens/' + drafts[0].id + '/draft';
    const save = async (url, body) => {
      const result = await api(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!result.ok) throw new Error('Could not save HMI fixture: ' + await result.text());
    };
    const extra = structuredClone(stored);
    extra.connections[0].config.mappings.push({ ...extra.connections[0].config.mappings[0], uri: setpoint, address: 10 });
    await save(ioPath, extra);
    const proof = structuredClone(drafts[0].canvasData);
    proof.components.push({ type: 'io_field', id: 'fan-speed', tag: setpoint, x: 48, y: 272,
      width: 320, height: 80, label: 'Fan speed', unit: 'rpm' });
    await save(draftPath, proof);
    await api(base + '/api/v1/projects/plant_a/hmi/commit', { method: 'POST' });
    const button = '[aria-label="Set value for Fan speed"]';
    const hasButton = await until(`__t.has('${button}')`, 10000);
    check('a released writable field on the simulated Modbus device offers Set value', hasButton);
    if (hasButton) {
      await evaluate(`document.querySelector('${button}').click()`);
      check('the dialog focuses the proposed value', await until(`document.activeElement?.dataset.testid === 'io-field-input'`, 2000));
      const key = async (key, code) => {
        for (const type of ['keyDown', 'keyUp']) {
          const text = type === 'keyDown' && key === 'Enter' ? '\r' : undefined;
          await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code, text });
        }
      };
      await key('Escape', 27);
      check('Escape cancels and restores focus to the exact field', await until(`document.activeElement === document.querySelector('${button}')`, 2000));
      await key('Enter', 13);
      check('Enter on the focused trigger reopens the dialog', await until(`document.activeElement?.dataset.testid === 'io-field-input'`, 2000));
      await send('Input.insertText', { text: '42' });
      await key('Tab', 9);
      check('Tab moves to the required reason', await evaluate(`document.activeElement?.dataset.testid === 'io-field-reason'`));
      await send('Input.insertText', { text: 'Commissioning the loopback simulator' });
      await shot('e2e_6_hmi_confirm');
      await key('Tab', 9);
      await key('Tab', 9);
      check('confirmation requires a separate keyboard action', await evaluate(`document.activeElement?.dataset.testid === 'io-field-confirm'`));
      await key('Enter', 13);
      check('the controller confirms the requested write', await until(`__t.has('[data-testid="io-field-written"]')`, 5000));
      check('the next poll reads 42 from the simulator', await until(`document.querySelector('${button}')?.closest('.iofield')?.querySelector('[data-testid="tag-value"]')?.textContent === '42'`, 5000));
      const audit = await (await api(base + '/api/v1/system/audit?limit=10')).json();
      check('the operator action is recorded once with its released screen and reason', audit.filter((entry) =>
        entry.action === 'hmi_write_result' && entry.outcome === 'confirmed' && entry.value?.screen_id === drafts[0].id &&
        entry.value?.element_id === 'fan-speed' && entry.value?.reason === 'Commissioning the loopback simulator').length === 1);
      await shot('e2e_6_hmi_readback');
    }
    await save(draftPath, drafts[0].canvasData);
    await api(base + '/api/v1/projects/plant_a/hmi/commit', { method: 'POST' });
    await save(ioPath, stored);
    await sleep(1000);
  }

  // Another engineer releases a change. The runtime must follow without a reload.
  const revised = structuredClone(drafts[0].canvasData);
  revised.components.find((c) => c.type === 'text').text = 'Boiler 1 — revised';
  await api(`${base}/api/v1/projects/plant_a/hmi/screens/${drafts[0].id}/draft`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(revised) });
  await sleep(700);
  check('a saved but unreleased change does not reach the operator', (await evaluate(`__t.text('[data-testid="runtime-view"] .textfield')[0]`)) === 'Boiler 1');
  await api(`${base}/api/v1/projects/plant_a/hmi/commit`, { method: 'POST' });
  await sleep(1500);
  check('a release made elsewhere appears in the runtime without a reload',
    (await evaluate(`__t.text('[data-testid="runtime-view"] .textfield')[0]`)) === 'Boiler 1 — revised');
  await shot('e2e_6_operator_runtime');

  // A second tab shares the session's cookie, so that is where the lock would be got round: it
  // finds the locked screen, never the workbench, and the controller refuses it an engineer's change.
  const lockedTab = await open(base + '/#/project/plant_a/devices');
  await lockedTab.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const inLockedTab = (testId) => lockedTab.evaluate(`!!document.querySelector('[data-testid="${testId}"]')`);
  let lockedScreenShown = false;
  for (const end = Date.now() + 10000; !lockedScreenShown && Date.now() < end;) { await sleep(250); lockedScreenShown = await inLockedTab('locked-screen'); }
  check('a second tab of the locked session finds the locked screen, not the workbench',
    lockedScreenShown && !(await inLockedTab('project-view')) && !(await inLockedTab('runtime-view')));
  const lockedTabCreate = await lockedTab.evaluate(`fetch('/api/v1/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'locked_tab', name: 'locked_tab', description: '', author: 'e2e' }) }).then((r) => r.status)`);
  check('and the controller refuses it an engineer\'s change', lockedTabCreate === 403, String(lockedTabCreate));
  await shotOf(lockedTab, 'e2e_6b_locked_tab');
  lockedTab.socket.close();
  await http(`/json/close/${lockedTab.target.id}`);
  await http(`/json/activate/${mainTab.target.id}`); await sleep(500);
  const fullAfterLockedTab = await evaluate(`document.fullscreenElement === document.documentElement`);

  // The browser leaves the full screen whenever its user asks (Escape, here as the page's own
  // call): the runtime stays, and offers the full screen again, on a real click.
  await evaluate(`(document.fullscreenElement ? document.exitFullscreen() : Promise.resolve()).then(() => true)`); await sleep(300);
  check('leaving the full screen leaves the runtime shown and offers the full screen again',
    await evaluate(`!document.fullscreenElement && __t.has('[data-testid="runtime-view"]') && __t.has('[data-testid="runtime-fullscreen"]')`),
    `full screen still taken after the second tab: ${fullAfterLockedTab}`);
  const again = await buttonRect('Full screen');
  if (again) await mouseAt(again.x, again.y);
  check('Full screen fills the screen again', await until(`document.fullscreenElement === document.documentElement`, 3000));

  // Leaving takes an engineer's or an administrator's sign-in. A wrong one leaves nothing.
  const leaveWith = (secret) => evaluate(`(() => {
    const set = (id, value) => {
      const el = document.querySelector('[data-testid="' + id + '"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('leave-runtime-username', ${JSON.stringify(user)});
    set('leave-runtime-password', ${JSON.stringify(secret)});
    return true; })()`);
  await evaluate(`__t.click('Exit runtime')`); await sleep(400);
  check('Exit runtime asks who leaves, and the runtime stays meanwhile',
    await evaluate(`__t.has('[data-testid="leave-runtime"]') && __t.has('[data-testid="runtime-view"]')`));
  await leaveWith('not the password');
  await evaluate(`__t.click('Sign in and leave')`);
  await until(`__t.has('[data-testid="leave-runtime-error"]')`, 10000);
  const leaveRefusal = await evaluate(`__t.text('[data-testid="leave-runtime-error"]')`);
  check('a wrong password is refused in the controller’s words, and the runtime stays',
    JSON.stringify(leaveRefusal) === '["unknown user or wrong password"]' &&
    await evaluate(`__t.has('[data-testid="runtime-view"]')`), JSON.stringify(leaveRefusal));
  await shot('e2e_6b_leave_runtime');
  await leaveWith(password);
  await evaluate(`__t.click('Sign in and leave')`);
  check('the sign-in returns to the workbench, out of the full screen',
    await until(`__t.has('[data-testid="project-view"]') && !document.fullscreenElement`, 10000));
  await until(`__t.has('[data-testid="tree-add-faceplate-type"]')`, 5000);
  const unlockedAs = await me();
  check('the workbench then runs as the account that signed in, unlocked',
    unlockedAs.username === user && unlockedAs.role === 'admin' && unlockedAs.locked === false, JSON.stringify(unlockedAs));

  // 8m. The faceplate library (M4), here after the operator runtime: a type built in the
  // workbench, released, and an instance of it bound to a tag the simulated device provides. The
  // controller's answers are read back. Both editors are closed at its end, so the sections after
  // it see the tabs they saw before.
  const STEAM_TAG = 'BoilerHouse.Unit1.steam_temp';
  const faceplates = `${base}/api/v1/projects/plant_a/hmi/faceplates`;
  await treeView('hmi');
  await evaluate(`__t.clickTestId('tree-add-faceplate-type')`); await sleep(200);
  await evaluate(`__t.type('Faceplate type name', 'Steam line')`);
  await evaluate(`__t.press('Faceplate type name', 'Enter')`);
  check('Add faceplate type opens the editor of the new type',
    await until(`__t.has('[data-testid="faceplate-type-editor"]')`, 5000) &&
    (await evaluate(`__t.text('[data-testid="faceplate-type-state"]')[0]`)) === 'NOT RELEASED');
  await evaluate(`__t.clickTestId('faceplate-add-member')`); await sleep(150);
  await evaluate(`__t.type('Name of member 1', 'Temperature')`);
  await evaluate(`__t.type('Data type of member 1', 'REAL')`);
  await evaluate(`document.querySelector('section[aria-label="Summary card"] [data-testid="faceplate-add-binding"]').click()`);
  await sleep(150);
  await evaluate(`__t.type('Key of binding 1 of the Summary card', 'temperature')`);
  await evaluate(`__t.type('UDT member of binding 1 of the Summary card', 'Temperature')`);
  await evaluate(`__t.type('Unit of binding 1 of the Summary card', '°C')`);
  // Its diagnostic popup, which the controller starts empty, presents the same key: the faceplate
  // then offers it as its details.
  await evaluate(`document.querySelector('section[aria-label="Diagnostic popup"] [data-testid="faceplate-add-binding"]').click()`);
  await sleep(150);
  await evaluate(`__t.type('Key of binding 1 of the Diagnostic popup', 'temperature')`);
  await evaluate(`__t.type('UDT member of binding 1 of the Diagnostic popup', 'Temperature')`);
  await evaluate(`__t.type('Unit of binding 1 of the Diagnostic popup', '°C')`);
  // Its alarm view, which the controller does not start a type with, presents the same key: the
  // faceplate then counts the alarms of the tag bound to it, and lists them.
  await evaluate(`__t.type('Add a view', 'ALARM')`); await sleep(150);
  await evaluate(`document.querySelector('section[aria-label="Alarm"] [data-testid="faceplate-add-binding"]').click()`);
  await sleep(150);
  await evaluate(`__t.type('Key of binding 1 of the Alarm', 'temperature')`);
  await evaluate(`__t.type('UDT member of binding 1 of the Alarm', 'Temperature')`);
  await evaluate(`__t.clickTestId('faceplate-type-save')`);
  check('the type is saved as a draft, not released',
    await until(`!__t.has('[data-testid="faceplate-type-unsaved"]')`, 5000) &&
    (await evaluate(`__t.text('[data-testid="faceplate-type-state"]')[0]`)) === 'NOT RELEASED');
  await evaluate(`__t.clickTestId('faceplate-type-release')`);
  check('Release gives the saved draft version 1, which no instance follows yet',
    (await until(`__t.text('[data-testid="faceplate-type-released"]')[0]`, 5000)) === 'Released v1. No instance follows this type.' &&
    (await evaluate(`__t.text('[data-testid="faceplate-type-state"]')[0]`)) === 'v1 RELEASED');
  const steamType = (await (await api(`${faceplates}/types`)).json()).types.find((t) => t.name === 'Steam line');
  check('the controller lists it as released, with nothing unreleased', steamType?.activeVersion === 1 && steamType?.hasDraft === false,
    JSON.stringify(steamType));
  const releasedType = await (await api(`${faceplates}/types/${steamType?.id}?view=active`)).json();
  // Field by field: the controller answers with its keys in its own order.
  const releasedMembers = releasedType.udt?.members ?? [];
  const releasedCard = releasedType.views?.find((v) => v.kind === 'SUMMARY_CARD')?.bindings ?? [];
  const releasedPopup = releasedType.views?.find((v) => v.kind === 'DIAGNOSTIC_POPUP')?.bindings ?? [];
  const releasedAlarm = releasedType.views?.find((v) => v.kind === 'ALARM')?.bindings ?? [];
  // An alarm key is given no unit: the controller keeps none.
  const presentsTemperature = (bindings, unit) => bindings.length === 1 && bindings[0].faceplateKey === 'temperature' &&
    bindings[0].udtProperty === 'Temperature' && bindings[0].access === 'READ_ONLY' && (bindings[0].unit ?? null) === unit;
  check('and its released version is what was built in the editor',
    releasedType.udt?.name === 'Steam_line' && releasedMembers.length === 1 &&
    releasedMembers[0].name === 'Temperature' && releasedMembers[0].dataType === 'REAL' &&
    presentsTemperature(releasedCard, '°C') && presentsTemperature(releasedPopup, '°C') && presentsTemperature(releasedAlarm, null),
    JSON.stringify(releasedType));
  await shot('e2e_8m_faceplate_type');

  await evaluate(`__t.clickTestId('tree-add-faceplate-instance')`); await sleep(200);
  await evaluate(`__t.type('Name of the Steam line instance', 'Steam line 1')`);
  await evaluate(`__t.press('Name of the Steam line instance', 'Enter')`);
  check('Add instance opens the editor of the new instance, which follows v1',
    await until(`__t.has('[data-testid="faceplate-instance-editor"]')`, 5000) &&
    (await evaluate(`__t.text('[data-testid="faceplate-instance-version"]')[0]`)) === 'Follows the released version, v1.');
  const offeredTags = await evaluate(`[...document.querySelector('select[aria-label="Tag bound to temperature"]').options].map((o) => o.value)`);
  check('the key is offered the tags the project configures', offeredTags.includes(STEAM_TAG), JSON.stringify(offeredTags));
  await evaluate(`__t.type('Tag bound to temperature', ${JSON.stringify(STEAM_TAG)})`);
  check('the binding is unsaved until it is saved', await until(`__t.has('[data-testid="faceplate-instance-unsaved"]')`, 2000));
  await evaluate(`__t.clickTestId('faceplate-instance-save')`);
  await until(`!__t.has('[data-testid="faceplate-instance-unsaved"]')`, 5000);
  const steamLine = (await (await api(`${faceplates}/instances?stage=active`)).json()).instances.find((i) => i.name === 'Steam line 1');
  check('the controller keeps the instance bound to the device tag, drawn with v1',
    steamLine?.resolvedVersion === 1 && steamLine?.typeVersion === null && steamLine?.bindings?.length === 1 &&
    steamLine.bindings[0].faceplateKey === 'temperature' && steamLine.bindings[0].tagUri === STEAM_TAG, JSON.stringify(steamLine));
  await shot('e2e_8m_faceplate_instance');
  // A tab closes with Delete (WAI-ARIA tabs): its X is the mouse's alone.
  for (const title of ['Faceplates / Steam line 1', 'Faceplates / Steam line']) {
    await evaluate(`[...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === ${JSON.stringify(title)}).focus(); true`);
    await chord('Delete', 'Delete', 46, 0);
  }
  const focusAfterClose = await evaluate(`({ role: document.activeElement?.getAttribute('role') ?? null,
    selected: document.activeElement?.getAttribute('aria-selected') ?? null })`);
  check('closing both editors with Delete returns to the screen, with focus on the tab of the editor shown',
    !(await evaluate(`__t.has('[data-testid="faceplate-type-editor"]') || __t.has('[data-testid="faceplate-instance-editor"]')`)) &&
    await evaluate(`__t.has('[data-testid="io-field"]')`) && focusAfterClose.role === 'tab' && focusAfterClose.selected === 'true',
    JSON.stringify(focusAfterClose));

  // The instance placed on that screen draws the device's live value, in the editor and in the
  // preview, which draws it as the operator runtime does. It is deleted again, so the screen is
  // left as it was.
  const screenBefore = await evaluate(`({ elements: document.querySelectorAll('[data-testid="screen-editor"] [data-testid="screen-element"]').length,
    unsaved: !!document.querySelector('[data-testid="screen-unsaved"]') })`);
  await evaluate(`[...document.querySelectorAll('[data-testid="toolbox"] .toolbox__item')].find((b) => b.querySelector('strong')?.textContent === 'Faceplate').click(); true`);
  await sleep(300);
  check('a faceplate placed on a screen draws nothing until an instance is chosen',
    (await evaluate(`document.querySelector('[data-testid="screen-editor"] [data-testid="faceplate"]')?.getAttribute('data-state')`)) === 'not-bound');
  const offeredInstances = await evaluate(`[...document.querySelector('select[aria-label="Faceplate instance"]').options].map((o) => o.textContent)`);
  check('the inspector offers the instances of the project', offeredInstances.includes('Steam line 1 — Steam line'), JSON.stringify(offeredInstances));
  await evaluate(`__t.type('Faceplate instance', ${JSON.stringify(steamLine?.id ?? '')})`);
  const faceplateIn = (scope) => `(() => { const f = document.querySelector('${scope} [data-testid="faceplate"]'); if (!f) return null;
    const row = f.querySelector('[data-testid="faceplate-reading"]');
    return { state: f.getAttribute('data-state'), name: f.querySelector('.faceplate__name')?.textContent, row: row?.getAttribute('data-state'),
      value: row?.querySelector('[data-testid="tag-value"]')?.textContent ?? null, text: row?.textContent ?? '' }; })()`;
  const liveIn = async (scope) => (await until(`(() => { const f = ${faceplateIn(scope)}; return f?.row === 'live' ? f : null; })()`, 5000)) ??
    (await evaluate(faceplateIn(scope)));
  const inEditor = await liveIn('[data-testid="screen-editor"]');
  check('with Steam line 1 chosen it draws the live steam temperature on its summary card, with the unit',
    inEditor?.state === 'drawn' && inEditor.name === 'Steam line 1' && inEditor.row === 'live' && Number(inEditor.value) >= 20 &&
    Number(inEditor.value) <= 80 && inEditor.text.startsWith('Temperature') && inEditor.text.includes('°C'), JSON.stringify(inEditor));
  await shot('e2e_8m_faceplate_on_screen');
  // A box too small for what it draws says so (HIG §6.4). The faceplate made 48 pixels high cuts off
  // its rows, and the I/O field made 64 pixels wide cuts its value short. Each says CUT OFF in the
  // corner at its foot, where a press still reaches the element, and stops once its size is back.
  const cutIn = (type) => `(() => { const e = document.querySelector('[data-testid="screen-editor"] [data-element-type="${type}"]');
    const t = e?.querySelector('[data-testid="element-cut-off"]'); if (!t) return null;
    const r = e.getBoundingClientRect(), w = t.getBoundingClientRect();
    const hit = document.elementFromPoint(w.x + w.width / 2, w.y + w.height / 2);
    return { words: t.textContent, why: t.getAttribute('title'), marked: e.querySelector('.element-fit')?.hasAttribute('data-cut-off') ?? false,
      inside: w.width > 0 && w.left >= r.left - 0.5 && w.right <= r.right + 0.5 && w.top >= r.top - 0.5 && w.bottom <= r.bottom + 0.5,
      atFoot: Math.abs(w.right - r.right) < 1.5 && Math.abs(w.bottom - r.bottom) < 1.5, pressReaches: hit !== t && e.contains(hit) }; })()`;
  const wholeIn = (type) => `(() => { const e = document.querySelector('[data-testid="screen-editor"] [data-element-type="${type}"]');
    return e && !e.querySelector('[data-testid="element-cut-off"]') && !e.querySelector('.element-fit[data-cut-off]') ? 'whole' : null; })()`;
  const cutAsTold = (cut) => cut?.words === 'CUT OFF' && cut.marked === true && cut.inside === true && cut.atFoot === true &&
    cut.pressReaches === true && cut.why?.includes('too small') === true;
  const selectedKind = () => evaluate(`__t.text('[data-testid="element-properties"] dd')[0] ?? null`);
  const faceplateHeight = await evaluate(`document.querySelector('[aria-label="Height"]').value`);
  const faceplateSelected = await selectedKind();
  await evaluate(`__t.type('Height', '48')`);
  const faceplateCut = (await until(cutIn('faceplate'), 3000)) ?? (await evaluate(cutIn('faceplate')));
  check('a faceplate whose box is made too low for its rows says CUT OFF, in the corner at its foot, where a press still reaches it',
    faceplateSelected === 'Faceplate' && faceplateHeight === '144' && cutAsTold(faceplateCut),
    JSON.stringify({ faceplateSelected, faceplateHeight, faceplateCut }));
  await evaluate(`__t.type('Height', ${JSON.stringify(faceplateHeight)})`);
  check('given its height back, it says nothing', (await until(wholeIn('faceplate'), 3000)) === 'whole');
  const ioPoint = await evaluate(`(() => { const e = document.querySelector('[data-testid="screen-editor"] [data-element-type="io_field"]');
    const r = e.getBoundingClientRect();
    for (const [fx, fy] of [[0.5, 0.5], [0.2, 0.3], [0.8, 0.3], [0.2, 0.8], [0.8, 0.8]]) {
      const x = r.x + r.width * fx, y = r.y + r.height * fy; if (e.contains(document.elementFromPoint(x, y))) return { x, y }; }
    return null; })()`);
  if (ioPoint) { await mouseAt(ioPoint.x, ioPoint.y); await sleep(300); }
  const fieldSelected = await selectedKind();
  const fieldWidth = await evaluate(`document.querySelector('[aria-label="Width"]').value`);
  await evaluate(`__t.type('Width', '64')`);
  const fieldCut = (await until(cutIn('io_field'), 3000)) ?? (await evaluate(cutIn('io_field')));
  check('an I/O field made too narrow for its value says CUT OFF, in the corner at its foot, where a press still reaches it',
    fieldSelected === 'I/O field' && cutAsTold(fieldCut), JSON.stringify({ ioPoint, fieldSelected, fieldWidth, fieldCut }));
  await evaluate(`__t.type('Width', ${JSON.stringify(fieldWidth)})`);
  check('given its width back, it says nothing', (await until(wholeIn('io_field'), 3000)) === 'whole' && fieldWidth === '200',
    JSON.stringify({ fieldWidth }));
  await evaluate(`document.querySelector('[data-testid="preview-screens"]').click()`); await sleep(1200);
  const inPreview = await liveIn('[data-testid="preview-view"]');
  check('the preview draws it as the operator runtime does, from the same live tag',
    inPreview?.state === 'drawn' && inPreview.name === 'Steam line 1' && inPreview.row === 'live' && Number(inPreview.value) >= 20 &&
    Number(inPreview.value) <= 80, JSON.stringify(inPreview));
  // Its value keeps its place as its length changes, as a table's does: set short, then long, and
  // put back, neither the value nor the label beside it moves.
  const cardRow = await evaluate(`(() => {
    const row = document.querySelector('[data-testid="preview-view"] [data-testid="faceplate-reading"][data-state="live"]');
    const text = row?.querySelector('[data-testid="tag-value"]')?.firstChild;
    if (!text || text.nodeType !== 3) return null;
    const at = () => ['.faceplate__label', '.faceplate__value'].map((s) => { const r = row.querySelector(s).getBoundingClientRect();
      return [Math.round(r.left), Math.round(r.right)]; });
    const was = text.nodeValue, shown = at();
    text.nodeValue = '7.1'; const short = at();
    text.nodeValue = '-1234.567'; const long = at();
    text.nodeValue = was;
    return { shown, short, long };
  })()`);
  check('a live value’s length moves neither a faceplate’s value nor the label beside it, short or long',
    cardRow !== null && JSON.stringify(cardRow.short) === JSON.stringify(cardRow.shown) &&
    JSON.stringify(cardRow.long) === JSON.stringify(cardRow.shown), JSON.stringify(cardRow));
  // Its details: pressed with the mouse where the scaled canvas draws it, the diagnostic popup opens
  // over the preview as a modal that fits the window, reads the same live tag and offers no control
  // but Close. Escape closes it alone: the preview stays open, and focus is back on Details.
  const detailsBox = await evaluate(`__t.rect('[data-testid="preview-view"] [data-testid="faceplate-details"]')`);
  await mouseAt(detailsBox.x + detailsBox.width / 2, detailsBox.y + detailsBox.height / 2);
  const popupIn = `(() => { const d = document.querySelector('[data-testid="faceplate-popup"]'); if (!d) return null;
    const r = d.getBoundingClientRect();
    return { open: d.open, modal: d.matches(':modal'), state: d.getAttribute('data-state'), title: d.querySelector('h2')?.textContent,
      focused: document.activeElement?.getAttribute('data-testid') ?? null,
      fits: r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      controls: [...d.querySelectorAll('button, input, select, textarea')].map((c) => c.getAttribute('data-testid') ?? c.tagName),
      rows: [...d.querySelectorAll('[data-testid="faceplate-popup-row"]')].map((row) => ({ key: row.getAttribute('data-key'),
        state: row.getAttribute('data-state'), cells: [...row.children].map((c) => c.textContent.trim()) })) }; })()`;
  const opened = (await until(`(() => { const p = ${popupIn}; return p?.rows?.[0]?.state === 'live' ? p : null; })()`, 5000)) ??
    (await evaluate(popupIn));
  check('Details opens the diagnostic popup over the preview, a modal that fits the window, with focus on Close',
    opened?.open === true && opened.modal === true && opened.state === 'drawn' && opened.title === 'Steam line 1' &&
    opened.focused === 'faceplate-popup-close' && opened.fits === true &&
    JSON.stringify(opened.controls) === '["faceplate-popup-close"]', JSON.stringify(opened));
  const popupRow = opened?.rows?.[0];
  check('it lists the key its popup presents, from the same live tag, with its quality, time and access',
    opened?.rows?.length === 1 && popupRow.key === 'temperature' && popupRow.state === 'live' && popupRow.cells.length === 6 &&
    popupRow.cells[0] === 'Temperature' && Number.parseFloat(popupRow.cells[1]) >= 20 && Number.parseFloat(popupRow.cells[1]) <= 80 &&
    popupRow.cells[1].endsWith('°C') && popupRow.cells[2] === 'GOOD' && popupRow.cells[3] !== '' &&
    popupRow.cells[3] !== 'Time unknown' && popupRow.cells[4] === STEAM_TAG && popupRow.cells[5] === 'Read only',
    JSON.stringify(opened));
  await shot('e2e_8m_faceplate_popup');
  await chord('Escape', 'Escape', 27, 0);
  const afterPopup = await evaluate(`({ popup: __t.has('[data-testid="faceplate-popup"]'), preview: __t.has('[data-testid="preview-view"]'),
    focused: document.activeElement?.getAttribute('data-testid') ?? null })`);
  check('Escape closes the popup alone: the preview stays open, with focus back on Details',
    afterPopup.popup === false && afterPopup.preview === true && afterPopup.focused === 'faceplate-details', JSON.stringify(afterPopup));
  // Its alarm view (HIG §8.3). No alarm is defined on the steam temperature yet, and the card says
  // so. One defined through the controller's alarm routes, active above 10 °C, is then counted on
  // the card as the alarm banner counts it, and Alarms lists it, reading only. It is deleted
  // again: the sections after this one see no alarm and no banner, as before.
  const alarmLineIn = `(() => { const l = document.querySelector('[data-testid="preview-view"] [data-testid="faceplate-alarms"]');
    return l ? { state: l.getAttribute('data-state'), tone: l.getAttribute('data-tone'),
      words: l.querySelector('.faceplate__state')?.textContent ?? null } : null; })()`;
  const noAlarm = await evaluate(alarmLineIn);
  check('its alarm line says that no alarm is defined on the tag bound to its alarm view',
    noAlarm?.state === 'none-defined' && noAlarm.words === 'NONE DEFINED', JSON.stringify(noAlarm));
  const STEAM_ALARM = { id: 'e2e-steam-high', tag: STEAM_TAG, severity: 'MAJOR', trigger: 'HIGH', threshold: 10 };
  const defined = await api(`${base}/api/v1/alarms`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(STEAM_ALARM) });
  const counted = (await until(`(() => { const l = ${alarmLineIn}; return l?.words === '1 ACTIVE · 1 UNACKNOWLEDGED' ? l : null; })()`, 8000)) ??
    (await evaluate(alarmLineIn));
  const bannerCounts = await evaluate(`document.querySelector('[data-testid="alarm-banner"] [role="status"]')?.textContent ?? null`);
  check('an alarm defined on that tag is counted on the card as the alarm banner counts it',
    defined.status === 201 && counted?.state === 'reported' && counted.tone === 'bad' &&
    counted.words === '1 ACTIVE · 1 UNACKNOWLEDGED' && !!bannerCounts?.includes('1 active') && bannerCounts.includes('1 unacknowledged'),
    JSON.stringify({ status: defined.status, counted, bannerCounts }));
  const alarmsBox = await evaluate(`__t.rect('[data-testid="preview-view"] [data-testid="faceplate-alarms-open"]')`);
  await mouseAt(alarmsBox.x + alarmsBox.width / 2, alarmsBox.y + alarmsBox.height / 2);
  const listIn = `(() => { const d = document.querySelector('[data-testid="faceplate-alarms-popup"]'); if (!d) return null;
    const r = d.getBoundingClientRect();
    return { open: d.open, modal: d.matches(':modal'), state: d.getAttribute('data-state'), title: d.querySelector('h2')?.textContent,
      focused: document.activeElement?.getAttribute('data-testid') ?? null,
      fits: r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      feed: d.querySelector('[data-testid="faceplate-alarms-feed"]')?.getAttribute('data-state') ?? null,
      controls: [...d.querySelectorAll('button, input, select, textarea')].map((c) => c.getAttribute('data-testid') ?? c.tagName),
      rows: [...d.querySelectorAll('[data-testid="faceplate-alarms-row"]')].map((row) => ({ key: row.getAttribute('data-key'),
        state: row.getAttribute('data-state'), cells: [...row.children].map((c) => c.textContent.trim()) })) }; })()`;
  const listed = (await until(`(() => { const l = ${listIn}; return l?.rows?.length ? l : null; })()`, 5000)) ?? (await evaluate(listIn));
  check('Alarms opens the list of its alarms over the preview, a modal that fits the window, with focus on Close',
    listed?.open === true && listed.modal === true && listed.state === 'drawn' && listed.title === 'Alarms of Steam line 1' &&
    listed.focused === 'faceplate-alarms-close' && listed.fits === true && listed.feed === 'live' &&
    JSON.stringify(listed.controls) === '["faceplate-alarms-close"]', JSON.stringify(listed));
  const alarmRow = listed?.rows?.[0];
  check('it lists that alarm with its severity, state, quality and the time it changed, and offers no control but Close',
    listed?.rows?.length === 1 && alarmRow.key === 'temperature' && alarmRow.state === 'Active' &&
    JSON.stringify(alarmRow.cells.slice(0, 6)) ===
      JSON.stringify(['Temperature', STEAM_TAG, STEAM_ALARM.id, 'MAJOR', 'Active · unacknowledged', 'GOOD']) &&
    /^\d\d:\d\d:\d\d\.\d{3}$/.test(alarmRow.cells[6]), JSON.stringify(listed));
  await shot('e2e_8m_faceplate_alarms');
  await chord('Escape', 'Escape', 27, 0);
  const afterList = await evaluate(`({ list: __t.has('[data-testid="faceplate-alarms-popup"]'), preview: __t.has('[data-testid="preview-view"]'),
    focused: document.activeElement?.getAttribute('data-testid') ?? null })`);
  check('Escape closes the list alone: the preview stays open, with focus back on Alarms',
    afterList.list === false && afterList.preview === true && afterList.focused === 'faceplate-alarms-open', JSON.stringify(afterList));
  const removed = await api(`${base}/api/v1/alarms/${STEAM_ALARM.id}`, { method: 'DELETE' });
  const cleared = (await until(`(() => { const l = ${alarmLineIn};
    return l?.state === 'none-defined' && !document.querySelector('[data-testid="alarm-banner"]') ? l : null; })()`, 8000)) ??
    (await evaluate(alarmLineIn));
  check('deleted again, the alarm leaves the card saying that none is defined, and the alarm banner is gone',
    removed.status === 204 && cleared?.state === 'none-defined' && !(await evaluate(`__t.has('[data-testid="alarm-banner"]')`)),
    JSON.stringify({ status: removed.status, cleared }));
  await chord('Escape', 'Escape', 27, 0);
  const placedBox = await evaluate(`__t.rect('[data-testid="screen-editor"] [data-element-type="faceplate"]')`);
  await mouseAt(placedBox.x + placedBox.width / 2, placedBox.y + placedBox.height / 2);
  await evaluate(`document.querySelector('[data-testid="arrange-tools"] [data-action="delete"]').click(); true`); await sleep(300);
  const screenAfter = await evaluate(`({ elements: document.querySelectorAll('[data-testid="screen-editor"] [data-testid="screen-element"]').length,
    unsaved: !!document.querySelector('[data-testid="screen-unsaved"]') })`);
  check('deleting the faceplate leaves the screen as it was',
    JSON.stringify(screenAfter) === JSON.stringify(screenBefore) &&
    !(await evaluate(`__t.has('[data-testid="screen-editor"] [data-testid="faceplate"]')`)),
    `${JSON.stringify(screenBefore)} -> ${JSON.stringify(screenAfter)}`);

  // 8a. The plant (ADR-012 §2.4): this project is one device, this controller, on this node,
  // which runs it: the comparison says so.
  await treeView('devices');
  await expandTree('tree-tools');
  await evaluate(`__t.dblclick('tree-plant')`); await sleep(1500);
  const plantRows = await evaluate(`__t.text('[data-testid="plant-device"] strong')`);
  check('the plant is this controller until another device is added', JSON.stringify(plantRows) === '["This controller"]', JSON.stringify(plantRows));
  check('and it runs what the project says', (await evaluate(`__t.text('[data-testid="plant-device-state"]')[0]`)) === 'SAME AS PROJECT',
    await evaluate(`__t.text('[data-testid="plant-device-state"]')[0]`));
  // ADR-012 §2.6: this node is the only device, so it reads no other device's tags, and says so.
  const linkCell = await evaluate(`document.querySelector('[data-testid="plant-device"]').children[3].textContent`);
  check('no other device is read here, and that is what it says', linkCell === 'not read here', linkCell);
  const remote = await (await api(base + '/api/v1/remote')).json();
  check('the node follows no other device', Array.isArray(remote.devices) && remote.devices.length === 0, JSON.stringify(remote));
  // A download says what ran (ADR-012 §2.4): the answer is recorded as it reaches the page, and the
  // page words it by `in_force`, never "downloaded" for a device installed but not running.
  await evaluate(`window.__download = null; window.__confirm0 = window.confirm; window.confirm = () => true;
    window.__fetchPlant = window.fetch;
    window.fetch = async (input, init) => { const answer = await window.__fetchPlant(input, init);
      if (String(input instanceof Request ? input.url : input).endsWith('/download')) window.__download = await answer.clone().json().catch(() => 'unreadable');
      return answer; }; true`);
  await evaluate(`[...document.querySelectorAll('[data-testid="plant-device"] button')].find((b) => b.textContent.trim() === 'Download').click(); true`);
  let downloadSeen = null;
  for (let i = 0; i < 100 && !downloadSeen; i++) {
    await sleep(200);
    downloadSeen = await evaluate(`(() => { const n = document.querySelector('[data-testid="plant-notice"]'); const e = document.querySelector('[data-testid="plant-editor"] .form__error');
      return n ? { text: n.textContent, tone: n.getAttribute('data-tone'), answer: window.__download } : e ? { error: e.textContent, answer: window.__download } : null; })()`);
  }
  await evaluate(`window.fetch = window.__fetchPlant; window.confirm = window.__confirm0; true`);
  const answered = downloadSeen?.answer;
  const worded = answered?.state === 'done' && answered.in_force === true
    ? { text: 'This controller: downloaded, and this node runs it.', tone: 'good' }
    : answered?.state === 'not_in_force' && typeof answered.why_not_in_force === 'string' && answered.why_not_in_force !== ''
      ? { text: 'This controller: installed on this node but NOT RUNNING: ' + answered.why_not_in_force + '.', tone: 'bad' }
      : null;
  check('a download of this controller is worded as its node answered: running only when in_force is true',
    !!worded && downloadSeen.text === worded.text && downloadSeen.tone === worded.tone, JSON.stringify(downloadSeen));
  await sleep(1500);
  check('and after it the device still compares as the project says', (await evaluate(`__t.text('[data-testid="plant-device-state"]')[0]`)) === 'SAME AS PROJECT',
    await evaluate(`__t.text('[data-testid="plant-device-state"]')[0]`));
  await evaluate(`__t.click('Global Tag Browser')`);
  {
    const edit = `[aria-label^="Configure OPC UA ${STEAM_TAG}"]`;
    check('Global Tag Browser opens from Plant and shows a live field value',
      !!(await until(`__t.has('${edit}') && __t.has('[data-testid="global-tags"] [data-state="live"]')`)));
    await shot('e2e_global_tags');
    await evaluate(`document.querySelector('[aria-label="Catalog view"] button:last-child').click()`);
    check('the Symbols view discovers the saved register mapping and its owner',
      !!(await until(`__t.text('.symbol-open').includes('${STEAM_TAG}') && __t.text('[aria-label="Project symbols"]')[0].includes('Modbus FC')`)));
    await shot('e2e_owner_symbols');
    await evaluate(`[...document.querySelectorAll('.symbol-open')].find(b => b.textContent === '${STEAM_TAG}').click()`);
    await until(`__t.has('[data-testid="symbol-editor"]')`);
    await sleep(300);
    await shot('e2e_symbol_properties');
    await evaluate(`document.querySelector('[data-testid="symbol-editor"] .portal__actions button').click()`);
    await evaluate(`document.querySelector('[aria-label="Catalog view"] button:first-child').click()`);
    await evaluate(`document.querySelector('${edit}').click()`);
    await until(`__t.has('[data-testid="tag-export-drawer"] select')`);
    await evaluate(`__t.type('Gateway access', 'R')`);
    await until(`__t.has('[data-testid="tag-export-drawer"] input[type="number"]')`);
    await evaluate(`__t.type('Update interval (ms)', '250')`);
    await sleep(300);
    await shot('e2e_tag_export');
    await evaluate(`__t.click('Save rule')`);
    check('a 250 ms OPC UA read rule persists on the owning project',
      !!(await until(`__t.text('${edit}')[0]?.includes('250 ms')`)) &&
      (await (await api(base + '/api/v1/projects/plant_a/tag-exports')).json())[STEAM_TAG]?.access === 'R');
    await evaluate(`document.querySelector('${edit}').click()`);
    await until(`__t.has('[data-testid="tag-export-drawer"] select')`);
    await evaluate(`__t.type('Gateway access', 'off')`);
    await evaluate(`__t.click('Save rule')`);
    check('disabling export removes the rule from the project',
      !!(await until(`__t.text('${edit}')[0] === 'Off'`)) &&
      !(STEAM_TAG in (await (await api(base + '/api/v1/projects/plant_a/tag-exports')).json())));
  }
  await evaluate(`document.querySelector('.workarea__close').click(); true`);
  await until(`__t.has('[data-testid="plant-editor"]')`);
  await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400);

  // 8b. A module's workbench UI (ADR-011 §2.3): the notes service module brings a tree section
  // and an editor of its own; the workbench has no code for either.
  await treeView('devices');
  check('the notes module adds its section to the project tree', await evaluate(`__t.has('[data-testid="tree-notes"]')`));
  check('and lists the note it holds', JSON.stringify(await evaluate(`__t.text('[data-testid="tree-note"]')`)) === '["shift-log"]',
    JSON.stringify(await evaluate(`__t.text('[data-testid="tree-note"]')`)));
  await evaluate(`__t.dblclick('tree-note')`); await sleep(800);
  check('its editor opens in the work area with the note’s text',
    (await evaluate(`document.querySelector('[data-testid="note-text"]')?.value`)) === 'Boiler 1 inspected');
  check('under a header the module names', (await evaluate(`__t.text('.workarea__path')[0]`)) === 'Boiler HouseNotesshift-log',
    await evaluate(`__t.text('.workarea__path')[0]`));
  await evaluate(`(() => { const t = document.querySelector('[data-testid="note-text"]'); t.value = 'Boiler 1 inspected, valve 3 replaced'; true })()`);
  await evaluate(`__t.click('Save note')`); await sleep(800);
  const saved = await (await api(`${base}/api/v1/projects/plant_a/notes/notes/shift-log`)).json();
  check('saving goes through the module to its own data', saved.text === 'Boiler 1 inspected, valve 3 replaced', JSON.stringify(saved));
  // Another engineer writes a note: the module's event reaches the tree without a reload.
  await api(`${base}/api/v1/projects/plant_a/notes/notes/handover`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'nights' }) });
  await sleep(1500);
  check('a note written elsewhere appears in the tree without a reload',
    JSON.stringify(await evaluate(`__t.text('[data-testid="tree-note"]')`)) === '["handover","shift-log"]',
    JSON.stringify(await evaluate(`__t.text('[data-testid="tree-note"]')`)));
  await shot('e2e_6b_module_ui');
  await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400);
  check('closing the module’s editor returns to the screen', await evaluate(`__t.has('[data-testid="io-field"]')`));

  // 8j and 8k run here, before 8c, and leave the project as they found it: the programs they
  // make, the runtime and the library source are deleted at their end, so the sections after
  // them see what they saw before.
  //
  // Helpers of 8j and 8k. `set` gives a field a value the way a keystroke or a choice does for
  // React. `reach` scrolls an element into view as far as its boxes let it, then measures how far
  // it still lies past the window or past any box that cuts it off (both axes). `until` waits for
  // what the page shows, since the page reads the controller on its own clock.
  await evaluate(`window.__e2e = {
    set(sel, value) {
      const el = document.querySelector(sel);
      if (!el) throw new Error('no field: ' + sel);
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      return true;
    },
    click(sel) { const el = document.querySelector(sel); if (!el) throw new Error('no element: ' + sel); if (el.disabled) throw new Error('disabled: ' + sel); el.click(); return true; },
    reach(el) {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = el.getBoundingClientRect(); let worst = 0, kind = '';
      const test = (b, k) => { const d = Math.max(r.right - b.right, b.left - r.left, r.bottom - b.bottom, b.top - r.top); if (d > worst) { worst = d; kind = k; } };
      test({ left: 0, top: 0, right: innerWidth, bottom: innerHeight }, 'window');
      for (let p = el.parentElement; p; p = p.parentElement) { const st = getComputedStyle(p);
        if (st.overflowX !== 'visible' || st.overflowY !== 'visible') test(p.getBoundingClientRect(), (p.getAttribute('data-testid') || (p.className && typeof p.className === 'string' && p.className.split(' ')[0]) || p.tagName) + '/' + st.overflowX + ',' + st.overflowY); }
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), past: Math.round(worst * 10) / 10, by: kind };
    },
  }; window.__asked = []; window.confirm = (message) => { window.__asked.push(message); return true; }; true`);
  const textOf = async (testId) => (await evaluate(`__t.text('[data-testid="${testId}"]')[0]`)) ?? null;
  const tabTo = (text) => evaluate(`(() => { const t = [...document.querySelectorAll('.editorbar__tab-label')].find((el) => el.textContent.includes(${JSON.stringify(text)})); if (!t) throw new Error('no tab: ' + ${JSON.stringify(text)}); t.click(); return true; })()`);
  // A key at the element that has the focus, as the LD and FBD editors take their keys.
  const keyAt = (key, ctrl = false) => evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ctrlKey: ${ctrl}, bubbles: true, cancelable: true })); true`);
  const newObject = async (name, language, type, folder = '') => {
    await treeView('pous');
    await until(`__t.has('[data-testid="tree-add-object"]')`);
    await evaluate(`__t.clickTestId('tree-add-object')`);
    await until(`document.querySelector('.add-drawer-layer.is-open') !== null`);
    await evaluate(`__e2e.click('input[name="project-object-type"][value="${type}"]')`);
    if (language) await evaluate(`__e2e.click('input[name="project-program-language"][value="${language}"]')`);
    await evaluate(`__e2e.set('.add-drawer__identity input', '${name}')`);
    if (folder) await evaluate(`__e2e.set('.add-drawer__identity select', '${folder}')`);
    await evaluate(`__e2e.click('.add-drawer__actions button[type=submit]')`);
    await until(`!document.querySelector('.add-drawer-layer.is-open')`);
  };
  const newProgram = async (name, language, folder) => {
    await newObject(name, language, 'program', folder);
    return until(`__t.has('[data-testid="program-editor"]') && __t.text('.workarea__path')[0] === 'Boiler HousePrograms${name}'`);
  };

  // 8j. The runtimes editor (ADR-013 C8d-1, PR #196): an engineer writes a program Counter, makes
  // a runtime in the Runtimes section of the tree, gives it a cyclic task that runs Counter, saves,
  // checks, and Loads it (Load checks and builds it, then puts it into the controller's runtimes
  // after asking); the runtime's card says RUN as the controller lists it; Stop and Run on the
  // card; Unload; Delete.
  {
  await treeView('pous');
  await until(`__t.has('button[aria-label="New folder"]')`);
  await evaluate(`__e2e.click('button[aria-label="New folder"]')`);
  await until(`__t.has('.logic-folder-dialog input')`);
  await evaluate(`__e2e.set('.logic-folder-dialog input', 'Line A')`);
  await evaluate(`__e2e.click('.logic-folder-dialog button[type=submit]')`);
  const folderRow = '[data-testid="tree-project-folder"]';
  check('a project folder is created in POUs', !!(await until(`__t.has('${folderRow}')`)));
  await newProgram('Counter', 'st', 'Line A');
  const counterInFolder = `document.querySelector('[data-testid="tree-program"][aria-level="4"] .tree__label')?.textContent === 'Counter'`;
  check('the drawer places the saved program in the selected folder', !!(await until(counterInFolder)));
  check('empty declarations take a single toolbar row', await evaluate(`__t.rect('.logic-interface').height <= 36`));
  await shot('e2e_11_project_folders');
  const treeAction = async (selector, action) => {
    await evaluate(`document.querySelector('${selector}').dispatchEvent(new KeyboardEvent('keydown', {key:'F10', shiftKey:true, bubbles:true})); true`);
    await until(`__t.has('.tree-menu')`);
    await evaluate(`[...document.querySelectorAll('.tree-menu button')].find(b => b.textContent.startsWith('${action}')).click(); true`);
  };
  await treeAction('[data-testid="tree-program"]', 'Move to folder');
  await until(`__t.has('.logic-folder-dialog select')`);
  await evaluate(`__e2e.set('.logic-folder-dialog select', '')`);
  await evaluate(`__e2e.click('.logic-folder-dialog button[type=submit]')`);
  check('the accessible move command returns Counter to the root', !!(await until(`!__t.has('.logic-folder-dialog') && document.querySelector('[data-testid="tree-program"][aria-level="3"] .tree__label')?.textContent === 'Counter' `)));
  await treeAction(folderRow, 'Remove empty folder');
  await until(`__t.has('.logic-folder-dialog button[type=submit]')`);
  await evaluate(`__e2e.click('.logic-folder-dialog button[type=submit]')`);
  check('only the empty folder is removed', !!(await until(`!__t.has('${folderRow}')`)));
  await evaluate(`__e2e.set('textarea[aria-label="Structured Text source"]', ${JSON.stringify('PROGRAM Counter\nVAR ticks : DINT; END_VAR\n  ticks := ticks + 1;\nEND_PROGRAM\n')})`); await sleep(300);
  await evaluate(`__t.click('Save')`);
  check('a program Counter is written and saved in the program editor', !!(await until(`!__t.has('[data-testid="program-unsaved"]')`))
    && ((await (await api(`${base}/api/v1/projects/plant_a/logic/programs/Counter`)).json().catch(() => null))?.source ?? '').includes('ticks := ticks + 1'));
  check('the logic module adds Runtimes to the project tree, with a row to add one, and says none is configured',
    !!(await until(`__t.has('[data-testid="tree-runtimes"]') && __t.has('[data-testid="tree-add-runtime"]')`))
      && (await textOf('tree-runtimes-empty')) === 'No configured runtimes.',
    await textOf('tree-runtimes-empty'));
  await treeView('devices');
  await evaluate(`__t.clickTestId('tree-add-runtime')`); await sleep(300);
  await evaluate(`__t.type('Runtime id', 'line1'); __t.press('Runtime id', 'Enter'); true`);
  await until(`__t.has('[data-testid="runtime-editor"]')`);
  check('a runtime added from the tree opens in the runtime editor, NOT SAVED YET, with no task',
    (await textOf('runtime-new')) === 'NOT SAVED YET' && (await evaluate(`__t.has('[data-testid="runtime-no-task"]')`))
      && (await evaluate(`__t.text('.workarea__path')[0]`)) === 'Boiler HouseRuntimesline1',
    `${await textOf('runtime-new')} / ${await evaluate(`__t.text('.workarea__path')[0]`)}`);
  const ed = '[data-testid="runtime-editor"]';
  check('the module field offers the installed VM runtime module',
    !!(await until(`[...document.querySelectorAll('${ed} select[data-testid="runtime-module"] option')].some((o) => o.value === 'vm')`)),
    JSON.stringify(await evaluate(`[...document.querySelectorAll('${ed} [data-testid="runtime-module"] option')].map((o) => o.value)`)));
  await evaluate(`__e2e.set('${ed} [data-testid="runtime-module"]', 'vm')`); await sleep(200);
  await evaluate(`__e2e.set('${ed} [data-testid="runtime-target"]', 'pc')`); await sleep(200);
  await evaluate(`__e2e.click('${ed} [data-testid="runtime-run"]')`); await sleep(200);
  await evaluate(`__e2e.click('${ed} [data-testid="runtime-add-task"]')`); await sleep(300);
  await evaluate(`__e2e.set('${ed} [data-testid="task-name"]', 'fast')`); await sleep(150);
  await evaluate(`__e2e.set('${ed} [data-testid="task-kind"]', 'cyclic')`); await sleep(300);
  await evaluate(`__e2e.set('${ed} [data-testid="task-interval"]', '100')`); await sleep(150);
  await evaluate(`__e2e.set('${ed} [data-testid="task-priority"]', '1')`); await sleep(150);
  check('the task offers the project’s programs, Counter among them',
    !!(await until(`[...document.querySelectorAll('${ed} [data-testid="task-add-program-option"]')].some((o) => o.value === 'Counter' && !o.disabled)`)),
    JSON.stringify(await evaluate(`[...document.querySelectorAll('${ed} [data-testid="task-add-program-option"]')].map((o) => o.textContent)`)));
  await evaluate(`__e2e.set('${ed} [data-testid="task-add-program"]', 'Counter')`); await sleep(400);
  const formNow = await evaluate(`({ programs: __t.text('${ed} [data-testid="task-program-name"]'), missing: __t.text('[data-testid="runtime-missing-field"]'),
    save: !document.querySelector('[data-testid="runtime-save"]').disabled, load: !document.querySelector('[data-testid="runtime-load"]').disabled })`);
  check('the form is complete: the task runs Counter, nothing is said to be missing, Save and Load are offered',
    JSON.stringify(formNow.programs) === '["Counter"]' && formNow.missing.length === 0 && formNow.save && formNow.load, JSON.stringify(formNow));
  await shot('e2e_11a_runtime_editor');
  // The editor bar on a desktop narrower than its open editors: the tabs scroll sideways, the
  // active one is scrolled into view, the wheel reaches the others, and Portal view keeps its one
  // line. No screenshot is taken meanwhile, and the window is put back.
  await send('Emulation.setDeviceMetricsOverride', { width: 1040, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  const inStrip = (tab) => evaluate(`(() => { const s = document.querySelector('.editorbar__tabs').getBoundingClientRect();
    const t = document.querySelector('.editorbar__tabs').querySelector(${JSON.stringify(tab)}).getBoundingClientRect();
    return t.left >= s.left - 0.5 && t.right <= s.right + 0.5; })()`);
  const narrowBar = await evaluate(`(() => { const s = document.querySelector('.editorbar__tabs');
    const text = [...document.querySelector('.editorbar__portal').childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
    const words = document.createRange(); words.selectNodeContents(text);
    return { overflows: s.scrollWidth > s.clientWidth + 1, scrolls: getComputedStyle(s).overflowX,
      portalLines: new Set([...words.getClientRects()].map((line) => Math.round(line.top))).size }; })()`);
  check('on a desktop narrower than its editors the tabs scroll, and Portal view keeps one line',
    narrowBar.overflows && narrowBar.scrolls === 'auto' && narrowBar.portalLines === 1, JSON.stringify(narrowBar));
  check('the active editor’s tab is scrolled into view', await inStrip('[aria-selected="true"]'));
  const firstShownBefore = await inStrip('[role="tab"]');
  const strip = await evaluate(`(() => { const r = document.querySelector('.editorbar__tabs').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: strip.x, y: strip.y, deltaX: 0, deltaY: -2000 });
  await sleep(300);
  check('the wheel brings back the first editor’s tab, past the edge until then',
    !firstShownBefore && await inStrip('[role="tab"]'), JSON.stringify({ firstShownBefore }));
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  await evaluate(`__e2e.click('[data-testid="runtime-save"]')`);
  const savedWords = await until(`__t.text('[data-testid="runtime-saved"]')[0] || __t.text('[data-testid="save-refused"]')[0]`);
  const stored = await (await api(`${base}/api/v1/projects/plant_a/logic/runtimes/line1`)).json().catch(() => null);
  check('Save stores the runtime in the logic module and says nothing was built or loaded',
    savedWords === 'Saved; the module made the runtime. Nothing was built or loaded.' && !(await evaluate(`__t.has('[data-testid="runtime-new"]') || __t.has('[data-testid="runtime-unsaved"]')`))
      && stored?.runtime?.module === 'vm' && stored.runtime.target === 'pc' && stored.runtime.tasks?.[0]?.programs?.[0] === 'Counter',
    `${savedWords} / ${JSON.stringify(stored)}`);
  check('the tree lists the saved runtime', JSON.stringify(await until(`__t.text('[data-testid="tree-runtime"] .tree__label').length > 0 && __t.text('[data-testid="tree-runtime"] .tree__label')`)) === '["line1"]',
    JSON.stringify(await evaluate(`__t.text('[data-testid="tree-runtime"] .tree__label')`)));
  await evaluate(`__e2e.click('[data-testid="runtime-check"]')`);
  const checked = await until(`(() => { const t = __t.text('[data-testid="runtime-check-state"]')[0]; return t === 'CHECKS' || t === 'DOES NOT CHECK' ? t : null; })()`);
  check('Check: the module says the runtime checks', checked === 'CHECKS', `${checked} ${JSON.stringify(await evaluate(`__t.text('[data-testid="runtime-problem"], [data-testid="runtime-diagnostic"], [data-testid="runtime-binding-problem"]')`))}`);
  const cardBefore = { mode: await until(`__t.text('[data-testid="runtime-status-mode"]')[0]`), why: await textOf('runtime-status-why') };
  check('the Runtime card says it is configured, not loaded', cardBefore.mode === 'NOT LOADED' && cardBefore.why === 'The controller lists no runtime line1: it is configured, not loaded.', JSON.stringify(cardBefore));
  await evaluate(`window.__asked = []; __e2e.click('[data-testid="runtime-load"]')`);
  const loadedWords = await until(`__t.text('[data-testid="runtime-loaded-said"]')[0] || __t.text('[data-testid="load-refused"]')[0]`, 30000);
  const askedLoad = await evaluate(`window.__asked`);
  check('Load builds it and asks before it puts the runtime into the controller’s runtimes',
    askedLoad.length === 1 && askedLoad[0].includes('line1') && askedLoad[0].includes('Counter'), JSON.stringify(askedLoad).slice(0, 400));
  check('the controller applied it, as the result says in the core’s words',
    loadedWords === "Saved into the project's runtimes and applied by the controller. Whether each runtime runs is on its card, as the controller lists it."
      && !(await evaluate(`__t.has('[data-testid="load-failed"]')`)),
    `${loadedWords} / start: ${await textOf('runtime-start-said')}`);
  const cardRun = await until(`(() => { const m = __t.text('[data-testid="runtime-status-mode"]')[0]; return m === 'RUN' ? { mode: m,
    version: __t.text('[data-testid="runtime-status-version"]')[0], why: __t.text('[data-testid="runtime-status-why"]')[0],
    programs: [...document.querySelectorAll('[data-testid="runtime-program"]')].map((p) => p.getAttribute('data-program') + ': ' + p.querySelector('[data-testid="runtime-program-compare"]').textContent) } : null; })()`);
  const apiLine1 = (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'line1');
  check('the Runtime card says RUN as the controller lists it, the program at the version built here',
    cardRun?.mode === 'RUN' && cardRun.why === 'As the controller lists it.' && cardRun.programs.length === 1
      && /^Counter: the same as the one built here$/i.test(cardRun.programs[0]) && apiLine1?.mode === 'run' && apiLine1.scans > 0,
    `${JSON.stringify(cardRun)} / api ${JSON.stringify(apiLine1 && { mode: apiLine1.mode, scans: apiLine1.scans, program: apiLine1.program })}`);
  await shot('e2e_11b_runtime_loaded');
  await evaluate(`__e2e.click('[data-testid="runtime-card-stop"]')`);
  const cardStop = await until(`__t.text('[data-testid="runtime-status-mode"]')[0] === 'STOP' && __t.text('[data-testid="runtime-status-mode"]')[0]`);
  check('Stop on the card puts it in STOP, and the controller says the same',
    cardStop === 'STOP' && (await textOf('runtime-commanded')) === 'Runtime line1 was asked to stop.'
      && (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'line1')?.mode === 'stop',
    `${cardStop} / ${await textOf('runtime-commanded')}`);
  await evaluate(`window.__asked = []; __e2e.click('[data-testid="runtime-card-run"]')`);
  const cardAgain = await until(`__t.text('[data-testid="runtime-status-mode"]')[0] === 'RUN' && __t.text('[data-testid="runtime-status-mode"]')[0]`);
  const askedRun = await evaluate(`window.__asked`);
  check('Run on the card asks first, names the program, and it runs again',
    cardAgain === 'RUN' && askedRun.length === 1 && askedRun[0].startsWith('Put runtime line1 in RUN? It runs Counter.')
      && (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'line1')?.mode === 'run',
    `${cardAgain} / ${JSON.stringify(askedRun).slice(0, 200)}`);
  // 8j, C8d-2a: a program of a configured runtime watched, forced and drawn live in its own editor.
  // A second program Twice is written in the page and given a task slow of line1, which is loaded
  // again with both; then Counter's editor: RUN and its task, a value that moves and is live, the
  // watch asked by "Counter.<variable>"; a force from the editor, listed by the controller, not
  // in Twice's editor, and released by Counter's Release all while Twice's force (made over the
  // API) stays; another text checked: nothing live, no Force, the build the runtime runs said;
  // Stop on the card: nothing live. Line1 is put back in RUN with both programs, and Twice is
  // deleted after 8j's Delete, so the project is left as 8j leaves it.
  {
  // What the page sends to the runtimes' watch, force and release routes, as it sends it.
  await evaluate(`(() => { if (window.__sent) return true; window.__sent = { watch: new Set(), other: [], unnamed: [] };
    const f = window.fetch;
    window.fetch = (input, init) => { const url = String(input?.url ?? input);
      const m = url.match(/\\/api\\/v1\\/runtimes\\/([^/?]+)\\/(watch|force|release)(\\?.*)?$/);
      if (m && m[3] !== '?project_id=plant_a') window.__sent.unnamed.push(url);
      if (m) { const body = typeof init?.body === 'string' ? init.body : null;
        if (m[2] === 'watch') window.__sent.watch.add(m[1] + ' ' + body); else window.__sent.other.push(m[1] + ' ' + m[2] + ' ' + body); }
      return f(input, init); };
    return true; })()`);
  // An element and the card it is drawn in: past the window or a box that cuts it, or past the card.
  const inCard = (sel, card) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
    const at = __e2e.reach(el); const c = el.closest(${JSON.stringify(card)}); if (!c) return { ...at, card: null };
    const r = el.getBoundingClientRect(), b = c.getBoundingClientRect();
    const out = Math.max(r.right - b.right, b.left - r.left, r.bottom - b.bottom, b.top - r.top);
    return { ...at, card: Math.round(out * 10) / 10 }; })()`);
  const fits = (m) => !!m && m.past <= 0.5 && m.card !== null && m.card <= 0.5;
  const listed = async () => (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'line1');
  const forcedNames = (r) => (r?.forced ?? []).map((f) => String(f.variable).toLowerCase());
  const ticksCell = `(() => { const row = [...document.querySelectorAll('[data-testid="variable-row"]')].find((tr) => tr.querySelector('td').textContent.trim().toLowerCase() === 'ticks');
    const v = row?.querySelector('[data-testid="variable-value"]'); return v ? { state: v.getAttribute('data-state'), forced: v.getAttribute('data-forced'), text: v.textContent } : null; })()`;
  const liveCells = `[...document.querySelectorAll('[data-testid="variable-value"][data-state="live"]')].length`;
  // C8d-2b: each task's figures as the page shows them (the items `item` inside `scope`), and where
  // they disagree with the controller's two answers read around the page's read (`a` before, `b`
  // after; the page reads the controller once a second, so a figure that moves lies between them).
  const cardTasks = '[data-testid="runtime-status"]', cardItem = '[data-testid="runtime-task-state"]';
  const panel = '[data-testid="program-runtime"]', panelItem = '[data-testid="runtime-task"]';
  const pageTasks = (scope, item) => evaluate(`[...document.querySelectorAll(${JSON.stringify(`${scope} ${item}`)})].map((t) => {
    const f = (id) => { const el = t.querySelector('[data-testid="' + id + '"]'); return el ? { text: el.textContent.trim(), missing: el.getAttribute('data-missing') === 'true' } : null; };
    return { name: t.getAttribute('data-task'), title: t.querySelector('[data-testid="runtime-task-title"]')?.textContent.trim() ?? null,
      stale: t.closest('[data-stale]')?.getAttribute('data-stale') ?? null,
      kind: f('task-state-kind'), priority: f('task-state-priority'), programs: f('task-state-programs'), runs: f('task-runs'), overruns: f('task-overruns'),
      preemptions: f('task-preemptions'), last: f('task-last-run'), longest: f('task-longest-run'), age: f('task-run-age'), watchdog: f('task-state-watchdog') }; })`);
  const kindWords = (k) => (k?.type === 'cyclic' ? `cyclic, every ${k.interval_ms} ms${k.phase_ms > 0 ? `, phase ${k.phase_ms} ms` : ''}` : `not cyclic: ${JSON.stringify(k)}`);
  const disagree = (p, a, b) => {
    if (!p) return ['the task is not on the page'];
    if (!a || !b) return [`the controller lists no task ${p.name}`];
    const out = [];
    const same = (key, fig, want) => { if (fig?.text !== want || fig.missing) out.push(`${key}: page "${fig?.text}", controller ${JSON.stringify(want)}`); };
    same('kind', p.kind, kindWords(a.kind));
    same('priority', p.priority, String(a.priority));
    same('programs', p.programs, Array.isArray(a.programs) ? (a.programs.length === 0 ? 'none' : a.programs.join(', ')) : undefined);
    same('watchdog_ms', p.watchdog, `${a.watchdog_ms} ms`);
    const figure = (key, fig, re, between) => {
      const va = a[key], vb = b[key];
      if (!fig) { out.push(`${key}: no element`); return; }
      if (typeof va !== 'number' && typeof vb !== 'number') {
        if (!fig.missing || /\d/.test(fig.text)) out.push(`${key}: the controller has none, the page reads "${fig.text}"`);
        return;
      }
      const n = Number(re.exec(fig.text)?.[1]);
      if (fig.missing || !Number.isFinite(n)) { out.push(`${key}: the controller has ${va} / ${vb}, the page reads "${fig.text}"`); return; }
      if (between && typeof va === 'number' && typeof vb === 'number' && (n < Math.min(va, vb) || n > Math.max(va, vb))) out.push(`${key}: page ${n}, not within the controller's ${va}..${vb}`);
    };
    figure('runs', p.runs, /^(\d+)$/, true);
    figure('overruns', p.overruns, /^(\d+)$/, true);
    figure('preemptions', p.preemptions, /^(\d+) times$/, true);
    figure('last_run_us', p.last, /^(\d+) µs$/, false);
    figure('longest_run_us', p.longest, /^(\d+) µs$/, true);
    figure('run_age_us', p.age, /^(\d+(?:\.\d+)?) ms before the controller's report$/, false);
    return out;
  };
  // The tasks' layout in a narrow card: every figure's text box (each dd, and the text in it) inside
  // the card left and right, each task below the one before it, a rule or space between two tasks,
  // and the first task below what comes before it in the card.
  const taskLayout = (cardSel, itemSel) => evaluate(`(() => { const card = document.querySelector(${JSON.stringify(cardSel)}); if (!card) return null;
    const items = [...card.querySelectorAll(${JSON.stringify(itemSel)})]; if (items.length === 0) return { items: 0 };
    items[0].scrollIntoView({ block: 'start', inline: 'nearest' });
    const c = card.getBoundingClientRect(); const past = [];
    const dds = items.flatMap((i) => [...i.querySelectorAll('dd')]);
    for (const dd of dds) { const box = dd.getBoundingClientRect(); const range = document.createRange(); range.selectNodeContents(dd); const tx = range.getBoundingClientRect();
      const left = Math.min(box.left, tx.left), right = Math.max(box.right, tx.right);
      if (box.width === 0 || left < c.left - 0.5 || right > c.right + 0.5 || dd.scrollWidth > dd.clientWidth + 1)
        past.push({ id: dd.getAttribute('data-testid'), task: dd.closest('[data-task]')?.getAttribute('data-task'), left: Math.round(left), right: Math.round(right), text: dd.textContent.trim().slice(0, 50) }); }
    const boxes = items.map((el) => { const b = el.getBoundingClientRect(); return { top: Math.round(b.top * 10) / 10, bottom: Math.round(b.bottom * 10) / 10 }; });
    const prev = items[0].previousElementSibling;
    return { card: { left: Math.round(c.left), right: Math.round(c.right), width: Math.round(c.width) }, items: items.length, dds: dds.length, past, boxes,
      before: prev ? Math.round(prev.getBoundingClientRect().bottom * 10) / 10 : null,
      seps: items.slice(1).map((el) => { const s = getComputedStyle(el); return { border: s.borderTopWidth + ' ' + s.borderTopStyle, margin: s.marginTop, padding: s.paddingTop }; }) }; })()`);
  const stacked = (l) => !!l && l.boxes.every((b, i) => i === 0 || b.top >= l.boxes[i - 1].bottom - 0.5) && (l.before === null || l.boxes[0].top >= l.before - 0.5);
  const divided = (l) => !!l && l.seps.every((s) => (parseFloat(s.border) > 0 && !s.border.endsWith('none')) || parseFloat(s.margin) > 0);

  await newProgram('Twice', 'st');
  await evaluate(`__e2e.set('textarea[aria-label="Structured Text source"]', ${JSON.stringify('PROGRAM Twice\nVAR n : DINT; END_VAR\n  n := n + 2;\nEND_PROGRAM\n')})`); await sleep(300);
  await evaluate(`__t.click('Save')`);
  check('C8d-2a: a second program Twice is written and saved in the program editor', !!(await until(`!__t.has('[data-testid="program-unsaved"]')`))
    && ((await (await api(`${base}/api/v1/projects/plant_a/logic/programs/Twice`)).json().catch(() => null))?.source ?? '').includes('n := n + 2'));
  await tabTo('line1'); await sleep(500);
  await evaluate(`__e2e.click('${ed} [data-testid="runtime-add-task"]')`); await sleep(300);
  const setAt = (sel, i, value) => evaluate(`(() => { const el = document.querySelectorAll(${JSON.stringify(sel)})[${i}]; if (!el) throw new Error('no field: ' + ${JSON.stringify(sel)} + ' #${i}');
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true; })()`);
  await setAt(`${ed} [data-testid="task-name"]`, 1, 'slow'); await sleep(150);
  await setAt(`${ed} [data-testid="task-kind"]`, 1, 'cyclic'); await sleep(300);
  await setAt(`${ed} [data-testid="task-interval"]`, 1, '500'); await sleep(150);
  await setAt(`${ed} [data-testid="task-priority"]`, 1, '5'); await sleep(150);
  await until(`[...document.querySelectorAll('${ed} [data-testid="runtime-task"]')][1]?.querySelector('[data-testid="task-add-program-option"][value="Twice"]:not([disabled])') != null`);
  await setAt(`${ed} [data-testid="task-add-program"]`, 1, 'Twice'); await sleep(400);
  const twoTasks = await evaluate(`[...document.querySelectorAll('${ed} [data-testid="runtime-task"]')].map((t) => [...t.querySelectorAll('[data-testid="task-program-name"]')].map((p) => p.textContent.trim()).join(','))`);
  check('C8d-2a: line1 gets a second task slow that runs Twice, Counter staying in fast', JSON.stringify(twoTasks) === '["Counter","Twice"]', JSON.stringify(twoTasks));
  await evaluate(`__e2e.click('[data-testid="runtime-save"]')`);
  await until(`!__t.has('[data-testid="runtime-unsaved"]') && !__t.has('[data-testid="runtime-new"]')`);
  await evaluate(`window.__asked = []; __e2e.click('[data-testid="runtime-load"]')`);
  const both = await until(`(() => { const p = [...document.querySelectorAll('[data-testid="runtime-program"]')].map((x) => x.getAttribute('data-program'));
    return __t.text('[data-testid="runtime-status-mode"]')[0] === 'RUN' && p.length === 2 ? p : null; })()`, 30000);
  const line1Both = await listed();
  const listedPrograms = (line1Both?.programs ?? []).map((p) => p.name);
  check('C8d-2a: loaded again, line1 runs Counter and Twice in RUN, on the card and as the controller lists it',
    JSON.stringify(both) === '["Counter","Twice"]' && line1Both?.mode === 'run' && JSON.stringify(listedPrograms) === '["Counter","Twice"]',
    `${JSON.stringify(both)} / api ${JSON.stringify(line1Both && { mode: line1Both.mode, program: line1Both.program, programs: listedPrograms })} / ${await textOf('runtime-loaded-said')} ${await textOf('load-refused')}`);

  // C8d-2b, case 1: the runtime card lists line1's tasks in the runtime's order, each with its
  // figures as the controller lists them; runs grow; the list fits the narrow card.
  await until(`document.querySelectorAll('${cardTasks} ${cardItem}').length === 2 && /^\\d+$/.test(document.querySelector('${cardTasks} ${cardItem} [data-testid="task-runs"]')?.textContent ?? '')`);
  const cardA = await listed(); await sleep(1600);
  const card1 = await pageTasks(cardTasks, cardItem);
  const cardB = await listed();
  const apiOrder = (cardA?.tasks ?? []).map((t) => t.name);
  check('C8d-2b: the runtime card lists line1’s two tasks in the runtime’s order, fast then slow: cyclic every 100 ms at priority 1 running Counter, cyclic every 500 ms at priority 5 running Twice',
    JSON.stringify(card1.map((t) => t.name)) === JSON.stringify(apiOrder) && JSON.stringify(apiOrder) === '["fast","slow"]'
      && card1.every((t) => t.title === `Task ${t.name}` && t.stale === 'false')
      && card1[0].kind?.text === 'cyclic, every 100 ms' && card1[0].priority?.text === '1' && card1[0].programs?.text === 'Counter'
      && card1[1].kind?.text === 'cyclic, every 500 ms' && card1[1].priority?.text === '5' && card1[1].programs?.text === 'Twice',
    JSON.stringify({ page: card1.map((t) => [t.name, t.title, t.stale, t.kind?.text, t.priority?.text, t.programs?.text]), api: apiOrder }));
  const cardOff = card1.map((p, i) => [p.name, disagree(p, cardA?.tasks?.[i], cardB?.tasks?.[i])]);
  check('C8d-2b: each task on the card agrees with GET /api/v1/runtimes field by field: kind, priority, programs, runs, overruns, preemptions, last and longest run, last ended, watchdog; none reads a number the controller does not send',
    cardOff.length === 2 && cardOff.every(([, d]) => d.length === 0), JSON.stringify({ off: cardOff, page: card1, api: cardA?.tasks }));
  check('C8d-2b: running, each task on the card has its last and longest run measured in µs and its watchdog in ms',
    card1.length === 2 && card1.every((t) => /^\d+ µs$/.test(t.last?.text ?? '') && /^\d+ µs$/.test(t.longest?.text ?? '') && /^\d+ ms$/.test(t.watchdog?.text ?? '')),
    JSON.stringify(card1.map((t) => [t.name, t.last?.text, t.longest?.text, t.watchdog?.text])));
  await sleep(1600);
  const card2 = await pageTasks(cardTasks, cardItem);
  check('C8d-2b: on the card, the runs of each task grow between two reads',
    card2.length === 2 && card2.every((t, i) => Number(t.runs?.text) > Number(card1[i]?.runs?.text)),
    JSON.stringify(card2.map((t, i) => [t.name, card1[i]?.runs?.text, t.runs?.text])));
  const cardLayout = await taskLayout(cardTasks, cardItem);
  check('C8d-2b: in the narrow runtime card, every figure of both tasks lies inside the card left and right',
    cardLayout?.items === 2 && cardLayout.dds === 20 && cardLayout.past.length === 0, JSON.stringify(cardLayout && { card: cardLayout.card, dds: cardLayout.dds, past: cardLayout.past }));
  check('C8d-2b: on the card the second task begins below the first’s end, and a rule or space divides them',
    stacked(cardLayout) && divided(cardLayout), JSON.stringify(cardLayout && { boxes: cardLayout.boxes, seps: cardLayout.seps }));
  await shot('e2e_11h_runtime_card_tasks');

  // Case 2: Counter's editor shows RUN, its task and runtime, and a value that moves, live.
  await treeView('devices');
  const paths = await evaluate(`[...document.querySelectorAll('[data-testid="tree-task"]')].map(row => [
    row.querySelector('.tree__label').textContent, row.querySelector('.tree__meta').textContent,
    row.parentNode.nextElementSibling.querySelector('[data-testid="tree-program-call"] .tree__label').textContent
  ])`);
  check('Devices groups calls under their configured task in execution order',
    JSON.stringify(paths) === JSON.stringify([['fast', '100 ms', 'Counter'], ['slow', '500 ms', 'Twice']]), JSON.stringify(paths));
  await evaluate(`document.querySelector('[data-testid="tree-program-call"]').click(); __t.dblclick('tree-program-call')`);
  await sleep(500);
  const counterMode = await until(`__t.text('[data-testid="program-runtime"] [data-testid="runtime-mode"]')[0] === 'RUN' && 'RUN'`);
  const counterFacts = { mode: counterMode || await textOf('runtime-mode'), why: await textOf('runtime-unknown-why'), task: await textOf('program-task-runs'),
    open: await textOf('runtime-open'), version: await textOf('runtime-version'), other: await textOf('runtime-other-build') };
  check('C8d-2a: Counter’s editor says RUN, the task fast of runtime line1 that runs it, and offers to open line1',
    counterFacts.mode === 'RUN' && counterFacts.task === 'Runs in task fast of runtime line1.' && counterFacts.open === 'Open runtime line1' && counterFacts.other === null,
    JSON.stringify(counterFacts));
  await evaluate(`__t.clickTestId('variables-monitor')`);
  check('Monitor replaces declarations and exposes the compiled values', await until(`!!document.querySelector('.variable-monitor:not([hidden]) [data-testid=variable-row]') && !__t.has('.logic-variables__table')`));
  const tick1 = await until(`(() => { const c = ${ticksCell}; return c && c.state === 'live' ? c : null; })()`);
  await sleep(1300);
  const tick2 = await evaluate(ticksCell);
  check('C8d-2a: the Interface table’s ticks moves between two reads and is marked live',
    tick1?.state === 'live' && tick2?.state === 'live' && /^-?\d+$/.test(tick1.text) && /^-?\d+$/.test(tick2.text) && tick1.text !== tick2.text,
    `${JSON.stringify(tick1 ?? await evaluate(ticksCell))} -> ${JSON.stringify(tick2)}`);
  const watched = await evaluate(`[...window.__sent.watch]`);
  const counterAsks = watched.filter((w) => w.startsWith('line1 ')).map((w) => JSON.parse(w.slice(6)).variables);
  check('C8d-2a: the page watches line1 with Counter’s names carrying its PROGRAM, "Counter.<variable>"',
    counterAsks.some((v) => v.map((x) => x.toLowerCase()).includes('counter.ticks'))
      && counterAsks.every((v) => v.length > 0 && v.every((x) => /^(counter|twice)\./i.test(x))) && !watched.some((w) => w.startsWith('Counter '))
      && (await evaluate(`window.__sent.unnamed.length`)) === 0,
    JSON.stringify(watched).slice(0, 400));
  await shot('e2e_11d_configured_program_live');
  await treeView('pous');
  await evaluate(`__t.dblclick('tree-variable-explorer')`);
  check('Variable Explorer reads loaded program paths from the task runtime', !!await until(`__t.text('.logic-explorer tbody code').includes('Counter.ticks')`));
  await shot('variable_explorer_pous');
  await evaluate(`__e2e.click('.logic-explorer nav button:nth-child(2)')`);
  check('Variable Explorer reads the runtime scan counter and task metrics', !!await until(`__t.text('.logic-explorer tbody code').includes('System.scans') && __t.text('.logic-explorer tbody code').includes('System.Tasks.fast.runs')`));
  await shot('variable_explorer_system');
  await evaluate(`document.querySelector('.workarea__close').click(); true`);
  await treeView('devices');
  await tabTo('Counter'); await sleep(500);
  await evaluate(`__t.clickTestId('variables-monitor')`);
  await until(`__t.has('.variable-monitor:not([hidden]) [data-testid=variable-row]')`);

  // C8d-2b, case 2: Counter's Runtime panel shows its task fast with its figures, not the whole
  // runtime's, as the controller lists that task; they grow; the block fits the card.
  await until(`__t.has('${panel} ${panelItem}') && /^\\d+$/.test(document.querySelector('${panel} ${panelItem} [data-testid="task-runs"]')?.textContent ?? '')`);
  const fastOf = (r) => r?.tasks?.find((t) => t.name === 'fast');
  const ownA = await listed(); await sleep(1600);
  const own1 = await pageTasks(panel, panelItem);
  const ownB = await listed();
  const wholeRows = await evaluate(`({ ids: ['runtime-scans', 'runtime-scan-time', 'runtime-overruns', 'runtime-no-tasks', 'runtime-task-unknown'].filter((id) => __t.has('${panel} [data-testid="' + id + '"]')),
    dts: [...document.querySelectorAll('${panel} dt')].filter((dt) => !dt.closest('[data-testid="task-facts"]')).map((dt) => dt.textContent.trim()) })`);
  check('C8d-2b: Counter’s Runtime panel shows task fast of runtime line1, current, and no Interval, Scans, Scan time or Overruns row of the whole runtime',
    own1.length === 1 && own1[0].name === 'fast' && own1[0].title === 'Task fast of runtime line1' && own1[0].stale === 'false'
      && !(await evaluate(`__t.has('[data-testid="runtime-task-other"]')`))
      && wholeRows.ids.length === 0 && !wholeRows.dts.some((d) => ['Interval', 'Scans', 'Scan time', 'Overruns'].includes(d)),
    JSON.stringify({ task: own1.map((t) => [t.name, t.title, t.stale]), whole: wholeRows }));
  const ownOff = disagree(own1[0], fastOf(ownA), fastOf(ownB));
  check('C8d-2b: the panel’s figures of task fast agree with what GET /api/v1/runtimes lists for fast, field by field, within what moves between two reads',
    ownOff.length === 0 && /^\d+ µs$/.test(own1[0]?.last?.text ?? '') && /^\d+ µs$/.test(own1[0]?.longest?.text ?? ''),
    JSON.stringify({ off: ownOff, page: own1[0], api: fastOf(ownA) }));
  await sleep(1600);
  const own2 = await pageTasks(panel, panelItem);
  check('C8d-2b: in the panel, the runs of task fast grow between two reads', Number(own2[0]?.runs?.text) > Number(own1[0]?.runs?.text),
    `${own1[0]?.runs?.text} -> ${own2[0]?.runs?.text}`);
  const panelLayout = await taskLayout(panel, panelItem);
  check('C8d-2b: in the Runtime panel, every figure of task fast lies inside the card left and right, below the runtime’s own facts',
    panelLayout?.items === 1 && panelLayout.dds === 10 && panelLayout.past.length === 0 && stacked(panelLayout),
    JSON.stringify(panelLayout));
  await shot('e2e_11i_program_task_panel');

  // Case 3: a force from Counter's editor; Twice's editor lists none; Release all keeps Twice's.
  const forceAt = await inCard('[data-testid="variable-force"][aria-label="Force ticks"]', 'section, details');
  check('C8d-2a: Force… is offered beside ticks, inside its card', fits(forceAt), JSON.stringify(forceAt));
  await evaluate(`window.__sent.other = []; window.prompt = () => '42'; __e2e.click('[data-testid="variable-force"][aria-label="Force ticks"]')`);
  const forcedCell = await until(`(() => { const c = ${ticksCell}; return c && c.forced === 'true' ? c : null; })()`);
  const forcedPanel = { badge: await textOf('runtime-forced-badge'), list: await evaluate(`__t.text('[data-testid="runtime-forced-variable"]')`) };
  const afterForce = await listed();
  check('C8d-2a: ticks is shown FORCED at 42 in the table and the panel, sent to line1 as Counter.ticks',
    !!forcedCell && forcedCell.text.startsWith('42') && forcedCell.text.includes('FORCED') && forcedPanel.badge === 'FORCED 1'
      && JSON.stringify(forcedPanel.list) === '["ticks = 42"]'
      && (await evaluate(`window.__sent.other`)).some((s) => /^line1 force /.test(s) && /"variable":"counter\.ticks"/i.test(s)),
    `${JSON.stringify(forcedCell)} / ${JSON.stringify(forcedPanel)} / ${JSON.stringify(await evaluate(`window.__sent.other`))} / ${await textOf('program-error')}`);
  check('C8d-2a: GET /api/v1/runtimes lists Counter.ticks forced in line1', forcedNames(afterForce).includes('counter.ticks'), JSON.stringify(afterForce?.forced));
  await shot('e2e_11e_configured_program_forced');
  await tabTo('Twice'); await sleep(500);
  await until(`__t.text('[data-testid="program-runtime"] [data-testid="runtime-mode"]')[0] === 'RUN'`);
  const twiceForced = await until(`(() => { const f = document.querySelector('[data-testid="runtime-forced"]'); return f ? { count: f.getAttribute('data-count'), text: f.textContent.trim(), badge: __t.has('[data-testid="runtime-forced-badge"]') } : null; })()`);
  check('C8d-2a: Twice’s editor lists no force while Counter’s ticks is forced',
    twiceForced?.count === '0' && twiceForced.text === 'none' && !twiceForced.badge, JSON.stringify(twiceForced));
  const twiceForce = await api(`${base}/api/v1/runtimes/line1/force`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ variable: 'Twice.n', value: 7 }) });
  check('C8d-2a: a force of Twice.n made over the API is taken', twiceForce.ok && forcedNames(await listed()).includes('twice.n'), `${twiceForce.status} ${JSON.stringify((await listed())?.forced)}`);
  await tabTo('Counter'); await sleep(500);
  const counterOwn = await until(`(() => { const l = __t.text('[data-testid="runtime-forced-variable"]'); return __t.text('[data-testid="runtime-forced-badge"]')[0] === 'FORCED 1' && l.length === 1 ? l : null; })()`);
  check('C8d-2a: Counter’s editor lists only its own force, not Twice’s', JSON.stringify(counterOwn) === '["ticks = 42"]',
    JSON.stringify(await evaluate(`__t.text('[data-testid="runtime-forced"]')`)));
  const releaseAt = await inCard('[data-testid="runtime-release-all"]', '[data-testid="program-runtime"]');
  check('C8d-2a: Release all is offered inside the Runtime card', fits(releaseAt) && (await evaluate(`!document.querySelector('[data-testid="runtime-release-all"]').disabled`)), JSON.stringify(releaseAt));
  await evaluate(`window.__asked = []; window.__sent.other = []; __e2e.click('[data-testid="runtime-release-all"]')`);
  const released = await until(`!__t.has('[data-testid="runtime-forced-badge"]') && (() => { const c = ${ticksCell}; return c && c.forced !== 'true'; })()`);
  const afterRelease = await listed();
  const askedRelease = await evaluate(`window.__asked`);
  const sentRelease = await evaluate(`window.__sent.other`);
  check('C8d-2a: Release all asks, releases Counter.ticks one by one, and Twice.n stays forced',
    !!released && askedRelease.length === 1 && askedRelease[0].startsWith('Release the 1 forced variables of Counter in runtime line1?')
      && !forcedNames(afterRelease).includes('counter.ticks') && forcedNames(afterRelease).includes('twice.n')
      && sentRelease.length === 1 && (await evaluate(`window.__sent.unnamed.length`)) === 0 && /^line1 release /.test(sentRelease[0]) && /"variable":"(counter\.)?ticks"/i.test(sentRelease[0]),
    `${JSON.stringify(askedRelease).slice(0, 200)} / sent ${JSON.stringify(sentRelease)} / api ${JSON.stringify(afterRelease?.forced)} / ${await textOf('program-error')}`);
  const twiceRelease = await api(`${base}/api/v1/runtimes/line1/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ variable: 'Twice.n' }) });
  check('C8d-2a: Twice.n is released over the API, and line1 holds no force', twiceRelease.ok && forcedNames(await listed()).length === 0, `${twiceRelease.status} ${JSON.stringify((await listed())?.forced)}`);

  // Another text of Counter, checked: another version than the one line1 runs.
  await evaluate(`__e2e.set('textarea[aria-label="Structured Text source"]', ${JSON.stringify('PROGRAM Counter\nVAR ticks : DINT; END_VAR\n  ticks := ticks + 3;\nEND_PROGRAM\n')})`); await sleep(300);
  await evaluate(`[...document.querySelectorAll('.editor__tools button')].find((b) => b.textContent.trim() === 'Check').click(); true`);
  const otherBuild = await until(`__t.text('[data-testid="runtime-other-build"]')[0]`);
  const otherView = await evaluate(`({ live: ${liveCells}, force: __t.has('[data-testid="variable-force"]'), cell: ${ticksCell} })`);
  check('C8d-2a: with another text checked, Counter’s editor says which version line1 runs, shows nothing live and offers no Force',
    /^runtime line1 runs version \S+ of PROGRAM Counter, and the last text of program Counter that compiled builds version \S+/.test(otherBuild ?? '')
      && otherView.live === 0 && !otherView.force && otherView.cell?.state !== 'live',
    `${otherBuild} / ${JSON.stringify(otherView)}`);
  const otherAt = await inCard('[data-testid="runtime-other-build"]', '[data-testid="program-runtime"]');
  check('C8d-2a: the line that says another build runs lies inside the Runtime card', fits(otherAt), JSON.stringify(otherAt));
  const otherTask = { words: await textOf('runtime-task-other'), at: await inCard('[data-testid="runtime-task-other"]', panel), tasks: await pageTasks(panel, panelItem) };
  check('C8d-2b: with another text checked, the panel says task fast’s figures are what line1 runs as PROGRAM Counter, not this text’s build, inside the card',
    otherTask.words === 'These are the figures of what runtime line1 runs as PROGRAM Counter, which is not the build of this text.'
      && fits(otherTask.at) && otherTask.tasks.length === 1 && otherTask.tasks[0].name === 'fast' && /^\d+$/.test(otherTask.tasks[0].runs?.text ?? ''),
    JSON.stringify(otherTask));
  await shot('e2e_11f_configured_program_other_build');
  await evaluate(`[...document.querySelectorAll('.editor__tools button')].find((b) => b.textContent.trim().includes('Discard')).click(); true`); await sleep(300);
  await evaluate(`[...document.querySelectorAll('.editor__tools button')].find((b) => b.textContent.trim() === 'Check').click(); true`);
  const backLive = await until(`!__t.has('[data-testid="runtime-other-build"]') && (() => { const c = ${ticksCell}; return c && c.state === 'live' ? c : null; })()`);
  check('C8d-2a: its text put back and checked, Counter’s values are live again', !!backLive, `${await textOf('runtime-other-build')} / ${JSON.stringify(await evaluate(ticksCell))}`);
  check('C8d-2b: its text put back, the panel no longer says the figures are of another build', !(await evaluate(`__t.has('[data-testid="runtime-task-other"]')`)), await textOf('runtime-task-other'));

  // Case 5: Stop on the card; Counter's values are not shown as live.
  await tabTo('line1'); await sleep(500);
  await evaluate(`__e2e.click('[data-testid="runtime-card-stop"]')`);
  await until(`__t.text('[data-testid="runtime-status-mode"]')[0] === 'STOP'`);
  // C8d-2b, case 4: stopped, the card still lists both tasks, their runs no longer grow, and
  // nothing in the list says more than the card says of a stopped runtime.
  await sleep(1600);
  const stopA = await listed();
  const stop1 = await pageTasks(cardTasks, cardItem);
  await sleep(1600);
  const stop2 = await pageTasks(cardTasks, cardItem);
  const stopB = await listed();
  const stopCard = { mode: await textOf('runtime-status-mode'), why: await textOf('runtime-status-why'), list: (await evaluate(`__t.text('${cardTasks} [data-testid="runtime-tasks"]')[0]`)) ?? '' };
  check('C8d-2b: after Stop on the card both tasks stay listed, fast then slow, and their runs no longer grow between two reads, as the controller lists them',
    JSON.stringify(stop2.map((t) => t.name)) === '["fast","slow"]' && stop1.length === 2
      && stop2.every((t, i) => /^\d+$/.test(t.runs?.text ?? '') && t.runs.text === stop1[i].runs?.text && Number(t.runs.text) === stopB?.tasks?.[i]?.runs)
      && (stopA?.tasks ?? []).every((t, i) => t.runs === stopB?.tasks?.[i]?.runs),
    JSON.stringify({ page: stop2.map((t, i) => [t.name, stop1[i]?.runs?.text, t.runs?.text]), api: [stopA?.tasks?.map((t) => [t.name, t.runs]), stopB?.tasks?.map((t) => [t.name, t.runs])] }));
  check('C8d-2b: stopped, the card says STOP as the controller lists it, and nothing in its task list says the tasks run, are live or are current',
    stopCard.mode === 'STOP' && stopCard.why === 'As the controller lists it.' && stop2.every((t) => t.title === `Task ${t.name}` && t.stale === 'false')
      && !/\b(running|live|current|now)\b/i.test(stopCard.list),
    JSON.stringify({ ...stopCard, titles: stop2.map((t) => t.title) }));
  await tabTo('Counter'); await sleep(500);
  await until(`__t.text('[data-testid="program-runtime"] [data-testid="runtime-mode"]')[0] === 'STOP'`);
  await sleep(1200);
  const stopped = await evaluate(`({ mode: __t.text('[data-testid="program-runtime"] [data-testid="runtime-mode"]')[0], live: ${liveCells}, force: __t.has('[data-testid="variable-force"]'), cell: ${ticksCell} })`);
  check('C8d-2a: Stop on the card: Counter’s editor says STOP, no value is shown as live and no Force is offered',
    stopped.mode === 'STOP' && stopped.live === 0 && !stopped.force && !!stopped.cell && stopped.cell.state !== 'live',
    JSON.stringify(stopped));
  const ownStop1 = await pageTasks(panel, panelItem); await sleep(1600);
  const ownStop2 = await pageTasks(panel, panelItem);
  check('C8d-2b: stopped, Counter’s panel still shows task fast and its runs no longer grow between two reads',
    ownStop2.length === 1 && ownStop2[0].name === 'fast' && /^\d+$/.test(ownStop2[0].runs?.text ?? '') && ownStop2[0].runs.text === ownStop1[0]?.runs?.text,
    JSON.stringify([ownStop1.map((t) => [t.name, t.runs?.text]), ownStop2.map((t) => [t.name, t.runs?.text])]));
  await shot('e2e_11g_configured_program_stopped');
  await tabTo('line1'); await sleep(500);
  await evaluate(`window.__asked = []; __e2e.click('[data-testid="runtime-card-run"]')`);
  check('C8d-2a: line1 is put back in RUN on the card', !!(await until(`__t.text('[data-testid="runtime-status-mode"]')[0] === 'RUN'`))
    && (await listed())?.mode === 'run', JSON.stringify(await evaluate(`window.__asked`)).slice(0, 200));
  }
  await evaluate(`window.__asked = []; __e2e.click('[data-testid="runtime-card-unload"]')`);
  const cardGone = await until(`__t.text('[data-testid="runtime-status-mode"]')[0] === 'NOT LOADED' && __t.text('[data-testid="runtime-status-mode"]')[0]`);
  const askedUnload = await evaluate(`window.__asked`);
  const unloadWords = await textOf('runtime-commanded');
  check('Unload on the card asks, says the outputs go to their safe values, and takes it out of the controller’s runtimes',
    cardGone === 'NOT LOADED' && askedUnload.length === 1 && askedUnload[0].startsWith('Take runtime line1 out') && askedUnload[0].includes('safe values')
      && (unloadWords ?? '').startsWith("Runtime line1 was taken out of the project's runtimes.")
      && !(await (await api(base + '/api/v1/runtimes')).json()).runtimes.some((r) => r.id === 'line1'),
    `${cardGone} / ${unloadWords} / ${JSON.stringify(askedUnload).slice(0, 200)}`);
  await shot('e2e_11c_runtime_unloaded');
  await evaluate(`window.__asked = []; __e2e.click('[data-testid="runtime-delete"]')`);
  const deleted = await until(`!__t.has('[data-testid="runtime-editor"]') && __t.text('[data-testid="tree-runtimes-empty"]')[0]`);
  const askedDelete = await evaluate(`window.__asked`);
  check('Delete asks first, closes the editor, and the tree again says no runtime is configured',
    deleted === 'No configured runtimes.' && askedDelete.length === 1 && askedDelete[0].startsWith('Delete runtime line1'),
    `${deleted} / ${JSON.stringify(askedDelete).slice(0, 120)}`);
  // The Counter and Twice editors are still open: closed here; Twice, made for C8d-2a, is deleted
  // over the API (the page has no command that deletes a program), Counter by 8k as before.
  for (const name of ['Counter', 'Twice']) { await tabTo(name); await sleep(300); await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400); }
  const twiceGone = await api(`${base}/api/v1/projects/plant_a/logic/programs/Twice`, { method: 'DELETE' });
  check('C8d-2a: Twice is deleted, and the tree lists Counter alone again', twiceGone.ok
    && JSON.stringify(await until(`(() => { const t = __t.text('[data-testid="tree-program"] .tree__label'); return t.length === 1 ? t : null; })()`)) === '["Counter"]',
    `${twiceGone.status} / ${JSON.stringify(await evaluate(`__t.text('[data-testid="tree-program"] .tree__label')`))}`);
  }

  // 8k. The Library group of the Instructions card (ADR-013, PR #198; evidence 34's "NOT VERIFIED,
  // nothing was looked at in a browser"). An engineer saves a library source with a function block
  // of ten inputs and one with a name of 43 characters; the Ladder palette's Library group offers
  // both, each item and its star inside the card; the ten-input block is placed in a rung and in
  // an FBD network, its pins in declaration order and every pin field reachable; a source that does
  // not check is said in the group, and a corrected one offered again without a reload; an input
  // taken out of the block is said at the placed box, pin by pin, and the program stays saved.
  {
  const LONG = 'Conveyor_Speed_Controller_With_Long_Name_01';
  const TEN = [['speed_set', 'INT'], ['k_run', 'BOOL'], ['a_stop', 'BOOL'], ['m_level', 'REAL'], ['b_temp', 'REAL'],
    ['x_ok', 'BOOL'], ['c_mode', 'INT'], ['y_fault', 'BOOL'], ['d_reset', 'BOOL'], ['e_ack', 'BOOL']];
  const PINS = TEN.map(([n]) => n.toUpperCase());
  const library = (inputs, mistake = '') => `FUNCTION_BLOCK Big10
VAR_INPUT
${inputs.map(([n, t]) => `  ${n} : ${t};`).join('\n')}
END_VAR
VAR_OUTPUT
  q : BOOL;
END_VAR
  q := k_run AND NOT a_stop${mistake};
END_FUNCTION_BLOCK
`;
  const longSource = `FUNCTION_BLOCK ${LONG}
VAR_INPUT
  run : BOOL;
END_VAR
VAR_OUTPUT
  speed : INT;
END_VAR
  IF run THEN speed := 10; ELSE speed := 0; END_IF;
END_FUNCTION_BLOCK
`;
  const libEd = '[data-testid="library-editor"]';
  const saveLibrary = async (text, anyway = false) => {
    await tabTo('Big10'); await sleep(500);
    await evaluate(`__e2e.set('${libEd} textarea[aria-label="Structured Text source"]', ${JSON.stringify(text)})`); await sleep(300);
    await evaluate(`__e2e.click('[data-testid="library-save"]')`);
    if (anyway) {
      await until(`__t.has('[data-testid="library-save-anyway"]')`);
      await evaluate(`window.__asked = []; __e2e.click('[data-testid="library-save-anyway"]')`);
    }
    return until(`__t.text('[data-testid="library-saved"]')[0] || __t.text('[data-testid="save-refused"]')[0] || (${!anyway} && __t.text('[data-testid="save-held"]')[0])`);
  };
  const importUrl = `${base}/api/v1/projects/plant_a/logic/pous`;
  const importPou = (source) => api(importUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source }) });
  const multi = await importPou(library(TEN) + longSource);
  const single = await importPou(longSource);
  const duplicate = await importPou(longSource);
  check('import uses the declared name and rejects multiple POUs and overwrite',
    multi.status === 400 && single.status === 201 && (await single.json()).file === `logic/library/${LONG}.st` && duplicate.status === 409);
  check('B1: the long block name has 40 characters or more', LONG.length >= 40, `${LONG.length} characters`);
  await treeView('pous');
  await newObject('Big10', 'st', 'function-block');
  check('a library source added from the tree opens in the library editor', !!(await until(`__t.has('${libEd}')`)));
  const firstSave = await saveLibrary(library(TEN));
  check('Big10 with ten inputs is saved separately in the Library editor',
    firstSave === 'Saved.', firstSave);

  await treeView('pous');
  await evaluate(`__t.dblclick('tree-library-manager')`);
  await until(`__t.has('[data-testid="library-manager"]')`);
  await evaluate(`__e2e.click('.logic-packages nav button:last-child')`);
  await until(`__t.has('.logic-package-fields')`);
  for (const [field, value] of Object.entries({ name: 'Cell equipment', id: 'org.example.cell', license: 'MIT', namespace: 'Cell' })) {
    await evaluate(`__e2e.set('.logic-package-fields input[name="${field}"]', '${value}')`);
  }
  await evaluate(`__e2e.click('.logic-packages button[type=submit]')`);
  const exported = await until(`__t.text('.logic-packages').find(t => t.includes('Cell_Big10.st') && t.includes('program:Counter') && t.includes('Download ZIP'))`);
  check('Library Manager previews prefixed FC/FB files and lists excluded PRGs', !!exported, await evaluate(`__t.text('.logic-packages').join(' ')`));
  await shot('e2e_11_library_export');
  if (exported) {
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: outDir });
    await evaluate(`__e2e.click('.logic-packages form button[type=button]')`);
    const file = join(outDir, 'org.example.cell-1.0.0.zip');
    for (let n = 0; n < 40 && !existsSync(file); ++n) await sleep(125);
    await send('Browser.setDownloadBehavior', { behavior: 'default' });
    check('the checked package downloads as a ZIP', existsSync(file));
    if (existsSync(file)) {
      await evaluate(`__e2e.click('.logic-packages nav button:nth-child(2)')`);
      await until(`__t.has('input[aria-label="Library package"]')`);
      const { result: { root } } = await send('DOM.getDocument');
      const { result: { nodeId } } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[aria-label="Library package"]' });
      await send('DOM.setFileInputFiles', { nodeId, files: [file] });
      const checked = await until(`__t.text('.logic-packages [role=status]')[0] === 'Ready to install'`);
      check('the downloaded library passes preflight', !!checked, await evaluate(`__t.text('.logic-packages').join(' ')`));
      if (checked) {
        await evaluate(`__e2e.click('.logic-packages section > button.btn--primary')`);
        await until(`__t.has('.logic-package-list button')`);
        await evaluate(`__e2e.click('.logic-package-list button')`);
        check('the Library Manager shows installed sources', !!await until(`__t.text('.logic-package-list summary').includes('src/Cell_Big10.st')`));
        await shot('e2e_11_installed_library');
        await evaluate(`__e2e.click('.logic-package-list .logic-folder-buttons button')`);
        await evaluate(`__e2e.click('.logic-package-list .logic-folder-buttons button:last-child')`);
        check('removing a library takes confirmation and refreshes the list', !!await until(`__t.text('.logic-packages [role=status]')[0] === 'Removed org.example.cell.' && !__t.has('.logic-package-list button')`));
      }
    }
  }
  await evaluate(`document.querySelector('.workarea__close').click(); true`);
  // An LD program to place into; the Library group is closed at first and opened as an engineer opens it.
  await newProgram('Rung10', 'ld');
  await until(`__t.has('[data-testid="ld-editor"]')`);
  const group = (p) => `[data-testid="${p}-palette"] details[data-group="Library"]`;
  // The group is closed at first, and closed again when the card is drawn anew (another tab):
  // it is opened as an engineer opens it, by its summary.
  const openGroup = async (p) => {
    await until(`__t.has('${group(p)}')`);
    await evaluate(`(() => { const d = document.querySelector('${group(p)}'); if (!d.open) d.querySelector('summary').click(); return true; })()`);
    await sleep(200);
  };
  await openGroup('ld');
  const offeredIds = (p) => `[...document.querySelectorAll('${group(p)} [data-testid="${p}-palette-item"]')].map((b) => b.getAttribute('data-item'))`;
  const offered = await until(`(() => { const ids = ${offeredIds('ld')}; return ids.length >= 2 ? ids : null; })()`);
  const big10Id = (offered ?? []).find((i) => i.toLowerCase() === 'box:big10');
  const longId = (offered ?? []).find((i) => i.toLowerCase() === `box:${LONG.toLowerCase()}`);
  check('B1: the Library group of the Ladder palette offers both blocks', !!big10Id && !!longId,
    `${JSON.stringify(offered)} / why: ${await textOf('ld-palette-library-why')}`);
  // Each item (the button) and its star, against the edges of the Instructions card it is in.
  const inCard = (p, id) => evaluate(`(() => {
    const item = document.querySelector('${group(p)} [data-testid="${p}-palette-item"][data-item="' + ${JSON.stringify(id)} + '"]');
    if (!item) return null;
    const card = item.closest('[data-testid="module-task-card"]'); const c = card.getBoundingClientRect();
    const m = (el) => { const r = el.getBoundingClientRect(); const e = { left: r.left - c.left, right: c.right - r.right, top: r.top - c.top, bottom: c.bottom - r.bottom };
      return { ...Object.fromEntries(Object.entries(e).map(([k, v]) => [k, Math.round(v * 10) / 10])), w: Math.round(r.width), inside: Object.values(e).every((v) => v >= -0.5) }; };
    const star = item.parentElement.querySelector('[data-testid="${p}-favourite-add"]');
    const name = item.querySelector('.ld-instruction__name');
    return { open: item.closest('details').open, visible: item.checkVisibility(), card: card.querySelector('.card__title')?.textContent + ' ' + Math.round(c.width) + 'x' + Math.round(c.height), item: m(item), star: m(star),
      nameCutByEllipsis: name ? name.scrollWidth > name.clientWidth : null, starReach: __e2e.reach(star) }; })()`);
  for (const [label, id] of [['Big10', big10Id], [`${LONG}`, longId]]) {
    const at = id ? await inCard('ld', id) : null;
    check(`B1: the item ${label} and its favourite star lie inside the Instructions card (left, right, top, bottom)`,
      !!at && at.open && at.visible && at.item.inside && at.star.inside && at.starReach.past <= 0.5, JSON.stringify(at));
  }
  await shot('e2e_11d_library_palette');

  // B2. Big10 placed in a rung: its instance proposed and declared with Enter.
  const pinsAndReach = (p) => evaluate(`(() => {
    const fields = document.querySelector('[data-testid="${p}-fields"]');
    const block = document.querySelector('[data-testid="${p}-element"][data-kind="block"]');
    if (!fields || !block) return null;
    const pins = [...fields.querySelectorAll('[data-testid="${p}-pin"]')].map((x) => x.getAttribute('data-formal')).filter((f) => f !== '');
    const svgPins = '${p}' === 'fbd' ? [...block.querySelectorAll('[data-testid="fbd-pin"]')].map((x) => x.getAttribute('data-pin'))
      : [...block.querySelectorAll('text')].filter((t) => !t.getAttribute('text-anchor')).map((t) => t.textContent);
    const reached = [...fields.querySelectorAll('[data-testid="${p}-pin"] input:not([type="checkbox"])')].map((i) => ({ pin: i.closest('[data-testid="${p}-pin"]').getAttribute('data-formal'), ...__e2e.reach(i) }));
    const box = __e2e.reach(block);
    return { pins, svgPins, box, cut: reached.filter((r) => r.past > 0.5), fields: reached.length }; })()`);
  // Ctrl+R a network, then the Library group's Big10.
  await evaluate(`document.querySelector('[data-testid="ld-editor"]').focus(); true`); await keyAt('r', true); await sleep(400);
  await evaluate(`__e2e.click('${group('ld')} [data-testid="ld-palette-item"][data-item="${big10Id}"]')`); await sleep(400);
  const ldInstance = await evaluate(`[document.activeElement?.getAttribute('data-testid'), document.activeElement?.value]`);
  await keyAt('Enter'); await sleep(600);
  const ldBox = await pinsAndReach('ld');
  check('B2: Big10 from the Library group is placed in a rung, its instance proposed', ldInstance[0] === 'ld-box-instance' && /^big10/i.test(ldInstance[1] ?? ''), JSON.stringify(ldInstance));
  check('B2: in the rung the box shows ten input pins in declaration order (fields and drawing; the drawing adds EN)',
    JSON.stringify(ldBox?.pins) === JSON.stringify(PINS) && JSON.stringify(ldBox?.svgPins) === JSON.stringify(['EN', ...PINS]),
    JSON.stringify({ pins: ldBox?.pins, svgPins: ldBox?.svgPins }));
  check('B2: in the rung every pin field and the box lie inside the editor or can be scrolled to, cut by no box',
    !!ldBox && ldBox.fields === 10 && ldBox.cut.length === 0 && ldBox.box.past <= 0.5, JSON.stringify({ box: ldBox?.box, fields: ldBox?.fields, cut: ldBox?.cut }));
  await shot('e2e_11e_library_block_ld');
  const rungUnsaved = await evaluate(`__t.has('[data-testid="program-unsaved"]')`);
  await evaluate(`__t.click('Save')`);
  check('B2: the rung with Big10, unsaved until then, is saved', rungUnsaved && !!(await until(`!__t.has('[data-testid="program-unsaved"]')`)), `unsaved before: ${rungUnsaved}`);

  // The same block in a Function Block Diagram network.
  await newProgram('Flow10', 'fbd');
  await until(`__t.has('[data-testid="fbd-editor"]')`);
  await openGroup('fbd');
  const fbdOffered = await until(`(() => { const ids = ${offeredIds('fbd')}; return ids.length >= 2 ? ids : null; })()`);
  check('B2: the FBD palette’s Library group offers both blocks too', (fbdOffered ?? []).includes(big10Id) && (fbdOffered ?? []).includes(longId), JSON.stringify(fbdOffered));
  for (const [label, id] of [['Big10', big10Id], [`${LONG}`, longId]]) {
    const at = id ? await inCard('fbd', id) : null;
    check(`B2: in the FBD palette the item ${label} and its star lie inside the Instructions card`, !!at && at.open && at.visible && at.item.inside && at.star.inside && at.starReach.past <= 0.5, JSON.stringify(at));
  }
  // Ctrl+R a network, then the Library group's Big10.
  await evaluate(`document.querySelector('[data-testid="fbd-editor"]').focus(); true`); await keyAt('r', true); await sleep(400);
  await evaluate(`__e2e.click('${group('fbd')} [data-testid="fbd-palette-item"][data-item="${big10Id}"]')`); await sleep(400);
  const fbdInstance = await evaluate(`[document.activeElement?.getAttribute('data-testid'), document.activeElement?.value]`);
  await keyAt('Enter'); await sleep(600);
  const fbdBox = await pinsAndReach('fbd');
  check('B2: Big10 is placed in an FBD network, its instance proposed', fbdInstance[0] === 'fbd-box-instance' && /^big10/i.test(fbdInstance[1] ?? ''), JSON.stringify(fbdInstance));
  check('B2: in the network the box shows ten input pins in declaration order (fields and drawing, then Q)',
    JSON.stringify(fbdBox?.pins) === JSON.stringify(PINS) && JSON.stringify(fbdBox?.svgPins) === JSON.stringify([...PINS, 'Q']),
    JSON.stringify({ pins: fbdBox?.pins, svgPins: fbdBox?.svgPins }));
  check('B2: in the network every pin field and the box lie inside the editor or can be scrolled to, cut by no box',
    !!fbdBox && fbdBox.fields === 10 && fbdBox.cut.length === 0 && fbdBox.box.past <= 0.5, JSON.stringify({ box: fbdBox?.box, fields: fbdBox?.fields, cut: fbdBox?.cut }));
  await shot('e2e_11f_library_block_fbd');
  const networkUnsaved = await evaluate(`__t.has('[data-testid="program-unsaved"]')`);
  await evaluate(`__t.click('Save')`);
  check('B2: the network with Big10, unsaved until then, is saved', networkUnsaved && !!(await until(`!__t.has('[data-testid="program-unsaved"]')`)), `unsaved before: ${networkUnsaved}`);

  // The Logic module supplies reference navigation to the generic project tree.
  await treeView('pous');
  const findBig10 = await evaluate(`(() => {
    const row = [...document.querySelectorAll('[data-testid="tree-library-declaration"]')]
      .find((item) => item.querySelector('.tree__label')?.textContent === 'Big10');
    if (!row) return false;
    row.focus();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'F12', shiftKey: true, bubbles: true }));
    return true;
  })()`);
  const refsReady = findBig10 && await until(`document.querySelectorAll('.pou-refs article').length === 2`, 5000);
  const refs = await evaluate(`document.querySelector('.pou-refs')?.textContent ?? ''`);
  check('Find references opens the saved LD and FBD callers of Big10', refsReady &&
    refs.includes('Rung10') && refs.includes('Flow10') && refs.includes('Element '), refs);
  if (refsReady) {
    await shot('e2e_11f_pou_references');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
    await until(`window.innerWidth === 390`, 2000);
    const refsFit = await until(`document.querySelector('.pou-refs article') && [...document.querySelectorAll('.pou-refs, .pou-refs .editor__scroll, .pou-refs button')].every(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1)`, 3000);
    check('reference navigation fits a 390 px workspace', !!refsFit,
      refsFit ? '' : await evaluate(`JSON.stringify([...document.querySelectorAll('.pou-refs, .pou-refs .editor__scroll, .pou-refs button')].map(el => [el.className, el.clientWidth, el.scrollWidth]))`));
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 });
    await evaluate(`__e2e.click('.pou-refs [title="Open logic/programs/Rung10.xml"]')`);
    check('a reference opens the corresponding ladder document', !!(await until(`__t.has('[data-testid="ld-editor"]')`, 5000)));
    await evaluate(`document.getElementById('editor-tab-logic-references:Big10')?.click()`);
    await until(`__t.has('.pou-refs')`, 3000);
  }
  await evaluate(`if (document.querySelector('.pou-refs')) document.querySelector('.workarea__close').click()`);

  // B3. A source with a mistake: the save is held, and saved anyway after the question.
  const heldSave = await saveLibrary(library(TEN, ' AND nope'), true);
  const askedAnyway = await evaluate(`window.__asked`);
  check('B3: a source that does not check is held, then saved anyway after asking', heldSave === 'Saved.' && askedAnyway.length === 1, `${heldSave} / ${JSON.stringify(askedAnyway).slice(0, 200)}`);
  await tabTo('Rung10'); await sleep(500);
  await openGroup('ld');
  const why = await until(`(() => { const t = __t.text('[data-testid="ld-palette-library-why"]')[0]; return t && t.startsWith('The library does not check') ? t : null; })()`);
  const whyAt = await evaluate(`(() => { const l = document.querySelector('[data-testid="ld-palette-library-why"]'); if (!l) return null;
    const c = l.closest('[data-testid="module-task-card"]').getBoundingClientRect(); const r = l.getBoundingClientRect();
    return { open: l.closest('details').open, visible: l.checkVisibility(), left: Math.round(r.left - c.left), right: Math.round(c.right - r.right), top: Math.round(r.top - c.top), bottom: Math.round(c.bottom - r.bottom), w: Math.round(r.width), h: Math.round(r.height),
      cut: l.scrollWidth > l.clientWidth, items: ${offeredIds('ld')}.length, ...{ reach: __e2e.reach(l) } }; })()`);
  check('B3: the Library group says why it offers nothing: the library does not check',
    /^The library does not check \(\d+ diagnostics?\); its blocks are offered once it does\.$/.test(why ?? '') && whyAt?.items === 0, `${why} / items ${whyAt?.items}`);
  check('B3: the group’s line lies inside the card, not cut', !!whyAt && whyAt.open && whyAt.visible && whyAt.left >= 0 && whyAt.right >= 0 && whyAt.top >= 0 && whyAt.bottom >= 0 && !whyAt.cut && whyAt.reach.past <= 0.5,
    JSON.stringify(whyAt));
  await shot('e2e_11g_library_does_not_check');
  const mended = await saveLibrary(library(TEN));
  await tabTo('Rung10'); await sleep(500);
  await openGroup('ld');
  const again = await until(`(() => { const ids = [...document.querySelectorAll('${group('ld')} [data-testid="ld-palette-item"]')].filter((b) => b.checkVisibility()).map((b) => b.getAttribute('data-item')); return ids.length >= 2 ? ids : null; })()`);
  check('B3: corrected, the blocks are offered again without reloading the page',
    mended === 'Saved.' && (again ?? []).includes(big10Id) && (again ?? []).includes(longId) && !(await evaluate(`__t.has('[data-testid="ld-palette-library-why"]')`)),
    `${mended} / ${JSON.stringify(again)}`);

  // B4. An input taken out of Big10 in the library: the placed boxes say so, pin by pin.
  const lessOne = await saveLibrary(library(TEN.filter(([n]) => n !== 'e_ack')));
  check('B4: Big10 without E_ACK is saved in the library', lessOne === 'Saved.', lessOne);
  for (const [tab, p, label] of [['Rung10', 'ld', 'rung'], ['Flow10', 'fbd', 'network']]) {
    await tabTo(tab); await sleep(800);
    await evaluate(`document.querySelector('[data-testid="${p}-element"][data-kind="block"]').dispatchEvent(new MouseEvent('click', { bubbles: true })); true`); await sleep(500);
    const said = await until(`(() => { const t = __t.text('[data-testid="${p}-element-problem"]'); return t.some((x) => x.includes('E_ACK')) ? t : null; })()`);
    const unsaved = await evaluate(`__t.has('[data-testid="program-unsaved"]')`);
    check(`B4: the box in the ${label} says the pin E_ACK is not a pin of Big10 as it is declared now`,
      Array.isArray(said) && said.some((x) => /^E_ACK is not a pin of big10 as it is declared now\.$/i.test(x)), JSON.stringify(said ?? await evaluate(`__t.text('[data-testid="${p}-element-problem"]')`)));
    check(`B4: and the ${label}'s program is not marked unsaved`, !unsaved);
    await shot(`e2e_11h_library_block_changed_${p}`);
  }
  // What 8j and 8k made is taken away: the library source through its editor's Delete, the
  // programs over the API, since the page has no command that deletes a program.
  await tabTo('Big10'); await sleep(500);
  await evaluate(`window.__asked = []; __e2e.click('[data-testid="library-delete"]')`);
  check('the library source is deleted through its editor, after asking', !!(await until(`!__t.has('${libEd}') && !__t.text('[data-testid="tree-library-source"]').includes('Big10')`))
    && (await evaluate(`window.__asked.length`)) === 1);
  const longDelete = await api(`${base}/api/v1/projects/plant_a/logic/library/${LONG}`, { method: 'DELETE' });
  check('the separately imported block can be deleted independently', longDelete.ok);
  for (const [name, kind, keyword] of [['IValve', 'interface', 'INTERFACE'], ['ProcessData', 'gvl', 'VAR_GLOBAL']]) {
    await newObject(name, null, kind);
    check('Add opens a saved ' + kind + ' declaration and its table', !!await until(`document.querySelector('${libEd} textarea[aria-label="Structured Text source"]')?.value.includes('${keyword} ${name}') && __t.has('[data-testid="tree-${kind}"]') && __t.has('.logic-variables__table')`));
    await shot('declaration_' + kind);
    await evaluate(`__e2e.click('[data-testid="library-delete"]')`);
    check('Delete removes the saved ' + kind, !!await until(`!__t.has('[data-testid="tree-${kind}"]')`));
  }
  for (const name of ['Rung10', 'Flow10']) { await tabTo(name); await sleep(300); await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400); }
  await tabTo('Boiler overview'); await sleep(400);
  const removed = [];
  for (const name of ['Rung10', 'Flow10', 'Counter']) {
    const answer = await api(`${base}/api/v1/projects/plant_a/logic/programs/${name}`, { method: 'DELETE' });
    removed.push(`${name} ${answer.status}`);
  }
  const left = await until(`(() => { const t = __t.text('[data-testid="tree-program"] .tree__label'); return t.length === 0 ? 'none' : null; })()`);
  check('the programs made here are deleted, and the tree lists no program again, with the screen of 7 open',
    left === 'none' && (await evaluate(`__t.has('[data-testid="io-field"]')`)),
    `${removed.join(', ')} / ${JSON.stringify(await evaluate(`__t.text('[data-testid="tree-program"] .tree__label')`))}`);
  }

  // 8l. The live values of a data block, per runtime (ADR-014 §2.8, D4b), before 8c and leaving
  // the project as it found it. Over the API: a type LineT (a DINT n, a BOOL ok, a TIME t), a
  // block Line of it, a program Writer that counts Line.n and adds to Line.t, a program Reader
  // that declares Line read only, and a runtime dbline of two cyclic tasks running them, built by
  // the logic module and saved into the project's runtimes. Then Data blocks → Line in the page:
  // the live table as the controller reports it, its geometry, a force on Reader's copy, Stop and
  // Run, Unload; no write control in the live part and no request but a read or a watch.
  {
  const DB = 'dbline';
  const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const project = `${base}/api/v1/projects/plant_a`;
  const said = async (r) => `${r.status} ${(await r.text().catch(() => '')).slice(0, 300)}`;
  const configNow = async () => (await (await api(`${project}/runtimes`)).json().catch(() => null));
  const before = await configNow();
  const beforeIds = (before?.config?.instances ?? []).map((i) => i.id);
  const madeType = await api(`${project}/data/types/LineT`, json('PUT', { source: 'TYPE LineT : STRUCT\n  n : DINT;\n  ok : BOOL;\n  t : TIME;\nEND_STRUCT;\nEND_TYPE\n' }));
  const madeBlock = await api(`${project}/data/blocks/Line`, json('PUT', { type: 'LineT', retain: false }));
  check('D4b: a type LineT (n : DINT, ok : BOOL, t : TIME) and a data block Line of it are saved through the data API',
    madeType.ok && madeBlock.ok, `${await said(madeType)} / ${await said(madeBlock)}`);
  const SOURCES = {
    Writer: 'PROGRAM Writer\n  VAR_EXTERNAL Line : LineT; END_VAR\n  Line.n := Line.n + 1;\n  Line.t := Line.t + T#1ms;\nEND_PROGRAM\n',
    Reader: 'PROGRAM Reader\n  VAR_EXTERNAL CONSTANT Line : LineT; END_VAR\n  VAR seen : DINT; END_VAR\n  seen := Line.n;\nEND_PROGRAM\n',
  };
  const madePrograms = [];
  for (const [name, source] of Object.entries(SOURCES)) {
    const made = await api(`${project}/logic/programs`, json('POST', { name, language: 'st' }));
    const put = await api(`${project}/logic/programs/${name}/source`, json('PUT', { source }));
    madePrograms.push(`${name}: ${made.status}/${put.status}`);
  }
  const savedRuntime = await api(`${project}/logic/runtimes/${DB}`, json('PUT', { module: 'vm', target: 'pc', run: true, tasks: [
    { name: 'wtask', kind: { type: 'cyclic', interval_ms: 100 }, priority: 1, programs: ['Writer'] },
    { name: 'rtask', kind: { type: 'cyclic', interval_ms: 200 }, priority: 5, programs: ['Reader'] }] }));
  const build = await api(`${project}/logic/runtimes/${DB}/build`, { method: 'POST' });
  const built = await build.json().catch(() => null);
  check('D4b: programs Writer and Reader and a runtime dbline of two cyclic tasks (wtask 100 ms runs Writer, rtask 200 ms runs Reader) are saved and built, Line among its data blocks',
    madePrograms.every((m) => m.endsWith('200/200') || m.endsWith('201/200')) && savedRuntime.ok && build.ok
      && (built?.instance?.data ?? []).some((d) => String(d.name).toLowerCase() === 'line'),
    `${madePrograms.join(', ')} / ${savedRuntime.status} / ${build.status} ${JSON.stringify(built).slice(0, 400)}`);
  const replaced = [DB, ...(built?.replaces ?? [])];
  const kept = (before?.config?.instances ?? []).filter((i) => !replaced.includes(i.id));
  // The revision read is passed back as the page passes it, in the query: the save is refused if another was made since.
  const revised = (c) => `${project}/runtimes${typeof c?.revision === 'string' ? `?revision=${encodeURIComponent(c.revision)}` : ''}`;
  const load = await api(revised(before), json('PUT', { instances: [...kept, built?.instance] }));
  const loadSaid = await load.json().catch(() => null);
  const listedDb = async () => (await (await api(`${base}/api/v1/runtimes`)).json()).runtimes.find((r) => r.id === DB);
  let running = null;
  for (let i = 0; i < 40 && running?.mode !== 'run'; i++) { running = await listedDb(); if (running?.mode !== 'run') await sleep(250); }
  check('D4b: the runtime dbline is saved into the project’s runtimes and the controller lists it in RUN with Line, n written by Writer and ok by none',
    load.ok && loadSaid?.applied === true && running?.mode === 'run'
      && JSON.stringify((running.data ?? []).find((d) => d.name.toLowerCase() === 'line')?.members?.map((m) => [m.name, m.writer]) ?? null).toLowerCase() === '[["n","writer"],["ok",null],["t","writer"]]',
    `${JSON.stringify(loadSaid).slice(0, 300)} / ${JSON.stringify(running && { mode: running.mode, data: running.data })}`);

  // What the browser sends while the block editor is open: every request, its method and address.
  await evaluate(`(() => { window.__req = { on: false, list: [] }; const f = window.fetch;
    window.fetch = (input, init) => { if (window.__req.on) window.__req.list.push(((init?.method ?? input?.method ?? 'GET').toUpperCase()) + ' ' + String(input?.url ?? input).replace(location.origin, '')); return f(input, init); };
    return true; })()`);
  const watchDb = async (variable) => {
    const r = await api(`${base}/api/v1/runtimes/${DB}/watch`, json('POST', { variables: [variable] }));
    const j = await r.json().catch(() => null); const v = j?.values?.[0];
    return { status: r.status, value: v?.value ?? null, error: v?.error ?? null, forced: v?.forced ?? null, mode: j?.state?.mode ?? null, forcedList: j?.state?.forced ?? null };
  };
  const rowOf = (member) => `(() => { const tr = [...document.querySelectorAll('[data-testid="live-row"]')].find((r) => (r.getAttribute('data-member') ?? '').toLowerCase() === ${JSON.stringify(member)});
    if (!tr) return null; const v = tr.querySelector('[data-testid="live-value"]');
    return { writer: tr.querySelector('[data-testid="live-writer"]')?.textContent.trim() ?? null, type: tr.children[1]?.textContent.trim() ?? null,
      state: v?.getAttribute('data-state') ?? null, forced: v?.getAttribute('data-forced') ?? null, text: v?.textContent.trim() ?? null, title: v?.getAttribute('title') ?? null }; })()`;
  const numberIn = (text) => { const m = /^-?\d+/.exec(text ?? ''); return m ? Number(m[0]) : NaN; };
  const liveCount = `document.querySelectorAll('[data-testid="live-value"][data-state="live"]').length`;
  // n as the page shows it, read between two watches of Writer.Line.n made here: the page's value
  // must be one the runtime reported in between. The page's value is taken after it changed twice
  // since the first watch was answered, so it comes from a watch the page sent after that one.
  const bracket = async () => {
    const a = await watchDb('Writer.Line.n');
    let last = (await evaluate(rowOf('n')))?.text ?? null; let changes = 0;
    for (let i = 0; i < 60 && changes < 2; i++) { await sleep(100); const now = (await evaluate(rowOf('n')))?.text ?? null; if (now !== last) { changes++; last = now; } }
    const page = await evaluate(rowOf('n'));
    const b = await watchDb('Writer.Line.n');
    const n = numberIn(page?.text);
    return { a: a.value, page, n, b: b.value, changes, inside: Number.isFinite(n) && typeof a.value === 'number' && typeof b.value === 'number' && n >= a.value && n <= b.value };
  };

  await evaluate(`window.__req.on = true; true`);
  await treeView('pous');
  const lineNode = await until(`[...document.querySelectorAll('[data-testid="tree-block"]')].some((n) => n.querySelector('.tree__label')?.textContent.trim() === 'Line')`);
  await evaluate(`(() => { const n = [...document.querySelectorAll('[data-testid="tree-block"]')].find((x) => x.querySelector('.tree__label')?.textContent.trim() === 'Line');
    n.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
  const opened = await until(`__t.has('[data-testid="block-editor"]') && __t.text('[data-testid="live-heading"]')[0]`);
  check('D4b: Data blocks → Line opens the block editor, with its section "Live values, per runtime"', !!lineNode && opened === 'Live values, per runtime',
    `${lineNode} / ${opened} / ${JSON.stringify(await evaluate(`__t.text('[data-testid="tree-block"]')`))}`);

  // 2. The table of runtime dbline, as the controller lists it; n live and rising, from Writer's copy.
  const live1 = await until(`(() => { const c = ${rowOf('n')}; return c && c.state === 'live' && __t.has('[data-testid="live-runtime-${DB}"]') ? c : null; })()`);
  const head = { caption: await evaluate(`__t.text('[data-testid="live-runtime-${DB}"] [data-testid="live-caption"]')[0] ?? null`),
    tables: await evaluate(`[...document.querySelectorAll('[data-testid^="live-runtime-"]')].map((t) => t.getAttribute('data-testid'))`), api: (await listedDb())?.mode };
  check('D4b: the live table is live-runtime-dbline, captioned "Runtime dbline, RUN", and the controller lists dbline in RUN',
    head.caption === `Runtime ${DB}, RUN` && JSON.stringify(head.tables) === `["live-runtime-${DB}"]` && head.api === 'run', JSON.stringify(head));
  const s1 = await bracket(); await sleep(1200); const s2 = await bracket();
  check('D4b: n names its writer Writer, is DINT, and is marked live at both reads',
    !!live1 && s1.page?.writer === 'Writer' && s1.page.type === 'DINT' && s1.page.state === 'live' && s2.page?.state === 'live' && s1.page.forced !== 'true',
    JSON.stringify({ first: s1.page, second: s2.page }));
  check('D4b: n’s value rises between two reads',
    Number.isFinite(s1.n) && Number.isFinite(s2.n) && s2.n > s1.n, `${s1.page?.text} -> ${s2.page?.text}`);
  check('D4b: each value of n the page shows lies between what the watch of Writer.Line.n answers just before and just after',
    s1.inside && s2.inside, JSON.stringify([s1, s2].map((s) => ({ before: s.a, page: s.n, after: s.b, changes: s.changes }))));
  const okRow = await evaluate(rowOf('ok'));
  const okApi = await watchDb('Writer.Line.ok');
  check('D4b: ok, written by no program, names its writer "none: initial or kept value" and reads FALSE, live, as Writer’s copy holds it',
    okRow?.writer === 'none: initial or kept value' && okRow.type === 'BOOL' && okRow.text === 'FALSE' && okRow.state === 'live' && okApi.value === false,
    `${JSON.stringify(okRow)} / api ${JSON.stringify(okApi)}`);
  const tRow = await evaluate(rowOf('t'));
  const tApi = await watchDb('Writer.Line.t');
  check('D4b: t, a TIME written by Writer, reads in milliseconds and is marked live',
    tRow?.writer === 'Writer' && tRow.type === 'TIME' && /^\d+(\.\d+)? ms$/.test(tRow.text ?? '') && tRow.state === 'live' && typeof tApi.value === 'number',
    `${JSON.stringify(tRow)} / api ${JSON.stringify(tApi)}`);
  check('D4b: the live part says whose value each cell is: the writer’s own copy, not a master the runtime has no read of',
    (await textOf('live-note')) === "Each value is the member as its writer's task last completed a run, or as a setpoint written since set it, the value every other program of the runtime takes: read from the writer's own copy. The runtime has no read of its master copy.",
    await textOf('live-note'));

  // 3. Geometry at 1440 px: each cell of the live table inside its container, or the container
  // scrolls sideways by itself; Save and Delete not pushed past an edge.
  await evaluate(`document.querySelector('[data-testid="live-heading"]').scrollIntoView({ block: 'start' }); true`); await sleep(300);
  const geometry = await evaluate(`(() => { const table = document.querySelector('[data-testid="live-runtime-${DB}"]'); if (!table) return null;
    const box = table.parentElement; const st = getComputedStyle(box); const b = box.getBoundingClientRect();
    const scrolls = (st.overflowX === 'auto' || st.overflowX === 'scroll') && box.scrollWidth > box.clientWidth;
    const past = [];
    for (const c of table.querySelectorAll('th, td, caption')) { const r = c.getBoundingClientRect(); const range = document.createRange(); range.selectNodeContents(c); const tx = range.getBoundingClientRect();
      const left = Math.min(r.left, tx.width ? tx.left : r.left), right = Math.max(r.right, tx.width ? tx.right : r.right);
      if (left < b.left - 0.5 || right > b.right + 0.5) past.push({ cell: c.textContent.trim().slice(0, 40), left: Math.round(left), right: Math.round(right) }); }
    const t = table.getBoundingClientRect();
    return { window: innerWidth, container: { cls: String(box.className), left: Math.round(b.left), right: Math.round(b.right), overflowX: st.overflowX, needs: box.scrollWidth, shows: box.clientWidth },
      table: { left: Math.round(t.left), right: Math.round(t.right) }, cells: table.querySelectorAll('th, td, caption').length, scrolls, past }; })()`);
  check('D4b: at 1440 px every cell of the live table lies inside its container left and right, or the container scrolls sideways by itself',
    !!geometry && geometry.window === 1440 && geometry.cells >= 16 && (geometry.past.length === 0 || geometry.scrolls), JSON.stringify(geometry));
  const tools = await evaluate(`['block-save', 'block-delete'].map((id) => { const el = document.querySelector('[data-testid="' + id + '"]'); if (!el) return { id, missing: true };
    const at = __e2e.reach(el); const bar = el.closest('.editor__tools').getBoundingClientRect(); const r = el.getBoundingClientRect();
    return { id, ...at, bar: Math.round(Math.max(r.right - bar.right, bar.left - r.left) * 10) / 10 }; })`);
  check('D4b: with the live table shown, Save and Delete lie inside the window and their toolbar, past no edge',
    tools.length === 2 && tools.every((t) => !t.missing && t.w > 0 && t.past <= 0.5 && t.bar <= 0.5), JSON.stringify(tools));
  await evaluate(`document.querySelector('[data-testid="live-heading"]').scrollIntoView({ block: 'start' }); true`); await sleep(200);
  await shot('e2e_11j_data_block_live');

  // 4. A force on Reader's copy of n: said under n's row, while n stays the writer's value.
  const forceReader = await api(`${base}/api/v1/runtimes/${DB}/force`, json('POST', { variable: 'Reader.Line.n', value: 777 }));
  const readerNow = await watchDb('Reader.Line.n');
  check('D4b: a force of Reader.Line.n at 777 made over the API is taken, and Reader’s copy reads 777 forced',
    forceReader.ok && readerNow.value === 777 && readerNow.forced === true, `${await said(forceReader)} / ${JSON.stringify(readerNow)}`);
  const forcedProgram = String((readerNow.forcedList ?? []).find((f) => /^reader\.line\.n$/i.test(String(f.variable)))?.variable ?? 'Reader.Line.n').split('.')[0];
  const elsewhere = await until(`__t.text('[data-testid="live-forced-elsewhere"][data-member="n"], [data-testid="live-forced-elsewhere"][data-member="N"]')[0]`);
  const sF = await bracket();
  check(`D4b: the page says under n "Forced in program ${forcedProgram}'s copy at 777: ${forcedProgram} runs on it; the value above does not hold it."`,
    elsewhere === `Forced in program ${forcedProgram}'s copy at 777: ${forcedProgram} runs on it; the value above does not hold it.`, `${elsewhere} / ${JSON.stringify(readerNow.forcedList)}`);
  check('D4b: with Reader’s copy forced, n still shows the writer’s value: live, not FORCED, not 777, between two watches of Writer.Line.n',
    sF.page?.state === 'live' && sF.page.forced !== 'true' && !/FORCED/.test(sF.page.text ?? '') && sF.n !== 777 && sF.inside,
    JSON.stringify({ before: sF.a, page: sF.page, after: sF.b }));
  await shot('e2e_11k_data_block_forced_elsewhere');
  const releaseReader = await api(`${base}/api/v1/runtimes/${DB}/release`, json('POST', { variable: 'Reader.Line.n' }));
  const noteGone = await until(`!__t.has('[data-testid="live-forced-elsewhere"]')`);
  check('D4b: Reader.Line.n released over the API, the note under n goes', releaseReader.ok && !!noteGone && ((await listedDb())?.forced ?? []).length === 0,
    `${await said(releaseReader)} / ${JSON.stringify(await evaluate(`__t.text('[data-testid="live-forced-elsewhere"]')`))}`);

  // 5. Stop over the API: within the page's bound (it judges what it read stale after 3000 ms) no
  // value is live and the caption says STOP; the last values, if shown, are not live. Run again.
  const BOUND_MS = 3000;
  const stopAt = Date.now();
  const stopAnswer = await api(`${base}/api/v1/runtimes/${DB}/stop`, { method: 'POST' });
  const stopSeen = await until(`__t.text('[data-testid="live-runtime-${DB}"] [data-testid="live-caption"]')[0] === 'Runtime ${DB}, STOP' && ${liveCount} === 0`, 10000);
  const stopMs = Date.now() - stopAt;
  await sleep(1500);
  const stopView = await evaluate(`({ caption: __t.text('[data-testid="live-caption"]')[0] ?? null, live: ${liveCount},
    cells: [...document.querySelectorAll('[data-testid="live-row"]')].map((tr) => { const v = tr.querySelector('[data-testid="live-value"]'); return [tr.getAttribute('data-member'), v?.getAttribute('data-state'), v?.textContent.trim()]; }) })`);
  const stopApi = await watchDb('Writer.Line.n');
  const nStop = stopView.cells.find((c) => String(c[0]).toLowerCase() === 'n');
  check(`D4b: stopped over the API, within ${BOUND_MS} ms the caption says "Runtime dbline, STOP" as the controller lists it and no value is marked live`,
    stopAnswer.ok && !!stopSeen && stopMs <= BOUND_MS && stopView.live === 0 && stopView.caption === `Runtime ${DB}, STOP` && (await listedDb())?.mode === 'stop',
    `${stopMs} ms / ${await said(stopAnswer)} / ${JSON.stringify(stopView)}`);
  check('D4b: stopped, the last values shown are not marked live: n is the value it stopped with and says STOP, or UNKNOWN',
    stopView.cells.length === 3 && stopView.cells.every((c) => c[1] !== 'live')
      && ((nStop?.[1] === 'stopped' && nStop[2] === `${stopApi.value}STOP`) || (nStop?.[1] === 'unknown' && nStop[2] === 'UNKNOWN')),
    `${JSON.stringify(stopView.cells)} / api ${JSON.stringify(stopApi)}`);
  await shot('e2e_11l_data_block_stopped');
  const runAnswer = await api(`${base}/api/v1/runtimes/${DB}/run`, { method: 'POST' });
  const liveAgain = await until(`__t.text('[data-testid="live-caption"]')[0] === 'Runtime ${DB}, RUN' && (() => { const c = ${rowOf('n')}; return c && c.state === 'live' ? c : null; })()`, 10000);
  // Run is a warm start: Line is not retained, so n starts again from its initial value.
  const sR = await bracket(); await sleep(1200); const sR2 = await bracket();
  check('D4b: run again over the API, the caption says RUN and n is live again, rising between two reads, each between two watches of Writer.Line.n',
    runAnswer.ok && !!liveAgain && sR.page?.state === 'live' && sR2.page?.state === 'live' && sR2.n > sR.n && sR.inside && sR2.inside,
    `${await said(runAnswer)} / ${JSON.stringify({ stopped: stopApi.value, reads: [sR, sR2].map((s) => ({ before: s.a, page: s.page?.text, state: s.page?.state, after: s.b })) })}`);

  // 6. Unload: dbline taken out of the project's runtimes; the page says no loaded runtime holds Line.
  const nowConfig = await configNow();
  const unload = await api(revised(nowConfig), json('PUT', { instances: (nowConfig?.config?.instances ?? []).filter((i) => i.id !== DB) }));
  const none = await until(`__t.text('[data-testid="live-none"]')[0]`, 10000);
  const afterUnload = await evaluate(`({ values: document.querySelectorAll('[data-testid="live-value"]').length, tables: document.querySelectorAll('[data-testid^="live-runtime-"]').length })`);
  check('D4b: unloaded, the page says "No loaded runtime holds this block, so it has no value: a data block has values only in a runtime whose programs declare it." and shows no value',
    unload.ok && none === 'No loaded runtime holds this block, so it has no value: a data block has values only in a runtime whose programs declare it.'
      && afterUnload.values === 0 && afterUnload.tables === 0 && !(await listedDb()),
    `${await said(unload)} / ${none} / ${JSON.stringify(afterUnload)}`);

  // 7. No control in the live part writes, and the browser asked nothing of the runtimes but reads and watches.
  const liveControls = await evaluate(`(() => { const kids = [...document.querySelector('[data-testid="live-heading"]').parentElement.children];
    const from = kids.findIndex((k) => k.getAttribute('data-testid') === 'live-heading');
    const to = kids.findIndex((k, i) => i > from && k.tagName === 'P' && k.textContent.trim().startsWith('The data module does not see programs'));
    const part = kids.slice(from, to < 0 ? undefined : to);
    return { elements: part.map((k) => k.getAttribute('data-testid') ?? k.tagName), controls: part.flatMap((k) => [...k.querySelectorAll('button, input, select, textarea, a, [role="button"], [contenteditable="true"]')].map((c) => c.outerHTML.slice(0, 80))) }; })()`);
  check('D4b: the live part holds no button, field or link: nothing in it forces, releases or writes', liveControls.controls.length === 0 && liveControls.elements[0] === 'live-heading',
    JSON.stringify(liveControls));
  await evaluate(`document.querySelector('.workarea__close').click(); true`);
  const closed = await until(`!__t.has('[data-testid="block-editor"]')`);
  const sent = await evaluate(`(() => { window.__req.on = false; return window.__req.list; })()`);
  const toRuntimes = sent.filter((s) => /^\S+ \/api\/v1\/runtimes(\/|$|\?)/.test(s));
  const watchOfDb = `POST /api/v1/runtimes/${DB}/watch?project_id=plant_a`;
  const notRead = sent.filter((s) => !s.startsWith('GET ') && s !== watchOfDb);
  check('D4b: between opening Line and closing it the browser sent only GETs and POST /api/v1/runtimes/dbline/watch, naming plant_a: no force, release, run, stop or write',
    !!closed && notRead.length === 0 && toRuntimes.length > 0 && toRuntimes.every((s) => s === 'GET /api/v1/runtimes' || s === watchOfDb)
      && toRuntimes.some((s) => s === watchOfDb),
    JSON.stringify({ requests: sent.length, other: notRead, runtimes: [...new Set(toRuntimes)] }));

  // What 8l made is taken away: the runtime, the programs, the block and the type.
  const gone = [];
  for (const path of [`logic/runtimes/${DB}`, 'logic/programs/Writer', 'logic/programs/Reader', 'data/blocks/Line', 'data/types/LineT']) {
    gone.push(`${path} ${(await api(`${project}/${path}`, { method: 'DELETE' })).status}`);
  }
  const afterIds = ((await configNow())?.config?.instances ?? []).map((i) => i.id);
  const treeLeft = await until(`(() => { const p = __t.text('[data-testid="tree-program"] .tree__label'), b = __t.text('[data-testid="tree-block"] .tree__label'); return p.length === 0 && b.length === 0 ? 'none' : null; })()`);
  check('D4b: the runtime, Writer, Reader, Line and LineT are deleted, the project’s runtimes are as before, and the tree lists no program and no data block',
    gone.every((g) => / 20\d$/.test(g)) && JSON.stringify(afterIds) === JSON.stringify(beforeIds) && treeLeft === 'none',
    `${gone.join(', ')} / runtimes ${JSON.stringify(beforeIds)} -> ${JSON.stringify(afterIds)} / ${JSON.stringify(await evaluate(`[__t.text('[data-testid="tree-program"] .tree__label'), __t.text('[data-testid="tree-block"] .tree__label')]`))}`);
  }

  // 8c. Control logic (ADR-013): a program written in the workbench is checked by the logic
  // module, bound to a tag of the device, built, loaded into the VM runtime, and its result is
  // read back from the tag bus. Three module processes and a simulated device; nothing stubbed.
  check('the logic module adds Programs to the project tree', await evaluate(`__t.has('[data-testid="tree-programs"]')`));
  await treeView('pous');
  await newProgram('Doubler', 'st'); await sleep(1500);
  check('a program added from the tree opens in the program editor', await evaluate(`__t.has('[data-testid="program-editor"]')`));
  check('under a header the module names', (await evaluate(`__t.text('.workarea__path')[0]`)) === 'Boiler HouseProgramsDoubler',
    await evaluate(`__t.text('.workarea__path')[0]`));
  check('a program nothing runs is said to be not loaded', (await evaluate(`__t.text('[data-testid="runtime-mode"]')[0]`)) === 'NOT LOADED',
    await evaluate(`__t.text('[data-testid="runtime-mode"]')[0]`));
  const typeSource = (text) => evaluate(`(() => {
    const area = document.querySelector('[aria-label="Structured Text source"]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, ${JSON.stringify(text)});
    area.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await typeSource('PROGRAM Doubler\nVAR_INPUT seconds : INT; END_VAR\nVAR twice : DINT; ticks : DINT; END_VAR\n  ticks := ticks + 1;\n  twice := seconds * oops;\nEND_PROGRAM\n');
  await evaluate(`__t.click('Check')`); await sleep(1200);
  const diagnostics = await evaluate(`__t.text('[data-testid="diagnostic"]')`);
  check('a mistake is reported by the compiler with its line and column', diagnostics.length === 1 && /^5:\d+oops is not declared$/.test(diagnostics[0]), diagnostics.join(' | '));
  check('and marked in the source', (await evaluate(`__t.text('[data-testid="source-error-mark"]')[0]`)) === 'oops');
  await typeSource('PROGRAM Doubler\nVAR_INPUT seconds : INT; END_VAR\nVAR twice : DINT; ticks : DINT; END_VAR\n  ticks := ticks + 1;\n  twice := seconds * 2;\nEND_PROGRAM\n');
  await evaluate(`__t.click('Check')`); await sleep(1200);
  check('the corrected program compiles', (await evaluate(`__t.text('[data-testid="check-ok"]')[0]`)) === 'COMPILES');
  const dimensions = await evaluate(`({ height: __t.rect('.logic-interface').height, row: __t.rect('[data-testid="variable-declaration-row"]').height, body: __t.rect('.logic-editor__source').height })`);
  check('three editable variables use a compact grid and leave most space for the program', dimensions.height <= 138 && dimensions.row <= 27 && dimensions.body > dimensions.height, JSON.stringify(dimensions));
  await shot('e2e_variables_table');
  await evaluate(`__e2e.click('.variable-toggle')`);
  check('folding variables returns space to the program', await until(`__t.rect('.logic-interface').height <= 36 && __t.rect('.logic-editor__source').height > ${dimensions.body}`));
  await evaluate(`__e2e.click('.variable-views button:nth-child(2)')`);
  check('Script reopens the panel with the saved declarations', await until(`document.querySelector('[data-testid=variable-script]')?.value.includes('seconds : INT')`));
  await shot('e2e_variables_script');
  await evaluate(`__e2e.click('.variable-views button:first-child')`);
  await evaluate(`__t.clickTestId('variables-monitor')`);
  const variableRows = await evaluate(`__t.text('[data-testid="variable-row"]')`);
  check('and its variables are listed for binding', variableRows.length === 3 && variableRows[0].startsWith('secondsINT') && variableRows[1].startsWith('twiceDINT') && variableRows[2].startsWith('ticksDINT'), variableRows.join(' | '));
  await evaluate(`__t.type('Bind seconds', 'input'); true`); await sleep(200);
  await evaluate(`__t.type('Reads tag for seconds', 'BoilerHouse.Unit1.runtime_s'); true`);
  await evaluate(`__t.type('Bind twice', 'published'); true`); await sleep(200);
  await evaluate(`__t.type('Published as for twice', 'BoilerHouse.Doubler.twice'); true`);
  // The program's properties are in the inspector; a Check may have brought Diagnostics forward.
  await evaluate(`__t.click('Properties')`); await sleep(200);
  await evaluate(`__t.type('Interval in milliseconds', '50'); true`);
  await evaluate(`[...document.querySelectorAll('.settings__check')].find((l) => l.textContent.includes('Run when loaded')).querySelector('input').click(); true`);
  check('nothing runs before it is loaded', (await (await api(base + '/api/v1/runtimes')).json()).runtimes.length === 0);
  await evaluate(`__t.clickTestId('program-load')`); await sleep(3000);
  const builtNote = await evaluate(`__t.text('[data-testid="program-built"]')[0]`);
  // Since C6b the note also says how the runtime started: a first load is not changed online.
  check('Load builds the program and loads it into a runtime', /^Version [0-9a-f]{12} was built and loaded\.Not changed online: /.test(builtNote ?? ''), builtNote);
  check('no error is left on screen', !(await evaluate(`__t.has('[data-testid="program-error"]')`)), (await evaluate(`__t.text('[data-testid="program-error"]')`)).join(' '));
  const loadedRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes[0];
  check('the controller runs it in the VM runtime module', loadedRuntime?.id === 'Doubler' && loadedRuntime.module === 'vm' && loadedRuntime.mode === 'run' && loadedRuntime.scans > 0, JSON.stringify(loadedRuntime));
  check('the editor says it runs', (await evaluate(`__t.text('[data-testid="runtime-mode"]')[0]`)) === 'RUN');
  check('at the version that was built', (await evaluate(`__t.text('[data-testid="runtime-version"]')[0]`)) === `Doubler · version ${loadedRuntime?.version}` && builtNote.includes(loadedRuntime?.version));
  // Loaded again as it is, and cold. The controller already runs this very build and keeps a
  // runtime nobody changed, so before logic 0.15.5 nothing started while the question had said
  // every variable starts from its initial value. A load that asks first names its runtime now
  // (`load=`), and the controller loads it all the same: the editor says cold because the
  // controller said cold.
  await evaluate(`window.__asked = []; window.confirm = (message) => { window.__asked.push(message); return true; }; __t.clickTestId('program-load-cold')`); await sleep(3000);
  const askedCold = await evaluate(`window.__asked`);
  check('Load cold asks first, and says every variable starts from its initial value', askedCold.length === 1 && askedCold[0].includes('Every variable starts from its initial value, RETAIN variables included'), JSON.stringify(askedCold));
  const coldNote = await evaluate(`__t.text('[data-testid="program-start"]')[0]`);
  check('Load cold of the build that already runs starts it cold, as the controller says', coldNote === 'Loaded cold: every variable starts from its initial value, RETAIN ones included.', coldNote);
  const coldRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes[0];
  check('and it runs again at the same version', coldRuntime?.id === 'Doubler' && coldRuntime.mode === 'run' && coldRuntime.version === loadedRuntime?.version, JSON.stringify(coldRuntime));
  check('no error is left on screen after the cold load', !(await evaluate(`__t.has('[data-testid="program-error"]')`)), (await evaluate(`__t.text('[data-testid="program-error"]')`)).join(' '));
  // Load asks nothing first, so it names no runtime: of the build that already runs it starts,
  // stops and releases nothing, and says so instead of saying it loaded.
  await evaluate(`window.__asked = []; __t.clickTestId('program-load')`); await sleep(3000);
  const keptBuilt = await evaluate(`__t.text('[data-testid="program-built"]')[0]`);
  const keptNote = await evaluate(`__t.text('[data-testid="program-start"]')[0]`);
  check('Load of the build that already runs asks nothing and says the controller left it as it is',
    (await evaluate(`window.__asked`)).length === 0 && /^Version [0-9a-f]{12} was built and is the version the controller already runs\./.test(keptBuilt ?? '') &&
      keptNote === 'The controller already runs this version and left it as it is: nothing was loaded, started or stopped, and it is in the mode it was in.',
    `${keptBuilt} | ${keptNote}`);
  const keptRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes[0];
  check('and it still runs at the same version', keptRuntime?.id === 'Doubler' && keptRuntime.mode === 'run' && keptRuntime.version === loadedRuntime?.version, JSON.stringify(keptRuntime));
  // What the program publishes can be put on a screen: the HMI's tag picker offers it (C5).
  const editorTab = (text) => evaluate(`(() => { const t = [...document.querySelectorAll('.editorbar__tab-label')].find((el) => el.textContent.includes(${JSON.stringify(text)})); if (!t) throw new Error('no tab: ' + ${JSON.stringify(text)}); t.click(); return true; })()`);
  await editorTab('Boiler overview'); await sleep(600);
  // Select the I/O field with the mouse, as an engineer does.
  const fieldBox = await evaluate(`__t.rect('[data-element-type="io_field"]')`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fieldBox.x + fieldBox.width / 2, y: fieldBox.y + fieldBox.height / 2, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fieldBox.x + fieldBox.width / 2, y: fieldBox.y + fieldBox.height / 2, button: 'left', clickCount: 1 });
  await sleep(400);
  const offered = await evaluate(`[...document.querySelectorAll('select[aria-label="Tag"] option')].map((o) => o.value)`);
  check('the HMI offers the tag the program publishes, beside the device’s', Array.isArray(offered) && offered.includes('BoilerHouse.Doubler.twice') && offered.includes('BoilerHouse.Unit1.steam_temp'), JSON.stringify(offered));
  await editorTab('Programs / Doubler'); await sleep(600);
  const liveBindings = await evaluate(`[...document.querySelectorAll('[data-testid="binding"]')].map((b) => {
    const v = b.querySelector('[data-testid="tag-value"]'); return { kind: b.getAttribute('data-kind'), state: v?.getAttribute('data-state'), value: v?.textContent }; })`);
  const read = liveBindings.find((b) => b.kind === 'input'); const published = liveBindings.find((b) => b.kind === 'published');
  check('the program’s result is live on the tag bus: twice the device’s counter',
    read?.state === 'live' && published?.state === 'live' && Math.abs(Number(published.value) - 2 * Number(read.value)) <= 4 && Number(published.value) > 0,
    JSON.stringify(liveBindings));
  // Watching (ADR-013 C5): every variable's value in the running program, bound to a tag or not.
  const watchedNow = () => evaluate(`[...document.querySelectorAll('[data-testid="variable-row"]')].map((row) => {
    const v = row.querySelector('[data-testid="variable-value"]'); return { name: row.querySelector('td').textContent, state: v?.getAttribute('data-state'), value: v?.textContent }; })`);
  const watchedFirst = await watchedNow(); await sleep(1500); const watchedLater = await watchedNow();
  const ticksOf = (rows) => rows.find((r) => r.name === 'ticks');
  check('a variable bound to no tag shows its value in the running program', ticksOf(watchedFirst)?.state === 'live' && Number(ticksOf(watchedFirst).value) > 0, JSON.stringify(watchedFirst));
  check('and the value follows the program scan by scan', Number(ticksOf(watchedLater)?.value) > Number(ticksOf(watchedFirst)?.value), `${ticksOf(watchedFirst)?.value} -> ${ticksOf(watchedLater)?.value}`);
  const twiceWatched = watchedLater.find((r) => r.name === 'twice'); const secondsWatched = watchedLater.find((r) => r.name === 'seconds');
  check('the values are of one scan: twice is exactly two times seconds', twiceWatched?.state === 'live' && Number(twiceWatched.value) === 2 * Number(secondsWatched?.value), JSON.stringify(watchedLater));
  await shot('e2e_6c_logic');
  // Forcing (ADR-013 C5c): an engineer holds twice at 1234 against the program, which writes
  // seconds * 2 every scan; the editor, the bound tag and the controller all say it is forced.
  await evaluate(`window.prompt = () => '1234'; window.confirm = () => true; document.querySelector('[aria-label="Force twice"]').click(); true`); await sleep(2500);
  const forcedRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes[0];
  check('Force holds the variable: the controller lists it and the tag it is published as',
    forcedRuntime?.forced?.length === 1 && forcedRuntime.forced[0].variable === 'twice' && forcedRuntime.forced[0].value === 1234 && JSON.stringify(forcedRuntime?.forced_tags) === '["BoilerHouse.Doubler.twice"]',
    JSON.stringify(forcedRuntime));
  const forcedRow = await evaluate(`(() => { const row = [...document.querySelectorAll('[data-testid="variable-row"]')].find((r) => r.querySelector('td').textContent === 'twice');
    const v = row.querySelector('[data-testid="variable-value"]'); return { value: v.textContent, forced: v.getAttribute('data-forced') }; })()`);
  check('the editor shows the forced value, marked FORCED', forcedRow.value === '1234FORCED' && forcedRow.forced === 'true', JSON.stringify(forcedRow));
  check('the Runtime panel says what is forced', (await evaluate(`__t.text('[data-testid="runtime-forced-badge"]')[0]`)) === 'FORCED 1'
    && (await evaluate(`__t.text('[data-testid="runtime-forced-variable"]')[0]`)) === 'twice = 1234');
  const forcedTag = await evaluate(`(() => { const b = document.querySelector('[data-testid="binding"][data-kind="published"]');
    return { value: b.querySelector('[data-testid="tag-value"]')?.textContent, marked: !!b.querySelector('[data-testid="tag-forced"]') }; })()`);
  check('the published tag carries the forced value on the tag bus, marked FORCED', forcedTag.value === '1234' && forcedTag.marked, JSON.stringify(forcedTag));
  await shot('e2e_6d_forced');
  await evaluate(`__t.clickTestId('runtime-release-all')`); await sleep(2500);
  const releasedRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes[0];
  const releasedRow = await watchedNow();
  check('Release all hands the variable back to the program', JSON.stringify(releasedRuntime?.forced) === '[]'
    && Number(releasedRow.find((r) => r.name === 'twice')?.value) === 2 * Number(releasedRow.find((r) => r.name === 'seconds')?.value)
    && !(await evaluate(`__t.has('[data-testid="variable-forced"]')`)), JSON.stringify({ releasedRuntime, releasedRow }));
  await evaluate(`__t.clickTestId('runtime-stop')`); await sleep(2500);
  check('Stop puts the program in STOP', (await evaluate(`__t.text('[data-testid="runtime-mode"]')[0]`)) === 'STOP'
    && (await (await api(base + '/api/v1/runtimes')).json()).runtimes[0]?.mode === 'stop');
  const stoppedValue = await evaluate(`(() => { const v = document.querySelector('[data-testid="binding"][data-kind="published"] [data-testid="tag-value"]'); return v.getAttribute('data-state'); })()`);
  check('and its published tag is no longer shown as a current value', stoppedValue !== 'live', stoppedValue);
  const watchedStopped = await watchedNow();
  check('its variables are shown as what it stopped with, not as running values', watchedStopped.length === 3 && watchedStopped.every((r) => r.state === 'stopped'), JSON.stringify(watchedStopped));
  // A command names its project (ADR-013 evidence 39, S4): what the page sends is recorded as it
  // leaves the page; the controller lists the project the runtime runs, carries out the Run that
  // names it, and refuses one naming another project in its words, changing nothing.
  await evaluate(`window.__posted = []; if (!window.__fetch0) { window.__fetch0 = window.fetch;
    window.fetch = (input, init) => { window.__posted.push(((init && init.method) || 'GET') + ' ' + String(input instanceof Request ? input.url : input).replace(/^https?:\\/\\/[^/]+/, '')); return window.__fetch0(input, init); }; } true`);
  await evaluate(`window.confirm = () => true; __t.clickTestId('runtime-run'); true`);
  const ranAgain = await until(`__t.text('[data-testid="runtime-mode"]')[0] === 'RUN'`, 10000);
  const sentRun = await evaluate(`window.__posted.filter((s) => s.startsWith('POST ') && s.includes('/api/v1/runtimes/') && !s.includes('/watch'))`);
  const doublerRuns = (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'Doubler');
  check('Run from the program editor reaches the controller naming the open project, and the controller runs it',
    !!ranAgain && JSON.stringify(sentRun) === '["POST /api/v1/runtimes/Doubler/run?project_id=plant_a"]' && doublerRuns?.mode === 'run' && doublerRuns.project === 'plant_a',
    `${JSON.stringify(sentRun)} ${JSON.stringify(doublerRuns)}`);
  const otherStop = await api(base + '/api/v1/runtimes/Doubler/stop?project_id=plant_b', { method: 'POST' });
  const otherWords = (await otherStop.json().catch(() => null))?.error;
  await sleep(600);
  const doublerStill = (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'Doubler');
  check('a Stop naming another project is refused by the controller in its words, and the program runs on',
    otherStop.status === 409 && otherWords === "runtime 'Doubler' runs project 'plant_a', not 'plant_b', so it was not asked to stop: nothing changed" && doublerStill?.mode === 'run',
    `${otherStop.status} ${otherWords} ${doublerStill?.mode}`);
  await evaluate(`__t.clickTestId('runtime-stop')`);
  check('and Stop from the editor, naming the open project, stops it', !!(await until(`__t.text('[data-testid="runtime-mode"]')[0] === 'STOP'`, 10000))
    && (await evaluate(`window.__posted.includes('POST /api/v1/runtimes/Doubler/stop?project_id=plant_a')`)));
  await evaluate(`__t.clickTestId('runtime-unload')`); await sleep(2500);
  check('Unload takes it out of the controller’s runtimes', (await (await api(base + '/api/v1/runtimes')).json()).runtimes.length === 0
    && (await evaluate(`__t.text('[data-testid="runtime-mode"]')[0]`)) === 'NOT LOADED');
  await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400);

  // 8d. A Ladder Diagram (ADR-013 L3b-1): added from the tree as LD, its rungs saved over the
  // API as an agent saves them (the graphical editor is L3b-2), checked with a mistake drawn at
  // its element, bound to the device's counter, loaded, and its contacts drawn live: `odd`
  // follows the counter, so the contact on it changes state as the device counts.
  {
  await treeView('pous');
  await newProgram('Ladder', 'ld'); await sleep(1500);
  // Since L3b-2b an engineer gets the editor: a new diagram has its rails and no network yet.
  check('an LD program added from the tree opens in the Ladder Diagram editor, with no network and no text area',
    (await evaluate(`__t.has('[data-testid="ld-editor"]') && __t.has('[data-testid="ld-no-networks"]')`))
      && !(await evaluate(`__t.has('[aria-label="Structured Text source"]')`)),
    await evaluate(`__t.text('[data-testid="ld-panel"]').join(' ')`));
  const languages = await evaluate(`[...document.querySelectorAll('[data-testid="tree-program"]')].map((n) => n.querySelector('.tree__label').textContent + ':' + n.querySelector('[data-testid="tree-program-language"]').textContent)`);
  check('the tree says each program’s language', JSON.stringify(languages) === '["Doubler:ST","Ladder:LD"]', JSON.stringify(languages));
  const rung = (id, x, y, body) => body.replace('@', `localId="${id}"><position x="${x}" y="${y}"/>`);
  const ladder = (contactVariable) => `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><dataTypes/><pous>
    <pou name="Ladder" pouType="program">
      <interface>
        <inputVars><variable name="seconds"><type><INT/></type></variable></inputVars>
        <localVars>
          <variable name="odd"><type><BOOL/></type></variable>
          <variable name="lamp"><type><BOOL/></type></variable>
          <variable name="dark"><type><BOOL/></type></variable>
        </localVars>
      </interface>
      <body><LD>
        <leftPowerRail localId="1"><position x="0" y="0"/><connectionPointOut formalParameter=""/></leftPowerRail>
        ${rung(10, 40, 20, '<inVariable @<connectionPointOut/><expression>seconds MOD 2 = 1</expression></inVariable>')}
        ${rung(11, 260, 20, '<outVariable @<connectionPointIn><connection refLocalId="10"/></connectionPointIn><expression>odd</expression></outVariable>')}
        ${rung(20, 60, 80, `<contact @<connectionPointIn><connection refLocalId="1"/></connectionPointIn><connectionPointOut/><variable>${contactVariable}</variable></contact>`)}
        ${rung(21, 260, 80, '<coil @<connectionPointIn><connection refLocalId="20"/></connectionPointIn><connectionPointOut/><variable>lamp</variable></coil>')}
        ${rung(30, 60, 140, '<contact negated="true" @<connectionPointIn><connection refLocalId="1"/></connectionPointIn><connectionPointOut/><variable>odd</variable></contact>')}
        ${rung(31, 260, 140, '<coil @<connectionPointIn><connection refLocalId="30"/></connectionPointIn><connectionPointOut/><variable>dark</variable></coil>')}
        <rightPowerRail localId="2"><position x="400" y="0"/><connectionPointIn><connection refLocalId="21"/></connectionPointIn><connectionPointIn><connection refLocalId="31"/></connectionPointIn></rightPowerRail>
      </LD></body>
    </pou>
  </pous></types>
  <instances><configurations/></instances>
</project>
`;
  const saveLadder = async (contactVariable) => (await api(`${base}/api/v1/projects/plant_a/logic/programs/Ladder/source`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: ladder(contactVariable) }) })).ok;
  check('an agent saves rungs into it over the API', await saveLadder('od'));
  await sleep(1500);
  check('the open diagram follows what was saved elsewhere',
    (await evaluate(`document.querySelectorAll('[data-testid="ld-element"][data-kind="contact"]').length`)) === 2,
    await evaluate(`[...document.querySelectorAll('[data-testid="ld-element"]')].map((e) => e.getAttribute('data-kind')).join()`));
  await evaluate(`__t.click('Check')`); await sleep(1200);
  const ldDiagnostics = await evaluate(`__t.text('[data-testid="diagnostic"]')`);
  check('a mistake in a rung is told at its element', JSON.stringify(ldDiagnostics) === '["Ladder element 20od is not declared"]', JSON.stringify(ldDiagnostics));
  check('and drawn around it in the diagram', (await evaluate(`[...document.querySelectorAll('[data-testid="ld-diagnostic"]')].map((d) => d.getAttribute('data-local-id')).join()`)) === '20');
  check('the corrected rungs are saved', await saveLadder('odd'));
  await sleep(1500);
  await evaluate(`__t.click('Check')`); await sleep(1200);
  check('and compile', (await evaluate(`__t.text('[data-testid="check-ok"]')[0]`)) === 'COMPILES');
  const ldRows = await evaluate(`__t.text('[data-testid="variable-row"] td:first-child')`);
  check('its variables are listed, and none the front-end made for itself', JSON.stringify(ldRows) === '["seconds","odd","lamp","dark"]', JSON.stringify(ldRows));
  check('its rungs are numbered in the order they run, a network each', JSON.stringify(await evaluate(`__t.text('[data-testid="ld-network-select"]')`)) === '["Network 1","Network 2","Network 3"]',
    JSON.stringify(await evaluate(`__t.text('[data-testid="ld-network-select"]')`)));
  await evaluate(`__t.type('Bind seconds', 'input'); true`); await sleep(200);
  await evaluate(`__t.type('Reads tag for seconds', 'BoilerHouse.Unit1.runtime_s'); true`);
  // The program's properties are in the inspector; a Check may have brought Diagnostics forward.
  await evaluate(`__t.click('Properties')`); await sleep(200);
  await evaluate(`__t.type('Interval in milliseconds', '50'); true`);
  await evaluate(`[...document.querySelectorAll('.settings__check')].find((l) => l.textContent.includes('Run when loaded')).querySelector('input').click(); true`);
  await evaluate(`__t.clickTestId('program-load')`); await sleep(3000);
  const ldBuilt = await evaluate(`__t.text('[data-testid="program-built"]')[0]`);
  check('Load builds the Ladder Diagram and loads it into a runtime', /^Version [0-9a-f]{12} was built and loaded\.Not changed online: /.test(ldBuilt ?? ''), ldBuilt);
  const ladderRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'Ladder');
  check('the controller runs it in the VM runtime module', ladderRuntime?.mode === 'run' && ladderRuntime.scans > 0, JSON.stringify(ladderRuntime));
  await sleep(1000);
  const live = () => evaluate(`(() => {
    const at = (id) => document.querySelector('[data-testid="ld-element"][data-local-id="' + id + '"]')?.getAttribute('data-state');
    const row = [...document.querySelectorAll('[data-testid="variable-row"]')].find((r) => r.querySelector('td').textContent === 'odd');
    return { live: document.querySelector('[data-testid="ld-live"]')?.getAttribute('data-live'), no: at(20), nc: at(30), lamp: at(21), dark: at(31),
      rail: document.querySelector('[data-testid="ld-link"][data-from="1"][data-to="20"]')?.getAttribute('data-state'),
      odd: row?.querySelector('[data-testid="variable-value"]')?.textContent }; })()`);
  const seen = [];
  for (let i = 0; i < 6; i++) { seen.push(await live()); await sleep(450); }
  check('the diagram is drawn live while its version runs', seen.every((s) => s.live === 'live' && s.rail === 'on'), JSON.stringify(seen));
  check('each contact is drawn from its variable: the negated one the opposite',
    seen.every((s) => (s.no === 'on' || s.no === 'off') && s.nc === (s.no === 'on' ? 'off' : 'on') && s.odd === (s.no === 'on' ? 'TRUE' : 'FALSE')),
    JSON.stringify(seen));
  check('and its state changes with the device’s counter', new Set(seen.map((s) => s.no)).size === 2, JSON.stringify(seen.map((s) => s.no)));
  await shot('e2e_6e_ladder');
  await evaluate(`__t.clickTestId('runtime-stop')`); await sleep(2500);
  check('a stopped Ladder Diagram is drawn with no power', (await live()).live === 'none' && (await live()).no === 'none', JSON.stringify(await live()));
  await evaluate(`__t.clickTestId('runtime-unload')`); await sleep(2500);
  check('Unload takes it out of the controller’s runtimes', !(await (await api(base + '/api/v1/runtimes')).json()).runtimes.some((r) => r.id === 'Ladder'));
  await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400);
  }

  // 8e. Editing a Ladder Diagram (ADR-013 L3b-2b): an engineer builds a seal-in rung from the
  // keyboard (start, stop, the motor coil, the motor contact in a branch around start) and a
  // timer rung from the palette, checks, saves, loads and runs it, and watches the motor coil
  // follow a simulated start and stop button: each forced over the API, as a pushbutton wired
  // to the input would set it.
  {
  await treeView('pous');
  await newProgram('Seal', 'ld'); await sleep(1500);
  const sealUrl = `${base}/api/v1/projects/plant_a/logic/programs/Seal`;
  const created = (await (await api(sealUrl)).json()).source;
  check('an engineer gets the Ladder Diagram editor, with no network yet', await evaluate(`__t.has('[data-testid="ld-editor"]') && __t.has('[data-testid="ld-no-networks"]')`));
  // DOM tests cannot see a control pushed off screen: the real browser's rectangles are read.
  const onScreen = (sel) => evaluate(`(() => { const r = __t.rect(${JSON.stringify(sel)});
    return { ...r, inside: r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0 && r.x + r.width <= innerWidth + 1 && r.y < innerHeight }; })()`);
  const palette = await onScreen('[data-testid="ld-palette"]');
  const networkList = await onScreen('[data-testid="ld-networks"]');
  const favouritesBar = await onScreen('[data-testid="ld-favourites"]');
  check('the instruction palette, the favourites and the network list are on screen, the palette beside the networks',
    palette.inside && networkList.inside && favouritesBar.inside && palette.width >= 180 && networkList.width >= 300 && palette.x >= networkList.x + networkList.width - 1,
    JSON.stringify({ palette, networkList, favouritesBar }));
  await evaluate(`(() => {
    const keyAt = (key, m = {}) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey: !!m.shift, ctrlKey: !!m.ctrl, altKey: !!m.alt, bubbles: true, cancelable: true }));
    window.__ld = {
      focus() { document.querySelector('[data-testid="ld-editor"]').focus(); },
      key: keyAt,
      operand(text, declare) {
        const el = document.activeElement;
        if (!el || el.getAttribute('role') !== 'combobox') throw new Error('no operand field has the focus: ' + (el ? el.outerHTML.slice(0, 80) : 'nothing'));
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        keyAt('Enter', { ctrl: declare });
      },
      element(kind, operand) {
        return [...document.querySelectorAll('[data-testid="ld-element"][data-kind="' + kind + '"]')].find((e) => (e.querySelector('title')?.textContent ?? '').endsWith(': ' + operand));
      },
      select(kind, operand) {
        const g = window.__ld.element(kind, operand);
        if (!g) throw new Error('no ' + kind + ' ' + operand);
        g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      },
      palette(id) { document.querySelector('[data-testid="ld-palette-item"][data-item="' + id + '"]').click(); },
    }; return true; })()`);
  // Ctrl+R a network; Shift+F2 start, Shift+F3 stop, Shift+F7 the coil motor, each operand typed
  // where the focus lands and declared with Ctrl+Enter as the editor proposes (inputs for the
  // contacts, an output for the coil).
  await evaluate(`__ld.focus(); __ld.key('r', { ctrl: true }); true`); await sleep(300);
  await evaluate(`__ld.key('F2', { shift: true }); true`); await sleep(300);
  const operandField = await onScreen('[data-testid="ld-operand"]');
  check('a new contact’s operand field has the focus, on screen',
    (await evaluate(`document.activeElement?.getAttribute('data-testid')`)) === 'ld-operand' && operandField.inside, JSON.stringify(operandField));
  await evaluate(`__ld.operand('start', true); true`); await sleep(300);
  await evaluate(`__ld.key('F3', { shift: true }); true`); await sleep(300);
  await evaluate(`__ld.operand('stop', true); true`); await sleep(300);
  await evaluate(`__ld.key('F7', { shift: true }); true`); await sleep(300);
  await evaluate(`__ld.operand('motor', true); true`); await sleep(300);
  // Hit-test real SVG space with the mouse. Dispatching a click directly to a group
  // would also pass if the space between a contact's two strokes were unclickable.
  {
    await until(`document.querySelector('[data-testid="check-summary"]')?.getAttribute('data-state') === 'good'`, 3500);
    const contact = (name) => center(`__ld.element('contact', '${name}')`);
    const gap = (i) => center(`document.querySelector('.ld-gap[data-index="${i}"]')`);
    await drag(await contact('start'), await gap(3), async () => {
      check('LD does not highlight a drop beyond the coil', await evaluate(`
        __t.has('.ld-carried') && !__t.has('.ld-target') && getComputedStyle(document.querySelector('.ld-gap[data-index="3"]')).display === 'none'`));
    });
    check('LD explains the rejected move and keeps the original order',
      (await contact('start')).x < (await contact('stop')).x && await evaluate(`__t.has('[data-testid="ld-edit-error"]')`));
    const destination = await gap(2);
    await drag(await contact('start'), destination, async () => {
      const carried = await evaluate(`!!__ld.element('contact','start')?.closest('.ld-carried') &&
        document.querySelectorAll('[data-testid="ld-element"][data-kind="contact"]').length === 2`);
      check('one LD contact follows the pointer with no copy at the source', carried && Math.abs((await contact('start')).x - destination.x) < 2);
    });
    const moved = (await contact('start')).x > (await contact('stop')).x;
    check('dragging the centre of a normally open contact moves it along the rung', moved);
    if (moved) {
      await evaluate(`__t.clickTestId('ld-undo'); true`);
      await until(`document.querySelector('[data-testid="check-summary"]')?.getAttribute('data-state') === 'good'`, 3500);
    }
    await drag(await gap(0), await gap(1));
    const draft = await evaluate(`__t.has('[data-testid="ld-path-preview"]')`);
    check('dragging between LD insertion points previews a parallel path', draft);
    if (draft) {
      const point = (selector) => center(`document.querySelector('${selector}')`);
      const handle = '[data-testid="branch-to-handle"]';
      const join = await point('[data-testid="branch-port"][data-index="2"]');
      await drag(await point(handle), join, async () => {
        const tip = await point(handle);
        check('the branch grip moves to the socket before release', Math.hypot(tip.x - join.x, tip.y - join.y) < 2);
      });
      check('the join can move independently of the start', await evaluate(`document.querySelector('[aria-label="Branch join"]').value === '2'`));
      await evaluate(`__t.type('Parallel operand', 'motor'); true`);
      await sleep(150);
      await shot('logic-ld-branch-preview');
      await evaluate(`document.querySelector('.ld-branch-draft .branch-buttons button:last-child').click(); true`);
      await sleep(200);
    }
    // Select the line clear of its insertion point. Delete must leave both contacts in place.
    const wire = await evaluate(`(() => {
      const id = __ld.element('contact','start').dataset.localId;
      const r = document.querySelector('[data-testid="ld-link"][data-from="' + id + '"]').getBoundingClientRect();
      return { x:r.left + r.width * 0.2, y:r.top + r.height / 2 };
    })()`);
    await drag(wire, wire);
    const selectedWire = await evaluate(`__t.has('[data-testid="wire-tools"]')`);
    check('a wire is selectable separately from either contact', selectedWire);
    if (selectedWire) {
      await clickDiagramButton('.wire-tools button');
      check('LD labels an open wire as an unchecked draft',
        await evaluate(`document.querySelector('[data-testid="check-summary"]').textContent === 'DRAFT · NOT CHECKED'`));
      await chord('Escape', 'Escape', 27, 0);
      check('Escape immediately after clicking Disconnect restores the LD wire', await evaluate(`!__t.has('.wire-tools, .is-disconnected')`));
      await evaluate(`(() => {
        const id = __ld.element('contact','start').dataset.localId;
        document.querySelector('[data-testid="ld-link"][data-from="' + id + '"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      })()`);
      await evaluate(`__ld.focus(); __ld.key('Delete'); true`);
      await sleep(200);
      check('disconnect leaves both contacts and two open sockets', await evaluate(`!!__ld.element('contact','start') &&
        !!__ld.element('contact','stop') && document.querySelectorAll('[data-testid="wire-port"]').length === 2`));
      const socket = (index) => center(`document.querySelectorAll('[data-testid="wire-port"]')[${index}]`);
      await drag(await socket(0), await socket(1));
      check('dragging between sockets reconnects the line', await evaluate(`!__t.has('[data-testid="wire-tools"]')`));
    }
  }
  // The seal: a branch opened at start (Shift+F8) and closed there (Shift+F9), the motor contact in it.
  // One action a call: what React does with an event shows after it, not within the same script.
  await evaluate(`__ld.select('contact', 'start'); true`); await sleep(300);
  await evaluate(`__ld.focus(); __ld.key('F8', { shift: true }); true`); await sleep(300);
  check('a branch is open at start', await evaluate(`__t.has('[data-testid="ld-branch-open"]')`));
  await evaluate(`__ld.key('F9', { shift: true }); true`); await sleep(300);
  await evaluate(`__ld.key('F2', { shift: true }); true`); await sleep(300);
  await evaluate(`__ld.operand('motor', false); true`); await sleep(300);
  await evaluate(`document.querySelector('[aria-label="Title of network 1"]').focus(); __t.type('Title of network 1', 'Motor seal-in'); true`); await sleep(300);
  await evaluate(`__ld.focus(); true`); await sleep(300);
  // The timer rung from the palette: a network after it, a contact on motor, a TON whose
  // instance is proposed and declared with Enter, its PT, and the coil lamp.
  await evaluate(`__t.clickTestId('ld-add-network'); true`); await sleep(300);
  await evaluate(`__ld.palette('contact-no'); true`); await sleep(300);
  await evaluate(`__ld.operand('motor', false); true`); await sleep(300);
  // A tap on a favorite opens Fn without relying on hover. Dismissal leaves the rung alone.
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
  await until('innerWidth === 390', 2000);
  const fnOpened = await tapVisible('[data-testid="ld-favourite"][data-item="box"]') &&
    await tapVisible('.fn-list [data-call="TON"]');
  const fnFits = await evaluate(`(() => {
    const d = document.querySelector('.fn-dialog[open]');
    const submit=d?.querySelector('button[type="submit"]')?.getBoundingClientRect();
    return !!d && submit?.height >= 44 && d.scrollWidth <= d.clientWidth + 1 &&
      d.getBoundingClientRect().width >= innerWidth - 2 &&
      d.querySelector('[aria-label="Instance name"]')?.value === 'ton1' &&
      d.querySelector('.fn-fields code')?.textContent.includes('PT: TIME');
  })()`);
  await shot('logic-call-mobile');
  const dismissed = await tapVisible('[aria-label="Close catalog"]');
  check('Fn opens on a 390 px touch screen with the timer signature and dismisses without an edit',
    fnOpened && fnFits && dismissed && await evaluate(`!document.querySelector('.fn-dialog, [data-testid="ld-box-instance"]')`));
  await evaluate(`document.querySelector('.fn-dialog [aria-label="Close catalog"]')?.click()`);
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 });
  await sleep(300);
  await evaluate(`__ld.palette('box:TON'); true`); await sleep(300);
  const instance = await evaluate(`[document.activeElement?.getAttribute('data-testid'), document.activeElement?.value]`);
  check('a TON from the palette asks for its instance with a name proposed', JSON.stringify(instance) === '["ld-box-instance","ton1"]', JSON.stringify(instance));
  await evaluate(`__ld.key('Enter'); true`); await sleep(300);
  await evaluate(`(() => { const pt = document.querySelector('[data-testid="ld-pin"][data-formal="PT"] input'); pt.focus(); __ld.operand('T#2s', false); return true; })()`); await sleep(300);
  await evaluate(`__ld.focus(); true`); await sleep(300);
  await evaluate(`__ld.key('F7', { shift: true }); true`); await sleep(300);
  await evaluate(`__ld.operand('lamp', true); true`); await sleep(300);
  const drawn = await evaluate(`[...document.querySelectorAll('[data-testid="ld-network"]')].map((n) =>
    [...n.querySelectorAll('[data-testid="ld-element"]')].filter((e) => !/PowerRail/.test(e.getAttribute('data-kind'))).map((e) => e.querySelector('title').textContent.replace(/ [0-9]+/, '')).join(', '))`);
  check('the two rungs are drawn as built', JSON.stringify(drawn) === JSON.stringify([
    'contact: start, contact: motor, contact: stop, coil: motor', 'contact: motor, block, coil: lamp']), JSON.stringify(drawn));
  check('the program is unsaved until it is saved', await evaluate(`__t.has('[data-testid="program-unsaved"]')`));
  await shot('e2e_6f_ladder_editor');
  await evaluate(`__t.click('Check')`); await sleep(1500);
  check('what the editor built compiles', (await evaluate(`__t.text('[data-testid="check-ok"]')[0]`)) === 'COMPILES',
    JSON.stringify(await evaluate(`__t.text('[data-testid="diagnostic"]')`)));
  const sealRows = await evaluate(`__t.text('[data-testid="variable-row"] td:first-child')`);
  // The timer's instance is listed by its members (ton1.Q, ton1.ET, …).
  check('its variables are the ones declared where they were typed', ['start', 'stop', 'motor', 'lamp', 'ton1.Q', 'ton1.ET'].every((v) => sealRows.includes(v)), JSON.stringify(sealRows));
  await evaluate(`__t.click('Save')`); await sleep(1500);
  const savedSeal = (await (await api(sealUrl)).json()).source;
  const headerOf = (text) => text.slice(0, text.indexOf('<types>')) + text.slice(text.indexOf('</types>'));
  check('Save writes the TC6 document through the source route, its header as the module made it',
    !(await evaluate(`__t.has('[data-testid="program-unsaved"]')`)) && headerOf(savedSeal) === headerOf(created)
      && savedSeal.includes('title="Motor seal-in"') && /<inputVars><variable name="start">/.test(savedSeal),
    savedSeal.slice(0, 200));
  // The program's properties are in the inspector; a Check may have brought Diagnostics forward.
  await evaluate(`__t.click('Properties')`); await sleep(200);
  await evaluate(`__t.type('Interval in milliseconds', '50'); true`);
  await evaluate(`[...document.querySelectorAll('.settings__check')].find((l) => l.textContent.includes('Run when loaded')).querySelector('input').click(); true`);
  await evaluate(`__t.clickTestId('program-load')`); await sleep(3000);
  const sealBuilt = await evaluate(`__t.text('[data-testid="program-built"]')[0]`);
  check('Load builds the edited diagram and loads it', /^Version [0-9a-f]{12} was built and loaded\./.test(sealBuilt ?? ''), sealBuilt);
  const sealRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'Seal');
  check('the controller runs it', sealRuntime?.mode === 'run' && sealRuntime.scans > 0, JSON.stringify(sealRuntime));
  const force = async (variable, value) => (await api(`${base}/api/v1/runtimes/Seal/force`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ variable, value }) })).ok;
  const sealLive = () => evaluate(`(() => {
    const at = (kind, operand) => window.__ld.element(kind, operand)?.getAttribute('data-state');
    return { live: [...document.querySelectorAll('[data-testid="ld-live"]')].map((e) => e.getAttribute('data-live')).join(), motor: at('coil', 'motor'), lamp: at('coil', 'lamp') }; })()`);
  await sleep(1000);
  const idle = await sealLive();
  check('drawn live, the motor coil is off before start is pressed', idle.live === 'live' && idle.motor === 'off' && idle.lamp === 'off', JSON.stringify(idle));
  check('start is pressed', await force('start', true)); await sleep(1500);
  const pressed = await sealLive();
  check('the motor coil goes on', pressed.motor === 'on', JSON.stringify(pressed));
  check('start is let go', await force('start', false)); await sleep(1500);
  const sealed = await sealLive();
  check('the motor coil stays on through its own contact', sealed.motor === 'on', JSON.stringify(sealed));
  await sleep(1000);
  const timed = await sealLive();
  check('and the lamp comes on two seconds after the motor', timed.motor === 'on' && timed.lamp === 'on', JSON.stringify(timed));
  check('stop is pressed', await force('stop', true)); await sleep(1500);
  const stopped = await sealLive();
  check('the motor coil goes off, and the lamp with it', stopped.motor === 'off' && stopped.lamp === 'off', JSON.stringify(stopped));
  check('stop is let go', await force('stop', false)); await sleep(1500);
  const after = await sealLive();
  check('the motor coil stays off', after.motor === 'off', JSON.stringify(after));
  await shot('e2e_6g_ladder_editor_live');
  await api(`${base}/api/v1/runtimes/Seal/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  await evaluate(`__t.clickTestId('runtime-stop')`); await sleep(2500);
  await evaluate(`__t.clickTestId('runtime-unload')`); await sleep(2500);
  check('Unload takes the edited program out of the controller’s runtimes', !(await (await api(base + '/api/v1/runtimes')).json()).runtimes.some((r) => r.id === 'Seal'));
  await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400);
  }

  // 8f. A Function Block Diagram (ADR-013 L3c-1): added from the tree as FBD, its networks saved
  // over the API as an agent saves them, checked with a mistake drawn at its element, bound to
  // the device's counter, loaded, and drawn live: a BOOL line on or off, a number written at its
  // output, a line through a connector, all following the counter. Since L3c-2 an engineer sees
  // it in the FBD editor, which draws each network with the view and its live values.
  {
  await treeView('pous');
  await newProgram('Blender', 'fbd'); await sleep(1500);
  check('an FBD program added from the tree opens in the Function Block Diagram editor, with no network, no text area and no LD editor',
    (await evaluate(`__t.has('[data-testid="fbd-editor"]') && __t.has('[data-testid="fbd-no-networks"]') && !__t.has('[data-testid="ld-editor"]')`))
      && !(await evaluate(`__t.has('[aria-label="Structured Text source"]')`)),
    await evaluate(`__t.text('[data-testid="fbd-panel"]').join(' ')`));
  const fbdLanguage = await evaluate(`[...document.querySelectorAll('[data-testid="tree-program"]')].filter((n) => n.querySelector('.tree__label').textContent === 'Blender').map((n) => n.querySelector('[data-testid="tree-program-language"]').textContent)`);
  check('the tree says it is FBD', JSON.stringify(fbdLanguage) === '["FBD"]', JSON.stringify(fbdLanguage));
  const at = (id, x, y, body) => body.replace('@', `localId="${id}"><position x="${x}" y="${y}"/>`);
  const line = (from) => `<connectionPointIn><connection refLocalId="${from}"/></connectionPointIn>`;
  const pin = (formal, inner) => `<variable formalParameter="${formal}">${inner}</variable>`;
  const box = (id, x, y, type, inputs) => at(id, x, y, `<block typeName="${type}" @<inputVariables>${inputs}</inputVariables><inOutVariables/><outputVariables><variable formalParameter="OUT"><connectionPointOut/></variable></outputVariables></block>`);
  const literal = (text) => `<connectionPointIn><expression>${text}</expression></connectionPointIn>`;
  const diagram = (secondsVariable) => `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201">
  <types><dataTypes/><pous>
    <pou name="Blender" pouType="program">
      <interface>
        <inputVars><variable name="seconds"><type><INT/></type></variable></inputVars>
        <localVars>
          <variable name="odd"><type><BOOL/></type></variable>
          <variable name="even"><type><BOOL/></type></variable>
          <variable name="tenfold"><type><INT/></type></variable>
        </localVars>
      </interface>
      <body><FBD>
        ${at(10, 0, 20, `<inVariable @<connectionPointOut/><expression>${secondsVariable}</expression></inVariable>`)}
        ${box(11, 120, 20, 'MOD', pin('IN1', line(10)) + pin('IN2', literal('2')))}
        ${box(12, 240, 20, 'EQ', pin('IN1', line(11)) + pin('IN2', literal('1')))}
        ${at(13, 360, 20, `<outVariable @${line(12)}<expression>odd</expression></outVariable>`)}
        ${at(20, 0, 120, '<inVariable @<connectionPointOut/><expression>seconds</expression></inVariable>')}
        ${box(21, 120, 120, 'MUL', pin('IN1', line(20)) + pin('IN2', literal('10')))}
        ${at(22, 240, 120, `<connector name="TEN" @${line(21)}</connector>`)}
        ${at(23, 0, 180, '<continuation name="TEN" @<connectionPointOut/></continuation>')}
        ${at(24, 120, 180, `<outVariable @${line(23)}<expression>tenfold</expression></outVariable>`)}
        ${at(30, 0, 260, '<inVariable @<connectionPointOut/><expression>odd</expression></inVariable>')}
        ${box(31, 120, 260, 'NOT', pin('IN', line(30)))}
        ${at(32, 240, 260, `<outVariable @${line(31)}<expression>even</expression></outVariable>`)}
      </FBD></body>
    </pou>
  </pous></types>
  <instances><configurations/></instances>
</project>
`;
  const saveDiagram = async (secondsVariable) => (await api(`${base}/api/v1/projects/plant_a/logic/programs/Blender/source`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: diagram(secondsVariable) }) })).ok;
  check('an agent saves networks into it over the API', await saveDiagram('second'));
  await sleep(1500);
  check('the open diagram follows what was saved elsewhere',
    (await evaluate(`document.querySelectorAll('[data-testid="fbd-element"][data-kind="block"]').length`)) === 4,
    await evaluate(`[...document.querySelectorAll('[data-testid="fbd-element"]')].map((e) => e.getAttribute('data-kind')).join()`));
  await evaluate(`__t.click('Check')`); await sleep(1200);
  const fbdDiagnostics = await evaluate(`__t.text('[data-testid="diagnostic"]')`);
  check('a mistake in a network is told at its element', JSON.stringify(fbdDiagnostics) === '["Blender element 10second is not declared"]', JSON.stringify(fbdDiagnostics));
  check('and drawn around it in the diagram', (await evaluate(`[...document.querySelectorAll('[data-testid="fbd-diagnostic"]')].map((d) => d.getAttribute('data-local-id')).join()`)) === '10');
  check('the corrected networks are saved', await saveDiagram('seconds'));
  await sleep(1500);
  await evaluate(`__t.click('Check')`); await sleep(1200);
  check('and compile', (await evaluate(`__t.text('[data-testid="check-ok"]')[0]`)) === 'COMPILES');
  const fbdRows = await evaluate(`__t.text('[data-testid="variable-row"] td:first-child')`);
  check('its variables are listed, and none the front-end made for itself', JSON.stringify(fbdRows) === '["seconds","odd","even","tenfold"]', JSON.stringify(fbdRows));
  const fbdNetworks = await evaluate(`[...document.querySelectorAll('[data-testid="fbd-network-edit"]')].map((n) => n.getAttribute('data-network') + ':' + n.querySelector('[data-testid="fbd-network"]')?.getAttribute('data-ids'))`);
  check('its networks are numbered in the order they run, the connector joining its line', JSON.stringify(fbdNetworks) === '["1:10,11,12,13","2:20,21,24","3:30,31,32"]', JSON.stringify(fbdNetworks));
  check('the network with the connector is kept as the agent wrote it, and says why',
    JSON.stringify(await evaluate(`[...document.querySelectorAll('[data-testid="fbd-network-edit"]')].map((n) => n.getAttribute('data-kept') ?? '')`)) === '["","true",""]'
      && (await evaluate(`__t.text('[data-testid="fbd-network-kept"]')[0]`)).includes('connector TEN'));
  await evaluate(`__t.type('Bind seconds', 'input'); true`); await sleep(200);
  await evaluate(`__t.type('Reads tag for seconds', 'BoilerHouse.Unit1.runtime_s'); true`);
  // The program's properties are in the inspector; a Check may have brought Diagnostics forward.
  await evaluate(`__t.click('Properties')`); await sleep(200);
  await evaluate(`__t.type('Interval in milliseconds', '50'); true`);
  await evaluate(`[...document.querySelectorAll('.settings__check')].find((l) => l.textContent.includes('Run when loaded')).querySelector('input').click(); true`);
  await evaluate(`__t.clickTestId('program-load')`); await sleep(3000);
  const fbdBuilt = await evaluate(`__t.text('[data-testid="program-built"]')[0]`);
  check('Load builds the Function Block Diagram and loads it into a runtime', /^Version [0-9a-f]{12} was built and loaded\./.test(fbdBuilt ?? ''), fbdBuilt);
  const fbdRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'Blender');
  check('the controller runs it in the VM runtime module', fbdRuntime?.mode === 'run' && fbdRuntime.scans > 0, JSON.stringify(fbdRuntime));
  await sleep(1000);
  const fbdLive = () => evaluate(`(() => {
    const value = (from, output) => document.querySelector('[data-testid="fbd-value"][data-from="' + from + '"][data-output="' + output + '"]');
    const lineState = (from, to) => document.querySelector('[data-testid="fbd-line"][data-from="' + from + '"][data-to="' + to + '"]')?.getAttribute('data-state');
    return { live: document.querySelector('[data-testid="fbd-live"]')?.getAttribute('data-live'),
      seconds: value(20, '')?.textContent, tenfold: value(21, 'OUT')?.textContent, tenfoldState: value(21, 'OUT')?.getAttribute('data-state'),
      continued: value(23, '')?.textContent, mod: value(11, 'OUT')?.textContent,
      odd: lineState(12, 13), even: lineState(31, 32), through: lineState(23, 24) }; })()`);
  const fbdSeen = [];
  for (let i = 0; i < 6; i++) { fbdSeen.push(await fbdLive()); await sleep(450); }
  check('the diagram is drawn live while its version runs', fbdSeen.every((s) => s.live === 'live'), JSON.stringify(fbdSeen));
  check('a number is written at its output: MUL gives ten times what its line carries, and the continuation the same',
    fbdSeen.every((s) => s.tenfoldState === 'value' && Number(s.tenfold) === 10 * Number(s.seconds) && s.continued === s.tenfold && s.through === 'value'),
    JSON.stringify(fbdSeen));
  check('a BOOL line is drawn on or off: odd and its negation opposite, as MOD says',
    fbdSeen.every((s) => (s.odd === 'on' || s.odd === 'off') && s.even === (s.odd === 'on' ? 'off' : 'on') && s.mod === (s.odd === 'on' ? '1' : '0')),
    JSON.stringify(fbdSeen));
  check('and they change with the device’s counter', new Set(fbdSeen.map((s) => s.odd)).size === 2 && new Set(fbdSeen.map((s) => s.tenfold)).size > 1,
    JSON.stringify(fbdSeen.map((s) => `${s.odd}/${s.tenfold}`)));
  await shot('e2e_6h_fbd');
  await evaluate(`__t.clickTestId('runtime-stop')`); await sleep(2500);
  const fbdStopped = await fbdLive();
  check('a stopped Function Block Diagram is drawn with no values', fbdStopped.live === 'none' && fbdStopped.tenfold === undefined, JSON.stringify(fbdStopped));
  await evaluate(`__t.clickTestId('runtime-unload')`); await sleep(2500);
  check('Unload takes it out of the controller’s runtimes', !(await (await api(base + '/api/v1/runtimes')).json()).runtimes.some((r) => r.id === 'Blender'));
  await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400);
  }

  // 8g. Editing a Function Block Diagram (ADR-013 L3c-2): an engineer builds a seal-in from the
  // keyboard (an AND of start and a negated stop, assigned to motor; an OR joined into its first
  // input for the motor's own seal) and a timer network from the Instructions task card, checks,
  // saves, loads and runs it, and watches the motor's assignment follow a start and a stop forced
  // as a pushbutton would set them.
  {
  await treeView('pous');
  await newProgram('Mix', 'fbd'); await sleep(1500);
  const mixUrl = `${base}/api/v1/projects/plant_a/logic/programs/Mix`;
  const mixCreated = (await (await api(mixUrl)).json()).source;
  check('an engineer gets the FBD editor, with no network yet', await evaluate(`__t.has('[data-testid="fbd-editor"]') && __t.has('[data-testid="fbd-no-networks"]')`));
  const onScreen = (sel) => evaluate(`(() => { const r = __t.rect(${JSON.stringify(sel)});
    return { ...r, inside: r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0 && r.x + r.width <= innerWidth + 1 && r.y < innerHeight }; })()`);
  const fbdPalette = await onScreen('[data-testid="fbd-palette"]');
  const fbdNetworkList = await onScreen('[data-testid="fbd-networks"]');
  const fbdFavourites = await onScreen('[data-testid="fbd-favourites"]');
  check('the FBD instructions, its favourites and its network list are on screen, the instructions beside the networks',
    fbdPalette.inside && fbdNetworkList.inside && fbdFavourites.inside && fbdPalette.width >= 180 && fbdNetworkList.width >= 300 && fbdPalette.x >= fbdNetworkList.x + fbdNetworkList.width - 1,
    JSON.stringify({ fbdPalette, fbdNetworkList, fbdFavourites }));
  await evaluate(`(() => {
    const keyAt = (key, m = {}) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey: !!m.shift, ctrlKey: !!m.ctrl, altKey: !!m.alt, bubbles: true, cancelable: true }));
    window.__fbd = {
      focus() { document.querySelector('[data-testid="fbd-editor"]').focus(); },
      key: keyAt,
      operand(text, declare) {
        const el = document.activeElement;
        if (!el || el.getAttribute('role') !== 'combobox') throw new Error('no operand field has the focus: ' + (el ? el.outerHTML.slice(0, 80) : 'nothing'));
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        keyAt('Enter', { ctrl: declare });
      },
      pin(network, formal) {
        const t = document.querySelectorAll('[data-testid="fbd-network-edit"]')[network - 1].querySelector('[data-testid="fbd-pin-target"][data-formal="' + formal + '"]');
        if (!t) throw new Error('no input ' + formal + ' in network ' + network);
        t.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      },
      element(kind, operand) {
        return [...document.querySelectorAll('[data-testid="fbd-element"][data-kind="' + kind + '"]')].find((e) => (e.querySelector('title')?.textContent ?? '').endsWith(': ' + operand));
      },
      palette(id) { document.querySelector('[data-testid="fbd-palette-item"][data-item="' + id + '"]').click(); },
    }; return true; })()`);
  // Ctrl+R a network; Shift+F2 an AND, its IN1 field taking the focus: start, declared with
  // Ctrl+Enter as proposed (a BOOL input).
  await evaluate(`__fbd.focus(); __fbd.key('r', { ctrl: true }); true`); await sleep(300);
  await evaluate(`__fbd.key('F2', { shift: true }); true`); await sleep(300);
  const fbdOperand = await onScreen('[data-testid="fbd-pin-operand"]');
  check('a new AND’s first input takes the focus, on screen',
    (await evaluate(`document.activeElement?.getAttribute('data-testid')`)) === 'fbd-pin-operand' && fbdOperand.inside, JSON.stringify(fbdOperand));
  await evaluate(`__fbd.operand('start', true); true`); await sleep(300);
  // A wire is separate from both the operand and the input pin. Move it with
  // a real mouse, undo, then repeat on a small touch screen.
  {
    const line = '[data-testid="fbd-line"]';
    const pinOfLine = () => evaluate(`(() => {
      const path = document.querySelector('${line}');
      const y = path.getPointAtLength(path.getTotalLength()).y;
      const pin = [...document.querySelectorAll('[data-testid="fbd-pin-target"]')].find(p => Number(p.getAttribute('y')) + 4 === y);
      return pin?.dataset.formal;
    })()`);
    const testMove = async (touch) => {
      const mode = touch ? 'touch' : 'mouse';
      if (touch) {
        await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
        await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
        await until('innerWidth === 390', 2000);
      }
      await evaluate(`document.querySelector('${line}').scrollIntoView({block:'center',inline:'center'}); true`);
      await sleep(200);
      // Once a wire is cut the insertion targets disappear. Compare the
      // retained SVG path with the one that ended on IN1 before the cut.
      const original = await evaluate(`document.querySelector('${line}').getAttribute('d')`);
      const originalPin = await pinOfLine();
      if (touch) await tapVisible(line);
      else {
        const position = await center(`document.querySelector('${line}')`);
        await drag(position, position);
      }
      if (touch) await tapVisible('.wire-tools button');
      else await evaluate(`__fbd.key('Delete'); true`);
      await sleep(250);
      const cutting = await evaluate(`__t.has('[data-testid="wire-target"]') && __t.has('path.is-disconnected') &&
        document.querySelector('.editor__tools .btn--primary')?.disabled`);
      check(`FBD ${mode}: disconnect keeps the operand and locks Save`, cutting);
      if (cutting) {
        if (!touch) {
          await evaluate(`(() => {
            const picker = document.querySelector('.wire-choose');
            picker.selectedIndex = 1;
            picker.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await sleep(150);
          check('FBD previews the selected input without applying it', originalPin === 'IN1' && await evaluate(`
            document.querySelector('${line}').getAttribute('d') === ${JSON.stringify(original)} &&
            __t.has('[data-testid="wire-preview"]') && document.querySelector('.loose-wire .is-target title')?.textContent.includes('IN2')`));
        }
        await shot(`logic-fbd-wire-${mode}`);
        if (touch) await tapVisible('[data-testid="wire-target"]');
        else await drag(await center(`document.querySelector('[data-testid="wire-port"]')`),
          await center(`document.querySelector('[data-testid="wire-target"]')`), async () => {
            // Refresh the list while holding the wire. The drag target must
            // survive the render independently of the keyboard selection.
            await evaluate(`(() => {
              const picker = document.querySelector('.wire-choose');
              picker.selectedIndex = 0;
              picker.dispatchEvent(new Event('change', { bubbles: true }));
            })()`);
            await sleep(100);
            check('the FBD loose end moves to the new input and leaves an empty socket', await evaluate(`
              !!document.querySelector('.loose-wire .branch-port.is-target') &&
              document.querySelectorAll('.loose-wire .socket .is-armed').length === 1 &&
              document.querySelectorAll('.loose-wire .socket .branch-dot[r="4"]').length === 1`));
          });
        const moved = await pinOfLine() === 'IN2' && await evaluate(`!!__fbd.element('inVariable','start') && !__t.has('[data-testid="wire-tools"]')`);
        check(`FBD ${mode}: the same operand moves to IN2`, moved);
        if (moved) await evaluate(`__t.clickTestId('fbd-undo'); true`);
      }
      await evaluate(`__fbd.focus(); __fbd.key('Escape'); true`);
      await sleep(200);
      check(`FBD ${mode}: one Undo restores IN1`, await pinOfLine() === 'IN1');
    };
    await testMove(false);
    await testMove(true);
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 });
    await sleep(300);
  }
  // IN2: its point clicked, Enter to its field, stop; negated.
  await evaluate(`__fbd.pin(1, 'IN2'); true`); await sleep(300);
  await evaluate(`__fbd.focus(); __fbd.key('Enter'); true`); await sleep(300);
  await evaluate(`__fbd.operand('stop', true); true`); await sleep(300);
  await evaluate(`document.querySelector('[data-testid="fbd-pin"][data-formal="IN2"] [data-testid="fbd-pin-negated"]').click(); true`); await sleep(300);
  // Shift+F7: the assignment of the AND's output, motor, declared a BOOL output.
  await evaluate(`__fbd.focus(); __fbd.key('F7', { shift: true }); true`); await sleep(300);
  await evaluate(`__fbd.operand('motor', true); true`); await sleep(300);
  // The seal: IN1 selected, Shift+F3 puts an OR there, start into its IN1; motor into its IN2.
  await evaluate(`__fbd.pin(1, 'IN1'); true`); await sleep(300);
  await evaluate(`__fbd.focus(); __fbd.key('F3', { shift: true }); true`); await sleep(300);
  await evaluate(`__fbd.operand('motor', false); true`); await sleep(300);
  await evaluate(`document.querySelector('[aria-label="Title of network 1"]').focus(); __t.type('Title of network 1', 'Motor seal-in'); true`); await sleep(300);
  await evaluate(`__fbd.focus(); true`); await sleep(300);
  // The timer from the Instructions task card: its instance proposed and declared with Enter,
  // IN motor, PT 2 s, Q assigned to lamp.
  await evaluate(`__t.clickTestId('fbd-add-network'); true`); await sleep(300);
  await evaluate(`__fbd.palette('box:TON'); true`); await sleep(300);
  const fbdInstance = await evaluate(`[document.activeElement?.getAttribute('data-testid'), document.activeElement?.value]`);
  check('a TON from the card asks for its instance with a name proposed', JSON.stringify(fbdInstance) === '["fbd-box-instance","ton1"]', JSON.stringify(fbdInstance));
  await evaluate(`__fbd.key('Enter'); true`); await sleep(300);
  for (const [formal, text] of [['IN', 'motor'], ['PT', 'T#2s']]) {
    await evaluate(`(() => { const f = document.querySelector('[data-testid="fbd-pin"][data-formal="${formal}"] input[role="combobox"]'); f.focus(); __fbd.operand(${JSON.stringify(text)}, false); return true; })()`); await sleep(300);
  }
  await evaluate(`__fbd.focus(); __fbd.key('F7', { shift: true }); true`); await sleep(300);
  await evaluate(`__fbd.operand('lamp', true); true`); await sleep(300);
  const fbdDrawn = await evaluate(`[...document.querySelectorAll('[data-testid="fbd-network-edit"]')].map((n) =>
    [...n.querySelectorAll('[data-testid="fbd-element"]')].map((e) => e.getAttribute('data-kind') === 'block' ? e.querySelector('text').textContent : e.querySelector('title').textContent.replace(/ [0-9]+/, '')).sort().join(', '))`);
  check('the two networks are drawn as built', JSON.stringify(fbdDrawn) === JSON.stringify([
    'AND, OR, inVariable: motor, inVariable: start, inVariable: stop, outVariable: motor', 'TON, inVariable: T#2s, inVariable: motor, outVariable: lamp']), JSON.stringify(fbdDrawn));
  check('the program is unsaved until it is saved', await evaluate(`__t.has('[data-testid="program-unsaved"]')`));
  await shot('e2e_6i_fbd_editor');
  await evaluate(`__t.click('Check')`); await sleep(1500);
  check('what the FBD editor built compiles', (await evaluate(`__t.text('[data-testid="check-ok"]')[0]`)) === 'COMPILES',
    JSON.stringify(await evaluate(`__t.text('[data-testid="diagnostic"]')`)));
  const mixRows = await evaluate(`__t.text('[data-testid="variable-row"] td:first-child')`);
  check('its variables are the ones declared where they were typed', ['start', 'stop', 'motor', 'lamp', 'ton1.Q'].every((v) => mixRows.includes(v)), JSON.stringify(mixRows));
  await evaluate(`__t.click('Save')`); await sleep(1500);
  const savedMix = (await (await api(mixUrl)).json()).source;
  const mixHeader = (text) => text.slice(0, text.indexOf('<types>')) + text.slice(text.indexOf('</types>'));
  check('Save writes the TC6 document through the source route, its header as the module made it',
    !(await evaluate(`__t.has('[data-testid="program-unsaved"]')`)) && mixHeader(savedMix) === mixHeader(mixCreated) && savedMix.includes('title="Motor seal-in"'),
    savedMix.slice(0, 200));
  await evaluate(`__t.click('Properties')`); await sleep(200);
  await evaluate(`__t.type('Interval in milliseconds', '50'); true`);
  await evaluate(`[...document.querySelectorAll('.settings__check')].find((l) => l.textContent.includes('Run when loaded')).querySelector('input').click(); true`);
  await evaluate(`__t.clickTestId('program-load')`); await sleep(3000);
  const mixBuilt = await evaluate(`__t.text('[data-testid="program-built"]')[0]`);
  check('Load builds the edited diagram and loads it', /^Version [0-9a-f]{12} was built and loaded\./.test(mixBuilt ?? ''), mixBuilt);
  const mixForce = async (variable, value) => (await api(`${base}/api/v1/runtimes/Mix/force`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ variable, value }) })).ok;
  const mixLive = () => evaluate(`(() => {
    const into = (operand) => { const e = window.__fbd.element('outVariable', operand); const id = e?.getAttribute('data-local-id');
      return document.querySelector('[data-testid="fbd-line"][data-to="' + id + '"]')?.getAttribute('data-state'); };
    return { live: document.querySelector('[data-testid="fbd-live"]')?.getAttribute('data-live'), motor: into('motor'), lamp: into('lamp') }; })()`);
  await sleep(1000);
  const mixIdle = await mixLive();
  check('drawn live, the line into motor is off before start is pressed', mixIdle.live === 'live' && mixIdle.motor === 'off' && mixIdle.lamp === 'off', JSON.stringify(mixIdle));
  check('start is pressed', await mixForce('start', true)); await sleep(1500);
  check('the line into motor goes on', (await mixLive()).motor === 'on', JSON.stringify(await mixLive()));
  check('start is let go', await mixForce('start', false)); await sleep(1500);
  check('motor stays on through its own seal', (await mixLive()).motor === 'on', JSON.stringify(await mixLive()));
  await sleep(1000);
  const mixTimed = await mixLive();
  check('and the lamp comes on two seconds after the motor', mixTimed.motor === 'on' && mixTimed.lamp === 'on', JSON.stringify(mixTimed));
  await shot('e2e_6j_fbd_editor_live');
  check('stop is pressed', await mixForce('stop', true)); await sleep(1500);
  const mixStopped = await mixLive();
  check('motor goes off, and the lamp with it', mixStopped.motor === 'off' && mixStopped.lamp === 'off', JSON.stringify(mixStopped));
  await api(`${base}/api/v1/runtimes/Mix/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  await evaluate(`__t.clickTestId('runtime-stop')`); await sleep(2500);
  await evaluate(`__t.clickTestId('runtime-unload')`); await sleep(2500);
  check('Unload takes the edited FBD program out of the controller’s runtimes', !(await (await api(base + '/api/v1/runtimes')).json()).runtimes.some((r) => r.id === 'Mix'));
  await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400);
  }

  // 8h. A Sequential Function Chart (ADR-013 L3d-2): added from the tree as SFC, it opens on its
  // chart, the module's template (one initial step) drawn, in the chart editor for an engineer
  // (L3d-3; 8i edits one). A chart written over the API as an agent writes it (its conditions in CDATA, as a
  // browser reads them) is checked with a mistake drawn at its transition, corrected, loaded and
  // run: a step becomes active and its time grows; the condition after the active step is
  // evaluated FALSE until it holds, the one after the step that is not active is not evaluated;
  // the next step takes over and its action is on. Stopped, nothing is drawn live.
  {
  await treeView('pous');
  await newProgram('Sequence', 'sfc'); await sleep(1500);
  check('an SFC program added from the tree opens on its chart: the template’s one initial step drawn, in the chart editor, no other editor',
    (await evaluate(`__t.has('[data-testid="sfc-editor"]') && __t.has('[data-testid="sfc-element"][data-kind="step"][data-initial="true"][data-name="Start"]')
      && !__t.has('[data-testid="sfc-read-only"]') && !__t.has('[data-testid="ld-editor"]') && !__t.has('[data-testid="fbd-editor"]')`)),
    await evaluate(`__t.text('[data-testid="sfc-panel"]').join(' ')`));
  const sfcLanguage = await evaluate(`[...document.querySelectorAll('[data-testid="tree-program"]')].filter((n) => n.querySelector('.tree__label').textContent === 'Sequence').map((n) => n.querySelector('[data-testid="tree-program-language"]').textContent)`);
  check('the tree says it is SFC', JSON.stringify(sfcLanguage) === '["SFC"]', JSON.stringify(sfcLanguage));
  const st = (text) => `<inline name=""><ST><xhtml:p><![CDATA[${text}]]></xhtml:p></ST></inline>`;
  const from = (id) => `<connectionPointIn><connection refLocalId="${id}"/></connectionPointIn>`;
  const sequence = (waitName) => `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <types><dataTypes/><pous>
    <pou name="Sequence" pouType="program">
      <interface><localVars><variable name="busy"><type><BOOL/></type></variable></localVars></interface>
      <body><SFC>
        <step localId="1" name="Wait" initialStep="true"><position x="100" y="0"/><connectionPointOut formalParameter=""/></step>
        <transition localId="2"><position x="100" y="40"/>${from(1)}<connectionPointOut/><condition>${st(`${waitName}.T >= T#2s`)}</condition></transition>
        <step localId="3" name="Work"><position x="100" y="80"/>${from(2)}<connectionPointOut formalParameter=""/><connectionPointOutAction formalParameter=""/></step>
        <actionBlock localId="4"><position x="200" y="80"/>${from(3)}<action localId="5" qualifier="N"><relPosition x="0" y="0"/><reference name="busy"/></action></actionBlock>
        <transition localId="6"><position x="100" y="120"/>${from(3)}<connectionPointOut/><condition>${st('Work.T >= T#2s')}</condition></transition>
        <jumpStep localId="7" targetName="Wait"><position x="100" y="160"/>${from(6)}</jumpStep>
      </SFC></body>
    </pou>
  </pous></types>
  <instances><configurations/></instances>
</project>
`;
  const saveSequence = async (waitName) => (await api(`${base}/api/v1/projects/plant_a/logic/programs/Sequence/source`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: sequence(waitName) }) })).ok;
  check('an agent saves a chart into it over the API', await saveSequence('Wiat'));
  await sleep(1500);
  const sfcKinds = await evaluate(`[...document.querySelectorAll('[data-testid="sfc-element"]')].map((e) => e.getAttribute('data-kind') + ':' + e.getAttribute('data-local-id')).join()`);
  check('the open chart follows what was saved elsewhere: its steps, transitions with their conditions, action block and jump',
    sfcKinds === 'step:1,transition:2,step:3,actionBlock:4,transition:6,jumpStep:7'
      && (await evaluate(`__t.text('[data-testid="sfc-element"][data-local-id="6"] [data-testid="sfc-condition"]')[0]`)) === 'Work.T >= T#2s',
    sfcKinds);
  // Nobody presses Check: a text followed from elsewhere is checked by itself (quietly), so the
  // chart and the toolbar say what the compiler says of the text on screen.
  await sleep(1500);
  const sfcSummary = () => evaluate(`(() => { const b = document.querySelector('[data-testid="check-summary"]'); return b ? b.getAttribute('data-state') + ':' + b.textContent.trim() : null; })()`);
  check('the followed chart is checked by itself: the toolbar says it does not compile', (await sfcSummary()) === 'bad:1 ERROR', await sfcSummary());
  check('the mistake is drawn around its transition in the chart', (await evaluate(`[...document.querySelectorAll('[data-testid="sfc-diagnostic"]')].map((d) => d.getAttribute('data-local-id')).join()`)) === '2');
  check('and the view says why nothing is live: the text does not compile',
    (await evaluate(`__t.text('[data-testid="sfc-live"]')[0]`)).includes('this text does not compile'), await evaluate(`__t.text('[data-testid="sfc-live"]')[0]`));
  await evaluate(`__t.clickTestId('check-summary')`); await sleep(400);
  const sfcDiagnostics = await evaluate(`__t.text('[data-testid="diagnostic"]')`);
  check('a mistake in a condition is told at its transition', sfcDiagnostics.length === 1 && sfcDiagnostics[0].startsWith('Sequence element 2') && sfcDiagnostics[0].includes('Wiat'), JSON.stringify(sfcDiagnostics));
  check('the corrected chart is saved', await saveSequence('Wait'));
  await sleep(2500);
  check('and, followed and checked by itself, compiles', (await sfcSummary()) === 'good:COMPILES', await sfcSummary());
  await evaluate(`__t.click('Properties')`); await sleep(200);
  await evaluate(`__t.type('Interval in milliseconds', '50'); true`);
  await evaluate(`[...document.querySelectorAll('.settings__check')].find((l) => l.textContent.includes('Run when loaded')).querySelector('input').click(); true`);
  await evaluate(`__t.clickTestId('program-load')`); await sleep(3000);
  const sfcBuilt = await evaluate(`__t.text('[data-testid="program-built"]')[0]`);
  check('Load builds the chart and loads it into a runtime', /^Version [0-9a-f]{12} was built and loaded\./.test(sfcBuilt ?? ''), sfcBuilt);
  const sfcRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'Sequence');
  check('the controller runs it in the VM runtime module', sfcRuntime?.mode === 'run' && sfcRuntime.scans > 0, JSON.stringify(sfcRuntime));
  const sfcLive = () => evaluate(`(() => {
    const e = (id) => document.querySelector('[data-testid="sfc-element"][data-local-id="' + id + '"]');
    const ms = (id) => { const t = e(id)?.querySelector('[data-testid="sfc-step-time"]')?.textContent; const m = /^T (\\d+(\\.\\d+)?) ms$/.exec(t ?? ''); return m ? Number(m[1]) : (t ?? null); };
    return { live: document.querySelector('[data-testid="sfc-live"]')?.getAttribute('data-live'),
      wait: e(1)?.getAttribute('data-state'), waitT: ms(1), work: e(3)?.getAttribute('data-state'), workT: ms(3),
      t2: e(2)?.getAttribute('data-state'), t6: e(6)?.getAttribute('data-state'),
      busy: document.querySelector('[data-testid="sfc-action"][data-local-id="5"] [data-testid="sfc-action-value"]')?.textContent ?? null }; })()`);
  await sleep(1000);
  const sfcSeen = [];
  // Longer apart than the editor reads the values (every 500 ms), over two turns of the chart.
  for (let i = 0; i < 14; i++) { sfcSeen.push(await sfcLive()); await sleep(600); }
  check('the chart is drawn live while its version runs', sfcSeen.every((s) => s.live === 'live'), JSON.stringify(sfcSeen));
  check('one step is active at a time, the other drawn not active, and the active one with its time',
    sfcSeen.every((s) => (s.wait === 'active') !== (s.work === 'active') && [s.wait, s.work].includes('inactive')
      && typeof (s.wait === 'active' ? s.waitT : s.workT) === 'number' && (s.wait === 'active' ? s.workT : s.waitT) === null),
    JSON.stringify(sfcSeen));
  check('both steps become active in turn', sfcSeen.some((s) => s.wait === 'active') && sfcSeen.some((s) => s.work === 'active'), JSON.stringify(sfcSeen.map((s) => s.wait === 'active' ? 'Wait' : 'Work')));
  // Each run of samples with one step active: its time never goes back, and over three samples
  // (more than two reads of the values) it has grown.
  const activeTime = (s) => (s.wait === 'active' ? s.waitT : s.workT);
  const runs = [];
  for (const s of sfcSeen) { const last = runs.at(-1); if (last && last[0].wait === s.wait) last.push(s); else runs.push([s]); }
  check('a step’s time grows while it stays active',
    runs.some((r) => r.length >= 3)
      && runs.every((r) => r.every((s, i) => i === 0 || activeTime(s) >= activeTime(r[i - 1])) && (r.length < 3 || activeTime(r.at(-1)) > activeTime(r[0]))),
    JSON.stringify(runs.map((r) => `${r[0].wait === 'active' ? 'Wait' : 'Work'} ${r.map(activeTime).join(',')}`)));
  // The condition after the active step was evaluated, FALSE until it held (then the next step is
  // active); the one after the step that is not active was not evaluated. In the one scan that
  // activated a step (its time 0 ms) the transition after it was not tested yet (§2.17).
  const evaluated = (s) => s.wait === 'active'
    ? (s.t2 === 'false' && s.t6 === 'not-evaluated') || (s.waitT === 0 && s.t2 === 'not-evaluated' && s.t6 === 'true')
    : (s.t6 === 'false' && s.t2 === 'not-evaluated') || (s.workT === 0 && s.t6 === 'not-evaluated' && s.t2 === 'true');
  check('a condition is drawn TRUE or FALSE only where it was evaluated in the last scan, not evaluated elsewhere',
    sfcSeen.every(evaluated), JSON.stringify(sfcSeen.map((s) => `${s.wait === 'active' ? 'Wait' : 'Work'} ${s.t2}/${s.t6}`)));
  check('the action of the active step is on, and off while the other step is',
    sfcSeen.filter((s) => s.work === 'active' && s.workT >= 200).every((s) => s.busy === 'TRUE')
      && sfcSeen.filter((s) => s.wait === 'active' && s.waitT >= 200).every((s) => s.busy === 'FALSE')
      && sfcSeen.some((s) => s.busy === 'TRUE') && sfcSeen.some((s) => s.busy === 'FALSE'),
    JSON.stringify(sfcSeen.map((s) => `${s.wait === 'active' ? 'Wait' : 'Work'} ${s.busy}`)));
  await shot('e2e_6k_sfc');
  await evaluate(`__t.clickTestId('runtime-stop')`); await sleep(2500);
  const sfcStopped = await sfcLive();
  check('a stopped chart is drawn with no live state, and says why',
    sfcStopped.live === 'none' && sfcStopped.wait === 'none' && sfcStopped.work === 'none' && sfcStopped.busy === null
      && (await evaluate(`__t.text('[data-testid="sfc-live"]')[0]`)).includes('STOP'),
    JSON.stringify(sfcStopped));
  await evaluate(`__t.clickTestId('runtime-unload')`); await sleep(2500);
  check('Unload takes the chart out of the controller’s runtimes', !(await (await api(base + '/api/v1/runtimes')).json()).runtimes.some((r) => r.id === 'Sequence'));
  await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400);
  }

  // 8i. The Sequential Function Chart editor (ADR-013 L3d-3): a chart built in the editor, as an
  // engineer builds one in S7-GRAPH's sequence editor. From the template (Start): Shift+F2 a
  // transition and a step, named Run; Shift+F7 an N action of Run, busy, declared where it is
  // named (Ctrl+Enter); Start's transition written; Shift+F9 a transition and a jump back to Start
  // after Run; at that transition Shift+F3 an alternative branch, written Run.T >= T#1s, and in it
  // Shift+F2 a step Pause and its transition; the left branch stays FALSE, so the right one is the
  // one taken. Loaded and run: Start, Run and Pause become active in turn (the branch taken), busy
  // on while Run is. Every screenshot measures that no control is past its pane.
  {
  await treeView('pous');
  await newProgram('Steps', 'sfc'); await sleep(1500);
  check('an engineer gets the chart editor on a new SFC program', await evaluate(`__t.has('[data-testid="sfc-editor"]')`));
  await evaluate(`window.__s = {
    ed() { return document.querySelector('[data-testid="sfc-editor"]'); },
    key(key, mods = {}) { const ed = this.ed(); ed.focus(); ed.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey: !!mods.shift, ctrlKey: !!mods.ctrl, bubbles: true, cancelable: true })); return true; },
    pick(sel) { const el = document.querySelector(sel); if (!el) throw new Error('no element: ' + sel); el.dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; },
    step(name) { return this.pick('[data-testid="sfc-element"][data-kind="step"][data-name="' + name + '"]'); },
    fill(value) { const el = document.activeElement; if (!el || !['INPUT', 'TEXTAREA'].includes(el.tagName)) throw new Error('no field has the focus: ' + (el && el.tagName));
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); return el.getAttribute('data-testid'); },
    enter(ctrl = false) { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: ctrl, bubbles: true, cancelable: true })); return true; },
    conditions() { return [...document.querySelectorAll('[data-testid="sfc-element"][data-kind="transition"] [data-testid="sfc-condition"]')].map((e) => e.textContent); },
  }; true`);
  const write = async (value, ctrl = false) => { await sleep(300); const field = await evaluate(`__s.fill(${JSON.stringify(value)})`); await sleep(150); await evaluate(`__s.enter(${ctrl})`); await sleep(300); return field; };
  await evaluate(`__s.step('Start')`); await sleep(200);
  await evaluate(`__s.key('F2', { shift: true })`);
  check('Shift+F2 puts a transition and a step, the step’s name taking the focus', (await write('Run')) === 'sfc-step-name');
  await evaluate(`__s.key('F7', { shift: true })`);
  check('Shift+F7 puts an N action of the step, its name taking the focus', (await write('busy', true)) === 'sfc-action-name');
  await evaluate(`__s.pick('[data-testid="sfc-element"][data-kind="transition"]')`); await sleep(200);
  await evaluate(`__s.key('Enter')`);
  check('Enter at a transition goes to its condition', (await write('Start.T >= T#1s')) === 'sfc-condition');
  await evaluate(`__s.step('Run')`); await sleep(200);
  await evaluate(`__s.key('F9', { shift: true })`); await sleep(400);
  // The jump's transition: the second, FALSE until written; an alternative branch beside it.
  await evaluate(`__s.pick('[data-testid="sfc-element"][data-kind="jumpStep"]')`); await sleep(200);
  await evaluate(`__s.key('ArrowUp')`); await sleep(200);
  await evaluate(`__s.key('F3', { shift: true })`);
  check('Shift+F3 opens an alternative branch, its transition’s condition taking the focus', (await write('Run.T >= T#1s')) === 'sfc-condition');
  await evaluate(`__s.key('F2', { shift: true })`);
  check('Shift+F2 in the branch puts a step and a transition there', (await write('Pause')) === 'sfc-step-name');
  await evaluate(`__s.key('ArrowDown')`); await sleep(200);
  await evaluate(`__s.key('Enter')`);
  await write('Pause.T >= T#1s');
  const built = await evaluate(`({ kinds: [...document.querySelectorAll('[data-testid="sfc-element"]')].map((e) => e.getAttribute('data-kind')).sort().join(), conditions: __s.conditions(),
    steps: [...document.querySelectorAll('[data-testid="sfc-element"][data-kind="step"]')].map((e) => e.getAttribute('data-name') + (e.getAttribute('data-initial') ? '*' : '')).join(),
    problems: document.querySelectorAll('[data-testid="sfc-problem"]').length, unsaved: __t.has('[data-testid="program-unsaved"]') })`);
  check('the chart built: three steps, a selection of two branches meeting before the jump, four conditions as written, nothing marked wrong, unsaved',
    built.steps === 'Start*,Run,Pause' && built.kinds === 'actionBlock,jumpStep,selectionConvergence,selectionDivergence,step,step,step,transition,transition,transition,transition'
      && JSON.stringify([...built.conditions].sort()) === JSON.stringify(['FALSE', 'Pause.T >= T#1s', 'Run.T >= T#1s', 'Start.T >= T#1s']) && built.problems === 0 && built.unsaved,
    JSON.stringify(built));
  await sleep(1500);
  const stepsSummary = () => evaluate(`(() => { const b = document.querySelector('[data-testid="check-summary"]'); return b ? b.getAttribute('data-state') + ':' + b.textContent.trim() : null; })()`);
  check('the editor’s quiet check after the last edit: it compiles', (await stepsSummary()) === 'good:COMPILES', await stepsSummary());
  await evaluate(`__s.step('Run')`); await sleep(300);
  await shot('e2e_6l_sfc_editor');
  await evaluate(`__s.step('Pause')`); await sleep(200);
  await clickDiagramButton('[data-testid="sfc-move-branch"]');
  check('the moving SFC path appears only in the preview', await evaluate(`
    !__t.has('[data-testid="sfc-element"][data-name="Pause"]') && !__s.conditions().includes('Run.T >= T#1s') &&
    [...document.querySelectorAll('.branch-label text')].some(e => e.textContent === 'Pause')`));
  check('SFC shows the full timer condition on an opaque label clear of the draft wire', await evaluate(`(() => {
    const label = document.querySelector('.branch-label text');
    const plate = document.querySelector('.branch-label rect');
    if (!label || !plate || label.textContent !== 'Run.T >= T#1s') return false;
    const a = label.getBoundingClientRect(), b = plate.getBoundingClientRect();
    const c = document.querySelector('.sfc-editor__chart').getBoundingClientRect();
    return a.left >= b.left && a.right <= b.right && b.left >= c.left && getComputedStyle(plate).fill !== 'none';
  })()`));
  await chord('Escape', 'Escape', 27, 0);
  check('Escape works directly after clicking SFC Move branch', await evaluate(`!__t.has('[data-testid="sfc-branch-draft"]')`));
  await evaluate(`__s.step('Pause')`); await sleep(200);
  await clickDiagramButton('[data-testid="sfc-move-branch"]');
  await shot('logic-sfc-move-preview');
  await evaluate(`__s.key('Escape')`); await sleep(200);
  check('Escape restores the SFC step and its transitions', await evaluate(`
    __t.has('[data-testid="sfc-element"][data-name="Pause"]') && __s.conditions().length === 4 &&
    !__t.has('[data-testid="sfc-path-preview"]')`));
  await evaluate(`__s.pick('[data-testid="sfc-link"]')`); await sleep(200);
  await clickDiagramButton('.wire-tools button');
  await chord('Escape', 'Escape', 27, 0);
  check('Escape works directly after clicking SFC Disconnect', await evaluate(`!__t.has('.wire-tools, .is-disconnected')`));
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
  await until('innerWidth === 390', 2000);
  await evaluate(`__s.pick('[data-testid="sfc-link"]')`);
  await sleep(200);
  await evaluate(`__s.key('Delete')`);
  await sleep(200);
  await evaluate(`document.querySelector('[data-testid="wire-port"]')?.scrollIntoView({block:'center'}); true`);
  await sleep(200);
  check('two taps reconnect an SFC wire and leave no selected wire',
    await tapVisible('[data-testid="wire-port"]') && await tapVisible('[data-testid="wire-port"]:last-child') &&
      await evaluate(`!__t.has('[data-testid="wire-tools"]') && __s.conditions().length === 4`));
  await evaluate(`__s.step('Run')`);
  await sleep(300);
  const branchOpened = await tapVisible('.sfc-branch-choice > button');
  check('a tap at a selected step offers both SFC branch types',
    branchOpened && await evaluate(`document.querySelectorAll('.sfc-branch-choice [role=group] button').length === 2`));
  await shot('logic-sfc-branch-mobile');
  if (branchOpened) {
    const open = await tapVisible('.sfc-branch-choice [role=group] button');
    check('on touch the new SFC path stays open without adding a transition to the source',
      open && await evaluate(`__t.has('[data-testid="sfc-path-preview"]') && __s.conditions().length === 4`));
    check('tapping a compatible end previews the join', await tapVisible('[data-testid="branch-port"]') &&
      await evaluate(`document.querySelector('[aria-label="Branch join"]').value !== ''`));
    await tapVisible('.sfc-editor .branch-buttons button:last-child');
    check('cancelling leaves the original SFC intact', await evaluate(`!__t.has('[data-testid="sfc-branch-draft"]') && __s.conditions().length === 4`));
  }
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 });
  await sleep(300);
  await evaluate(`__s.step('Run')`); await sleep(200);
  // Run's row of actions from the keyboard: ↓ from the step selects the row of busy, marked in the
  // drawing with its step; Enter goes to what it runs, and Escape back to the chart with the row
  // kept; Delete takes the action and Ctrl+Z puts it back. The focus entering the row's qualifier,
  // as Tab gives it, selects the row as well.
  const rowNow = () => evaluate(`(() => { const row = document.querySelector('[data-testid="sfc-action-row"].is-selected');
    return { row: row?.querySelector('[data-testid="sfc-action-name"]')?.value ?? null, marked: document.querySelectorAll('[data-testid="sfc-selected"]').length,
      focus: document.activeElement?.getAttribute('data-testid') ?? null, actions: document.querySelectorAll('[data-testid="sfc-action"]').length }; })()`);
  await evaluate(`__s.key('ArrowDown')`); await sleep(200);
  const onRow = await rowNow();
  check('↓ from a step selects the row of its action, marked in the drawing with the step', onRow.row === 'busy' && onRow.marked === 2, JSON.stringify(onRow));
  await evaluate(`__s.key('Enter')`); await sleep(200);
  const inRow = await rowNow();
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); true`); await sleep(200);
  const backFromRow = await rowNow();
  check('Enter at the row goes to what its action runs, and Escape back to the chart with the row still selected',
    inRow.focus === 'sfc-action-name' && backFromRow.focus === 'sfc-editor' && backFromRow.row === 'busy', JSON.stringify({ inRow, backFromRow }));
  await evaluate(`__s.key('Delete')`); await sleep(300);
  const rowGone = await rowNow();
  await evaluate(`__s.key('z', { ctrl: true })`); await sleep(300);
  const rowBack = await rowNow();
  check('Delete at the row takes its action, and Ctrl+Z puts it back', rowGone.actions === 0 && rowGone.marked === 1 && rowBack.actions === 1,
    JSON.stringify({ rowGone, rowBack }));
  await evaluate(`__s.step('Run')`); await sleep(200);
  await evaluate(`document.querySelector('[data-testid="sfc-action-qualifier"]').focus(); true`); await sleep(200);
  const focusedRow = await rowNow();
  check('the focus entering a row of the action table selects the row', focusedRow.row === 'busy' && focusedRow.marked === 2, JSON.stringify(focusedRow));
  await evaluate(`__s.step('Run')`); await sleep(200);
  await evaluate(`__t.click('Properties')`); await sleep(200);
  await evaluate(`__t.type('Interval in milliseconds', '50'); true`);
  await evaluate(`[...document.querySelectorAll('.settings__check')].find((l) => l.textContent.includes('Run when loaded')).querySelector('input').click(); true`);
  await evaluate(`__t.clickTestId('program-load')`); await sleep(3000);
  check('Load saves the chart, builds it and loads it into a runtime',
    /^Version [0-9a-f]{12} was built and loaded\./.test((await evaluate(`__t.text('[data-testid="program-built"]')[0]`)) ?? '') && !(await evaluate(`__t.has('[data-testid="program-unsaved"]')`)),
    await evaluate(`__t.text('[data-testid="program-built"]')[0]`));
  const saved = await (await api(`${base}/api/v1/projects/plant_a/logic/programs/Steps`)).json().catch(() => null);
  check('what was saved is the editor’s TC6 document, read back over the API', typeof saved?.source === 'string' && saved.source.includes('<selectionDivergence') && saved.source.includes('urn:mythos:logic:ld-editor'),
    JSON.stringify(saved).slice(0, 200));
  // One reading of the page: each step's state and drawn time and busy's Q, all drawn from one
  // answer of the runtime, so of one scan.
  const stepsLive = async () => { const s = await evaluate(`(() => { const el = (n) => document.querySelector('[data-testid="sfc-element"][data-kind="step"][data-name="' + n + '"]');
    const st = (n) => el(n)?.getAttribute('data-state'); const t = (n) => el(n)?.querySelector('[data-testid="sfc-step-time"]')?.textContent ?? null;
    const busy = [...document.querySelectorAll('[data-testid="sfc-action"]')].map((r) => r.querySelector('[data-testid="sfc-action-value"]')?.textContent ?? null)[0] ?? null;
    return { live: document.querySelector('[data-testid="sfc-live"]')?.getAttribute('data-live'), start: st('Start'), run: st('Run'), pause: st('Pause'), runT: t('Run'), pauseT: t('Pause'), busy }; })()`);
    return { ...s, runT: stepMs(s.runT), pauseT: stepMs(s.pauseT) }; };
  await sleep(1000);
  const seen = [];
  for (let i = 0; i < 16; i++) { seen.push(await stepsLive()); await sleep(500); }
  const which = (s) => ['start', 'run', 'pause'].filter((k) => s[k] === 'active').join('+');
  check('the chart built in the editor runs live: one step active at a time', seen.every((s) => s.live === 'live' && which(s).split('+').length === 1 && which(s) !== ''), JSON.stringify(seen.map(which)));
  check('Start, Run and Pause each become active: the right branch of the selection is the one taken', ['start', 'run', 'pause'].every((k) => seen.some((s) => s[k] === 'active')), JSON.stringify(seen.map(which)));
  // Judged where the step has been active longer than the scan that activated it (judge.mjs).
  check('busy is on while Run is active, off while Pause is', busyFollowsRun(seen),
    JSON.stringify(seen.map((s) => `${which(s)}${s[which(s) + 'T'] === undefined ? '' : ' ' + s[which(s) + 'T'] + 'ms'} ${s.busy}`)));
  await shot('e2e_6m_sfc_editor_live');
  await evaluate(`__t.clickTestId('runtime-stop')`); await sleep(2500);
  await evaluate(`__t.clickTestId('runtime-unload')`); await sleep(2500);
  check('Unload takes the edited chart out of the controller’s runtimes', !(await (await api(base + '/api/v1/runtimes')).json()).runtimes.some((r) => r.id === 'Steps'));
  await evaluate(`document.querySelector('.workarea__close').click(); true`); await sleep(400);
  }

  // 9. Go offline: values disappear, on the screen as everywhere else.
  await evaluate(`__t.click('Go offline')`); await sleep(500);
  const offline = await evaluate(`__t.text('[data-testid="tag-value"]')`);
  const fieldOffline = await evaluate(`document.querySelector('[data-testid="io-field"]').getAttribute('data-state')`);
  check('going offline removes the value from the screen', offline.length >= 1 && offline.every((v) => v === '—') && fieldOffline === 'offline', `${offline.join(',')} / ${fieldOffline}`);
  await shot('e2e_7_offline');

  // 9b. The Portal's "MythOS on this network" (the discovery module, ADR-012 §2.2): this edge
  // announces itself, listens, and lists no node it has not heard.
  await evaluate(`__t.click('Project')`); await sleep(150);
  await evaluate(`__t.click('Open or create a project')`); await sleep(500);
  await evaluate(`__t.clickTestId('portal-module-network')`); await sleep(2500);
  const network = (await evaluate(`__t.text('[data-testid="network-status"]')`))[0] ?? '';
  check('the Portal lists MythOS on this network, as the discovery module hears it',
    network.includes('This node announces itself.') && network.includes('Listening for others.'), network);
  check('a node heard is offered as a candidate, never as a connection',
    (await evaluate(`__t.text('[data-testid="network-node"] .settings__badge')`)).every((b) => b === 'candidate'));
  await shot('e2e_9b_network');

  // 9c. Another project open while the controller runs a runtime of plant_a (ADR-013 evidence 39,
  // S4 and S5): a program of project plant_b named like it is not offered Run, and the page says
  // whose the runtime is, as the controller lists it; the controller refuses a command naming
  // plant_b in its words. Then plant_a is opened again, as the rest of the run expects.
  {
  const putJson = (path, body, method = 'PUT') => api(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const probe = { id: 'probe', module: 'vm', run: true, program: {
    name: fanProgram.name, version: 'e2e-probe', interval_ms: 50, code: fanProgram.code, symbols: fanProgram.symbols, inputs: [], outputs: [], published: [] } };
  const probeLoad = await putJson('/api/v1/projects/plant_a/runtimes', { instances: [probe] });
  const probeAnswer = await probeLoad.json().catch(() => null);
  const madeB = await putJson('/api/v1/projects', { id: 'plant_b', name: 'Annex', description: 'Another plant', author: 'e2e' }, 'POST');
  const madeProgram = await putJson('/api/v1/projects/plant_b/logic/programs', { name: 'probe' }, 'POST');
  let probeListed = null;
  for (let i = 0; i < 40 && probeListed?.mode !== 'run'; i++) {
    probeListed = (await (await api(base + '/api/v1/runtimes')).json()).runtimes.find((r) => r.id === 'probe') ?? null;
    if (probeListed?.mode !== 'run') await sleep(250);
  }
  check('a runtime probe of plant_a runs, listed as plant_a’s; project plant_b has a program probe',
    probeLoad.ok && probeAnswer?.applied === true && madeB.ok && madeProgram.ok && probeListed?.mode === 'run' && probeListed.project === 'plant_a',
    `${probeLoad.status} ${madeB.status} ${madeProgram.status} ${JSON.stringify(probeListed)}`);
  await evaluate(`__t.click('Open existing project')`);
  const rowB = await until(`(() => { const i = __t.text('[data-testid="project-row"] td.mono, [data-testid="project-row"] td .mono').indexOf('plant_b'); return i >= 0 ? String(i) : null; })()`);
  await evaluate(`__t.dblclick('project-row', ${Number(rowB)}); true`);
  await until(`__t.has('[data-testid="tree-program"]')`);
  await treeView('pous');
  await evaluate(`window.__posted = []; __t.dblclick('tree-program', 0); true`);
  const probeEditor = await until(`(() => { const m = __t.text('[data-testid="runtime-mode"]')[0]; const b = document.querySelector('[data-testid="runtime-run"]');
    return m && b ? { mode: m, disabled: b.disabled, title: b.title, path: __t.text('.workarea__path')[0] } : null; })()`);
  check('with plant_b open, its program probe is not taken for plant_a’s runtime: NOT LOADED, and Run is not offered, saying whose it is',
    probeEditor?.path === 'AnnexProgramsprobe' && probeEditor.mode === 'NOT LOADED' && probeEditor.disabled === true
      && probeEditor.title === "The controller lists runtime probe as project plant_a's, so it is not this project's.",
    JSON.stringify(probeEditor));
  await sleep(1500);
  check('and the page sends the runtime nothing, not even a watch',
    (await evaluate(`window.__posted.filter((s) => s.includes('/api/v1/runtimes/probe'))`)).length === 0,
    JSON.stringify(await evaluate(`window.__posted`)));
  const asB = await api(base + '/api/v1/runtimes/probe/run?project_id=plant_b', { method: 'POST' });
  const asBWords = (await asB.json().catch(() => null))?.error;
  check('a Run of it naming plant_b is refused by the controller in its words',
    asB.status === 409 && asBWords === "runtime 'probe' runs project 'plant_a', not 'plant_b', so it was not asked to run: nothing changed",
    `${asB.status} ${asBWords}`);
  await shot('e2e_9c_another_project');
  const probeGone = await putJson('/api/v1/projects/plant_a/runtimes', { instances: [] });
  let noRuntime = false;
  for (let i = 0; i < 40 && !noRuntime; i++) {
    noRuntime = (await (await api(base + '/api/v1/runtimes')).json()).runtimes.length === 0;
    if (!noRuntime) await sleep(250);
  }
  check('runtime probe is taken out again', probeGone.ok && noRuntime);
  await evaluate(`__t.click('Project')`); await sleep(150);
  await evaluate(`__t.click('Open or create a project')`); await sleep(500);
  await evaluate(`__t.click('Open existing project')`);
  const rowA = await until(`(() => { const i = __t.text('[data-testid="project-row"] td.mono, [data-testid="project-row"] td .mono').indexOf('plant_a'); return i >= 0 ? String(i) : null; })()`);

  // 9d. Keyboard only, from the Portal through the tree and an editor to the inspector (M4's exit
  // gate). From the list of projects until the editor bar, nothing is clicked: each key goes as a
  // keyboard sends it. A key that acts (Space, Enter, Delete) is pressed only where the step
  // before left the focus; where a step fails, the mouse puts the page where the next expects it.
  {
    const KEYS = {
      Tab: [9, 'Tab'], Enter: [13, 'Enter', '\r'], Space: [32, ' ', ' '], Delete: [46, 'Delete'], Home: [36, 'Home'], End: [35, 'End'],
      ArrowLeft: [37, 'ArrowLeft'], ArrowUp: [38, 'ArrowUp'], ArrowRight: [39, 'ArrowRight'], ArrowDown: [40, 'ArrowDown'],
    };
    const SHIFT = 8;
    // A key with text goes as keyDown, which also types it (Enter and Space press a button); the
    // others as rawKeyDown.
    const key = async (name, modifiers = 0) => {
      const [vk, k, text] = KEYS[name];
      const base = { key: k, code: name, windowsVirtualKeyCode: vk, modifiers };
      await send('Input.dispatchKeyEvent', text ? { type: 'keyDown', text, unmodifiedText: text, ...base } : { type: 'rawKeyDown', ...base });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      await sleep(150);
    };
    // Where the focus is: what it is, what it reads, where on the page, and whether its ring shows.
    const at = () => evaluate(`(() => { const el = document.activeElement;
      if (!el || el === document.body) return { role: 'nothing' };
      const style = getComputedStyle(el);
      return {
        role: el.getAttribute('role') || el.tagName.toLowerCase(),
        name: ((el.tagName === 'TR' && el.querySelector('td')?.textContent) || el.querySelector('.tree__label')?.textContent
          || el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60),
        mono: el.tagName === 'TR' ? el.querySelector('.mono')?.textContent.trim() ?? null : null,
        testid: el.getAttribute('data-testid'),
        selected: el.getAttribute('aria-selected'),
        expanded: el.getAttribute('aria-expanded'),
        level: el.getAttribute('aria-level'),
        module: el.closest('.tree__module') !== null,
        region: ['portal__panel', 'tree', 'workarea', 'inspector', 'editorbar'].find((c) => el.closest('.' + c)) ?? null,
        ring: el.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2,
      }; })()`);
    // Whether the focus ring is drawn, not only styled: a pixel of the 2 just inside the focused
    // element's left edge, halfway down, is the theme's focus colour.
    const painted = async () => {
      const box = await evaluate(`(() => { const r = document.activeElement.getBoundingClientRect();
        return { x: Math.floor(r.left), y: Math.floor(r.top + r.height / 2),
          focus: getComputedStyle(document.documentElement).getPropertyValue('--c-focus').trim() }; })()`);
      const strip = await send('Page.captureScreenshot', { format: 'png', clip: { x: box.x, y: box.y, width: 4, height: 1, scale: 1 } });
      const png = pngPixels(Buffer.from(strip.result.data, 'base64'));
      const want = [1, 3, 5].map((i) => parseInt(box.focus.slice(i, i + 2), 16));
      const seen = [0, 1, 2].map((x) => png.pixel(x, 0));
      return { drawn: seen.some((px) => px.every((v, i) => Math.abs(v - want[i]) <= 24)), focus: box.focus, seen };
    };
    // Tab (or Shift+Tab) until `want` holds, at most `most` times: the stop reached, and those passed.
    const tabTo = async (want, most = 60, modifiers = 0) => {
      const passed = [];
      for (let i = 0; i < most; i++) {
        await key('Tab', modifiers);
        const f = await at();
        if (want(f)) return { f, passed };
        passed.push(`${f.role}:${f.name}`);
      }
      return { f: null, passed };
    };
    const path = () => evaluate(`__t.text('.workarea__path')[0] ?? ''`);

    // The Portal: the projects are one stop; the arrows move, Space chooses, Enter opens.
    const list = await tabTo((f) => f.testid === 'project-row');
    check('on the Portal, Tab reaches the list of projects', list.f !== null, JSON.stringify(list.passed));
    let row = list.f;
    for (let i = 0; i < 10 && row && row.mono !== 'plant_a'; i++) { await key('ArrowDown'); row = await at(); }
    if (row?.mono === 'plant_a') await key('Space');
    const offered = await evaluate(`({ selected: document.activeElement.getAttribute('aria-selected'),
      open: [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Open')?.disabled === false })`);
    const rowRing = row?.mono === 'plant_a' ? await painted() : null;
    check('the arrows reach plant_a, and Space chooses it: Open is offered, and the row shows its focus ring',
      row?.mono === 'plant_a' && row.ring && rowRing?.drawn && offered.selected === 'true' && offered.open, JSON.stringify({ row, rowRing, offered }));
    const pastList = row?.mono === 'plant_a' ? await tabTo(() => true, 1) : { f: null };
    check('the list is one stop: Tab goes on to Open', pastList.f?.role === 'button' && pastList.f.name === 'Open', JSON.stringify(pastList.f));
    if (pastList.f?.name === 'Open') {
      await key('Tab', SHIFT);
      if ((await at()).mono === 'plant_a') await key('Enter');
    }
    const opened = await until(`__t.has('[data-testid="project-view"]') && __t.text('.workarea__path')[0]?.startsWith('Boiler House')`, 8000);
    check('Shift+Tab returns to plant_a, and Enter opens it', !!opened, await path());
    if (!opened) {
      await evaluate(`__t.dblclick('project-row', ${Number(rowA)}); true`);
      await until(`__t.has('[data-testid="project-view"]')`);
    }

    // The tree: one stop, entered on the node selected; the arrows go through the modules' nodes
    // as through its own.
    const toTree = await tabTo((f) => f.role === 'treeitem');
    const nodeRing = toTree.f ? await painted() : null;
    check('Tab reaches the project tree on the node selected, the project, its focus ring drawn',
      toTree.f?.testid === 'tree-project' && toTree.f.selected === 'true' && toTree.f.ring && nodeRing?.drawn,
      JSON.stringify({ f: toTree.f, nodeRing, passed: toTree.passed }));
    const inTree = toTree.f !== null;
    const leftTree = inTree ? await tabTo(() => true, 1) : { f: null };
    if (inTree) await key('Tab', SHIFT);
    const backInTree = await at();
    check('the tree is one stop: Tab leaves it, and Shift+Tab comes back to the same node',
      leftTree.f !== null && leftTree.f.role !== 'treeitem' && backInTree.testid === 'tree-project', JSON.stringify({ left: leftTree.f, back: backInTree }));
    // Each node, a module's too, states the level it is drawn at (HIG §7.1).
    const misleveled = await evaluate(`[...document.querySelectorAll('[role="tree"] [role="treeitem"]')]
      .filter((n) => n.getAttribute('aria-level') !== String((parseFloat(n.style.paddingLeft) - 6) / 16 + 1))
      .map((n) => n.textContent.trim() + ' @' + n.getAttribute('aria-level') + ' ' + n.style.paddingLeft)`);
    const counted = await evaluate(`[...document.querySelectorAll('[role="tree"] [role="treeitem"]')].map((n) => n.closest('.tree__module') ? 'module' : 'shell')`);
    check('every node of the project tree, the modules’ too, states the level it is drawn at',
      misleveled.length === 0 && counted.includes('module') && counted.includes('shell'), JSON.stringify({ misleveled, nodes: counted.length }));
    if (backInTree.role === 'treeitem') {
      await key('End');
      const lastNode = await at();
      await key('ArrowUp');
      const aboveLast = await at();
      const lastTwo = await evaluate(`[...document.querySelectorAll('[role="tree"] [role="treeitem"]')].filter(n => !n.closest('[hidden]')).slice(-2).map((n) => n.querySelector('.tree__label')?.textContent.trim())`);
      check('End goes to the last node, a module’s, and ArrowUp on from it',
        lastNode.module && JSON.stringify([aboveLast.name, lastNode.name]) === JSON.stringify(lastTwo), JSON.stringify({ lastNode, aboveLast, lastTwo }));
      // A module draws its nodes in a React root of its own: the tree reads each key before the
      // node acts on it, so a node that closes keeps the focus.
      let section = aboveLast;
      for (let i = 0; i < 40 && section.role === 'treeitem' && !(section.module && section.expanded === 'true'); i++) { await key('ArrowUp'); section = await at(); }
      await key('ArrowLeft');
      const closed = await at();
      await key('ArrowRight');
      const reopened = await at();
      check('a module’s open node closes on ArrowLeft and opens again on ArrowRight, keeping the focus',
        section.module && section.expanded === 'true' && closed.name === section.name && closed.expanded === 'false'
          && reopened.name === section.name && reopened.expanded === 'true', JSON.stringify({ section, closed, reopened }));

      await key('Home');
      let conn = await at();
      for (let i = 0; i < 12 && conn.role === 'treeitem' && conn.testid !== 'tree-connection'; i++) { await key('ArrowDown'); conn = await at(); }
      await key('ArrowRight');
      const under = await at();
      await key('ArrowLeft');
      const backUp = await at();
      check('ArrowRight goes from an open connection to the first node under it, and ArrowLeft back',
        conn.testid === 'tree-connection' && conn.expanded === 'true' && under.name === 'Configuration'
          && Number(under.level) === Number(conn.level) + 1 && backUp.testid === 'tree-connection', JSON.stringify({ conn, under, backUp }));
      if (backUp.testid === 'tree-connection') await key('Space');
      const props = await until(`(() => __t.text('.inspector__body dt').includes('Driver') ? __t.text('.inspector__body dd') : null)()`, 4000);
      check('Space selects the connection, and the inspector shows its properties',
        (await at()).selected === 'true' && Array.isArray(props) && props.includes('modbus'), JSON.stringify(props));

      await key('Home');
      for (let i = 0; i < 24 && (await at()).testid !== 'tree-tools'; i++) await key('ArrowDown');
      if ((await at()).expanded === 'false') await key('ArrowRight');
      await key('ArrowRight');
      const audit = await at();
      if (audit.testid === 'tree-audit') await key('Enter');
      const auditShown = await until(`__t.text('.workarea__path')[0]?.includes('Audit ledger')`, 6000);
      check('Project tools reaches Audit ledger, and Enter opens it', audit.testid === 'tree-audit' && !!auditShown, JSON.stringify({ audit, path: await path() }));

      // The editor, then the inspector.
      const toEditor = await tabTo(() => true, 1);
      check('one Tab leaves the tree for the editor', toEditor.f?.region === 'workarea' && toEditor.f.ring, JSON.stringify(toEditor.f));
    }
    const toInspector = await tabTo((f) => f.role === 'tab' && f.region === 'inspector', 80);
    const tabRing = toInspector.f ? await painted() : null;
    check('Tab goes on through the editor to the inspector, onto the tab shown, its focus ring drawn',
      toInspector.f?.name === 'Properties' && toInspector.f.selected === 'true' && toInspector.f.ring && tabRing?.drawn,
      JSON.stringify({ f: toInspector.f, tabRing, passed: toInspector.passed.length }));
    if (toInspector.f) {
      await key('ArrowRight');
      const info = await at();
      const infoPanel = await evaluate(`document.querySelector('.inspector__body')?.getAttribute('aria-labelledby') ?? null`);
      await key('ArrowRight');
      await key('ArrowRight');
      const round = await at();
      const shownProps = await evaluate(`__t.text('.inspector__body dd')`);
      check('the arrows show each inspector tab as they reach it, and come round to Properties, still the connection’s',
        info.name === 'Info' && info.selected === 'true' && infoPanel === 'inspector-tab-info' && round.name === 'Properties'
          && round.selected === 'true' && shownProps.includes('modbus'), JSON.stringify({ info, infoPanel, round, shownProps }));
      await shot('e2e_9d_keyboard_inspector');
    }

    // The editor bar: one stop, on the editor shown; the arrows move, Enter shows the editor
    // reached, Delete closes one.
    const toBar = await tabTo((f) => f.role === 'tab' && f.region === 'editorbar', 40);
    const onAudit = toBar.f?.name === 'Audit ledger' && toBar.f.selected === 'true';
    if (onAudit) await key('ArrowLeft');
    const overviewTab = await at();
    const before = await path();
    if (onAudit && overviewTab.name === 'Project overview') await key('Enter');
    const overviewShown = await until(`(__t.text('.workarea__path')[0] ?? '').startsWith('Boiler House') && !__t.text('.workarea__path')[0].includes('Audit ledger')`, 4000);
    if (onAudit && overviewTab.name === 'Project overview') await key('ArrowRight');
    if ((await at()).name === 'Audit ledger') await key('Delete');
    const afterClose = await at();
    const editorTabs = await evaluate(`__t.text('.editorbar__tabs [role="tab"]')`);
    check('in the editor bar Tab lands on the editor shown; the arrows move, Enter shows the editor reached, and Delete closes one',
      onAudit && overviewTab.name === 'Project overview' && overviewTab.selected === 'false' && before.includes('Audit ledger')
        && !!overviewShown && afterClose.name === 'Project overview' && JSON.stringify(editorTabs) === '["Project overview"]',
      JSON.stringify({ toBar: toBar.f, overviewTab, before, afterClose, editorTabs }));
    if ((await evaluate(`__t.text('.editorbar__tabs [role="tab"]')`)).includes('Audit ledger')) {
      await evaluate(`[...document.querySelectorAll('.editorbar__tab')].find((t) => t.textContent.includes('Audit ledger'))?.querySelector('[data-testid="editor-tab-close"]')?.click(); true`);
    }
  }
  check('plant_a is open again', !!(await until(`__t.has('[data-testid="project-view"]') && __t.text('.workarea__path')[0]?.startsWith('Boiler House')`)),
    await evaluate(`__t.text('.workarea__path')[0]`));
  await evaluate(`__t.click('Project')`); await sleep(150);
  await evaluate(`__t.click('Open or create a project')`); await sleep(500);
  }
  await evaluate(`__t.click('Project view')`); await sleep(800);
  check('and the project is one click away', await evaluate(`__t.has('[data-testid="project-view"]')`));

  // Local version control over the real admin session. A disposable project
  // and repository only. Do not initiate device login or contact GitHub.
  await evaluate(`__t.click('Project')`); await sleep(150);
  await evaluate(`__t.click('Version Control…')`);
  check('the project opens its own version control workspace',
    !!(await until(`__t.has('[data-testid="version-control"] .vcs-start')`)));
  await evaluate(`__t.click('Enable version control')`);
  await until(`__t.has('[aria-label="Commit message"]')`);
  await evaluate(`__t.type('Commit message','Initial engineering version')`);
  await sleep(250);
  await shot('e2e_vcs_changes');
  await evaluate(`__t.click('Commit locally')`);
  check('an offline commit captures the saved engineering files',
    !!(await until(`__t.text('.vcs-view [role="status"]')[0]?.includes('Committed ')`)));
  // The commit receipt arrives before the new head and history have been read.
  check('the refreshed workspace has no pending changes and enables History',
    !!(await until(`__t.text('.vcs-view h3').includes('No saved changes') &&
      __t.text('.vcs-view .deploy-tabs button:enabled').includes('History')`)));
  await evaluate(`__t.click('History')`);
  await until(`__t.has('.vcs-history button')`);
  await evaluate(`document.querySelector('.vcs-history button').click()`);
  check('an initial commit has an inspectable patch and an explicit restore action',
    !!(await until(`__t.has('.vcs-view .git-file') && __t.text('.vcs-view button').includes('Restore a copy')`)));
  await shot('e2e_vcs_history');
  await evaluate(`__t.click('Restore a copy')`);
  await until(`__t.has('[aria-label="Restore destination"]')`);
  await evaluate(`__t.type('Restore destination','reviewed_copy')`);
  await sleep(150);
  await evaluate(`__t.click('Review')`);
  check('version restore preview creates no project',
    !!(await until(`__t.has('.vcs-plan')`)) &&
    !(await (await api(base + '/api/v1/projects')).json()).includes('reviewed_copy'));
  await sleep(300);
  await shot('e2e_vcs_restore');
  await evaluate(`__t.click('Cancel')`);
  await evaluate(`__t.click('GitHub')`);
  check('GitHub sign-in is enabled without asking for an app ID or token',
    !!(await until(`__t.text('.vcs-view button:enabled').includes('Sign in to GitHub') &&
      !__t.has('.vcs-view [aria-label="GitHub App client ID"], .vcs-view input[type="password"]')`)));
  await shot('e2e_vcs_github');
  await evaluate(`__t.click('Advanced')`);
  check('Advanced exposes the optional public client ID',
    !!(await until(`__t.has('.vcs-view [aria-label="GitHub App client ID"]')`)));
  await evaluate(`__t.click('Advanced')`);
  await evaluate(`document.querySelector('.workarea__close').click()`);
  await sleep(200);
  await treeView('pous');
  const vcsProgram = '[data-tree-editor="logic-program:Doubler"]:not([data-tree-reference])';
  await until(`__t.has('${vcsProgram}')`);
  await evaluate(`document.querySelector('${vcsProgram}').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  check('the saved ST body shows its commit in the editor',
    !!(await until(`__t.text('.logic-line-history button')[0]?.includes('Initial engineering version')`)));
  await shot('e2e_vcs_inline');
  await evaluate(`document.querySelector('.logic-line-history button').click()`);
  check('the editor opens history for the exact program file',
    !!(await until(`document.querySelector('[aria-label="Project file"]')?.value === 'plant_a/logic/programs/Doubler.st'`)));
  await evaluate(`__t.click('Blame')`);
  check('file blame includes the header, declarations and program body',
    !!(await until(`__t.text('.vcs-line')[0]?.includes('PROGRAM Doubler') && __t.text('.vcs-line')[3]?.includes('ticks :=')`)));
  await shot('e2e_vcs_blame');
  await evaluate(`document.querySelector('.vcs-line button').click()`);
  check('a blame line opens its commit diff', !!(await until(`__t.has('.vcs-timeline .git-file')`)));
  await evaluate(`document.querySelector('.workarea__close').click()`); await sleep(300);
  await evaluate(`document.querySelector('.workarea__close').click()`); await sleep(300);
  await treeView('devices');

  // 10. Settings: the administrator's account and the controller's accounts.
  await evaluate(`__t.click('Project')`); await sleep(150);
  await evaluate(`__t.click('Settings…')`); await sleep(600);
  check('Settings opens on the signed-in account', await evaluate(`__t.has('[data-testid="settings-view"]')`)
    && (await evaluate(`__t.text('[data-testid="my-role"]')`))[0] === 'admin');
  // The node this server is (ADR-012 §2.1): started without a role, it is an edge, listening
  // on every interface of the port e2e.sh gave it.
  await evaluate(`__t.click('Node')`); await sleep(800);
  const nodeId = (await evaluate(`__t.text('[data-testid="node-id"]')`))[0] ?? '';
  check('Settings → Node shows this node’s id', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(nodeId), nodeId);
  check('and that it is an edge, answering plain HTTP on this computer only',
    (await evaluate(`document.querySelector('input[value="edge"]')?.checked`)) === true &&
    (await evaluate(`__t.text('[data-testid="node-listening"]')[0]`)) === `127.0.0.1:${new URL(base).port}`,
    await evaluate(`__t.text('[data-testid="node-listening"]')[0]`));
  const nodeHttps = (await evaluate(`__t.text('[data-testid="node-https"]')[0]`)) ?? '';
  const nodeCert = (await evaluate(`__t.text('[data-testid="node-fingerprint"]')[0]`)) ?? '';
  check('and HTTPS on every interface, with its certificate’s fingerprint to compare',
    /^0\.0\.0\.0:\d+$/.test(nodeHttps) && /^([0-9a-f]{4} ){15}[0-9a-f]{4}$/.test(nodeCert), `${nodeHttps} ${nodeCert}`);
  const apiNode = await (await api(`${base}/api/v1/node`)).json();
  check('the API says the same', apiNode.id === nodeId && apiNode.role === 'edge' &&
    apiNode.https.fingerprint === nodeCert.replaceAll(' ', ''), JSON.stringify(apiNode));
  // Pairing (ADR-012 §2.3): no node paired yet; an administrator makes a one-use code.
  await evaluate(`__t.click('Pairing')`); await sleep(800);
  check('Settings → Pairing says this node is paired with no other', await evaluate(`__t.has('[data-testid="pairings-empty"]')`));
  await evaluate(`__t.click('Make a pairing code')`); await sleep(600);
  const pairingCode = (await evaluate(`__t.text('[data-testid="pairing-code"] code')[0]`)) ?? '';
  check('and makes a pairing code to read to the node that pairs', /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(pairingCode), pairingCode);
  await evaluate(`__t.click('Fleet')`); await sleep(800);
  check('Settings → Fleet says this node is paired with no other', await evaluate(`__t.has('[data-testid="fleet-empty"]')`));
  // Deployment Center uses the same administrator session and the actual target.
  await evaluate(`__t.click('Deployment Center')`);
  check('Deployment Center starts on the open project, separate from packages and services',
    !!(await until(`__t.has('section[aria-label="Project deployment"] .deploy-project') &&
      !__t.has('select[aria-label="Deployment node"]') && !__t.has('section[aria-label="Managed runtimes"]')`)));
  await until(`!__t.text('.deploy-comparison')[0]?.includes('Comparing…')`);
  await shot('e2e_deployment_center');
  // Deploy only to the single controller created by this test, never another network node.
  const destinations = await (await api(base + '/api/v1/projects/plant_a/plant')).json();
  if (destinations.devices?.length !== 1 || destinations.devices[0].node?.id !== nodeId ||
      !destinations.devices[0].node?.this) throw new Error('Unexpected test deployment destination');
  await evaluate(`__t.click('Deploy all')`);
  check('the project confirmation identifies the assigned destination',
    !!(await until(`__t.text('[data-testid="project-deploy-drawer"]:not([hidden]) code')[0] === ${JSON.stringify(nodeId)}`)));
  check('the review drawer fits the viewport and its backdrop covers the sidebar',
    !!(await until(`(() => {
      const drawer = document.querySelector('[data-testid="project-deploy-drawer"]');
      const box = drawer.getBoundingClientRect();
      return box.right <= innerWidth + 0.5 && box.left >= 0 &&
        document.elementFromPoint(10, 10) === drawer.previousElementSibling;
    })()`)));
  await shot('e2e_deployment_review');
  await evaluate(`__t.click('Deploy to 1 device')`);
  check('the controller reports the activation status after a confirmed project deployment',
    !!(await until(`__t.has('.deploy-result') && __t.has('[data-testid="project-deploy-drawer"][hidden]')`)));
  // Only the disposable test controller receives this throwaway recovery kit.
  await evaluate(`__t.click('Recovery')`);
  check('Recovery opens without requiring a remote node',
    !!(await until(`__t.text('[aria-label="Backup policy"]')[0]?.includes('No backup policy')`)));
  await evaluate(`__t.click('Configure')`);
  await until(`__t.has('[aria-label="Backup locations"]')`);
  await evaluate(`(async () => {
    const response = await fetch('/api/v1/recovery', {
      method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({action:'key'})
    });
    if (!response.ok) throw Error('Recovery kit generation failed');
    const files = new DataTransfer();
    files.items.add(new File([await response.text()], 'test-kit.json', {type:'application/json'}));
    window.attachTestKit = () => {
      const field = document.querySelector('input[aria-label="Recovery kit"]');
      field.files = files.files;
      field.dispatchEvent(new Event('change', {bubbles:true}));
    };
    __t.type('Backup locations','local');
    attachTestKit();
  })()`);
  await sleep(150);
  await evaluate(`__t.click('Save policy')`);
  await until(`__t.text('[aria-label="Backup policy"]')[0]?.includes('Local only')`);
  await evaluate(`__t.click('Back up now')`);
  check('a saved plant is archived locally',
    !!(await until(`__t.has('[aria-label="Recovery archives"] .deploy-row')`)));
  await shot('e2e_recovery');
  if (process.env.MYTHOS_E2E_GIT_REPO) {
    await evaluate(`__t.click('Git / GitHub')`);
    await until(`__t.has('[aria-label="Git repository path"]')`);
    await shot('e2e_recovery_git_source');
    await evaluate(`__t.type('Git repository path', ${JSON.stringify(process.env.MYTHOS_E2E_GIT_REPO)}); __t.click('Inspect');`);
    await until(`__t.has('[data-testid="git-xml-safety"]')`);
    await evaluate(`__t.click('Show diff')`);
    check('Git draws both Ladder revisions, highlighting the new contact and rewired coil',
      !!(await until(`__t.text('[data-testid="git-xml-safety"]')[0]?.includes('XML syntax checked') &&
        __t.text('.logic-diff [data-testid="ld-diagram"]').length === 2 &&
        __t.has('.logic-diff [data-change="added"][data-local-id="5"]') &&
        __t.has('.logic-diff [data-change="modified"][data-local-id="4"]')`)));
    await shot('e2e_recovery_git_ladder');
    await evaluate(`__t.click('XML')`);
    check('Git shows escaped XML on request',
      !!(await until(`__t.text('.git-diff__add')[0]?.includes('PressureOK') &&
        __t.text('.git-diff__remove')[0]?.includes('<coil') && !__t.has('.git-diff coil')`)));
    await shot('e2e_recovery_git_diff');
    await evaluate(`__t.click('pump.st')`);
    check('Git diff selects the ST file without mixing XML and ST',
      !!(await until(`__t.text('.git-diff')[0]?.includes('PressureOK') && !__t.text('.git-diff')[0]?.includes('<coil')`)));
    await evaluate(`__t.click('sequence.xml')`);
    check('Git draws both SFC revisions and highlights the changed step and transition',
      !!(await until(`__t.text('.logic-diff [data-testid="sfc-diagram"]').length === 2 &&
        __t.text('.logic-diff [data-testid="sfc-diagram"]')[1].includes('Prime') &&
        __t.has('.logic-diff [data-change="modified"][data-local-id="2"]') &&
        __t.has('.logic-diff [data-change="modified"][data-local-id="3"]')`)));
    await shot('e2e_recovery_git_sfc');
    await evaluate(`__t.click('ladder.xml')`);
    await sleep(250);
    const priorGit = await (await api(base + '/api/v1/projects/active')).text();
    await evaluate(`__t.click('Restore a copy')`);
    await until(`__t.has('[aria-label="Git restore destination"]')`);
    await evaluate(`__t.type('Git restore destination','git_copy'); __t.click('Preview Git restore')`);
    check('Git restore preview names the reviewed destination and leaves storage untouched',
      !!(await until(`__t.text('.git-review')[0]?.includes('git_copy')`)) &&
      !(await (await api(base + '/api/v1/projects')).json()).includes('git_copy'));
    await sleep(300);
    await shot('e2e_recovery_git_plan');
    await evaluate(`__t.click('Restore inactive copy')`);
    check('Confirmed Git restore leaves the active project unchanged',
      !!(await until(`__t.text('[data-testid="git-recovery"] [role="status"]')[0]?.includes('Restored git_copy')`)) &&
      (await (await api(base + '/api/v1/projects')).json()).includes('git_copy') &&
      (await (await api(base + '/api/v1/projects/active')).text()) === priorGit);
    await evaluate(`__t.click('Done')`);
    await until(`__t.has('[aria-label="Recovery archives"] .deploy-row')`);
  }
  await evaluate(`[...document.querySelectorAll('[aria-label="Recovery archives"] button')].find(b => b.textContent.trim() === 'Restore').click()`);
  await until(`__t.has('[aria-label="New project ID"]')`);
  await evaluate(`__t.type('New project ID','recovered_line'); attachTestKit(); delete window.attachTestKit`);
  await sleep(150);
  await evaluate(`__t.click('Verify and preview')`);
  check('the recovery preview verifies the archive without creating a project',
    !!(await until(`__t.has('[aria-label="Restore preview"]')`)) &&
      !(await (await api(base + '/api/v1/projects')).json()).includes('recovered_line'));
  await shot('e2e_recovery_preview');
  const activeBeforeRecovery = await (await api(base + '/api/v1/projects/active')).text();
  await evaluate(`__t.click('Restore inactive copy')`);
  check('restoring a copy leaves the running project alone',
    !!(await until(`__t.text('.deploy-feedback')[0]?.includes('Restored recovered_line')`)) &&
      (await (await api(base + '/api/v1/projects')).json()).includes('recovered_line') &&
      (await (await api(base + '/api/v1/projects/active')).text()) === activeBeforeRecovery);
  await evaluate(`__t.click('Packages')`);
  check('Packages identifies this controller and exposes its catalog',
    !!(await until(`__t.text('.deploy-target code')[0]?.includes(${JSON.stringify(nodeId)}) &&
      __t.has('[data-profile="logic-runtime"] button')`)));
  await shot('e2e_deployment_packages');
  // An optional, locally built Logic Runtime archive exercises real process control.
  // The setup code never goes through the test logger or a screenshot.
  const bundle = process.env.MYTHOS_E2E_RUNTIME_BUNDLE;
  if (bundle) {
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(readFileSync(bundle)).digest('hex');
    await evaluate(`document.querySelector('[data-profile="logic-runtime"] button').click()`);
    await until(`__t.has('[data-testid="deployment-install-drawer"]:not([hidden])')`);
    await evaluate(`__t.type('Package source', ${JSON.stringify(bundle)}); __t.type('Deployment artifact SHA-256', '${sha}')`);
    await evaluate(`__t.click('Install profile')`);
    check('package installation is acknowledged by the controller',
      !!(await until(`__t.text('[data-profile="logic-runtime"] button')[0]?.includes('Installed')`)));
  }
  await evaluate(`__t.click('Runtime Management')`);
  const managed = 'section[aria-label="Managed runtimes"]';
  check('Runtime Management has its own workspace without the package catalog',
    !!(await until(`__t.has('${managed}') && !__t.has('[data-profile]')`)));
  if (bundle) {
    const stateOf = (state) => until(`__t.text('${managed} .deploy-status')[0] === '${state}'`);
    check('install leaves the selected runtime stopped', !!(await stateOf('stopped')));
    const runAction = async (label) => {
      const control = `[...document.querySelectorAll('${managed} .deploy-service button')].find(b => b.textContent.trim() === '${label}' && !b.disabled)`;
      if (!(await until(`!!${control}`))) throw new Error('Missing runtime control ' + label);
      await evaluate(`${control}.click()`);
      await until(`__t.has('[data-testid="runtime-action-drawer"]:not([hidden])')`);
      await evaluate(`__t.click('Confirm ${label}')`);
    };
    await runAction('Start');
    check('start offers first account setup in the confirmation drawer',
      !!(await until(`__t.has('[data-testid="runtime-action-drawer"] .settings__secret')`)));
    await evaluate(`document.querySelector('[data-testid="runtime-action-drawer"] [data-settings-drawer-close]').click()`);
    if (await until(`__t.has('[data-testid="runtime-action-drawer"][hidden]') && !__t.has('[data-testid="runtime-action-drawer"] .settings__secret')`)) {
      check('start reports a healthy runtime after dismissing the one-time code', !!(await stateOf('running')));
    } else {
      throw new Error('The runtime setup code was not dismissed');
    }
    await shot('e2e_runtime_management');
    await runAction('Stop');
    check('stop waits for runtime shutdown', !!(await stateOf('stopped')));
    await runAction('Uninstall');
    check('uninstall removes the service from inventory', !!(await until(`__t.text('${managed}')[0]?.includes('No managed runtimes installed')`)));
  } else {
    await shot('e2e_runtime_management');
  }
  await evaluate(`__t.click('Device Discovery')`);
  check('Device Discovery separates network candidates from previously paired nodes',
    !!(await until(`__t.has('section[aria-label="Network devices"]') && __t.has('section[aria-label="Paired nodes"]') &&
      !__t.has('${managed}') && !__t.has('[data-profile]')`)));
  await shot('e2e_device_discovery');
  // 10a. Runtimes (ADR-013 §2.5): nothing is loaded; a program is loaded over the API, shown on
  // the page as the controller reports it, stopped and run again from the page, and unloaded.
  {
  await evaluate(`__t.click('Runtimes')`); await sleep(1500);
  const noRuntime = (await evaluate(`__t.text('[data-testid="runtimes-empty"]')`))[0] ?? '';
  check('Settings → Runtimes says no runtime is loaded, and which module could run one',
    noRuntime.startsWith('No runtime is loaded. A program can be loaded into: vm'), noRuntime);
  const runtimeModules = await evaluate(`[...document.querySelectorAll('[data-testid="runtime-module"]')].map((r) => ({
    id: r.querySelector('[data-testid="runtime-module-id"]').textContent,
    profile: [...r.querySelector('[data-testid="runtime-module-profile"]').children].map((c) => c.textContent) }))`);
  check('and lists the VM runtime module with the profile it declares',
    runtimeModules.length === 1 && runtimeModules[0].id === 'org.mythos.runtime.vm' && runtimeModules[0].profile.includes('name pc'),
    JSON.stringify(runtimeModules));

  // The simulated device's writable register (10) becomes a tag, and the program commands it.
  const SECONDS = 'BoilerHouse.Unit1.runtime_s';
  const FAN = 'BoilerHouse.Unit1.fan_speed';
  const SAFE_SPEED = 7;
  const put = (path, body) => api(base + path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const ioNow = (await (await api(base + '/api/v1/projects/plant_a/io')).json()).config;
  ioNow.connections[0].config.mappings.push({ ...ioNow.connections[0].config.mappings[0], uri: FAN, address: 10 });
  const ioPut = await put('/api/v1/projects/plant_a/io', ioNow);
  check('the device’s writable register is added as a tag', ioPut.ok, `${ioPut.status} ${(await ioPut.text()).slice(0, 200)}`);
  const fan = { id: 'fan', module: 'vm', run: true, program: {
    name: fanProgram.name, version: 'e2e-1', interval_ms: 50, code: fanProgram.code, symbols: fanProgram.symbols,
    inputs: [{ variable: 'seconds', tag: SECONDS }, { variable: 'seconds_ok', tag: SECONDS, of: 'good' }],
    outputs: [{ variable: 'speed', tag: FAN, safe: SAFE_SPEED }],
    // A runtime is a connection, and a connection has tags: the program publishes its setpoint.
    published: [{ variable: 'setpoint', tag: 'BoilerHouse.Fan.setpoint', writable: true }] } };
  const load = await put('/api/v1/projects/plant_a/runtimes', { instances: [fan] });
  const loaded = await load.json();
  check('the controller loads the program into the VM runtime and applies it',
    load.ok && loaded.applied === true && JSON.stringify(loaded.changes?.started) === '["runtime:fan"]', JSON.stringify(loaded).slice(0, 300));

  const runtimeRow = () => evaluate(`(() => {
    const r = document.querySelector('[data-testid="runtime-row"]');
    if (!r) return null;
    const t = (id) => r.querySelector('[data-testid="' + id + '"]')?.textContent.trim() ?? null;
    return { id: t('runtime-id'), module: t('runtime-module-of'), program: t('runtime-program'), version: t('runtime-version'),
      mode: t('runtime-mode'), modeClass: r.querySelector('[data-testid="runtime-mode"]')?.className ?? null,
      scans: t('runtime-scans'), lastScan: t('runtime-last-scan'), tag: t('runtime-output-tag'), safe: t('runtime-output-safe'),
      written: t('runtime-output-written'), outputsSafe: t('runtime-outputs-safe'), stale: r.getAttribute('data-stale'),
      staleFlag: t('runtime-stale') };
  })()`);
  const runtimeApi = async () => (await (await api(base + '/api/v1/runtimes')).json()).runtimes[0];
  // The page reads the list once a second: what it shows must become what is waited for.
  const untilRow = async (what) => {
    let row = null;
    for (let i = 0; i < 40; i++) { row = await runtimeRow(); if (row && what(row)) break; await sleep(250); }
    return row;
  };

  const running = await untilRow((r) => r.mode === 'run' && r.written === '300');
  check('the page shows the runtime without a reload: its module, program, version, RUN and what its output was last written',
    running?.id === 'fan' && running.module === 'vm' && running.program === 'Fan' && running.version === 'e2e-1' &&
    running.mode === 'run' && running.modeClass.includes('badge--good') && running.tag === FAN &&
    running.safe === String(SAFE_SPEED) && running.written === '300' && running.outputsSafe === 'written by the program' &&
    running.stale === 'false', JSON.stringify(running));
  const apiRunning = await runtimeApi();
  check('the controller says the same', apiRunning?.mode === 'run' && apiRunning.outputs[0].written === 300 && apiRunning.outputs_safe === false,
    JSON.stringify(apiRunning));
  await sleep(1600);
  const later = await runtimeRow();
  check('its scan figures on the page are measured and follow the program',
    /^\d+$/.test(running?.scans ?? '') && Number(later?.scans) > Number(running.scans) && /^\d+ µs$/.test(later.lastScan ?? ''),
    `${running?.scans} -> ${later?.scans}, last ${later?.lastScan}`);
  // A command that is off the screen is a command an engineer does not have.
  const stopButton = await evaluate(`__t.rect('button[aria-label="Stop fan"]')`);
  const pageWidth = await evaluate(`window.innerWidth`);
  check('Run and Stop are on the screen, not beyond its edge',
    stopButton.width > 0 && stopButton.x >= 0 && stopButton.x + stopButton.width <= pageWidth, `${JSON.stringify(stopButton)} in ${pageWidth}`);
  await shot('e2e_8a_runtime_running');

  // C8d-2c. A runtime of tasks beside it: its tasks are listed under its row, and the task table,
  // eleven columns that do not wrap, scrolls by itself and pushes no command off the screen.
  {
    const lined = { id: 'lined', module: 'vm', run: true,
      programs: [{ name: fanProgram.name, version: 'e2e-t', interval_ms: 50, code: fanProgram.code, symbols: fanProgram.symbols }],
      tasks: [{ name: 'a_task_with_a_long_name_to_measure', kind: { type: 'cyclic', interval_ms: 200, phase_ms: 50 }, priority: 3,
        programs: [fanProgram.name] }] };
    const both = await put('/api/v1/projects/plant_a/runtimes', { instances: [fan, lined] });
    const bothSaid = await both.json();
    check('a runtime of one task is loaded beside the first, which is left running',
      both.ok && bothSaid.applied === true && JSON.stringify(bothSaid.changes?.started) === '["runtime:lined"]', JSON.stringify(bothSaid).slice(0, 300));
    // Waited for until the task shows a run measured (judge.mjs: "0" is read before its first).
    const taskRow = () => evaluate(`(() => {
      const row = document.querySelector('[data-testid="runtime-tasks"]');
      const task = row?.querySelector('[data-testid="runtime-task"]');
      if (!task) return null;
      const t = (id) => task.querySelector('[data-testid="' + id + '"]')?.textContent.trim() ?? null;
      const box = (el) => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) }; };
      const scroll = row.querySelector('[data-testid="runtime-tasks-scroll"]');
      const outer = row.closest('table');
      const panel = document.querySelector('[data-testid="settings-view"]');
      return { name: t('task-name'), kind: t('task-kind'), priority: t('task-priority'), runs: t('task-runs'), longest: t('task-longest-run'),
        watchdog: t('task-watchdog'), stale: row.getAttribute('data-stale'), under: row.previousElementSibling?.querySelector('[data-testid="runtime-id"]')?.textContent.trim(),
        scroll: scroll && { ...box(scroll), needs: scroll.scrollWidth, shows: scroll.clientWidth }, outer: box(outer), panel: box(panel),
        commands: [...document.querySelectorAll('button[aria-label^="Stop "], button[aria-label^="Run "], button[aria-label^="Release all"]')].map((b) => ({ label: b.getAttribute('aria-label'), ...box(b) })),
        window: window.innerWidth };
    })()`);
    let tasksRow = null;
    for (const end = Date.now() + 20000; Date.now() < end; await sleep(250)) { tasksRow = await taskRow(); if (taskHasRun(tasksRow)) break; }
    check('Settings → Runtimes lists the task under its runtime, with its kind, priority and measured runs',
      tasksRow?.under === 'lined' && tasksRow.name === 'a_task_with_a_long_name_to_measure' && /^cyclic every 200 ms/.test(tasksRow.kind ?? '')
        && tasksRow.priority === '3' && taskHasRun(tasksRow) && tasksRow.stale === 'false', JSON.stringify(tasksRow));
    check('the task table scrolls by itself: it is no wider than the Runtimes table, which is no wider than the panel',
      !!tasksRow?.scroll && tasksRow.scroll.width > 0 && tasksRow.scroll.right <= tasksRow.outer.right + 1 && tasksRow.outer.right <= tasksRow.panel.right + 1,
      JSON.stringify(tasksRow && { scroll: tasksRow.scroll, outer: tasksRow.outer, panel: tasksRow.panel }));
    check('with the task table shown, every Run, Stop and Release all is on the screen',
      (tasksRow?.commands.length ?? 0) >= 2 && tasksRow.commands.every((b) => b.width > 0 && b.left >= 0 && b.right <= tasksRow.window),
      JSON.stringify(tasksRow && { commands: tasksRow.commands, window: tasksRow.window }));
    await shot('e2e_8a2_runtime_tasks');
    const one = await put('/api/v1/projects/plant_a/runtimes', { instances: [fan] });
    const oneSaid = await one.json();
    check('the runtime of tasks is unloaded again and its task row goes with it',
      one.ok && oneSaid.applied === true && !!(await until(`!document.querySelector('[data-testid="runtime-tasks"]')`)), JSON.stringify(oneSaid).slice(0, 300));
    const still = await untilRow((r) => r.id === 'fan' && r.mode === 'run');
    check('the first runtime is still the one listed, in RUN', still?.id === 'fan' && still.mode === 'run', JSON.stringify(still));
  }

  // The controller stops answering (the browser is taken off the network): the page must say
  // so and stop presenting what it last read as what the runtime does now.
  await send('Network.enable');
  const network = (offline) => send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await network(true);
  const lastKnown = await untilRow((r) => r.stale === 'true');
  const readError = (await evaluate(`__t.text('[data-testid="runtimes-read-error"]')`))[0] ?? '';
  check('when the controller does not answer, the page says so and marks the runtime as the last known state, with its age and without the colour of RUN',
    lastKnown?.stale === 'true' && /^LAST KNOWN · \d+ s ago$/.test(lastKnown.staleFlag ?? '') && lastKnown.mode === 'run' &&
    !lastKnown.modeClass.includes('badge--good') && readError.startsWith('The runtimes could not be read:'),
    `${JSON.stringify(lastKnown)} ${readError}`);
  await shot('e2e_8a2_runtime_last_known');
  await network(false);
  const current = await untilRow((r) => r.stale === 'false');
  check('and when it answers again the mark is gone',
    current?.stale === 'false' && current.staleFlag === null && current.modeClass.includes('badge--good') &&
    !(await evaluate(`__t.has('[data-testid="runtimes-read-error"]') || __t.has('[data-testid="runtimes-stale"]')`)), JSON.stringify(current));

  check('Settings → Runtimes shows the project the controller lists the runtime as started for',
    (await evaluate(`__t.text('[data-testid="runtime-row"] [data-testid="runtime-project"]')`)).join() === 'plant_a',
    JSON.stringify(await evaluate(`__t.text('[data-testid="runtime-row"] [data-testid="runtime-project"]')`)));
  await evaluate(`window.__posted = []; document.querySelector('button[aria-label="Stop fan"]').click(); true`);
  const stopped = await untilRow((r) => r.mode === 'stop' && r.outputsSafe === 'AT SAFE VALUES');
  check('Stop on the page puts the program in STOP, and its output is confirmed at its safe value',
    stopped?.mode === 'stop' && !stopped.modeClass.includes('badge--good') && stopped.outputsSafe === 'AT SAFE VALUES' &&
    stopped.written === String(SAFE_SPEED), JSON.stringify(stopped));
  const commandAnswer = (await evaluate(`__t.text('[data-testid="runtime-command-answer"]')`))[0] ?? '';
  check('the page shows the controller’s answer to the command', commandAnswer.startsWith('The controller answered for fan: asked stop'), commandAnswer);
  const apiStopped = await runtimeApi();
  check('the controller says the same', apiStopped?.mode === 'stop' && apiStopped.outputs_safe === true && apiStopped.outputs[0].written === SAFE_SPEED,
    JSON.stringify(apiStopped));
  await shot('e2e_8b_runtime_stopped');

  // Run asks first (a warm restart). The dialog is answered here; what it asked is checked.
  await evaluate(`window.__asked = []; window.confirm = (message) => { window.__asked.push(message); return true; };
    document.querySelector('button[aria-label="Run fan"]').click(); true`);
  const again = await untilRow((r) => r.mode === 'run' && r.written === '300');
  const askedRun = await evaluate(`window.__asked`);
  check('Run on the page asks first, then the program runs again and writes its output',
    askedRun.length === 1 && askedRun[0].includes('Put fan in RUN?') && again?.mode === 'run' && again.written === '300',
    `${JSON.stringify(askedRun)} ${JSON.stringify(again)}`);
  const settingsSent = await evaluate(`window.__posted.filter((s) => s.startsWith('POST ') && s.includes('/api/v1/runtimes/'))`);
  check('Stop and Run there name the project the controller listed for the runtime',
    JSON.stringify(settingsSent) === '["POST /api/v1/runtimes/fan/stop?project_id=plant_a","POST /api/v1/runtimes/fan/run?project_id=plant_a"]',
    JSON.stringify(settingsSent));

  // Exercise the product dialog, including its default focus and cancellation.
  await evaluate(`delete window.confirm; window.__posted = [];
    document.querySelector('button[aria-label="Cold start fan"]').click(); true`);
  const coldPrompt = await until(`document.querySelector('[data-testid="confirm-dialog"][open]')?.textContent.includes('RETAIN')
    && document.activeElement?.hasAttribute('data-confirm-cancel')`);
  check('Cold start warns about RETAIN and focuses Cancel', !!coldPrompt);
  await evaluate(`document.querySelector('[data-confirm-cancel]')?.click(); true`);
  await until(`!document.querySelector('[data-testid="confirm-dialog"]')`);
  check('cancelling a cold start sends nothing', await evaluate(`!window.__posted.some((s) => s.includes('/cold-start'))`));
  await evaluate(`document.querySelector('button[aria-label="Cold start fan"]').click(); true`);
  await until(`document.querySelector('[data-testid="confirm-dialog"]')?.open`);
  await evaluate(`document.querySelector('[data-testid="confirm-dialog"] .btn--primary')?.click(); true`);
  const coldAnswer = await until(`document.querySelector('[data-testid="runtime-command-answer"]')?.textContent.includes('asked cold start')`);
  const coldPosts = await evaluate(`window.__posted.filter((s) => s.includes('/cold-start'))`);
  check('confirmed cold start names the reviewed project and shows the controller response',
    !!coldAnswer && JSON.stringify(coldPosts) === '["POST /api/v1/runtimes/fan/cold-start?project_id=plant_a"]',
    JSON.stringify(coldPosts));

  const unload = await put('/api/v1/projects/plant_a/runtimes', { instances: [] });
  check('the program is unloaded over the API', unload.ok, String(unload.status));
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) {
    gone = await evaluate(`!__t.has('[data-testid="runtime-row"]') && __t.has('[data-testid="runtimes-empty"]')`);
    if (!gone) await sleep(250);
  }
  check('and leaves the page, which again says no runtime is loaded', gone);
  }

  // Use a real saved program and a disposable producer. Only the public key and
  // signed package may cross the wire during the browser's build and activation.
  {
    const programs = base + '/api/v1/projects/plant_a/logic/programs';
    const policy = base + '/api/v1/system/artifact-security';
    const json = (body, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const created = await api(programs, json({ name: 'BenchTest', language: 'st' }));
    const saved = await api(programs + '/BenchTest/source', json({
      source: 'PROGRAM BenchTest\nVAR n : DINT; END_VAR\nn := n + 1;\nEND_PROGRAM',
    }, 'PUT'));
    const generated = await api(policy, json({ operation: 'generate_key', key_id: 'trial-test' }));
    const key = (await generated.json()).private_key_pkcs8_b64;
    check('a saved Logic program and a temporary producer are ready for the host trial', created.ok && saved.ok && !!key);
    await evaluate(`__t.click('Artifact Security')`);
    await until(`__t.has('[aria-label="Embedded programs"]')`);
    await evaluate(`__t.click('Open trials')`);
    const trial = (button) => `[...document.querySelectorAll('[data-testid="embedded-trials"] button')].find(b => b.textContent.trim() === ${JSON.stringify(button)} && !b.disabled)`;
    const press = async (button) => {
      if (!await until(`!!${trial(button)}`, 8000)) {
        throw new Error('No trial action ' + button + ': ' + await evaluate(`__t.text('.trial-panel [role="alert"]').join(' ')`));
      }
      await evaluate(`${trial(button)}.click(); true`);
    };
    await press('Build & sign');
    await until(`[...document.querySelectorAll('[aria-label="Saved program"] option')].some(o => o.value === 'BenchTest')`);
    await evaluate(`__t.type('Saved program', 'BenchTest'); true`);
    await sleep(400);
    await shot('e2e_embedded_build');
    await evaluate(`__t.type('Local signing key', ${JSON.stringify(key)}); true`);
    await press('Sign locally');
    await press('Stage package');
    await press('Confirm stage');
    await press('Test & activate');
    check('the embedded program needs confirmation before activation',
      await evaluate(`__t.text('[data-testid="slot-A"]')[0].includes('Staged') && __t.text('.trial-review')[0].includes('Revision 1')`));
    await press('Confirm activate');
    const active = await until(`__t.text('[data-testid="trial-outcome"]')[0]?.includes('activated')`);
    const slot = await evaluate(`__t.text('[data-testid="slot-A"]')[0]`);
    check('a locally signed RP2040 program passes a bounded scan and confirms only the test slot',
      active && ['Confirmed', 'Verified', 'BenchTest', 'trial-test'].every(t => slot.includes(t)) &&
      await evaluate(`!__t.has('[aria-label="Local signing key"]')`), slot);
    await shot('e2e_embedded_slots');
    await press('Close trials');
    const removed = await api(policy, json({ operation: 'remove_key', key_id: 'trial-test' }));
    const deleted = await api(programs + '/BenchTest', { method: 'DELETE' });
    check('the trial fixture and its producer are removed', removed.ok && deleted.ok);
  }

  await evaluate(`__t.click('Users')`); await sleep(800);
  const accounts = await evaluate(`__t.text('[data-testid="user-row"] td:first-child')`);
  check('an administrator sees the accounts of the controller', accounts.some((a) => a.startsWith(user)), accounts.join(', '));
  await shot('e2e_8_settings_users');
  await evaluate(`__t.click('Updates')`); await sleep(1500);
  check('Updates says this server runs from no installation, and why',
    (await evaluate(`__t.text('[data-testid="no-installation"]')`)).join(' ').includes('does not run from an installation'));
  check('a release feed that cannot be read is said so, not shown as an empty list',
    (await evaluate(`__t.text('[data-testid="feed-error"]')`)).join(' ').includes('could not be read'));
  await shot('e2e_9_settings_updates');
  await evaluate(`__t.click('Modules')`); await sleep(1200);
  const modules = await evaluate(`__t.text('[data-testid="module-row"]')`);
  check('Settings → Modules lists the Modbus driver module the server runs', modules.some((m) => m.includes('org.mythos.driver.modbus') && m.includes('built in')), modules.join(' | '));
  check('and the notes service module', modules.some((m) => m.includes('org.mythos.test.notes')), modules.join(' | '));
  await shot('e2e_10_settings_modules');

  // Graphical library declarations use the same editable canvases as programs. These sources are
  // created through the real library route, then opened from Project View so the screenshot covers
  // the persisted FC/FB path rather than an isolated component fixture.
  {
    const graphicalSource = (name, pouType, body) => `<?xml version="1.0" encoding="utf-8"?>
<project xmlns="http://www.plcopen.org/xml/tc6_0201" xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <fileHeader companyName="" productName="MythOS" productVersion="1" creationDateTime="2026-12-30T00:00:00Z"/>
  <contentHeader name="${name}"><coordinateInfo><ld><scaling x="1" y="1"/></ld><fbd><scaling x="1" y="1"/></fbd><sfc><scaling x="1" y="1"/></sfc></coordinateInfo></contentHeader>
  <types><dataTypes/><pous><pou name="${name}" pouType="${pouType}"><interface/><body>${body}</body></pou></pous></types>
</project>`;
    const sources = [
      ['CanvasFcLd', 'function', '<LD><leftPowerRail localId="1"><position x="0" y="0"/><connectionPointOut/></leftPowerRail><contact localId="2"><position x="100" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><connectionPointOut/><variable>Enable</variable></contact><coil localId="3"><position x="220" y="0"/><connectionPointIn><connection refLocalId="2"/></connectionPointIn><connectionPointOut/><variable>CanvasFcLd</variable></coil><rightPowerRail localId="4"><position x="340" y="0"/><connectionPointIn><connection refLocalId="3"/></connectionPointIn></rightPowerRail></LD>', 'ld'],
      ['CanvasFbFbd', 'functionBlock', '<FBD><inVariable localId="1"><position x="0" y="0"/><connectionPointOut/><expression>Enable</expression></inVariable><outVariable localId="2"><position x="220" y="0"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><expression>Active</expression></outVariable></FBD>', 'fbd'],
      ['CanvasFbSfc', 'functionBlock', '<SFC><step localId="1" name="Start" initialStep="true"><position x="0" y="0"/><connectionPointOut formalParameter=""/><connectionPointOutAction formalParameter=""/></step><transition localId="2"><position x="0" y="120"/><connectionPointIn><connection refLocalId="1"/></connectionPointIn><connectionPointOut/><condition><inline><ST><xhtml:p><![CDATA[TRUE]]></xhtml:p></ST></inline></condition></transition></SFC>', 'sfc'],
    ];
    for (const [name, kind, body, language] of sources) {
      const response = await api(`${base}/api/v1/projects/plant_a/logic/library/${name}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: graphicalSource(name, kind, body), language }),
      });
      check(`graphical library source ${name} is persisted with ${language.toUpperCase()} metadata`, response.ok, String(response.status));
    }
    // These PUTs are made by the Node-side API client, outside the browser's event stream. Reload
    // the real workbench at the project route so its library store reads the persisted list again
    // instead of relying on a same-page event that this client did not deliver.
    await evaluate(`window.location.hash = '#/project/plant_a'; window.location.reload(); true`); await sleep(2600);
    await evaluate(`(() => { const n = document.querySelector('[data-testid="tree-library"]'); if (n && n.getAttribute('aria-expanded') !== 'true') n.click(); return true; })()`); await sleep(500);
    await treeView('pous');
    await until(`document.querySelector('[data-testid="tree-library-source"], [data-testid="tree-library-declaration"]') !== null`);
    const openSource = async (name, root, shotName) => {
      await evaluate(`(() => { const item = [...document.querySelectorAll('[data-testid="tree-library-source"], [data-testid="tree-library-declaration"][data-tree-editor]')].find((n) => n.checkVisibility() && n.textContent.includes(${JSON.stringify(name)})); if (!item) throw new Error('library source not listed: ' + ${JSON.stringify(name)}); item.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
      await sleep(1400);
      // A full reload drops the page-local __t convenience object, so this assertion uses the
      // browser DOM directly and still verifies the real mounted canvas.
      check(`${name} opens the ${root.toUpperCase()} graphical canvas`, await evaluate(`Boolean(document.querySelector('[data-testid="${root}-editor"]') && document.querySelector('[data-testid="library-graphical-editor"]'))`));
      await shot(shotName);
    };
    await openSource('CanvasFcLd', 'ld', 'e2e_graphical_library_fc_ld_canvas');
    await openSource('CanvasFbFbd', 'fbd', 'e2e_graphical_library_fb_fbd_canvas');
    await openSource('CanvasFbSfc', 'sfc', 'e2e_graphical_library_fb_sfc_canvas');
  }
  // A screen of the visual set the run never photographs is never compared: it must not pass by
  // being missed.
  const undrawn = VISUAL_SET.filter((name) => !visualsDrawn.has(name));
  check('every screen of the visual set was drawn at both target sizes, in each theme it has', undrawn.length === 0, JSON.stringify(undrawn));
  if (writingVisuals) {
    check('the visual set was compared with its pictures', false,
      `MYTHOS_E2E_VISUALS=write drew ${visualsWritten} pictures into frontend/e2e/visual/ instead: look at them, then run without it`);
  }
  // The graphical library checks reloaded Project View, including the page helpers.
  // Sign out from the Settings sidebar just as a user would.
  for (const label of ['Project', 'Settings…', 'Sign out']) {
    const button = `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)`;
    if (!(await until(`!!(${button})`, 5000))) throw new Error('Cannot reach ' + label);
    await evaluate(`(${button}).click()`);
  }
  check('signing out returns to the sign-in page', !!(await until(`!!document.querySelector('[data-testid="sign-in"]')`)));
  ws.close();
} catch (e) {
  console.log('FAIL  the script itself failed —', e.message); failures++;
} finally {
  chrome.kill('SIGKILL');
  await Promise.race([chromeGone, sleep(3000)]);
  removeOwnProfile();
}
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
