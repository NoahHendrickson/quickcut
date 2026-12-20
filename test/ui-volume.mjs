// Runs the real Clipster frontend in Chrome with a mock Tauri bridge that
// executes the same commands the Rust backend does (real ffprobe/ffmpeg).
// The speaker on the volume button shows the level: no waves when muted, then one, two or three.
import { startApp, check } from './harness.mjs';

const { page, browser, server, errors, SHOTS } = await startApp({ dpr: 4 });
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/clipster-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });

const waves = () => page.evaluate(() => { const i = document.querySelector('#w-mute use').getAttribute('href'); return i === '#i-mute' ? 0 : document.querySelector(i).querySelectorAll('path').length; });
const set = (v) => page.evaluate((v) => { const s = document.querySelector('#w-volume'); s.value = v; s.dispatchEvent(new Event('input')); }, v);

// The levels, a third each
const got = [];
for (const v of [0, 0.02, 0.32, 0.34, 0.66, 0.68, 1]) { await set(v); got.push(await waves()); }
check('a third of the slider for each wave', got.join('') === '0112233', got.join(' '));

// Only the waves change: the speaker's own pixels are the same in all four
await page.locator('#w-mute').hover(); await page.waitForTimeout(400);
const icon = await page.locator('#w-mute svg').boundingBox();
const speakers = [], whole = [];
for (const v of [0, 0.2, 0.5, 0.9]) {
  await set(v); await page.waitForTimeout(1000);
  speakers.push((await page.screenshot({ clip: { ...icon, width: icon.width * (15 / 24) } })).toString('base64'));
  whole.push((await page.screenshot({ clip: icon })).toString('base64'));
  await page.locator('#watchbar').screenshot({ path: `${SHOTS}/78-volume-${v * 100}.png` });
}
check('the speaker stays the same in all four', new Set(speakers).size === 1 && new Set(whole).size === 4);

// Live, with the mouse still down
const bar = await page.locator('#w-volume').boundingBox(), y = bar.y + bar.height / 2;
await page.mouse.move(bar.x + bar.width - 2, y); await page.mouse.down();
const drag = [];
for (const p of [0.97, 0.5, 0.2, 0, 0.2, 0.5, 0.97]) { await page.mouse.move(bar.x + bar.width * p, y); drag.push(await waves()); }
await page.mouse.up();
check('it follows the slider while dragging', drag.join('') === '3210123', drag.join(' '));

// Keyboard and mute
await set(0.36); const keys = [await waves()];
for (const k of ['ArrowDown', 'ArrowUp', 'm', 'm']) { await page.keyboard.press(k); keys.push(await waves()); }
await page.click('#w-mute'); keys.push(await waves());
await page.click('#w-mute'); keys.push(await waves());
check('and the arrow keys, M and a click on it', keys.join('') === '2120202', keys.join(' '));

console.log('errors', errors);
await browser.close(); server.close();
