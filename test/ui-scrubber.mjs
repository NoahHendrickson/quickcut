// The seek bar: a thin blue line with a round knob while playing, and how it morphs into a loop or a trim and back.
import { startApp, check } from './harness.mjs';

const { page, browser, server, SHOTS } = await startApp({ motion: true });
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/clipster-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
const at = async (t) => { await page.evaluate((t) => { document.querySelector('#video').currentTime = t; }, t); await page.waitForTimeout(200); };
const away = async () => { await page.mouse.move(600, 300); await page.waitForTimeout(700); };
const look = () => page.evaluate(() => {
  const $ = (q) => document.querySelector(q), box = (q) => $(q).getBoundingClientRect(), r = (x) => Math.round(x * 10) / 10;
  const s = box('#w-scrub'), d = $('#video').duration, t = (x) => r(((x - s.left) / s.width) * d);
  return { thick: r(box('#w-track').height), knob: r(box('#w-head i').width), bar: r(s.width), grab: s.height, total: r(box('#w-total').left),
    still: ['#watchbar', '#w-play', '#w-mute', '#w-time'].map((q) => Object.values(box(q).toJSON()).map(r)).join(),
    right: ['#w-total', '#w-loop-btn', '#w-trim', '#w-fullscreen'].map((q) => r(box(q).left)).join(),
    trim: [t(box('#w-h-in').left + 4.5), t(box('#w-h-out').left + 4.5)], shows: ['#w-progress', '#w-loop', '#w-sel', '#w-la', '#w-h-in'].map((q) => r(+getComputedStyle($(q)).opacity)).join(),
    blue: getComputedStyle($('#w-progress')).backgroundColor === getComputedStyle($('#w-play')).backgroundColor, loopBtn: r(+getComputedStyle($('#w-loop-btn')).opacity) };
});
/** Press a key, then read the bar on every frame until it has settled. */
const film = async (key) => {
  await page.evaluate(() => {
    window.__film = [];
    const t0 = performance.now();
    (function frame() {
      const b = (q) => document.querySelector(q).getBoundingClientRect();
      window.__film.push({ ms: performance.now() - t0, thick: b('#w-track').height, bar: b('#w-scrub').width });
      if (performance.now() - t0 < 1000) requestAnimationFrame(frame);
    })();
  });
  await page.keyboard.press(key); await page.waitForTimeout(1100);
  const f = await page.evaluate(() => window.__film), last = f.at(-1), first = f[0];
  const moving = f.filter((x) => Math.abs(x.thick - last.thick) > 0.2 && x.thick !== first.thick);
  return { ms: Math.round(moving.at(-1)?.ms ?? 0), frames: moving.length, jump: Math.max(...f.slice(1).map((x, i) => Math.abs(x.bar - f[i].bar))), slid: Math.abs(last.bar - first.bar) };
};

await at(8); await away();
const rest = await look();
check('playing: a 4px blue line, a round 14px knob, 32px to grab', rest.thick === 4 && rest.knob === 14 && rest.grab === 32 && rest.blue && rest.shows === '1,0,0,0,0', JSON.stringify(rest));
await page.locator('#watchbar').screenshot({ path: `${SHOTS}/78-scrubber-playing.png` });
const s = await page.locator('#w-scrub').boundingBox();
await page.mouse.move(s.x + s.width * 0.7, s.y + 2); await page.waitForTimeout(400);
const hover = (await look()).knob;
await page.mouse.down(); await page.mouse.move(s.x + s.width * 0.5, s.y + 30, { steps: 4 }); await page.waitForTimeout(400);
const drag = await page.evaluate(() => [document.querySelector('#w-head i').getBoundingClientRect().width, document.querySelector('#video').currentTime / document.querySelector('#video').duration]);
await page.mouse.up();
check('the knob grows on hover and while dragging, from the edge of the 32px area', hover === 16 && drag[0] === 18 && Math.abs(drag[1] - 0.5) < 0.01, JSON.stringify({ hover, drag }));

await at(8); await away();
await page.keyboard.press('x'); await page.waitForTimeout(100);
await page.click('#w-loop-btn'); await away();
const loop = await look();
check('a loop: 24px with the pin, and nothing else in the bar moves', loop.thick === 24 && loop.knob === 9 && loop.shows === '0,1,0,1,0' && loop.still === rest.still && loop.right === rest.right, JSON.stringify(loop));
await page.locator('#watchbar').screenshot({ path: `${SHOTS}/78-scrubber-loop.png` });
await page.keyboard.press('t'); await page.waitForTimeout(700);
const swapped = await look();
check('loop to trim: the same section, now blue', swapped.trim.join() === '6,8' && swapped.shows === '0,0,1,0,1', JSON.stringify(swapped));
await page.keyboard.press('Escape'); await page.waitForTimeout(700);
check('and back to the loop', (await look()).shows === '0,1,0,1,0');
let f = await film('x');
check('loop off: it morphs back over half a second', f.ms > 200 && f.ms < 600 && f.frames > 5, JSON.stringify(f));
const { trim: _, ...plain } = await look(), { trim: __, ...before } = rest;
check('the same thin line as before', JSON.stringify(plain) === JSON.stringify(before), JSON.stringify(plain));

await at(8);
f = await film('t');
const trim = await look();
check('a trim starts at the beginning and ends at the playhead', trim.trim.join() === '0,8' && trim.thick === 24 && trim.shows === '0,0,1,0,1' && trim.still === rest.still, JSON.stringify(trim));
check('over half a second, and the seek bar keeps its length', f.ms > 200 && f.ms < 600 && f.jump === 0 && trim.bar === rest.bar && trim.right === rest.right, JSON.stringify(f));
// -1s / +1s at each end
const press = async (end, by) => { await page.click(`#w-nudge-${end} [data-by="${by}"]`); await page.waitForTimeout(150); return [...(await look()).trim, Math.round((await page.evaluate(() => document.querySelector('#video').currentTime)) * 10) / 10].join(); };
const off = () => page.evaluate(() => [...document.querySelectorAll('.nudge button')].map((b) => +b.disabled).join(''));
const steps = [await off(), await press('in', 1), await press('in', 1), await press('in', -1), await press('out', 1), await press('out', -1), await press('out', -1), await off()];
check('-1s / +1s move one end by a second and show its frame', steps.join(' ') === '1000 1,8,1 2,8,2 1,8,1 1,9,9 1,8,8 1,7,7 0000', steps.join(' '));
for (let i = 0; i < 5; i++) await press('in', 1);
check('an end never goes through the other one', (await look()).trim.join() === '6,7' && (await off()) === '0110', `${(await look()).trim} ${await off()}`);
await page.locator('#watchbar').screenshot({ path: `${SHOTS}/78-scrubber-trim.png` });
await at(12); await page.keyboard.press('i'); await at(16); await page.keyboard.press('o'); await page.waitForTimeout(100);
check('I then O work past the end of the trim', (await look()).trim.join() === '12,16', JSON.stringify((await look()).trim));
await at(8);
f = await film('Escape');
check('cancelled: the same thin line and buttons again', f.jump === 0 && JSON.stringify({ ...(await look()), trim: 0 }) === JSON.stringify({ ...rest, trim: 0 }), JSON.stringify(f));

// Grabbed mid-morph, a knob goes where the pointer goes
await page.keyboard.press('t'); await page.waitForTimeout(250);
const k = await page.locator('#w-h-in').boundingBox();
await page.mouse.move(k.x + 4.5, k.y + 12); await page.mouse.down(); await page.mouse.move(k.x + 64.5, k.y + 12, { steps: 3 });
const x = await page.evaluate(() => { const r = document.querySelector('#w-h-in').getBoundingClientRect(); return r.left + 4.5; });
await page.mouse.up();
check('a knob grabbed mid-morph stays under the pointer', Math.abs(x - (k.x + 64.5)) < 2, String(x - (k.x + 64.5)));
await page.keyboard.press('Escape'); await page.keyboard.press('t'); await page.waitForTimeout(80); await page.keyboard.press('Escape'); await page.waitForTimeout(800);
check('trim on and off quickly: still back to rest', (await look()).right === rest.right && (await look()).bar === rest.bar);

await at(0); await page.keyboard.press('t'); await page.waitForTimeout(700);
const whole = await page.evaluate(() => [document.querySelector('#w-time').textContent, document.querySelector('#w-total').textContent].join()), d = await page.evaluate(() => document.querySelector('#video').duration);
check('nothing played yet: the trim is the whole clip', Math.abs((await look()).trim[1] - d) < 0.1, whole);
await browser.close(); server.close();
