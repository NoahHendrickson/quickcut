// The Loop button loops what you just watched: it ends at the playhead and replays from its start.
import { startApp, check } from './harness.mjs';

const { page, browser, server } = await startApp();
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/clipster-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
const at = async (t) => { await page.evaluate((t) => { document.querySelector('#video').currentTime = t; }, t); await page.waitForTimeout(250); };
const st = () => page.evaluate(() => {
  const s = document.querySelector('#w-scrub').style, v = document.querySelector('#video'), r = (x) => Math.round(x * 100) / 100;
  return { on: document.body.classList.contains('looping'), a: r(s.getPropertyValue('--la') * v.duration), b: r(s.getPropertyValue('--lb') * v.duration), t: r(v.currentTime), paused: v.paused };
});
const loop = async () => { await page.click('#w-loop-btn'); await page.waitForTimeout(200); return st(); };
const off = () => page.keyboard.press('x');

// The clip is 20s, so a new loop is 2s long (a tenth of the clip, from 1 to 10s).
await at(8); let s = await loop();
check('it ends at the playhead, and the playhead goes to its start', s.on && s.a === 6 && s.b === 8 && s.t === 6 && s.paused, JSON.stringify(s));
await off(); await at(1.2); s = await loop();
check('less than that played: from 0:00', s.a === 0 && s.b === 1.2 && s.t === 0, JSON.stringify(s));
for (const t of [0, 0.3]) {
  await off(); await at(t); s = await loop();
  check(`at ${t}s there's nothing to replay: it starts at the playhead`, s.a === t && Math.abs(s.b - t - 2) < 0.011 && s.t === t, JSON.stringify(s));
}
await off(); await at(10); await page.keyboard.press('Space'); await page.waitForTimeout(500);
s = await loop();
const seen = [];
for (let i = 0; i < 12; i++) { await page.waitForTimeout(250); seen.push((await st()).t); }
check('while playing it keeps playing, round and round', !s.paused && Math.abs(s.b - s.a - 2) < 0.02 && s.b > 10.3 && seen.every((t) => t >= s.a - 0.05 && t <= s.b + 0.1) && seen.some((t, i) => i && t < seen[i - 1]), JSON.stringify({ ...s, seen }));
await page.keyboard.press('Space'); await off();

await at(19.5); await page.keyboard.press('Space');
await page.waitForFunction(() => document.querySelector('#video').ended, null, { timeout: 10000 });
s = await loop();
check('when the clip has ended it replays the last part', s.a === 18 && s.b === 20 && !s.paused, JSON.stringify(s));
await page.waitForTimeout(2600); s = await st();
check('and keeps looping at the very end', !s.paused && s.t >= 18 && s.t < 19.9, JSON.stringify(s));
await page.keyboard.press('Space'); await off();

// The ends you set yourself
await at(9); await page.keyboard.press('i'); await page.waitForTimeout(150); s = await st();
check('I still starts a loop at the playhead, which stays there', s.a === 9 && s.b === 11 && s.t === 9, JSON.stringify(s));
await off(); await at(9); await page.keyboard.press('o'); await page.waitForTimeout(150); s = await st();
check('O still ends one there, and the playhead stays', s.a === 7 && s.b === 9 && s.t === 9, JSON.stringify(s));
await browser.close(); server.close();
