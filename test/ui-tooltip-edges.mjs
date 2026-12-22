// Runs the real Clipster frontend in Chrome with a mock Tauri bridge that
// executes the same commands the Rust backend does (real ffprobe/ffmpeg).
import { startApp, check } from './harness.mjs';

const { page, browser, server, errors } = await startApp();
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/qc-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
const sb = await page.locator('#w-scrub').boundingBox();
const info = () => page.evaluate(() => {
  const t = document.querySelector('#w-hover'); const r = t.getBoundingClientRect();
  const tail = parseFloat(getComputedStyle(t).getPropertyValue('--tail')) || 0;
  return { text: t.textContent, pillLeft: Math.round(r.left), pillRight: Math.round(r.right), tailShift: tail, tailTipX: Math.round(r.left + r.width / 2 + tail) };
});
for (const [name, x] of [['far left', sb.x + 1], ['far right', sb.x + sb.width - 1]]) {
  await page.mouse.move(x, sb.y + sb.height / 2); await page.waitForTimeout(150);
  console.log(name.padEnd(10), 'cursor x', Math.round(x), JSON.stringify(await info()));
  await page.screenshot({ path: `/tmp/hi/edge-${name.replace(' ', '')}.png`, clip: { x: Math.max(0, x - 90), y: sb.y - 50, width: 180, height: 80 } });
}
// The seek bar reaches both sides of the window: its tooltips stay inside and still point at the spot,
// the round knob stays whole, and the very first and last pixels can be grabbed.
const tip = (sel, knob) => page.evaluate(([sel, knob]) => {
  const el = document.querySelector(sel), r = el.getBoundingClientRect(), k = document.querySelector(knob).getBoundingClientRect();
  const tail = getComputedStyle(el, '::after'), cut = tail.clipPath.match(/[\d.]+px/g)?.map(parseFloat) ?? [];
  const x = r.left + r.width / 2 + (parseFloat(el.style.getPropertyValue('--tail')) || 0);
  const [, right = 0, , left = right] = cut; // inset(0 right 0 left)
  return { shown: !el.hidden, x: Math.round(x * 10) / 10, knob: Math.round((k.left + k.width / 2) * 10) / 10, inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0,
    attached: x - 16 + left >= r.left - 0.1 && x + 16 - right <= r.right + 0.1 };
}, [sel, knob]);
const time = () => page.evaluate(() => document.querySelector('#video').currentTime);
const points = (t, x) => t.shown && t.inside && t.attached && Math.abs(t.x - x) <= 1;
for (const width of [960, 1320, 1920]) {
  await page.setViewportSize({ width, height: 840 }); await page.waitForTimeout(200);
  const b = await page.locator('#w-scrub').boundingBox(), y = b.y + 10, dur = await page.evaluate(() => document.querySelector('#video').duration);
  const seen = {};
  for (const x of [0, 5, 12, 25, 40, width / 2, width - 40, width - 25, width - 12, width - 5, width - 1]) {
    await page.mouse.move(x, y); await page.waitForTimeout(40);
    const t = await tip('#w-hover', '#w-head');
    seen[x] = points(t, Math.min(Math.max(x, 8.5), width - 8.5)) || JSON.stringify(t);
  }
  check(`${width}px: the hover tooltip points at the cursor all the way to both edges`, Object.values(seen).every((v) => v === true), JSON.stringify(seen));
  const ends = [];
  for (const [x, want] of [[width - 1, dur], [0, 0]]) {
    await page.mouse.move(width / 2, y); await page.mouse.move(x, y); await page.mouse.down(); await page.waitForTimeout(400);
    const knob = await page.evaluate(() => { const r = document.querySelector('#w-head i').getBoundingClientRect(); return [r.left, r.right, r.width]; });
    await page.mouse.up(); await page.waitForTimeout(200);
    ends.push({ at: await time(), ok: Math.abs((await time()) - want) < 0.1, whole: knob[0] >= -0.5 && knob[1] <= width + 0.5 && knob[2] === 18 });
  }
  check(`${width}px: a press on the window's first and last pixel seeks to the start and the end, knob in full view`, ends.every((e) => e.ok && e.whole), JSON.stringify(ends));
  check(`${width}px: at 0:00 nothing is filled in before the knob`, (await page.evaluate(() => document.querySelector('#w-progress').getBoundingClientRect().width)) === 0);
  // A trim of the whole clip has a knob at each edge: hover them, then drag them by the window's outermost pixels
  await page.keyboard.press('t'); await page.waitForTimeout(200);
  const inset = await page.evaluate(() => { const f = document.querySelector('#w-sel').getBoundingClientRect(), t = document.querySelector('#w-track').getBoundingClientRect(); return [f.left - t.left, t.right - f.right, f.top - t.top, t.bottom - f.bottom].map((v) => Math.round(v * 10) / 10).join(); });
  check(`${width}px: a trim of the whole clip lies 4px inside the bar all round`, inset === '4,4,4,4', inset);
  const knobs = [];
  for (const [sel, x] of [['#w-h-in', 0], ['#w-h-out', width - 1]]) {
    await page.mouse.move(x, b.y + 20); await page.waitForTimeout(100);
    const t = await tip('#w-bubble', sel);
    knobs.push(points(t, t.knob) || JSON.stringify(t));
    await page.screenshot({ path: `/tmp/hi/edge-knob-${width}-${sel.slice(5)}.png`, clip: { x: x ? width - 180 : 0, y: b.y - 50, width: 180, height: 90 } });
    const to = x ? -100 : 100;
    await page.mouse.down(); await page.mouse.move(x + to, b.y + 20, { steps: 4 }); await page.waitForTimeout(100);
    const d = await tip('#w-bubble', sel); await page.mouse.up();
    knobs.push((points(d, d.knob) && Math.abs(d.knob - x - to) < 9) || JSON.stringify(d));
  }
  check(`${width}px: trim knobs at the window's edges show their time and can be dragged off them`, knobs.every((v) => v === true), knobs.join(' '));
  await page.keyboard.press('Escape'); await page.mouse.move(width / 2, 300); await page.waitForTimeout(100);
}
console.log('native title on the bar:', await page.evaluate(() => document.querySelector('#w-scrub').getAttribute('title')));
console.log('errors:', JSON.stringify(errors)); await browser.close(); server.close();
