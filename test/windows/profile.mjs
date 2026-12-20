// Read the actual WebView2 origin, including the old app's storage format.
// Only the app process launched by the test has remote debugging enabled.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const [mode, port] = process.argv.slice(2);
const endpoint = `http://127.0.0.1:${port}`;
const deadline = Date.now() + 30000;
while (Date.now() < deadline) {
  const pages = await fetch(endpoint + '/json/list').then((r) => r.json()).catch(() => []);
  if (pages.some((p) => p.url.includes('tauri.localhost'))) break;
  await delay(250);
}
const browser = await chromium.connectOverCDP(endpoint, { timeout: 10000 });
try {
  const page = browser.contexts()[0].pages().find((p) => p.url().includes('tauri.localhost'));
  await page.waitForLoadState();
  if (mode === 'seed') {
    await page.evaluate(() => {
      localStorage.setItem('qc.settings', JSON.stringify({ suffix: '_before_upgrade' }));
      localStorage.setItem('qc.library', JSON.stringify([{ id: 'sound', name: 'Intro', path: 'C:\\intro.wav' }]));
      localStorage.setItem('qc.recent', JSON.stringify(['C:\\recent.mp4']));
      localStorage.setItem('profile-test', 'preserved');
    });
  } else {
    const values = await page.evaluate(() => ({
      suffix: JSON.parse(localStorage.getItem('clipster.settings'))?.suffix,
      sound: JSON.parse(localStorage.getItem('clipster.library'))?.[0]?.name,
      recent: JSON.parse(localStorage.getItem('clipster.recent'))?.[0],
      other: localStorage.getItem('profile-test'),
    }));
    assert.deepEqual(values, {
      suffix: mode === 'again' ? '_after_upgrade' : '_before_upgrade',
      sound: 'Intro', recent: 'C:\\recent.mp4', other: 'preserved',
    });
    await page.evaluate(() => localStorage.setItem('clipster.settings', '{"suffix":"_after_upgrade"}'));
  }
  await delay(1500); // allow WebView2 to flush changes before closing the window
} finally {
  await browser.close();
}
