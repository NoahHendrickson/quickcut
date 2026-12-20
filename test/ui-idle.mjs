// The frame loop that moves the playhead sleeps when nothing moves (an idle window used to
// redraw at the display's refresh rate forever), and wakes for playback, seeks and input.
import { startApp, check } from './harness.mjs';

const { page, browser, server, errors } = await startApp();
// Count animation frames the page asks for, from here on.
await page.evaluate(() => {
  window.__frames = 0;
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (f) => { window.__frames++; return raf(f); };
});
const framesIn = async (ms) => {
  const a = await page.evaluate(() => window.__frames);
  await page.waitForTimeout(ms);
  return (await page.evaluate(() => window.__frames)) - a;
};
const shown = () => page.evaluate(() => document.querySelector('#time-current').textContent);

await page.waitForTimeout(1500);
check('home screen: no frames while idle', (await framesIn(1000)) === 0);

await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate(() => window.__dropHandler({ payload: { type: 'drop', paths: ['/tmp/clipster-test/src.mp4'] } }));
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
await page.waitForTimeout(1500);
check('video open and paused: no frames while idle', (await framesIn(1000)) === 0);

await page.evaluate(() => document.querySelector('#video').play());
const playing = await framesIn(1000);
check('playing: a frame each refresh', playing > 20, `${playing} frames in 1 s`);
const t1 = await shown();
await page.waitForTimeout(300);
check('playing: the time moves', (await shown()) !== t1);

await page.evaluate(() => document.querySelector('#video').pause());
await page.waitForTimeout(1500);
check('paused again: asleep', (await framesIn(1000)) === 0);

// A seek while asleep still shows the new time.
await page.evaluate(() => { document.querySelector('#video').currentTime = 7.5; });
await page.waitForFunction(() => document.querySelector('#time-current').textContent.includes('7.5'), null, { timeout: 5000 })
  .then(() => check('a seek while asleep shows the new time', true), async () => check('a seek while asleep shows the new time', false, `shows ${await shown()}`));

check('no page errors', errors.length === 0, JSON.stringify(errors));
await browser.close(); server.close();
