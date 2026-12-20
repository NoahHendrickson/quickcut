// The update banner: top right on Home, opened from the Watch bar once a video is open, and every
// state of an update (available, downloading, restarting, failed) in both places.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startApp, check } from './harness.mjs';

const { page, browser, server, errors, commands, emit, SHOTS } = await startApp();
const V = '1.6.0';
const NOTES = 'Faster exports\nOther fixes';
const CLIPS = ['src.mp4', 'noaudio.mkv', 'multi.mp4'].map((f) => `/tmp/clipster-test/${f}`);
const stat = (p) => ({ path: p, name: path.basename(p), size: fs.statSync(p).size, modified: fs.statSync(p).mtimeMs });
let found = { version: V, notes: NOTES };
let installs = 0;
let fail; // fail(reason) ends the running install, as a lost connection would
commands.check_update = () => found;
commands.install_update = () => { installs++; return new Promise((_, reject) => { fail = reject; }); };
commands.videos_dir = () => null;
commands.folder_videos = () => [...CLIPS, ...CLIPS, ...CLIPS, ...CLIPS].map(stat);
commands.stat_videos = ({ paths }) => paths.map(stat);
commands.thumbnail = ({ path: p, height }) => {
  const out = `/tmp/clipster-demo/thumb-update-${path.basename(p)}.jpg`;
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '1', '-i', p, '-an', '-vf', `scale=-2:${height}`, '-frames:v', '1', '-update', '1', out]);
  return [out, 20];
};

const home = async (withVideos) => {
  await page.evaluate(([clips, dir]) => {
    localStorage.setItem('clipster.recent', JSON.stringify(clips));
    localStorage.setItem('clipster.settings', JSON.stringify(dir ? { homeDir: dir } : {}));
  }, withVideos ? [CLIPS, '/tmp/clipster-test'] : [[], null]);
  await page.reload();
  await page.waitForFunction(() => typeof window.__dropHandler === 'function');
  if (withVideos) await page.waitForFunction(() => document.querySelectorAll('#folder-grid img.ready').length === 12);
  if (found) await page.waitForSelector('#update-card:not([hidden])');
};
const box = (sel) => page.locator(sel).boundingBox();
const hit = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const shot = (name) => page.screenshot({ path: `${SHOTS}/update-${name}.png` });
const title = (t) => page.waitForFunction((x) => document.querySelector('#upd-title')?.textContent === x, t, { timeout: 5000 });
const amount = (t) => page.waitForFunction((x) => document.querySelector('#btn-update-amount').textContent === x, t, { timeout: 5000 });
const shown = () => page.locator('#update-card').isVisible();

// Home: where it sits, at every window size
for (const withVideos of [false, true]) {
  await home(withVideos);
  for (const [width, height] of [[960, 620], [1320, 840], [2560, 1400]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(60);
    const c = await box('#update-card');
    const inner = await page.$eval('#empty-state', (e) => e.clientWidth);
    const name = `home${withVideos ? ' with videos' : ''}, ${width}x${height}`;
    check(`${name}: 236x108, 12px from the right and 16px from the top`, c.width === 236 && c.height === 108 && c.y === 16 && c.x + c.width === inner - 12, JSON.stringify(c));
    const others = ['.empty-icon', '.empty-title', '.empty-sub', '#btn-open-empty', ...(withVideos ? ['#home-recent', '#home-folder'] : [])];
    const over = [];
    for (const s of others) if (hit(c, await box(s))) over.push(s);
    check(`${name}: covers nothing`, !over.length, over.join(' '));
    await shot(`home-${withVideos ? 'videos' : 'empty'}-${width}`);
  }
}
await page.setViewportSize({ width: 1320, height: 840 });
check('what it says', (await page.innerText('#update-card')).split(/\n+/).join(' | ') === `New version available | v${V} | Update`, await page.innerText('#update-card'));
check('release notes in its tooltip', await page.getAttribute('#update-card', 'title') === NOTES);
await page.$eval('#empty-state', (e) => e.scrollTo(0, e.scrollHeight));
const gone = await box('#update-card');
check('scrolls away with Home, off the videos', gone.y + gone.height <= 0, `bottom at ${gone.y + gone.height}`);
await shot('home-scrolled');

// Failed while scrolled out of sight: a notification says so
await page.$eval('#upd-go', (b) => b.click());
await title('Downloading update');
await page.waitForTimeout(100);
fail('connection lost');
await title('Update failed');
check('failing out of sight shows a notification', await page.isVisible('#toast') && (await page.textContent('#toast')) === 'Update failed: connection lost');

// Home: the whole update
await home(false);
await page.click('#upd-go');
await title('Downloading update');
check('downloading: starts at 0%, no button to press', await page.textContent('#upd-amount') === '0%' && await page.isHidden('#upd-go'));
await page.waitForTimeout(100);
emit('update-progress', { downloaded: 2100000, total: 5000000 });
await amount('42%');
await page.waitForTimeout(200);
const bar = [await box('#upd-bar'), await box('#upd-bar > div')];
check('the bar follows', Math.abs(bar[1].width / bar[0].width - 0.42) < 0.01);
await shot('home-downloading');
emit('update-progress', { downloaded: 3100000, total: null });
await amount('3 MB');
check('size unknown: how much so far, no bar', await page.isHidden('#upd-bar'));
emit('update-progress', { downloaded: 5000000, total: 5000000 });
await title('Restarting…');
await page.waitForTimeout(200);
await shot('home-restarting');
const n = installs;
fail('error sending request for url (https://github.com/NoahHendrickson/quickcut/releases/download/v1.6.0/Clipster_1.6.0_x64-setup.exe): operation timed out, and then some more text that is cut');
await title('Update failed');
const f = [await box('#update-card'), await page.$eval('#update-card', (e) => e.scrollWidth <= e.clientWidth)];
check('failed: a long reason wraps inside the card', f[0].width === 236 && f[1] && f[0].height < 200, `${f[0].height}px high`);
check('failed on screen: no second notice', await page.isHidden('#toast'));
await shot('home-failed');
check('Try again', await page.textContent('#upd-go') === 'Try again');
await page.click('#upd-go');
await title('Downloading update');
await page.waitForTimeout(100);
check('tries again', installs === n + 1);

// Opening a video in the middle of it: the bar carries on
const open = async () => {
  await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), CLIPS[0]);
  await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
  await page.waitForTimeout(100);
};
await open();
emit('update-progress', { downloaded: 600000, total: 5000000 });
await amount('12%');
check('video open while updating: progress in the bar, no card over the video', await page.isVisible('#btn-update-amount') && !(await shown()));

// Watch
await home(false);
await open();
check('watching: no card, a button in the bar', !(await shown()) && await page.isVisible('#btn-update'));
check('the button is as big as its neighbours', (await box('#btn-update')).height === 36 && (await box('#btn-update')).width === 36);
for (const w of [960, 1320, 2560]) {
  await page.setViewportSize({ width: w, height: w === 960 ? 620 : 840 });
  await page.click('#btn-update');
  const [c, b] = [await box('#update-card'), await box('#watchbar')];
  check(`${w}px: the button opens the card above the bar, inside the window`, c.y >= 0 && c.y + c.height <= b.y && c.x >= 8 && c.x + c.width <= w - 8 && c.height === 108, JSON.stringify(c));
  await shot(`watch-open-${w}`);
  await page.click('#btn-update');
  check(`${w}px: and closes it`, !(await shown()));
}
await page.setViewportSize({ width: 1320, height: 840 });
await shot('watch');
await page.click('#btn-update');
await page.keyboard.press('Escape');
check('Esc closes it', !(await shown()));
await page.click('#btn-update');
await page.keyboard.press('Space');
await page.waitForFunction(() => !document.querySelector('#video').paused);
await page.waitForTimeout(50);
check('playing closes it', !(await shown()));
await page.keyboard.press('Space');
await page.click('#btn-update');
await page.keyboard.press('t');
check('trimming closes it', !(await shown()) && await page.evaluate(() => document.body.classList.contains('quicktrim')));
await shot('trim');
await page.keyboard.press('Escape');
await page.click('#btn-update');
await page.keyboard.press('e');
check('editing closes it, and shows no update button', !(await shown()) && !(await page.locator('#btn-update').isVisible()));
await shot('edit');
await page.keyboard.press('w');
await page.click('#btn-update');
await page.click('#upd-go');
check('Update in the card: off the video, progress in the bar', !(await shown()) && await page.textContent('#btn-update-amount') === '0%');
await page.waitForTimeout(100);
const seek = (await box('#w-scrub')).width;
emit('update-progress', { downloaded: 2100000, total: 5000000 });
await amount('42%');
await shot('watch-downloading');
await page.setViewportSize({ width: 960, height: 620 });
const over960 = await page.$eval('#watchbar', (e) => e.scrollWidth - e.clientWidth);
check('960px: the bar still fits while downloading', over960 <= 0, `${over960}px over`);
await shot('watch-downloading-960');
await page.setViewportSize({ width: 1320, height: 840 });
emit('update-progress', { downloaded: 5000000, total: 5000000 });
await amount('100%');
check('the seek bar keeps its length from 0% to 100%', (await box('#w-scrub')).width === seek);
fail('connection lost');
await page.waitForSelector('#btn-update[data-state="failed"]');
check('failed while watching: a notification, not a card', !(await shown()) && await page.textContent('#toast') === 'Update failed: connection lost');
await page.click('#btn-update');
check('the card has the reason and Try again', (await page.innerText('#update-card')).split(/\n+/).join(' | ') === 'Update failed | connection lost | Try again');
await shot('watch-failed');
await page.keyboard.press('Escape');

// Check for updates, in the shortcuts dialog
await page.keyboard.press('Shift+?');
await page.click('#btn-check-update');
await page.waitForFunction((v) => document.querySelector('#update-status').textContent === `Version ${v} is available`, V);
check('checking again clears the failure', await page.getAttribute('#btn-update', 'data-state') === 'available');
found = null;
await page.click('#btn-check-update');
await page.waitForFunction(() => document.querySelector('#update-status').textContent === "You're up to date");
check('nothing new: no button', await page.locator('#btn-update').isHidden());
await home(false);
await page.waitForTimeout(200);
check('nothing new: no card on Home', !(await shown()));

console.log('errors:', JSON.stringify(errors));
await browser.close();
server.close();
