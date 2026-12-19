// Checks the website in site/ before it's published: every local file the page refers to
// exists, nothing loads from another site, and the download buttons point at the installer
// that scripts/release.mjs uploads to every release.
//
//   node scripts/check-site.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const site = path.join(path.dirname(fileURLToPath(import.meta.url)), '../site');
const html = fs.readFileSync(path.join(site, 'index.html'), 'utf8');
const DOWNLOAD = 'https://github.com/NoahHendrickson/quickcut/releases/latest/download/Clipster-Setup.exe';
let failed = 0;
const fail = (msg) => { console.log(`FAIL  ${msg}`); failed++; };

const refs = new Set();
for (const [, attr, value] of html.matchAll(/\b(src|href|srcset|poster)="([^"]+)"/g)) {
  const urls = attr === 'srcset' ? value.split(',').map((s) => s.trim().split(/\s+/)[0]) : [value];
  for (const u of urls) refs.add(u);
}
for (const [, u] of html.matchAll(/url\("([^"]+)"\)/g)) refs.add(u);

for (const u of refs) {
  if (u.startsWith('#') || u === './') continue;
  if (/^https?:/.test(u)) continue; // links; checked below that nothing is loaded from them
  if (!fs.existsSync(path.join(site, u.split(/[?#]/)[0]))) fail(`missing file: ${u}`);
}
// Only links may leave the site: no scripts, styles, fonts or images from elsewhere
for (const [, tag] of html.matchAll(/<((?:script|img|source|link|video)\b[^>]*)>/g)) {
  const isLink = /^link\b/.test(tag) && /rel="(canonical)"/.test(tag);
  if (!isLink && /(src|href|srcset|poster)="https?:/.test(tag)) fail(`loads from another site: <${tag}>`);
}
const downloads = [...html.matchAll(/href="([^"]*\.exe)"/g)].map((m) => m[1]);
if (!downloads.length) fail('no download button');
for (const d of downloads) if (d !== DOWNLOAD) fail(`download points at ${d}, not ${DOWNLOAD}`);
if (!fs.readFileSync(path.join(path.dirname(site), 'scripts/release.mjs'), 'utf8').includes('Clipster-Setup.exe')) {
  fail('scripts/release.mjs no longer uploads Clipster-Setup.exe, which the download buttons use');
}

console.log(`${refs.size} references, ${downloads.length} download buttons checked`);
if (failed) process.exit(1);
console.log('PASS  site/ is ready to publish');
