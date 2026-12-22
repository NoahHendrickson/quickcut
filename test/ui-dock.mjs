// Runs the real Clipster frontend in Chrome with a mock Tauri bridge that
// executes the same commands the Rust backend does (real ffprobe/ffmpeg).
import { startApp, check } from './harness.mjs';

const { page, browser, server, errors, SHOTS } = await startApp();
await page.waitForFunction(() => typeof window.__dropHandler === 'function', null, { timeout: 20000 });
await page.evaluate((p) => window.__dropHandler({ payload: { type: 'drop', paths: [p] } }), '/tmp/qc-test/src.mp4');
await page.waitForFunction(() => document.querySelector('#video').readyState >= 2, null, { timeout: 30000 });
const idle = () => page.evaluate(() => document.body.classList.contains('idle'));
const hiddenAfter = async () => { const t0 = Date.now(); await page.waitForFunction(() => document.body.classList.contains('idle'), null, { timeout: 5000 }); return Date.now() - t0; };
const rects = () => page.evaluate(() => { const r = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; }; return { stage: r('#stage'), bar: r('#watchbar'), w: innerWidth, h: innerHeight }; });
// In a window: docked along the bottom edge, the video above it, never hides
await page.mouse.move(600, 300); await page.waitForTimeout(1500);
let g = await rects();
check('window: bar spans the bottom edge', g.bar.left === 0 && g.bar.right === g.w && g.bar.bottom === g.h, JSON.stringify(g.bar));
check('window: video sits above the bar', g.stage.bottom === g.bar.top);
check('window: bar stays with a still mouse', !(await idle()));
// Full screen: over the bottom of the picture, auto-hiding
await page.keyboard.press('f'); await page.waitForTimeout(400);
g = await rects();
check('full screen: video gets the whole screen, bar on its bottom edge', g.stage.bottom === g.h && g.bar.bottom === g.h && g.bar.left === 0 && g.bar.right === g.w);
await page.mouse.move(600, 300);
console.log('paused, still mouse   -> hidden after', await hiddenAfter(), 'ms');
await page.screenshot({ path: `${SHOTS}/74-dock-hidden.png` });
const t0 = Date.now(); await page.mouse.move(610, 305); const back = !(await idle());
console.log('mouse moves           -> back immediately:', back, `(${Date.now() - t0} ms)`);
await page.waitForTimeout(150);
await page.screenshot({ path: `${SHOTS}/75-dock-shown.png` });
await page.keyboard.press('Space');
console.log('playing, still mouse  -> hidden after', await hiddenAfter(), 'ms');
await page.keyboard.press('Space');
await hiddenAfter(); // (the key press itself brought it back)
// Fake "moves" with the cursor standing still must not bring it back
await page.mouse.move(610, 305); // same spot: Chrome delivers a duplicate 'move' here
console.log('cursor standing still  -> stays hidden:', await idle());
// Hovering the bar keeps it
const bar = await page.locator('#watchbar').boundingBox();
await page.mouse.move(bar.x + 300, bar.y + bar.height / 2);
await page.waitForTimeout(1600);
console.log('mouse resting on bar  -> still shown after 1.6s:', !(await idle()));
// So does the part of the seek bar's grab area that lies over the picture
await page.mouse.move(bar.x + 300, bar.y - 6); await page.waitForTimeout(1600);
check('full screen: mouse resting on the top of the seek bar keeps the bar', !(await idle()));
// Leaving the window hides it right away
await page.mouse.move(600, 300); await page.waitForTimeout(50);
const t1 = Date.now();
await page.evaluate(() => document.body.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null })));
await page.waitForFunction(() => document.body.classList.contains('idle'), null, { timeout: 2000 });
console.log('mouse leaves window   -> hidden after', Date.now() - t1, 'ms');
// Quick trim: the bar is in use, never hides
await page.mouse.move(620, 310); await page.keyboard.press('t'); await page.waitForTimeout(1500);
console.log('quick trimming        -> stays shown:', !(await idle()));
await page.keyboard.press('Escape'); await page.keyboard.press('f'); await page.waitForTimeout(1500);
check('back in a window: bar stays', !(await idle()));
console.log('errors:', JSON.stringify(errors));
await browser.close(); server.close();
