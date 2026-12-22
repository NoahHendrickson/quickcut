// Runs the real Clipster frontend in Chrome with a mock Tauri bridge that
// executes the same commands the Rust backend does (real ffprobe/ffmpeg).
import { startApp, check } from './harness.mjs';

const { page, browser, server, SHOTS } = await startApp();
const seekWidth = () => page.evaluate(() => document.querySelector('#w-scrub').getBoundingClientRect().width);
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/qc-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
/** The seek bar lies along the bar's top edge, from one side of the window to the other, clear of the buttons;
    the labels are level with the buttons, and the space between them is empty. */
const placed = async (name, fill) => { // fill: the loop's or the trim's, which lies 4px inside the bar
  const r = await page.evaluate((fill) => {
    const box = (q) => document.querySelector(q).getBoundingClientRect(), mid = (b) => b.top + b.height / 2;
    const bar = box('#watchbar'), track = box('#w-track'), time = box('#w-time'), total = box('#w-total'), play = box('#w-play');
    const tops = [...document.querySelectorAll('#watchbar button')].filter((b) => b.checkVisibility({ visibilityProperty: true })).map((b) => b.getBoundingClientRect().top);
    const gap = []; for (let x = time.right + 2; x < total.left - 2; x += 5) gap.push(document.elementFromPoint(x, mid(play)).className);
    return { track: [track.left, track.right, track.top - bar.top], window: innerWidth, above: Math.min(...tops) - track.bottom, level: [mid(time) - mid(play), mid(total) - mid(play)], between: [...new Set(gap)].join(),
      gap: fill ? [box(fill).top - track.top, track.bottom - box(fill).bottom] : [4, 4] };
  }, fill);
  check(`${name}: the seek bar spans the window along the top of the bar, above the buttons`, r.track.join() === [0, r.window, 0].join() && r.above >= 8 && r.level.every((y) => y === 0) && r.between === 'pb-times' && r.gap.join() === '4,4', JSON.stringify(r));
};
const rows = [];
for (const w of [960, 1100, 1200, 1320, 1440, 1600, 1920]) {
  await page.setViewportSize({ width: w, height: 840 }); await page.mouse.move(w / 2, 300); await page.waitForTimeout(150);
  check(`${w}px window: all four skips, ... and Split show, nothing overflows`, await page.evaluate(() => {
    const right = document.querySelector('#watchbar').getBoundingClientRect().right + 0.5;
    const buttons = [...document.querySelectorAll('#watchbar button')].filter((b) => b.checkVisibility({ visibilityProperty: true }));
    return ['w-back10', 'w-back5', 'w-fwd5', 'w-fwd10', 'w-more', 'w-split'].every((id) => buttons.some((b) => b.id === id))
      && buttons.every((b) => b.getBoundingClientRect().right <= right);
  }));
  await placed(`${w}px window`);
  await page.click('#w-loop-btn'); await page.mouse.move(w / 2, 300); await placed(`${w}px window, loop`, '#w-loop'); await page.keyboard.press('x');
  const seek = await seekWidth();
  await page.keyboard.press('t'); await page.waitForTimeout(100); await placed(`${w}px window, trim`, '#w-sel'); const trimming = [await seekWidth()];
  await page.evaluate(() => { document.querySelector('#w-trim-save .wide').textContent = ' for Discord'; }); trimming.push(await seekWidth()); // its longest label
  await page.evaluate(() => { document.querySelector('#w-trim-save').disabled = true; document.querySelector('#w-trim-save').textContent = 'Saving… 100%'; }); trimming.push(await seekWidth());
  await page.keyboard.press('Escape');
  check(`${w}px window: the seek bar is as long in a trim, and while saving it`, trimming.every((x) => x === seek), `${seek} | ${trimming}`);
  rows.push(await page.evaluate((w) => {
    const bar = document.querySelector('#watchbar').getBoundingClientRect();
    const scrub = document.querySelector('#w-scrub').getBoundingClientRect();
    const overflow = [...document.querySelectorAll('#watchbar button')].some((b) => b.checkVisibility({ visibilityProperty: true }) && b.getBoundingClientRect().right > bar.right + 0.5);
    const shown = (sel) => !!document.querySelector(sel).offsetParent;
    return `${w}px window: seek bar ${Math.round(scrub.width)}px (${Math.round((scrub.width / bar.width) * 100)}% of bar)${overflow ? '  OVERFLOW' : ''} | ±10s ${shown('#w-back10') ? 'yes' : 'no'}, labels ${getComputedStyle(document.querySelector('#w-full-edit')).fontSize !== '0px' ? 'yes' : 'no'}, open ${shown('#btn-open') ? 'yes' : 'no'}, help ${shown('#btn-help') ? 'yes' : 'no'}`;
  }, w));
}
console.log(rows.join('\n'));
// The smallest window, with the longest labels and the other sets of buttons
await page.setViewportSize({ width: 960, height: 620 });
const fits = async (name, min) => { // min: the free space between the time labels
  await page.mouse.move(480, 200); await page.waitForTimeout(250);
  const r = await page.evaluate(() => {
    const bar = document.querySelector('#watchbar').getBoundingClientRect();
    const seen = [...document.querySelectorAll('#watchbar .pb-group, #watchbar .pb-times, #watchbar button')].filter((b) => b.checkVisibility({ visibilityProperty: true })).map((b) => b.getBoundingClientRect());
    const right = document.querySelector('.pb-right').getBoundingClientRect(), quick = [...document.querySelectorAll('.w-quick .group:not([hidden]) > *')].filter((x) => x.offsetWidth).map((x) => x.getBoundingClientRect());
    const groups = [...document.querySelector('#watchbar').children].filter((g) => g.offsetParent && g.id !== 'w-scrub').map((g) => [g.getBoundingClientRect(), g.scrollWidth - g.clientWidth]);
    const gap = document.querySelector('#w-total').getBoundingClientRect().left - document.querySelector('#w-time').getBoundingClientRect().right;
    return { seek: Math.round(document.querySelector('#w-track').getBoundingClientRect().width), gap: Math.round(gap), inside: seen.every((b) => b.right <= bar.right + 0.5 && b.left >= bar.left),
      apart: groups.every(([g], i) => !i || g.left >= groups[i - 1][0].right - 0.5), spill: Math.max(...groups.map(([, s]) => s)), room: quick.every((x, i) => x.left >= (i ? quick[i - 1].right + 4 : right.left - 0.5)), right: Math.round(right.width) };
  });
  check(`960px window, ${name}: fits`, r.inside && r.apart && r.spill <= 0 && r.room && r.seek === 960 && r.gap >= min, JSON.stringify(r));
};
await fits('times', 200);
await page.click('#w-time'); await fits('frame numbers', 120); await page.click('#w-time');
await page.keyboard.press('t'); await fits('quick trim', 200);
await page.evaluate(() => { document.querySelector('#w-trim-save .wide').textContent = ' for Discord'; }); await fits('quick trim for Discord', 200);
// Its widest state: saving
await page.evaluate(() => { document.querySelector('#w-trim-save').disabled = true; document.querySelector('#w-trim-save').textContent = 'Saving… 100%'; });
await fits('saving a trim', 200); await page.keyboard.press('Escape');
await page.setViewportSize({ width: 1320, height: 840 }); await page.mouse.move(600, 300); await page.waitForTimeout(150);
await page.screenshot({ path: `${SHOTS}/75-dock-shown.png` });
await browser.close(); server.close();
