// Runs the real QuickCut frontend in Chrome with a mock Tauri bridge that
// executes the same commands the Rust backend does (real ffprobe/ffmpeg).
// Button heights in the Watch bar and the editor's top row, and the bundled typeface.
import { startApp, check } from './harness.mjs';

const { page, browser, server, SHOTS } = await startApp();
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/qc-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
await page.mouse.move(600, 300); await page.waitForTimeout(300);

// Every button, as rendered (the time label is clickable text, not a button you'd see)
const heights = (row) => page.evaluate((row) => [...document.querySelectorAll(`${row} button:not(.pb-time)`)].filter((b) => b.offsetParent)
  .map((b) => [b.id, b.getBoundingClientRect().height]), row);
const same = async (name, row) => {
  const all = await heights(row);
  check(`${name}: every button is 32px tall`, all.length > 1 && all.every(([, h]) => h === 32), all.map(([id, h]) => `${id} ${h}`).join(', '));
};

// The fonts each text is really drawn with: the app's own files, not copies installed on this computer
const cdp = await page.context().newCDPSession(page);
await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
const bundled = async (sel, family) => {
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: sel });
  const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
  check(`${sel} is drawn in the bundled ${family}`, fonts.length === 1 && fonts[0].isCustomFont && fonts[0].familyName === family, JSON.stringify(fonts.map((f) => [f.familyName, f.isCustomFont])));
};

// A running time keeps its place: same width and same position for every digit
const steady = async (name, sel, next) => {
  const seen = new Set();
  for (const t of [0.5, 1.11, 4.44, 7.77, 8.88, 11.11, 18.48]) {
    await page.evaluate((t) => { document.querySelector('#video').currentTime = t; }, t); await page.waitForTimeout(150);
    seen.add(await page.evaluate(([sel, next]) => { const b = document.querySelector(sel).getBoundingClientRect(); return [b.left, b.width, document.querySelector(next).getBoundingClientRect().left].map((x) => x.toFixed(1)).join(' '); }, [sel, next]));
  }
  check(`${name}: the running time doesn't move anything`, seen.size === 1, [...seen].join(' | '));
};

await same('Watch', '#watchbar');
await bundled('#w-loop-btn', 'Cinnabar Interface');
await bundled('#w-time', 'Cinnabar Interface Mono');
await steady('Watch', '#w-time', '#w-scrub');
await page.click('#w-time'); await page.waitForTimeout(100);
await steady('Watch, frame numbers', '#w-time', '#w-scrub');
await page.click('#w-time');
await page.keyboard.press('t'); await page.waitForTimeout(200);
await same('Quick trim', '#watchbar');
await page.keyboard.press('Escape');
await page.keyboard.press('e'); await page.waitForTimeout(400);
await same('Edit', '#ed-head');
await bundled('#e-back', 'Cinnabar Interface');
await steady('Edit', '#time-current', '#time-total');
await page.screenshot({ path: `${SHOTS}/95-type-edit.png` });
await browser.close(); server.close();
