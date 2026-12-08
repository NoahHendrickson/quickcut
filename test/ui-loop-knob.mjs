// Runs the real QuickCut frontend in Chrome with a mock Tauri bridge that
// executes the same commands the Rust backend does (real ffprobe/ffmpeg).
import { startApp, check } from './harness.mjs';

const { page, browser, server, errors, SHOTS } = await startApp();
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/qc-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
// Where the pin is (px): from each end's knob, and from where its time belongs on the bar
const geo = (a = '#w-la', b = '#w-lb') => page.evaluate(([a, b]) => {
  const mid = (q) => { const r = document.querySelector(q).getBoundingClientRect(); return r.left + r.width / 2; };
  const h = document.querySelector('#w-head').getBoundingClientRect(), knob = document.querySelector(`${a} i`).getBoundingClientRect();
  const s = document.querySelector('#w-scrub').getBoundingClientRect(), v = document.querySelector('#video');
  const round = (x) => Math.round(x * 10) / 10;
  return { fromStart: round(mid('#w-head') - mid(a)), fromEnd: round(mid('#w-head') - mid(b)), offTime: round(mid('#w-head') - s.left - (v.currentTime / v.duration) * s.width),
    level: round(h.bottom - knob.bottom), behind: +getComputedStyle(document.querySelector('#w-head')).zIndex < +getComputedStyle(document.querySelector(a)).zIndex };
}, [a, b]);
const at = async (t) => { await page.evaluate((t) => { document.querySelector('#video').currentTime = t; }, t); await page.waitForTimeout(120); };
/** The pin rises out of each knob, is always at its exact time (so no jumps), and its head can be dragged off a knob. */
const pin = async (name, a, b, start, end) => {
  await at(start); let g = await geo(a, b);
  check(`${name}: at the start the pin rises out of the knob`, Math.abs(g.fromStart) <= 0.5 && Math.abs(g.level) <= 0.5 && g.behind, JSON.stringify(g));
  await page.locator('#watchbar').screenshot({ path: `${SHOTS}/77-pin-${name}-start.png` });
  await at(end); g = await geo(a, b);
  check(`${name}: at the end too`, Math.abs(g.fromEnd) <= 0.5, JSON.stringify(g));
  await page.locator('#watchbar').screenshot({ path: `${SHOTS}/77-pin-${name}-end.png` });
  const off = [];
  for (let t = start - 0.4; t <= start + 0.4; t += 0.08) { await at(t); off.push((await geo(a, b)).offTime); }
  check(`${name}: the pin moves past a knob without a jump`, off.every((x) => Math.abs(x) <= 0.5), off.join(' '));
  await at(start);
  const knobs = () => page.evaluate(([a, b]) => [a, b].map((q) => Math.round(document.querySelector(q).getBoundingClientRect().left * 10)).join(), [a, b]);
  const before = await knobs();
  const h = await page.locator('#w-head').boundingBox();
  await page.mouse.move(h.x + 6, h.y + 3); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(150);
  const still = Math.abs((await page.evaluate(() => document.querySelector('#video').currentTime)) - start) < 0.02;
  await page.mouse.down(); await page.mouse.move(h.x + 46, h.y + 3, { steps: 5 }); await page.waitForTimeout(150); await page.mouse.up();
  g = await geo(a, b);
  check(`${name}: dragging the pin's head moves the pin, not the knob`, still && Math.abs(g.fromStart - 40) <= 1 && (await knobs()) === before, JSON.stringify({ still, ...g }));
  const k = await page.locator(a).boundingBox();
  await at(start); await page.mouse.move(k.x + k.width / 2, k.y + k.height / 2); await page.mouse.down(); await page.mouse.move(k.x + k.width / 2 - 20, k.y + k.height / 2, { steps: 5 }); await page.mouse.up(); await page.waitForTimeout(150);
  check(`${name}: dragging the knob under the pin moves the knob`, (await knobs()) !== before);
  await page.mouse.move(600, 300);
};
await page.evaluate(() => { document.querySelector('#video').currentTime = 4; }); await page.waitForTimeout(250);
await page.mouse.move(600, 300); await page.click('#w-loop-btn'); await page.waitForTimeout(150);
console.log('loop starts at the playhead (4s):', JSON.stringify(await geo()));
const sb = await page.locator('#w-scrub').boundingBox(); const lb = await page.locator('#w-lb').boundingBox();
const dur = await page.evaluate(() => document.querySelector('#video').duration);
await page.mouse.move(lb.x + lb.width / 2, lb.y + lb.height / 2); await page.mouse.down();
await page.mouse.move(sb.x + (6 / dur) * sb.width, lb.y + lb.height / 2, { steps: 6 }); await page.mouse.up(); await page.waitForTimeout(200);
console.log('end dragged to', (await page.evaluate(() => document.querySelector('#video').currentTime)).toFixed(3) + 's (playhead there):', JSON.stringify(await geo()));
await page.mouse.move(600, 300);
await page.screenshot({ path: '/tmp/hi/tuck.png', clip: { x: sb.x - 40, y: sb.y - 30, width: 360, height: 80 } });
await page.evaluate(() => { document.querySelector('#video').currentTime = 5; }); await page.waitForTimeout(250);
console.log('playhead in the middle (5s):', JSON.stringify(await geo()));
await page.screenshot({ path: '/tmp/hi/tuck2.png', clip: { x: sb.x - 40, y: sb.y - 30, width: 360, height: 80 } });
await pin('loop', '#w-la', '#w-lb', 4, 6);
await page.click('#w-loop-btn'); await page.waitForTimeout(150); await page.mouse.move(600, 300);
check('loop off: a round 14px knob again', await page.evaluate(() => { const r = document.querySelector('#w-head i').getBoundingClientRect(), t = document.querySelector('#w-track').getBoundingClientRect(); return r.width === 14 && r.height === 14 && t.height === 4 && r.top + 7 === t.top + 2; }));
await page.screenshot({ path: '/tmp/hi/tuck3.png', clip: { x: sb.x - 40, y: sb.y - 30, width: 360, height: 80 } });
await page.keyboard.press('t'); await page.waitForTimeout(200);
await at(5); await page.keyboard.press('i'); await at(9); await page.keyboard.press('o'); await page.waitForTimeout(150);
await pin('trim', '#w-h-in', '#w-h-out', 5, 9);
console.log('errors:', JSON.stringify(errors)); await browser.close(); server.close();
