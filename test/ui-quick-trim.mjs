// Runs the real Clipster frontend in Chrome with a mock Tauri bridge that
// executes the same commands the Rust backend does (real ffprobe/ffmpeg).
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { startApp, check } from './harness.mjs';

const { page, browser, server, errors, commands, SHOTS } = await startApp();
const st = () => page.evaluate(() => {
  const v = document.querySelector('#video');
  return {
    quick: document.body.classList.contains('quicktrim'),
    info: `${document.querySelector('#w-time').textContent} → ${document.querySelector('#w-total').textContent}`,
    knobGap: (() => { const k = document.querySelector('#w-h-in').getBoundingClientRect(); const h = document.querySelector('#w-head').getBoundingClientRect(); return Math.round((h.left + h.width / 2) - k.right); })(),
    // Vertical centres (px): the line and the knobs should agree, and both time labels with the buttons
    centres: ['#w-track', '#w-h-in', '#w-time', '#w-total', '#w-play'].map((q) => { const r = document.querySelector(q).getBoundingClientRect(); return Math.round((r.top + r.height / 2) * 10) / 10; }),
    barH: Math.round(document.querySelector('#watchbar').getBoundingClientRect().height),
    t: Number(v.currentTime.toFixed(3)), paused: v.paused,
    saved: document.querySelector('#w-quick-done').hidden ? null : document.querySelector('#w-saved-name').textContent,
    trimButton: document.querySelector('#w-trim').offsetParent !== null,
  };
});
const log = async (l) => console.log(l.padEnd(20), JSON.stringify(await st()));
const scrubBox = async () => page.locator('#w-scrub').boundingBox();
const dragTo = async (sel, frac, shot) => {
  const h = await page.locator(sel).boundingBox();
  const sb = await scrubBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  // The knob is centred on its time.
  await page.mouse.move(sb.x + sb.width * frac, h.y + h.height / 2, { steps: 8 });
  await page.waitForTimeout(250);
  if (shot) await page.screenshot({ path: `${SHOTS}/${shot}.png` });
  await page.mouse.up();
  await page.waitForTimeout(250);
};
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/qc-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
await page.waitForTimeout(300);
await log('watch');
await page.click('#w-trim');
await page.waitForTimeout(200);
await log('quick trim open');
{
  const { centres: [line, knob, ...row], barH } = await st();
  check('the line and its knobs are level, and so are the labels and the buttons below', line === knob && row.every((y) => y === row[0]) && line < row[0] && barH === 96, JSON.stringify({ line, knob, row, barH }));
}
await dragTo('#w-h-in', 0.27, '63-quick-trim-drag');
await log('dragged start');
const startT = await page.evaluate(() => document.querySelector('#video').currentTime); // the knob's exact (frame) time
// Hover the start handle: tooltip with its time (and where the lossless cut starts)
{
  const h = await page.locator('#w-h-in').boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2); await page.waitForTimeout(200);
  console.log('hover start handle  ', JSON.stringify(await page.evaluate(() => ({ shown: !document.querySelector('#w-bubble').hidden, text: document.querySelector('#w-bubble').innerText.replace(/\n/g, ' | ') }))));
  await page.screenshot({ path: `${SHOTS}/66-trim-tooltip.png` });
}
await dragTo('#w-h-out', 0.35);
await log('dragged end');
await page.mouse.move(5, 5);
await page.screenshot({ path: `${SHOTS}/64-quick-trim.png` });
// The selection is the Trim button's blue, with white knobs; the playhead crosses it in white
{
  const at = await page.evaluate(() => document.querySelector('#video').currentTime);
  await page.evaluate(() => { document.querySelector('#video').currentTime = 6; }); await page.waitForTimeout(250);
  await page.locator('#watchbar').screenshot({ path: `${SHOTS}/64-playhead-inside.png` });
  const look = await page.evaluate(() => {
    const c = (q) => getComputedStyle(document.querySelector(q));
    return { sel: c('#w-sel').backgroundColor, gradient: c('#w-sel').backgroundImage, button: c('#w-trim-save').backgroundColor, knobs: [c('#w-h-in i').backgroundColor, c('#w-h-out i').backgroundColor], seek: c('#w-progress').backgroundColor };
  });
  check('trim selection: the same solid blue as the button, white knobs', look.sel === look.button && look.gradient === 'none' && look.knobs.every((k) => k === 'rgb(255, 255, 255)'), JSON.stringify(look));
  await page.evaluate((t) => { document.querySelector('#video').currentTime = t; }, at); await page.waitForTimeout(250);
}
await page.keyboard.press('Space');
await page.waitForTimeout(400);
await log('playing selection');
await page.waitForTimeout(2200);
await log('after review');
await page.waitForTimeout(150);
await log('made exact');
await page.keyboard.press('Enter');
await page.waitForFunction(() => !document.querySelector('#w-quick-done').hidden, null, { timeout: 30000 });
await log('saved');
await page.screenshot({ path: `${SHOTS}/65-quick-trim-saved.png` });
const out = '/tmp/qc-test/' + (await page.textContent('#w-saved-name')).replace(/^Saved /, '');
const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString());
const codec = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out]).toString().trim();
const copied = fs.readFileSync('/tmp/qc-shots/last-args.txt', 'utf8').includes('-c:v\ncopy');
const grab = (f, at, p) => { execFileSync('ffmpeg', ['-v', 'error', '-y', ...(at == null ? [] : ['-ss', String(at)]), '-i', f, '-frames:v', '1', p]); return p; };
const psnr = (a, b) => { const m = /average:([\d.inf]+)/.exec(spawnSync('ffmpeg', ['-hide_banner', '-i', a, '-i', b, '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' }).stderr || ''); return m ? (m[1] === 'inf' ? 99 : Number(m[1])) : 0; };
const first = grab(out, null, '/tmp/qc-test/out/qt-first.png');
const want = grab('/tmp/qc-test/src.mp4', startT - 0.0005, '/tmp/qc-test/out/qt-want.png'); // first frame at/after the start
console.log('  file:', out.split('/').pop(), 'duration', dur.toFixed(3), codec, '| lossless copy:', copied, '| first frame = the', startT.toFixed(5) + 's frame:', psnr(first, want) > 40, `(${psnr(first, want).toFixed(1)} dB)`);
await page.click('#w-trim-done');
await page.waitForTimeout(200);
await log('done');
// Cancel restores the previous trim
await page.keyboard.press('t');
await dragTo('#w-h-in', 0.6);
await page.keyboard.press('Escape');
await page.waitForTimeout(200);
await page.keyboard.press('t');
await log('cancelled -> reopen');
await page.keyboard.press('Escape');
// Loop-first: A-B becomes the selection
await page.evaluate(() => { document.querySelector('#video').currentTime = 12; }); await page.waitForTimeout(250);
await page.keyboard.press('i');
await page.evaluate(() => { document.querySelector('#video').currentTime = 15; }); await page.waitForTimeout(250);
await page.keyboard.press('o');
await page.keyboard.press('t');
await page.waitForTimeout(200);
await log('from A-B loop');
await page.keyboard.press('Escape');
// Save ▾ > Nitro: an AV1 clip becomes an H.264 MP4, and the choice is remembered
const saveMenu = async () => { await page.click('#w-save-opts'); return page.evaluate(() => [...document.querySelectorAll('.menu.pop button')].map((b) => b.textContent)); };
const pick = (label) => page.locator('.menu.pop button', { hasText: label }).click();
const saveLabel = () => page.locator('#w-trim-save').innerText();
for (const f of fs.readdirSync('/tmp/qc-test')) if (f.startsWith('av1_discord')) fs.rmSync(`/tmp/qc-test/${f}`);
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/qc-test/av1.mp4');
await page.waitForFunction(() => document.querySelector('#w-total').textContent === '0:06' && document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
await page.evaluate(() => { document.querySelector('#video').currentTime = 3; }); await page.waitForTimeout(250);
await page.keyboard.press('t'); await page.waitForTimeout(200);
check('Save ▾: original quality is the default', (await saveLabel()) === 'Save trim');
const choices = await saveMenu();
check('Save ▾ offers original quality, and what each Discord plan gets', choices.length === 4 && choices[0].includes('Original quality') && ['Free (20 MB)', 'Nitro Basic (50 MB)', 'Nitro (1 GB)'].every((l, i) => choices[i + 1] === `${l}720p, 60 fps`), JSON.stringify(choices));
await page.screenshot({ path: `${SHOTS}/76-save-menu.png` });
await pick('Nitro (1 GB)'); await page.waitForTimeout(150);
check('for Discord: the button says so', (await saveLabel()) === 'Save for Discord', await saveLabel());
await page.screenshot({ path: `${SHOTS}/77-save-for-discord.png` });
await page.keyboard.press('Enter');
await page.waitForFunction(() => !document.querySelector('#w-quick-done').hidden, null, { timeout: 60000 });
const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', '/tmp/qc-test/av1_discord.mp4']).toString().trim().split('\n');
check('for Discord: AV1 saved as H.264 + AAC, in its own file', streams.join(' ') === 'h264,yuv420p aac', streams.join(' '));
await page.click('#w-trim-done');
await page.keyboard.press('t'); await page.waitForTimeout(150);
check('for Discord: remembered for the next trim', (await saveLabel()) === 'Save for Discord' && await page.evaluate(() => JSON.parse(localStorage.getItem('qc.settings')).discord === 'nitro'));
check('Save ▾: the chosen plan shows what it gets too', (await saveMenu())[3] === 'Nitro (1 GB) · 720p, 60 fps');
await pick('Original quality'); await page.waitForTimeout(150);
// An encoder that overshoots: the file is made again until it's under the plan's limit
await saveMenu(); await pick('Free (20 MB)');
const stat = commands.stat_videos;
let saves = 0;
commands.stat_videos = (a) => stat(a).map((f) => (f.path.includes('_discord') ? { ...f, size: ++saves === 1 ? 25e6 : 19e6 } : f));
await page.keyboard.press('Enter');
await page.waitForFunction(() => !document.querySelector('#w-quick-done').hidden, null, { timeout: 60000 });
check('for Discord: too big a file is made again, smaller', saves === 2 && (await page.locator('#toast').innerText()).includes('19 MB'), `${saves} ${await page.locator('#toast').innerText()}`);
commands.stat_videos = stat;
await page.click('#w-trim-done'); await page.keyboard.press('t'); await page.waitForTimeout(150);
await saveMenu(); await pick('Original quality'); await page.waitForTimeout(150);
check('back to original quality', (await saveLabel()) === 'Save trim');
console.log('errors:', JSON.stringify(errors));
await browser.close();
server.close();
