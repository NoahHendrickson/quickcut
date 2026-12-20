// Runs the real Clipster frontend in Chrome with a mock Tauri bridge that
// executes the same commands the Rust backend does (real ffprobe/ffmpeg).
// Button heights in the Watch bar and the editor's top row, and the bundled typeface.
import { startApp, check } from './harness.mjs';

const { page, browser, server, SHOTS } = await startApp();
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/clipster-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
await page.mouse.move(600, 300); await page.waitForTimeout(300);

// Every button, as rendered (the time label is clickable text, not a button you'd see)
const heights = (row) => page.evaluate((row) => [...document.querySelectorAll(`${row} button:not(.pb-time)`)].filter((b) => b.offsetParent)
  .map((b) => [b.id, b.getBoundingClientRect().height]), row);
const same = async (name, row, px) => {
  const all = await heights(row);
  check(`${name}: every button is ${px}px tall`, all.length > 1 && all.every(([, h]) => h === px), all.map(([id, h]) => `${id} ${h}`).join(', '));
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

await same('Watch', '#watchbar', 36);
check('Watch: 80px bar, 4px seek bar, 24px volume slider', await page.evaluate(() => ['#watchbar', '#w-track', '.pb-vol .range-track'].map((q) => document.querySelector(q).getBoundingClientRect().height).join()) === '80,4,24');
check('Watch: play, the skips, ... and mute are separate buttons, 8px apart', await page.evaluate(() => {
  const r = ['#w-play', '#w-back10', '#w-back5', '#w-fwd5', '#w-fwd10', '#w-more', '#w-mute'].map((q) => document.querySelector(q).getBoundingClientRect());
  return r.slice(1).every((b, i) => Math.abs(b.left - r[i].right - 8) < 0.1);
}));
await bundled('#w-loop-btn', 'Cinnabar Interface');
await bundled('#w-time', 'Cinnabar Interface'); // not the Mono: its 0 has a slash
await steady('Watch', '#w-time', '#w-scrub');
await page.click('#w-time'); await page.waitForTimeout(100);
await steady('Watch, frame numbers', '#w-time', '#w-scrub');
await page.click('#w-time');

// Rest, hover, held down, menu open: only the fill changes, and no state looks like another
const look = async () => { await page.waitForTimeout(250); return page.evaluate(() => { const c = getComputedStyle(document.querySelector('#w-more')); return { fill: c.backgroundColor, edge: `${c.border} ${c.boxShadow}` }; }); };
await page.mouse.move(600, 300); const rest = await look();
await page.hover('#w-more'); const hover = await look();
await page.mouse.down(); const held = await look();
await page.mouse.up(); const openHover = await look();
await page.mouse.move(600, 300); const open = await look();
await page.keyboard.press('Escape');
check('... button: held down and open share one fill, unlike rest and hover', held.fill === open.fill && open.fill === openHover.fill && new Set([rest.fill, hover.fill, open.fill]).size === 3, [rest, hover, held, open].map((l) => l.fill).join(' | '));
check('... button: same border and shadow in every state, no inner shadow', [hover, held, open].every((l) => l.edge === rest.edge) && !rest.edge.includes('inset'), rest.edge);

await page.keyboard.press('t'); await page.waitForTimeout(200);
await same('Quick trim', '#watchbar', 36);
await page.keyboard.press('Escape');
await page.keyboard.press('e'); await page.waitForTimeout(400);
await same('Edit', '#ed-head', 32);
await bundled('#e-back', 'Cinnabar Interface');
await steady('Edit', '#time-current', '#time-total');
await page.screenshot({ path: `${SHOTS}/95-type-edit.png` });
await browser.close(); server.close();
