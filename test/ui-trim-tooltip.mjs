// Quick trim's -1s / +1s buttons: the time tooltip over the knob they move.
import { startApp, check } from './harness.mjs';

const { page, browser, server, SHOTS } = await startApp({ motion: true });
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/clipster-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
const at = async (t) => { await page.evaluate((t) => { document.querySelector('#video').currentTime = t; }, t); await page.waitForTimeout(200); };
const wait = (ms) => page.waitForTimeout(ms);
const btn = (end, by) => `#w-nudge-${end} [data-by="${by}"]`;
/** The tooltip: its text, how far its pointer is from each knob (px), whether it's inside the window, and the pin. */
const tip = () => page.evaluate(() => {
  const box = (q) => document.querySelector(q).getBoundingClientRect(), el = document.querySelector('#w-bubble'), r = el.getBoundingClientRect();
  const x = r.left + r.width / 2 + (parseFloat(el.style.getPropertyValue('--tail')) || 0), off = (q) => Math.round((x - box(q).left - 4.5) * 10) / 10;
  return { text: el.hidden ? null : el.innerText, in: off('#w-h-in'), out: off('#w-h-out'), inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0,
    pin: +getComputedStyle(document.querySelector('#w-head')).opacity, hover: !document.querySelector('#w-hover').hidden, trim: !document.querySelector('#w-quick-done').hidden ? 'saved' : document.body.classList.contains('quicktrim') };
});
const over = (t, end, text) => t.text === text && Math.abs(t[end]) <= 1 && t.inside && t.pin === 0 && !t.hover;
const shot = (name) => page.screenshot({ path: `${SHOTS}/79-trim-tooltip-${name}.png` });

await at(8); await page.keyboard.press('t'); await wait(700);
await page.click(btn('out', 1)); let t = await tip();
check('+1s at the end: its new time over the end knob, without the pin', over(t, 'out', '0:09.00'), JSON.stringify(t));
await shot('end');
await page.click(btn('in', 1)); t = await tip();
check('+1s at the start: over the start knob', over(t, 'in', '0:01.00'), JSON.stringify(t));
await shot('start');
const held = [];
for (let i = 2; i <= 4; i++) { await wait(700); held.push(over(await tip(), 'in', `0:0${i - 1}.00`)); await page.click(btn('in', 1)); held.push(over(await tip(), 'in', `0:0${i}.00`)); }
check('it follows the knob and stays up through more presses', held.every(Boolean), held.join());
await wait(1200); t = await tip();
check('a second after the last one it goes away and the pin is back', t.text === null && t.pin === 1, JSON.stringify(t));

// Anything that takes the playhead elsewhere ends it at once
const ends = {};
for (const key of ['Space', 'ArrowLeft', 'o', 'Escape']) {
  await page.click(btn('in', 1));
  const up = (await tip()).text;
  await page.keyboard.press(key); await wait(150); t = await tip();
  ends[key] = !!up && t.text === null && t.pin === 1;
  if (key === 'Space') { await page.keyboard.press('Space'); await wait(100); }
}
check('playing, stepping, setting an end and cancelling end it', Object.values(ends).every(Boolean), JSON.stringify(ends));

// Pressed while the bar is still morphing
await at(8); await page.keyboard.press('t'); await wait(60);
await page.click(btn('out', 1)); t = await tip();
check('pressed mid-morph: over the knob too', over(t, 'out', '0:09.00'), JSON.stringify(t));
const s = await page.locator('#w-scrub').boundingBox();
await page.mouse.move(s.x + s.width * 0.7, s.y + 16); t = await tip();
check("pointing at the bar shows that time instead", t.text === null && t.hover, JSON.stringify(t));

// From the keyboard, with the mouse resting on the bar
await page.focus(btn('in', 1));
const keys = [];
for (const k of ['Enter', 'Space', 'Enter']) { await page.keyboard.press(k); await wait(150); t = await tip(); keys.push(over(t, 'in', `0:0${keys.length + 1}.00`) ? 'ok' : JSON.stringify(t)); }
check('Enter and Space press the focused button, again and again', keys.every((k) => k === 'ok'), keys.join(' '));
await page.focus(btn('in', -1));
for (let i = 0; i < 6; i++) { await page.keyboard.press('Enter'); await wait(60); }
t = await tip();
const edge = await page.evaluate((q) => { const b = document.querySelector(q); return { focused: b === document.activeElement, dimmed: getComputedStyle(b).opacity }; }, btn('in', -1));
check('at the limit the button dims but keeps the focus, so Enter never saves', over(t, 'in', '0:00.00') && t.trim === true && edge.focused && edge.dimmed === '0.45', JSON.stringify({ ...t, ...edge }));
await page.keyboard.press('Tab');
check('and is disabled once you leave it', await page.isDisabled(btn('in', -1)));
// The mouse resting on a knob that a key then moves away
await page.focus(btn('out', -1)); await wait(1100);
const k = await page.locator('#w-h-out').boundingBox();
await page.mouse.move(k.x + 4.5, k.y + 12); await wait(100);
const hovered = (await tip()).text;
await page.keyboard.press('Enter'); await wait(300); t = await tip();
check('a knob moved out from under the mouse keeps its tooltip', hovered === '0:09.00' && over(t, 'out', '0:08.00'), JSON.stringify({ hovered, ...t }));
await page.keyboard.press('Escape');

// Both ends of the bar, in a narrow and a wide window
for (const width of [960, 1320, 1920]) {
  await page.setViewportSize({ width, height: 840 });
  await at(0); await page.keyboard.press('t'); await wait(700);
  const d = await page.evaluate(() => document.querySelector('#video').duration);
  await page.click(btn('in', 1)); await page.click(btn('in', -1)); const a = await tip();
  await shot(`${width}-first`);
  await page.click(btn('out', -1)); await page.click(btn('out', 1)); const b = await tip();
  await shot(`${width}-last`);
  check(`${width}px wide: inside the window and on the knob at the very start and end`, over(a, 'in', '0:00.00') && over(b, 'out', b.text) && Math.abs(parseFloat(b.text.slice(2)) - d) < 0.05, JSON.stringify({ a, b }));
  await page.keyboard.press('Escape'); await wait(600);
}
// Saving ends it
await at(4); await page.keyboard.press('t'); await wait(700);
await page.click(btn('out', 1)); await page.keyboard.press('Enter'); t = await tip();
check('after a click, Enter still saves, and the tooltip goes', t.text === null, JSON.stringify(t));
await page.waitForFunction(() => !document.querySelector('#w-quick-done').hidden, null, { timeout: 30000 });
await browser.close(); server.close();
