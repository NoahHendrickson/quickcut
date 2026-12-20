// Read the actual WebView2 origin, including the old app's storage format.
// Only the app process launched by the test has remote debugging enabled.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const [mode, port] = process.argv.slice(2);
const endpoint = `http://127.0.0.1:${port}`;
async function connect() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const version = await fetch(endpoint + '/json/version').then((r) => r.json()).catch(() => null);
    if (version?.webSocketDebuggerUrl) {
      return chromium.connectOverCDP(endpoint, { timeout: 10000 });
    }
    await delay(250);
  }
  throw new Error(`WebView2 did not start its debugging endpoint for ${mode}`);
}

// WebView2 can advertise the target before Playwright sees its first navigation.
async function appPage(browser) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const pages = browser.contexts().flatMap((context) => context.pages());
    const page = pages.find((p) => /^https?:\/\/tauri\.localhost\//.test(p.url()));
    if (page) {
      await page.waitForLoadState();
      return page;
    }
    await delay(100);
  }
  const urls = browser.contexts().flatMap((context) => context.pages().map((p) => p.url()));
  throw new Error(`No Tauri page for ${mode}. WebView2 pages: ${JSON.stringify(urls)}`);
}

const browser = await connect();
try {
  const page = await appPage(browser);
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
