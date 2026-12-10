// Videos with several audio tracks (test/make-media.sh: tracks3.mp4 = Game + PC sound + Mic,
// mixclip.mp4 = an old Mix + Game + Mic clip). The preview plays all of them, mixed, from a
// hidden <audio> that follows the muted video; exports mix them into one unless "Keep audio
// tracks separate" is on. Single-track videos play exactly as before.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { startApp, check } from './harness.mjs';

const { page, browser, server, errors, commands } = await startApp();
// See what the page asks the backend for; the mixed sound can be made to take a while.
const calls = { mix: [], wave: [] };
let mixDelay = 0;
const { mixed_audio: makeMix, waveform: makeWave } = commands;
commands.mixed_audio = async (a) => {
  calls.mix.push(a.tracks.join(','));
  await new Promise((r) => setTimeout(r, mixDelay));
  return makeMix(a);
};
commands.waveform = (a) => {
  calls.wave.push(a.tracks.join(','));
  return makeWave(a);
};

const open = async (p) => {
  await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
  await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), p);
  await page.waitForFunction((p) => document.title.startsWith(p.split('/').pop()) && document.querySelector('#video').readyState >= 2, p, { timeout: 30000 });
};
const st = () => page.evaluate(() => {
  const v = document.querySelector('#video');
  const a = document.querySelector('#mix-audio');
  return {
    state: a.dataset.state || 'off', src: !!a.getAttribute('src'), vMuted: v.muted, aMuted: a.muted, vPaused: v.paused, aPaused: a.paused,
    d: Math.round((a.currentTime - v.currentTime) * 1000), vRate: v.playbackRate, aRate: a.playbackRate, vVol: v.volume, aVol: a.volume, t: v.currentTime,
  };
});
/** The worst gap between the sound and the picture over `ms` of playback, in ms. Leaves out the
 *  moments the video seeks (a loop, a jump) and the 0.3 s after, while the sound catches up. */
const drift = (ms) => page.evaluate((ms) => new Promise((resolve) => {
  const v = document.querySelector('#video');
  const a = document.querySelector('#mix-audio');
  const t0 = performance.now();
  let max = 0, n = 0, quietUntil = t0 + 300, resyncs = 0;
  const f = () => {
    const now = performance.now();
    if (v.seeking || v.paused || a.paused || a.seeking) {
      if (now >= quietUntil) resyncs++;
      quietUntil = now + 300;
    } else if (now > quietUntil) {
      max = Math.max(max, Math.abs(a.currentTime - v.currentTime));
      n++;
    }
    if (now - t0 < ms) requestAnimationFrame(f);
    else resolve({ max: Math.round(max * 1000), n, resyncs });
  };
  requestAnimationFrame(f);
}), ms);
const key = async (k, wait = 150) => { await page.keyboard.press(k); await page.waitForTimeout(wait); };
const waitState = (s) => page.waitForFunction((s) => (document.querySelector('#mix-audio').dataset.state || 'off') === s, s, { timeout: 15000 });
const inStep = (r, what) => check(`${what}: in step (worst ${r.max} ms)`, r.n > 20 && r.max <= 40, JSON.stringify(r));

// 1. One audio track: no mixed sound, the video plays its own, as always.
await open('/tmp/qc-test/src.mp4');
await page.waitForTimeout(800);
let s = await st();
check('single track: no mixed sound asked for or loaded', calls.mix.length === 0 && s.state === 'off' && !s.src, JSON.stringify(s));
await key('Space', 500);
s = await st();
check('single track: the video plays with its own sound', !s.vPaused && !s.vMuted && s.vVol === 1 && s.aPaused, JSON.stringify(s));
await key('Space');

// 2. Three tracks. While the mixed sound is being made, the video plays as it is (its first track);
//    then the sound switches over without stopping the video.
mixDelay = 1500;
await open('/tmp/qc-test/tracks3.mp4');
await key('Space', 400);
s = await st();
check('3 tracks, while mixing: the video plays its own sound meanwhile', !s.vPaused && !s.vMuted && s.state === 'off', JSON.stringify(s));
await waitState('on');
s = await st();
check('3 tracks: switched to the mixed sound while playing, video muted', !s.vPaused && s.vMuted && !s.aMuted && !s.aPaused && s.aVol === 1, JSON.stringify(s));
check('3 tracks: all three are mixed for the preview and the waveform', calls.mix.at(-1) === '0,1,2' && calls.wave.includes('0,1,2'), JSON.stringify(calls));
// (Muting the video at the switch unsettles its clock for about 0.3 s; the sound jumps back on.)
await page.waitForTimeout(500);
inStep(await drift(2000), '3 tracks, playing');
mixDelay = 0;
await key('Home', 300); // (the clip is 8 s: start the rest from the top so it doesn't run out)

// Speed: 2x and 0.25x, the sound follows.
for (const k of [']', ']', ']']) await key(k, 50);
s = await st();
check('2x: the sound plays at 2x too', s.vRate === 2 && s.aRate === 2, JSON.stringify(s));
inStep(await drift(1500), '2x');
await key('r', 50);
for (const k of ['[', '[', '[', '[']) await key(k, 50);
s = await st();
check('0.25x: the sound plays at the same speed', s.vRate === 0.25 && s.aRate === 0.25, JSON.stringify(s));
inStep(await drift(1500), '0.25x');
await key('r');

// Seeking while playing (5 s back), and a loop that jumps back every second.
await key('j', 0);
inStep(await drift(1500), 'after seeking back 5 s');
await key('Home', 50);
await key('i', 50); // loop 0 - 1 s
const looped = await drift(3000);
inStep(looped, 'looping a second');
check('looping: it really looped', looped.resyncs >= 2, JSON.stringify(looped));
await key('x');

// Paused, frame steps: the sound waits right where the picture is.
await key('Space', 300);
s = await st();
check('paused: the sound pauses too, at the same place', s.vPaused && s.aPaused && Math.abs(s.d) <= 2, JSON.stringify(s));
for (const k of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowLeft']) await key(k, 120);
await page.waitForTimeout(300);
s = await st();
check('frame steps: the sound is still where the picture is', s.aPaused && Math.abs(s.d) <= 2, JSON.stringify(s));

// Mute and volume act on the sound you hear (the video stays muted).
await key('m');
s = await st();
check('mute: the mixed sound is muted', s.aMuted && s.vMuted, JSON.stringify(s));
await key('m');
await key('ArrowDown');
s = await st();
check('volume down: the mixed sound gets quieter, the video stays muted', !s.aMuted && s.vMuted && Math.abs(s.aVol - 0.95) < 1e-6, JSON.stringify(s));
await key('ArrowUp');

// Quick trim: playing the selection stops at its end, and the sound with it.
await page.evaluate(() => { document.querySelector('#video').currentTime = 3; });
await page.waitForTimeout(300);
await key('t');
await key('Home');
await key('Space', 0);
await page.waitForFunction(() => document.querySelector('#video').paused, null, { timeout: 8000 });
await page.waitForTimeout(300);
s = await st();
check('quick trim: playing the trim stops at its end, the sound too', s.vPaused && s.aPaused && Math.abs(s.t - 3) < 0.1 && Math.abs(s.d) <= 2, JSON.stringify(s));
const saveOpts = await page.evaluate(() => !document.querySelector('#w-save-opts').hidden);
await page.click('#w-save-opts');
const menu = await page.evaluate(() => [...document.querySelectorAll('.menu.pop button')].map((b) => b.textContent));
check('quick trim: Save ▾ offers to keep the audio tracks separate', saveOpts && menu.some((t) => t.includes('Mix into one')) && menu.some((t) => t.includes('Keep audio tracks separate')), JSON.stringify(menu));
await key('Escape');
await key('Escape');

// 3. Edit mode: slow motion (the sound slows down too, and can be muted there) and a freeze (the sound waits).
await key('e', 300);
await page.evaluate(() => { document.querySelector('#video').currentTime = 3; });
await page.waitForTimeout(300);
await key('s'); // a slow-mo section around 3 s (2 - 4 s), at 0.5x
await page.evaluate(() => { document.querySelector('#video').currentTime = 1.6; });
await page.waitForTimeout(300);
await key('Space', 900);
s = await st();
check('slow-mo preview: the sound slows down with the video', s.vRate === 0.5 && s.aRate === 0.5 && !s.aPaused, JSON.stringify(s));
inStep(await drift(1500), 'slow-mo');
await key('Space');
await page.click('#speed-pick');
await page.evaluate(() => [...document.querySelectorAll('.menu.pop button')].find((b) => b.firstElementChild?.textContent === 'Mute').click());
await page.evaluate(() => { document.querySelector('#video').currentTime = 1.6; });
await page.waitForTimeout(300);
await key('Space', 900);
s = await st();
check('slow-mo muted: the mixed sound is silent in it', s.aMuted && s.vMuted && s.vRate === 0.5, JSON.stringify(s));
await page.waitForFunction(() => document.querySelector('#video').currentTime > 4.2, null, { timeout: 8000 });
s = await st();
check('after the slow-mo: the sound is back, at normal speed', !s.aMuted && s.aRate === 1 && s.vRate === 1, JSON.stringify(s));
await key('Space');
await page.evaluate(() => { document.querySelector('#video').currentTime = 5.5; });
await page.waitForTimeout(300);
await key('h'); // freeze 2 s at 5.5
await page.evaluate(() => { document.querySelector('#video').currentTime = 5; });
await page.waitForTimeout(300);
await key('Space', 900);
s = await st();
check('freeze preview: the sound waits while the frame is held', s.vPaused && s.aPaused, JSON.stringify(s));
await page.waitForFunction(() => !document.querySelector('#video').paused && document.querySelector('#video').currentTime > 5.8, null, { timeout: 8000 });
inStep(await drift(800), 'after the freeze');
await key('Space');

// 4. Export: the tracks are mixed into one by default; "Keep audio tracks separate" keeps them (and is remembered).
await page.click('#btn-export');
await page.waitForTimeout(200);
await page.click('#adv-toggle');
const exportText = () => page.evaluate(() => ({
  mode: document.querySelector('#export-mode').textContent, detail: document.querySelector('#export-detail').textContent,
  keepShown: !document.querySelector('#keep-tracks').closest('label').hidden, keep: document.querySelector('#keep-tracks').checked,
}));
// Remove the slow-mo and freeze: a plain trim.
await page.click('#slow-remove');
await page.click('#freeze-remove').catch(() => {});
await page.evaluate(() => { document.querySelector('#out-time').value = '0:06.00'; document.querySelector('#out-time').dispatchEvent(new Event('change')); });
await page.waitForTimeout(400);
let ex = await exportText();
check('export: says the 3 tracks are mixed into one, video lossless', ex.mode.includes('Lossless video, 3 audio tracks mixed into one') && ex.detail.includes('mixed into one') && ex.keepShown && !ex.keep, JSON.stringify(ex));
const outputs = [];
const saveAndProbe = async () => {
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => !document.querySelector('#export-result').hidden, null, { timeout: 30000 });
  const out = fs.readFileSync('/tmp/qc-shots/last-args.txt', 'utf8').trim().split('\n').pop();
  outputs.push(out);
  return execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'csv=p=0', out]).toString().trim().split('\n');
};
let streams = await saveAndProbe();
check('export: one AAC track next to the copied video', streams.join(' ') === 'h264,video aac,audio', streams.join(' '));
await page.check('#keep-tracks');
await page.waitForTimeout(200);
ex = await exportText();
check('keep separate: lossless again, and it says so', ex.mode.includes('Lossless: original quality') && ex.detail.includes('Keeps its 3 audio tracks separate') && ex.keep, JSON.stringify(ex));
check('keep separate: remembered in the settings', await page.evaluate(() => JSON.parse(localStorage.getItem('qc.settings')).keepTracks === true));
streams = await saveAndProbe();
check('keep separate: all 3 tracks saved', streams.filter((x) => x.endsWith(',audio')).length === 3, streams.join(' '));

// 5. An old Mix + Game + Mic clip: only its Mix track, everywhere.
await page.uncheck('#keep-tracks');
await open('/tmp/qc-test/mixclip.mp4');
await waitState('on');
ex = await exportText();
const label = await page.evaluate(() => document.querySelector('#tl-audio-label').textContent);
check('Mix clip: the preview and the waveform use the Mix track alone', calls.mix.at(-1) === '0' && calls.wave.at(-1) === '0', JSON.stringify(calls));
check('Mix clip: the export copies the Mix track, losslessly', ex.mode.includes('Lossless: original quality') && ex.detail.includes('its Mix track'), JSON.stringify(ex));
check('Mix clip: the audio lane says it plays the Mix track', label === 'Video sound · Mix track', label);
await page.mouse.move(5, 5);
await page.screenshot({ path: '/tmp/qc-demo/shots/80-mix-track.png' });

// 6. Back to a single-track video: its own sound again, nothing left over.
await open('/tmp/qc-test/sync.mp4');
await page.waitForTimeout(500);
s = await st();
check('single track after a multi-track one: the video unmuted, no mixed sound', s.state === 'off' && !s.src && !s.vMuted, JSON.stringify(s));
ex = await exportText();
check('single track: no audio tracks option', !ex.keepShown, JSON.stringify(ex));

for (const f of outputs) fs.rmSync(f, { force: true });
check('no page errors', errors.length === 0, JSON.stringify(errors));
await browser.close();
server.close();
