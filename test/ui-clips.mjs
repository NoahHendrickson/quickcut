// Clips: the other videos in the open one's folder. Swipe sideways on the video (touchpad wheel or a
// finger), the arrows at its edges, PgUp / PgDn, and the tray (C) that shows them all.
import fs from 'node:fs';
import { startApp, check } from './harness.mjs';

const DIR = '/tmp/clipster-clips';
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
fs.copyFileSync('/tmp/clipster-test/src.mp4', `${DIR}/A clip.mp4`);
fs.copyFileSync('/tmp/clipster-test/noaudio.mkv', `${DIR}/b clip.mkv`);
fs.copyFileSync('/tmp/clipster-test/sync.mp4', `${DIR}/C clip.mp4`);
fs.writeFileSync(`${DIR}/C clip_edit.clipster-tmp.mp4`, 'half-written export');
fs.writeFileSync(`${DIR}/notes.txt`, 'not a video');

const { page, browser, server, SHOTS } = await startApp();
const open = () => page.evaluate(() => document.title.split(' · ')[0]);
const playing = () => page.evaluate(() => !document.querySelector('#video').paused);
const waitFor = (name) => page.waitForFunction((n) => document.title.startsWith(`${n} · `) && document.querySelector('#video').readyState >= 2, name, { timeout: 20000 });
const settle = () => page.waitForTimeout(450); // the slide out and in, and the end of a wheel gesture
// Two fingers sideways on a touchpad: a quick run of wheel events with deltaX (> 0: swiping left)
const swipe = async (dir) => { for (let i = 0; i < 8; i++) await page.mouse.wheel(dir * 50, 0); };

await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), `${DIR}/b clip.mkv`);
await waitFor('b clip.mkv');
await page.waitForFunction(() => document.querySelector('#clip-next').classList.contains('can'), null, { timeout: 10000 });
check('the middle clip has a previous and a next one', await page.evaluate(() => ['#clip-prev', '#clip-next'].every((s) => document.querySelector(s).classList.contains('can'))));

// The arrows only show near their edge
const box = await page.evaluate(() => { const r = document.querySelector('#stage').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
const cy = box.y + box.h / 2;
await page.mouse.move(box.x + box.w / 2, cy); await page.waitForTimeout(300);
const shown = (s) => page.evaluate((s) => getComputedStyle(document.querySelector(s)).opacity === '1', s);
check('mouse in the middle: no arrows', !(await shown('#clip-prev')) && !(await shown('#clip-next')));
await page.mouse.move(box.x + box.w - 40, cy); await page.waitForTimeout(300);
check('mouse near the right edge: the next arrow', (await shown('#clip-next')) && !(await shown('#clip-prev')));
check('its tooltip names the next clip', (await page.getAttribute('#clip-next', 'title')).includes('C clip.mp4'));
await page.screenshot({ path: `${SHOTS}/80-clip-arrow.png` });

// Two fingers sideways on a touchpad: wheel events with deltaX
await page.mouse.move(box.x + box.w / 2, cy);
await swipe(1);
await waitFor('C clip.mp4'); await settle();
check('swiping left opens the next clip', (await open()) === 'C clip.mp4');
check('... and plays it', await playing());
await swipe(1);
await settle();
check('past the last clip: it stays', (await open()) === 'C clip.mp4');
check('... and says so', await page.evaluate(() => !document.querySelector('#toast').hidden && /last clip/.test(document.querySelector('#toast').textContent)));
check('... and the picture springs back', await page.evaluate(() => !document.querySelector('#vframe').style.translate));
// Up / down still zooms the picture, and never changes clip
for (let i = 0; i < 3; i++) await page.mouse.wheel(4, -80);
await settle();
check('scrolling up zooms in, on the same clip', (await open()) === 'C clip.mp4' && await page.evaluate(() => document.body.classList.contains('magnified')));
await swipe(-1);
await settle();
check('zoomed in: a sideways swipe does nothing', (await open()) === 'C clip.mp4');
await page.keyboard.press('0');
await page.mouse.wheel(1, -2); // a little vertical jitter first (S2)
await swipe(-1);
await waitFor('b clip.mkv'); await settle();
check('swiping right (after a little vertical jitter) opens the previous clip, unzoomed', (await open()) === 'b clip.mkv' && await page.evaluate(() => !document.body.classList.contains('magnified')));

await page.keyboard.press('PageUp');
await waitFor('A clip.mp4'); await settle();
check('PgUp: the previous clip, playing', (await open()) === 'A clip.mp4' && await playing());
check('the first clip has no previous arrow', await page.evaluate(() => !document.querySelector('#clip-prev').classList.contains('can')));

// A finger on a touch screen
const cdp = await page.context().newCDPSession(page);
const touch = async (type, x) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: cy }] });
const cx = box.x + box.w / 2;
await touch('touchStart', cx);
for (let dx = 20; dx <= 200; dx += 20) await touch('touchMove', cx - dx);
await touch('touchEnd');
await waitFor('b clip.mkv'); await settle();
check('a finger swiping left: the next clip', (await open()) === 'b clip.mkv');
await page.keyboard.press('Space'); // pause
await touch('touchStart', cx); await touch('touchMove', cx - 30); await touch('touchEnd');
await settle();
check('a short swipe: same clip, picture back in place', (await open()) === 'b clip.mkv' && await page.evaluate(() => !document.querySelector('#vframe').style.translate));

// The arrow
await page.mouse.move(box.x + box.w - 40, cy); await page.waitForTimeout(300);
await page.click('#clip-next');
await waitFor('C clip.mp4'); await settle();
check('clicking the next arrow opens the next clip', (await open()) === 'C clip.mp4');

// The tray
await page.mouse.move(box.x + box.w / 2, box.y + 60);
await page.keyboard.press('c'); await page.waitForTimeout(300);
await page.waitForFunction(() => document.querySelectorAll('#clips-row img.ready').length === 3, null, { timeout: 20000 });
const tray = await page.evaluate(() => ({
  open: document.querySelector('#clips').classList.contains('open'),
  names: [...document.querySelectorAll('#clips-row .vname')].map((n) => n.textContent),
  current: document.querySelector('#clips-row .vcard.current .vname')?.textContent,
  count: document.querySelector('#clips-count').textContent,
  folder: document.querySelector('#clips-folder').textContent,
  pressed: document.querySelector('#w-clips').getAttribute('aria-expanded'),
}));
check('C opens the tray', tray.open && tray.pressed === 'true', JSON.stringify(tray));
check('it lists the folder\'s videos by name, without half-written exports', JSON.stringify(tray.names) === JSON.stringify(['A clip.mp4', 'b clip.mkv', 'C clip.mp4']), JSON.stringify(tray.names));
check('the open clip is marked', tray.current === 'C clip.mp4' && tray.count === '3 of 3' && tray.folder === 'clipster-clips', JSON.stringify(tray));
await page.screenshot({ path: `${SHOTS}/81-clips-tray.png` });
await page.click('#clips-row .vcard:first-child');
await waitFor('A clip.mp4'); await settle();
check('the picked card lets go of the focus, so Space plays / pauses', await page.evaluate(() => !document.activeElement?.closest('.vcard')));
check('picking a clip opens it, and the tray stays open on it', (await open()) === 'A clip.mp4' && await page.evaluate(() => document.querySelector('#clips').classList.contains('open')
  && document.querySelector('#clips-row .vcard.current .vname').textContent === 'A clip.mp4' && document.querySelector('#clips-count').textContent === '1 of 3'));
await page.keyboard.press('Escape'); await page.waitForTimeout(300);
check('Esc closes the tray', await page.evaluate(() => !document.querySelector('#clips').classList.contains('open') && document.querySelector('#clips').inert));
await page.click('#w-clips'); await page.waitForTimeout(300);
check('the button opens it too', await page.evaluate(() => document.querySelector('#clips').classList.contains('open')));
await page.click('#clips-close'); await page.waitForTimeout(300);
check('... and its X closes it', await page.evaluate(() => !document.querySelector('#clips').classList.contains('open')));

// In full screen the tray sits above the bar
await page.keyboard.press('f'); await page.keyboard.press('c'); await page.waitForTimeout(400);
check('full screen: the tray is above the bar', await page.evaluate(() => document.querySelector('#clips').getBoundingClientRect().bottom <= document.querySelector('#watchbar').getBoundingClientRect().top));
await page.screenshot({ path: `${SHOTS}/82-clips-tray-fullscreen.png` });
await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await page.waitForTimeout(300);

// A quick trim in progress doesn't get swiped away
await page.keyboard.press('t');
await page.mouse.move(box.x + box.w / 2, cy);
await swipe(1);
await page.keyboard.press('PageDown');
await settle();
check('during a quick trim the next arrow is off', await page.evaluate(() => document.querySelector('#clip-next').disabled && !document.querySelector('#clip-next').classList.contains('can')));
check('during a quick trim, swipes and PgDn stay on the clip', (await open()) === 'A clip.mp4' && await page.evaluate(() => document.body.classList.contains('quicktrim')));
await page.keyboard.press('Escape');

// Edit mode: no arrows, no tray
await page.keyboard.press('e'); await page.keyboard.press('c'); await page.waitForTimeout(300);
check('Edit: no arrows and no tray', await page.evaluate(() => !document.querySelector('#clip-next').classList.contains('can') && !document.querySelector('#clips').classList.contains('open')));

await browser.close(); server.close();
