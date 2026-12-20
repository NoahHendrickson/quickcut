import {
  parseProbe, planExport, buildExportArgs, buildProxyArgs, pickEncoder, snapToKeyframe,
  ENCODER_CANDIDATES, ENCODERS, VENDOR_LABEL, formatTime, parseTime,
  evenSplitPoints, nearestKeyframe, partsFromPoints, zoomAt, zoomRamp, parseDuration, fixedSplitPoints, canExactCopy, soundTracks,
  heardTracks, mixTrack, separateTracks, DISCORD_PLANS,
} from './ffargs.js';

const T = window.__TAURI__;
const invoke = T.core.invoke;
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const basename = (p) => p.split(/[\\/]/).pop();
const dirname = (p) => p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')));
const extOf = (p) => (p.split('.').pop() || '').toLowerCase();
const stemOf = (p) => basename(p).replace(/\.[^.]+$/, '');
const uid = () => Math.random().toString(36).slice(2, 10);
const icon = (name) => `<svg><use href="#i-${name}"/></svg>`;
/** 1:02.35 (centiseconds): precise enough to read, short enough to scan. */
const fmt = (t) => formatTime(Math.round(t * 100) / 100 + 1e-6).slice(0, -1);
/** 0.5 -> "0.5", 2 -> "2", 0.333 -> "0.333" */
const fmtSpeed = (v) => String(Math.round(v * 1000) / 1000);
const describeSpeed = (v) =>
  Math.abs(v - 1) < 1e-6 ? 'Normal speed (no effect)'
    : v < 1 ? `${Math.round((1 / v) * 10) / 10}× slower`
      : `${Math.round(v * 10) / 10}× faster`;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const settings = Object.assign(
  // keepTracks: exports keep a video's audio tracks as they are, instead of mixing them into one.
  // discord: quick trims are saved to play in a Discord chat, for this plan (a key of DISCORD_PLANS; '' = not).
  { quality: 'high', encoder: 'auto', outDir: '', suffix: '_edit', previewVolume: 1, lastDir: '', keepTracks: false, discord: '' },
  JSON.parse(localStorage.getItem('qc.settings') || '{}'),
);
const saveSettings = () => localStorage.setItem('qc.settings', JSON.stringify(settings));
let library = JSON.parse(localStorage.getItem('qc.library') || '[]'); // [{id, name, path}]
const saveLibrary = () => localStorage.setItem('qc.library', JSON.stringify(library));

const S = {
  path: null,
  info: null,
  siblings: [], // the videos in this one's folder, by name: [{path, name, size, modified}] (see Clips)
  usingProxy: false,
  inT: 0,
  outT: 0,
  slow: { enabled: false, start: 0, end: 0, speed: 0.5, muteAudio: false },
  sfx: [], // {id, path, name, at, volume, duration}
  zooms: [], // {id, start, end, amount, fx, fy, ease} (source seconds, sorted, non-overlapping)
  selectedZoom: null,
  freezes: [], // {id, at, hold}: hold the frame at source time `at` for `hold` seconds, then carry on
  selectedFreeze: null,
  holding: null, // id of the freeze being held during preview playback
  justHeld: null,
  selectedSfx: null,
  origVolume: 1,
  // The sound's tracks, for a video with several: { separate, volumes } (see heardTracks in ffargs.js).
  // separate: play a Mix track's parts instead of it; volumes: each separate track's level, by index.
  tracks: { separate: false, volumes: [] },
  trackWaves: {}, // waveform URL per audio track index, for the track rows
  exact: false,
  keyframeIn: null,
  keyframeFor: null,
  // 'new' (original untouched) unless the user explicitly picks 'replace'; never remembered.
  save: { mode: 'new', name: '', nameEdited: false },
  view: { start: 0, end: 1 },
  thumbs: null, // {url, count, aspect}: whole video
  detail: null, // {url, start, end, count}: exact frames for the zoomed-in view
  wave: null, // media URL of the waveform PNG
  tool: 'trim', // trim | slow | zoom | freeze | sound | amp | export
  // Watch = a player for investigating clips; Edit = the editor. Remembered between launches.
  mode: settings.mode === 'edit' ? 'edit' : 'watch',
  watchRate: Number(settings.watchRate) > 0 ? Number(settings.watchRate) : 1,
  loop: { a: null, b: null }, // Watch-mode A-B loop (source seconds)
  mag: { scale: 1, x: 0, y: 0 }, // Watch-mode picture zoom (px within the video frame)
  quick: null, // Quick trim in the player: { prevIn, prevOut, saved: null | path, saving: false }
  confirmReplace: false,
  busy: null, // 'proxy' | 'export'
  progress: null,
  encoders: [],
  encodersReady: null,
  openToken: 0,
};

const video = $('#video');
const track = $('#tl-inner');
const strip = $('#tl-strip');
const duration = () => (S.info ? S.info.duration || video.duration || 0 : 0);
const fps = () => (S.info && S.info.fps) || 30;

// ---------------------------------------------------------------------------
// Small UI helpers
// ---------------------------------------------------------------------------
let toastTimer;
function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}
function overlay(text, ratio = null) {
  $('#overlay').hidden = text == null;
  if (text != null) $('#overlay-text').textContent = text;
  $('#overlay-bar').style.width = ratio == null ? '0%' : `${(ratio * 100).toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// Tool bar: square tool buttons; the active tool's options show inline next to them
// ---------------------------------------------------------------------------
function setTool(name) {
  if (S.tool === name) return;
  S.tool = name;
  if (name === 'zoom' && !S.zooms.some((z) => z.id === S.selectedZoom)) {
    const t = currentT();
    S.selectedZoom = (S.zooms.find((z) => t >= z.start && t <= z.end) || S.zooms[0])?.id ?? null;
  }
  S.confirmReplace = false;
  syncAll();
}

// ---------------------------------------------------------------------------
// Opening videos
// ---------------------------------------------------------------------------
/** An export or split is writing files: the video it reads from has to stay open. */
const working = () => S.busy === 'export' || S.busy === 'split';

/** afterReplace: the export itself reopening the file it just swapped in for the original. */
async function openVideo(path, { afterReplace = false } = {}) {
  await engineReady;
  if (working() && !afterReplace) return toast(`Wait for the ${S.busy === 'split' ? 'split' : 'export'} to finish first`);
  if (S.busy === 'proxy') {
    // Stop the preview copy being made, and wait until that has let go (S.busy is free again).
    const job = proxyJob;
    await cancelJob();
    if (job) await job.catch(() => {});
  }
  const token = ++S.openToken;
  let info;
  try {
    info = parseProbe(await invoke('probe', { path }));
  } catch (e) {
    return toast(`Couldn't read that file: ${String(e).slice(0, 200)}`, 6000);
  }
  if (token !== S.openToken) return;
  if (!info.hasVideo) return toast('That file has no video in it');
  info.ext = extOf(path);
  rememberRecent(path);

  stopAllSfx();
  mixOff();
  Object.assign(S, {
    path, info, usingProxy: false, inT: 0, outT: info.duration, sfx: [], selectedSfx: null, zooms: [], selectedZoom: null, freezes: [], selectedFreeze: null,
    origVolume: 1, tracks: { separate: false, volumes: [] }, trackWaves: {}, exact: !canExactCopy(info), keyframeIn: null, keyframeFor: null, thumbs: null, detail: null, wave: null, confirmReplace: false,
    loop: { a: null, b: null }, mag: { scale: 1, x: 0, y: 0 }, quick: null,
    view: { start: 0, end: Math.max(info.duration, 0.1) },
  });
  S.slow = { enabled: false, start: 0, end: 0, speed: S.slow.speed, muteAudio: S.slow.muteAudio };
  S.save.nameEdited = false;
  S.save.name = defaultSaveName();
  settings.lastDir = dirname(path);
  saveSettings();

  $('#empty-state').hidden = true;
  $('#time-total').textContent = fmt(info.duration);
  // The file name + details live in the window's own title bar (no header taking space from the video).
  T.window.getCurrentWindow().setTitle(`${basename(path)} · ${describe(info)} — Clipster`).catch(() => {});
  $('#btn-open').title = `${path}\nOpen another video (Ctrl+O)`;

  video.pause();
  netRetries = 0;
  video.src = await invoke('media_url', { path });
  video.currentTime = 0;
  loadSiblings(token);
  loadFilmstrip(token);
  loadWaveform(token);
  loadMixedSound(token);
  syncAll();
  requestKeyframe();
}

function describe(i) {
  const codec = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', prores: 'ProRes' }[i.vcodec] || (i.vcodec || '').toUpperCase();
  const h = Math.min(i.width, i.height);
  const res = h >= 2160 ? '4K' : h >= 1440 ? '1440p' : h >= 1080 ? '1080p' : h >= 720 ? '720p' : `${i.width}×${i.height}`;
  const parts = [res, `${Math.round(i.fps)} fps`, codec + (i.bitDepth > 8 ? ' 10-bit' : '') + (i.hdr ? ' HDR' : '')];
  if (i.audioCount > 1) parts.push(`${i.audioCount} audio tracks`);
  if (i.audioCount === 0) parts.push('no sound');
  return parts.join(' · ');
}

/** The clip `delta` places away in this video's folder (by name), or null at either end. */
function sibling(delta) {
  const idx = S.siblings.findIndex((v) => v.path === S.path);
  return idx >= 0 ? S.siblings[idx + delta] || null : null;
}
function gotoSibling(delta) {
  const next = sibling(delta);
  if (next) openVideo(next.path);
}

// The webview can't decode every codec (e.g. HEVC without the Windows HEVC
// extension). Then build a small H.264 preview copy; export always uses the original.
let proxyJob = null; // the ffmpeg run making a preview copy, while there is one
async function fallbackToProxy() {
  if (S.usingProxy || !S.path || S.busy) return;
  const token = S.openToken;
  S.usingProxy = true;
  video.pause(); // the original can't be shown: nothing plays until the preview copy is ready
  try {
    const [proxy, exists, part] = await invoke('proxy_path', { path: S.path });
    if (!exists) {
      S.busy = 'proxy';
      cancelRequested = false;
      overlay("This video's format can't be previewed directly, so Clipster is making a preview copy. Your export still uses the original at full quality.", 0);
      try {
        // Written under a temporary name: only a finished copy is ever reused.
        proxyJob = invoke('run_ffmpeg', { args: buildProxyArgs(S.path, part), duration: duration(), output: part });
        await proxyJob;
        await invoke('commit_proxy', { part, path: proxy });
      } catch (e) {
        invoke('remove_file', { path: part });
        throw e;
      } finally {
        proxyJob = null;
        S.busy = null;
      }
    }
    if (token !== S.openToken) return;
    overlay(null);
    const t = video.currentTime;
    video.src = await invoke('media_url', { path: proxy });
    video.currentTime = t;
    if (playWhenReady === token) video.play().catch(() => {});
    syncAll(); // shows the "Preview copy" label
  } catch (e) {
    overlay(null);
    if (String(e) !== 'cancelled') toast(`Couldn't create a preview: ${String(e).slice(0, 200)}`, 6000);
  }
}
let netRetries = 0;
video.addEventListener('error', () => {
  if (!S.path) return;
  const code = video.error && video.error.code;
  // Only a format the webview really can't decode gets a preview copy (3 = decode, 4 = unsupported).
  if (code === 3 || code === 4) return fallbackToProxy();
  // A loading hiccup: reload the original where we were instead of dropping quality.
  if (netRetries++ < 2) {
    const t = currentT();
    const src = video.src;
    video.src = src;
    video.currentTime = t;
  } else {
    toast("Couldn't load the video. Try opening it again", 5000);
  }
});
video.addEventListener('loadeddata', () => {
  // Audio-only playback of an unsupported video codec shows up as 0×0.
  if (S.path && video.videoWidth === 0) fallbackToProxy();
});

// ---------------------------------------------------------------------------
// Filmstrip thumbnails
// ---------------------------------------------------------------------------
async function loadFilmstrip(token) {
  strip.classList.add('loading');
  $('#tl-thumbs').innerHTML = '';
  const i = S.info;
  const aspect = i.width && i.height ? i.width / i.height : 16 / 9;
  // Enough thumbnails to fill the strip when zoomed in a bit (more for tall video).
  const count = clamp(Math.ceil(4800 / (56 * aspect)), 24, 96);
  try {
    const file = await invoke('filmstrip', { path: S.path, duration: duration(), count, height: 112 });
    const url = await invoke('media_url', { path: file });
    const img = new Image();
    img.src = url;
    await img.decode();
    if (token !== S.openToken) return;
    // Measure the real thumbnail shape (handles rotated phone videos).
    S.thumbs = { url, count, aspect: img.naturalWidth / count / img.naturalHeight };
    renderThumbs();
  } catch {
    // No thumbnails is fine: the strip just stays plain.
  } finally {
    if (token === S.openToken) strip.classList.remove('loading');
  }
}
const tileWidth = () => Math.max(16, Math.round(strip.clientHeight * (S.thumbs ? S.thumbs.aspect : 16 / 9)));

function renderThumbs() {
  const box = $('#tl-thumbs');
  if (!S.thumbs) return (box.innerHTML = '');
  const h = strip.clientHeight;
  const w = strip.clientWidth;
  const tileW = tileWidth();
  const n = Math.ceil(w / tileW);
  const d = duration();
  const det = S.detail;
  let html = '';
  for (let k = 0; k < n; k++) {
    const t = xToT(k * tileW + tileW / 2);
    // Exact frames where the zoomed-in strip covers this tile, else the whole-video strip.
    const src = det && t >= det.start && t <= det.end ? det : S.thumbs;
    const from = src === det ? det.start : 0;
    const to = src === det ? det.end : d;
    const idx = clamp(Math.floor(((t - from) / (to - from)) * src.count), 0, src.count - 1);
    html += `<div style="width:${tileW}px;background-image:url('${src.url}');background-size:${src.count * tileW}px ${h}px;background-position:-${idx * tileW}px 0"></div>`;
  }
  box.innerHTML = html;
}

// When zoomed in past what the whole-video strip can show, render exact frames
// for the visible stretch (plus a margin so small pans stay sharp).
let detailTimer;
let detailSeq = 0;
function requestDetail() {
  clearTimeout(detailTimer);
  detailTimer = setTimeout(loadDetail, 250);
}
async function loadDetail() {
  if (!S.path || !S.thumbs) return;
  const d = duration();
  const span = S.view.end - S.view.start;
  const n = Math.max(1, Math.ceil(strip.clientWidth / tileWidth()));
  const perTile = span / n;
  if (d / S.thumbs.count <= perTile * 1.05) {
    if (S.detail) { S.detail = null; renderThumbs(); }
    return;
  }
  const det = S.detail;
  if (det && det.start <= S.view.start + 1e-6 && det.end >= S.view.end - 1e-6 && Math.abs((det.end - det.start) / det.count - perTile) / perTile < 0.35) return;
  const start = Math.max(0, S.view.start - span * 0.25);
  const end = Math.min(d, S.view.end + span * 0.25);
  const count = clamp(Math.round((end - start) / perTile), 2, 96);
  const seq = ++detailSeq;
  const token = S.openToken;
  strip.classList.add('refining');
  try {
    const file = await invoke('filmstrip', { path: S.path, start, duration: end - start, count, height: 112 });
    const url = await invoke('media_url', { path: file });
    const img = new Image();
    img.src = url;
    await img.decode();
    if (seq !== detailSeq || token !== S.openToken) return;
    S.detail = { url, start, end, count };
    renderThumbs();
  } catch {
    // Keep the coarse strip.
  } finally {
    if (seq === detailSeq) strip.classList.remove('refining');
  }
}

async function loadWaveform(token) {
  try {
    const file = await invoke('waveform', { path: S.path, tracks: soundTracks(S.info), width: 4000, height: 160 });
    if (!file || token !== S.openToken) return;
    S.wave = await invoke('media_url', { path: file });
    renderTimeline();
  } catch {
    // The waveform is a nice-to-have.
  }
}

// ---------------------------------------------------------------------------
// Video frame + zoom preview
// ---------------------------------------------------------------------------
const vframe = $('#vframe');
/** Size the frame to the video's shape so zooming can be clipped to it. */
function layoutFrame() {
  const stage = $('#stage');
  // Edge to edge: the video gets all the space between the header and the controls.
  const pad = 0;
  const W = stage.clientWidth - pad * 2;
  const H = stage.clientHeight - pad * 2;
  const vw = video.videoWidth || (S.info && S.info.width) || 16;
  const vh = video.videoHeight || (S.info && S.info.height) || 9;
  const scale = Math.min(W / vw, H / vh);
  // Whole device pixels: a frame at a fractional position is resampled again and comes out soft.
  const dpr = window.devicePixelRatio || 1;
  const snap = (v) => Math.round(v * dpr) / dpr;
  const w = snap(Math.max(0, vw * scale));
  const h = snap(Math.max(0, vh * scale));
  Object.assign(vframe.style, { width: `${w}px`, height: `${h}px`, left: `${snap((stage.clientWidth - w) / 2)}px`, top: `${snap((H - h) / 2 + pad)}px` });
  renderZoomBox();
}
new ResizeObserver(layoutFrame).observe($('#stage'));
// Display scaling changes (e.g. the window moves to a 150% monitor) need a fresh pixel snap.
(function watchDpr() {
  matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => { layoutFrame(); watchDpr(); }, { once: true });
})();
video.addEventListener('loadedmetadata', layoutFrame);

const selectedZoom = () => S.zooms.find((z) => z.id === S.selectedZoom) || null;
/** While aiming (Zoom tool, paused, a zoom selected) show the whole frame with the target box. */
const aiming = () => S.mode === 'edit' && S.tool === 'zoom' && !!selectedZoom() && video.paused;

let lastZoomCss = '';
function applyZoomPreview(t) {
  const z = aiming() ? { scale: 1, fx: 0.5, fy: 0.5 } : zoomAt(S.zooms, t);
  const css = z.scale > 1.0001 ? `${z.fx * 100}% ${z.fy * 100}%|scale(${z.scale})` : '';
  if (css === lastZoomCss) return;
  lastZoomCss = css;
  const [origin, transform] = css ? css.split('|') : ['50% 50%', 'none'];
  video.style.transformOrigin = origin;
  video.style.transform = transform;
}

function renderZoomBox() {
  const box = $('#zoom-box');
  const z = selectedZoom();
  const show = !!S.path && aiming();
  document.body.classList.toggle('aiming', show);
  box.hidden = !show;
  if (!show) return;
  const W = vframe.clientWidth;
  const H = vframe.clientHeight;
  const k = 1 / z.amount;
  // The visible area while zoomed: the anchor point stays fixed, everything scales around it.
  Object.assign(box.style, {
    left: `${z.fx * (1 - k) * W}px`, top: `${z.fy * (1 - k) * H}px`, width: `${k * W}px`, height: `${k * H}px`,
  });
  const a = box.querySelector('.anchor');
  a.style.left = `${z.fx * 100}%`;
  a.style.top = `${z.fy * 100}%`;
  $('#zoom-box-label').textContent = `${z.amount}×`;
}

/** Aim: center the zoom box on a point of the frame (fractions 0..1). */
function aimAt(z, cx, cy) {
  const k = 1 / z.amount;
  const toAnchor = (c) => (k >= 1 ? 0.5 : clamp((c - k / 2) / (1 - k), 0, 1));
  z.fx = toAnchor(cx);
  z.fy = toAnchor(cy);
}
vframe.addEventListener('pointerdown', (e) => {
  if (!aiming() || e.button !== 0) return;
  const z = selectedZoom();
  const r = vframe.getBoundingClientRect();
  const k = 1 / z.amount;
  const onBox = e.target.closest('#zoom-box');
  // Grab the box where it was clicked; a click outside it jumps the box there.
  const boxCx = z.fx * (1 - k) + k / 2;
  const boxCy = z.fy * (1 - k) + k / 2;
  const grabX = onBox ? (e.clientX - r.left) / r.width - boxCx : 0;
  const grabY = onBox ? (e.clientY - r.top) / r.height - boxCy : 0;
  const move = (ev) => {
    aimAt(z, (ev.clientX - r.left) / r.width - grabX, (ev.clientY - r.top) / r.height - grabY);
    renderZoomBox();
  };
  move(e);
  vframe.setPointerCapture(e.pointerId);
  const up = () => {
    vframe.removeEventListener('pointermove', move);
    vframe.removeEventListener('pointerup', up);
    updateExportInfo();
  };
  vframe.addEventListener('pointermove', move);
  vframe.addEventListener('pointerup', up);
});

function addZoomAtPlayhead() {
  if (!S.path) return;
  const t = clamp(currentT(), S.inT, S.outT);
  const len = Math.min(3, Math.max(0.5, (S.outT - S.inT) / 3));
  // Fit between neighbouring zooms.
  const prev = S.zooms.filter((z) => z.start <= t).pop();
  const next = S.zooms.find((z) => z.start > t);
  let start = Math.max(t, prev ? prev.end : 0);
  let end = Math.min(start + len, next ? next.start : duration(), duration());
  if (end - start < 0.3) {
    start = Math.max(prev ? prev.end : 0, end - len);
    if (end - start < 0.3) return toast('No room for another zoom here. Move or remove one first');
  }
  const z = { id: uid(), start, end, amount: 1.5, fx: 0.5, fy: 0.5, ease: 'smooth' };
  S.zooms.push(z);
  S.zooms.sort((a, b) => a.start - b.start);
  S.selectedZoom = z.id;
  video.pause();
  S.tool = 'zoom';
  seek(start + Math.min(zoomRamp(z), (end - start) / 2));
  syncAll();
}
function removeZoom(id) {
  S.zooms = S.zooms.filter((z) => z.id !== id);
  if (S.selectedZoom === id) S.selectedZoom = S.zooms[0]?.id ?? null;
  syncAll();
}

// ---------------------------------------------------------------------------
// Playback, seeking, frame stepping
// ---------------------------------------------------------------------------
let seekTarget = null;
let seeking = false;
let shownTime = 0;

function seek(t) {
  if (!S.path) return;
  cancelHold();
  endNudgeTip(); // the playhead is on its way somewhere else
  t = clamp(t, 0, duration());
  shownTime = t;
  seekTarget = t;
  if (!seeking) flushSeek();
  stopAllSfx();
}
function flushSeek() {
  if (seekTarget == null) return;
  seeking = true;
  video.currentTime = seekTarget;
  seekTarget = null;
}
video.addEventListener('seeked', () => {
  seeking = false;
  flushSeek();
});
const currentT = () => (seeking || seekTarget != null ? shownTime : video.currentTime);

/** Preview a freeze: stop on its frame for the hold, then carry on. */
let holdTimer = null;
let resumingHold = false;
function startHold(f) {
  video.pause();
  video.currentTime = f.at + 0.5 / fps(); // not seek(): sound effects keep playing through a freeze
  S.holding = f.id;
  holdTimer = setTimeout(() => {
    holdTimer = null;
    S.holding = null;
    S.justHeld = f.id;
    resumingHold = true;
    video.play().catch(() => {});
  }, f.hold * 1000);
}
function cancelHold() {
  if (!S.holding) return;
  clearTimeout(holdTimer);
  holdTimer = null;
  S.holding = null;
  setPlayIcon('play');
  stopAllSfx();
}

function togglePlay() {
  if (!S.path) return;
  if (S.holding) return cancelHold();
  if (video.paused) {
    const t = currentT();
    if (S.mode === 'watch' && S.quick) {
      if (t < S.inT - 0.02 || t >= S.outT - 0.02) seek(S.inT);
    } else if (S.mode === 'watch') {
      const { a, b } = S.loop;
      if (a != null && b != null && (t < a - 0.02 || t >= b - 0.02)) seek(a);
      else if (t >= duration() - 0.05) seek(0);
    } else if (t >= S.outT - 0.02 || t < S.inT - 0.02) seek(S.inT);
    video.play().catch(() => {});
  } else {
    video.pause();
  }
}
/** Watch mode: move exactly k frames. Lands mid-frame so the right frame always shows. */
function stepFrame(k) {
  if (!S.path) return;
  video.pause();
  const f = fps();
  const total = Math.max(1, Math.round(duration() * f));
  const n = clamp(Math.floor(currentT() * f + 1e-6) + k, 0, total - 1);
  seek((n + 0.5) / f);
}
function step(frames) {
  video.pause();
  seek(currentT() + frames / fps());
}
const setPlayIcon = (name) => $$('.play-btn use').forEach((u) => u.setAttribute('href', `#i-${name}`));
video.addEventListener('play', () => {
  endNudgeTip();
  renderZoomBox();
  setPlayIcon('pause');
  // Coming out of a freeze: sound effects kept playing through it, like in the export.
  if (resumingHold) resumingHold = false;
  else startSfxAt(currentT());
});
video.addEventListener('pause', () => {
  if (S.holding) return; // a freeze in the preview: still "playing"
  renderZoomBox();
  setPlayIcon('play');
  video.playbackRate = 1;
  stopAllSfx();
});

// ---------------------------------------------------------------------------
// The sound of videos with several audio tracks
// ---------------------------------------------------------------------------
// The webview's <video> only plays a file's first audio track. When there are more, the backend
// mixes the ones that make up its sound (soundTracks: all of them, or an old clip's Mix track)
// into one audio file in the preview cache, and the preview plays that from #mix-audio while the
// video itself is muted. #mix-audio follows the video: it plays, pauses, seeks and changes speed
// with it, and the frame loop checks it every frame: more than 40 ms (MIX_MAX) off, and it jumps
// back onto the video, a little ahead for the time a jump takes (learned from the last ones),
// until it lands within 20 ms (MIX_LAND). Until the file is ready, the
// video plays as it always did; then the sound switches over, once the two are in step.
const mixEl = $('#mix-audio');
const MIX_MAX = 0.04; // seconds apart before #mix-audio jumps back onto the video
const MIX_LAND = 0.02; // and how close a jump must land (else it tries again, up to 3 times)
const MIX = {
  state: 'off', // 'off' | 'pending' (following, still muted) | 'on' (it's the sound)
  lead: 0.03, // how far ahead to jump, as a jump takes the audio a moment: learned from the jumps
  measure: 0, // after a jump, when to measure (performance.now()); 0: measuring all along
  jumpAt: 0,
  learn: false, // the next measurement shows how good the lead was
  landing: false, // a jump that hasn't landed close enough yet
  jumps: 0, // jumps in a row that didn't land in step
};
/** What the preview should sound like; applySound() puts it on whichever element is the sound. */
const sound = { volume: 1, muted: false };
function applySound() {
  const out = MIX.state === 'on' ? mixEl : video;
  const quiet = MIX.state === 'on' ? video : mixEl;
  if (out.volume !== sound.volume) out.volume = sound.volume;
  if (out.muted !== sound.muted) out.muted = sound.muted;
  if (!quiet.muted) quiet.muted = true;
}
function setSound(patch) {
  Object.assign(sound, patch);
  applySound();
}
/** Is the video really moving? (Not paused, seeking, waiting for data or holding a freeze.) */
const videoMoving = () => !video.paused && !video.seeking && !video.ended && !S.holding && video.readyState >= 3;
/** Jump #mix-audio onto the video (a little ahead, for the time the jump takes) and play it. */
function mixJump() {
  const rate = video.playbackRate;
  mixEl.playbackRate = rate;
  mixEl.currentTime = Math.max(0, video.currentTime + MIX.lead * rate);
  MIX.measure = Infinity; // once it has landed and plays again (see below)
  MIX.jumpAt = performance.now();
  MIX.learn = true;
  MIX.landing = true;
  if (mixEl.paused) mixEl.play().catch(() => {});
}
/** Play, pause or move #mix-audio with the video (its events call this). */
function mixFollow() {
  if (MIX.state === 'off' || mixEl.readyState < 1) return;
  if (videoMoving()) {
    if (mixEl.paused) mixJump();
    return;
  }
  if (!mixEl.paused) mixEl.pause();
  // Waiting where the video is: playing from here only takes a short jump.
  if (Math.abs(mixEl.currentTime - video.currentTime) > 0.002) mixEl.currentTime = video.currentTime;
  if (MIX.state === 'pending') mixSwitch(); // nothing is heard while paused: switch now
}
for (const e of ['play', 'playing', 'pause', 'waiting', 'seeking', 'seeked', 'ended', 'emptied']) video.addEventListener(e, mixFollow);
video.addEventListener('ratechange', () => {
  if (MIX.state !== 'off') mixEl.playbackRate = video.playbackRate;
});
// After a jump, measure once it has landed and is playing (whichever comes last), and its clock has settled.
for (const e of ['playing', 'seeked']) mixEl.addEventListener(e, () => {
  if (MIX.measure) MIX.measure = performance.now() + 120;
});
/** From the frame loop while the video plays: keep #mix-audio in step. */
function mixTick() {
  if (!videoMoving()) return mixFollow();
  if (mixEl.paused) return mixJump(); // e.g. a seek while playing that didn't fire 'playing'
  const now = performance.now();
  if (MIX.measure === Infinity && now - MIX.jumpAt > 1000) MIX.measure = now; // neither event came
  if (mixEl.seeking || mixEl.readyState < 3 || now < MIX.measure) return;
  const d = mixEl.currentTime - video.currentTime; // > 0: the sound is ahead
  if (MIX.learn) {
    MIX.learn = false;
    MIX.lead = clamp(MIX.lead - d / (video.playbackRate || 1), 0, 0.3);
  }
  if (Math.abs(d) > (MIX.landing ? MIX_LAND : MIX_MAX)) {
    // A few jumps that miss and it rests: a second if it's far off, for good if it's close.
    if (++MIX.jumps > 3) {
      MIX.jumps = 0;
      MIX.landing = false;
      MIX.measure = Math.abs(d) > MIX_MAX ? now + 1000 : 0;
      return;
    }
    return mixJump();
  }
  MIX.landing = false;
  // In step. (No nudging the speed to close the last few ms: every speed change makes the
  // audio's clock stumble for a moment, more than it gains. Both run on the same clock anyway.)
  MIX.jumps = 0;
  MIX.measure = 0;
  if (MIX.state === 'pending' && Math.abs(d) < 0.025) mixSwitch();
}
/** Make #mix-audio the sound (in the same moment the video goes quiet). */
function mixSwitch() {
  mixState('on');
  applySound();
}
/** (Shown on the element too, as data-state, for the UI tests.) */
function mixState(state) {
  MIX.state = mixEl.dataset.state = state;
}
function mixOff() {
  mixState('off');
  mixEl.pause();
  mixEl.removeAttribute('src');
  mixEl.load();
  applySound();
}
mixEl.addEventListener('error', () => {
  if (MIX.state === 'off') return;
  const heard = MIX.state === 'on';
  mixOff();
  if (heard) toast("Couldn't play the mixed sound, so you hear the first audio track only", 5000);
});
/** A video with several audio tracks: have the tracks it sounds like mixed (heardTracks: the
 *  Mix track, or the separate ones at the levels set in the editor), then play that (see above).
 *  Called again when those change: the sound you hear carries on until the new mix is ready. */
let mixSeq = 0;
async function loadMixedSound(token) {
  if (!S.info || S.info.audioCount < 2) return; // the video's own sound is all of it
  const seq = ++mixSeq;
  const heard = heardTracks(S.info, S.tracks);
  const volumes = heard.some((h) => Math.abs(h.volume - 1) > 1e-6) ? heard.map((h) => h.volume) : null;
  const current = () => seq === mixSeq && token === S.openToken;
  try {
    const file = await invoke('mixed_audio', { path: S.path, tracks: heard.map((h) => h.track), volumes });
    const url = file && current() ? await invoke('media_url', { path: file }) : null;
    if (!url || !current()) return;
    const swap = MIX.state === 'on'; // already the sound: switch files where it is
    if (swap) mixEl.pause();
    mixEl.src = url;
    await new Promise((resolve, reject) => {
      mixEl.addEventListener('canplay', resolve, { once: true });
      mixEl.addEventListener('error', reject, { once: true });
    });
    if (!current()) return;
    if (!swap) mixState('pending');
    MIX.jumps = 0;
    applySound();
    mixFollow();
  } catch {
    // Not mixed (or another video was opened): the video's own sound plays, as it always did.
  }
}
/** The editor changed which tracks are heard or their levels. */
function tracksChanged() {
  syncAll();
  loadMixedSound(S.openToken);
}

let lastT = 0;
let lastShown = -1;
function tick() {
  const t = currentT();
  if (S.path && !video.paused && S.mode === 'watch') {
    // Watch: raw playback at the chosen speed, looping A-B if set. No edits applied.
    if (video.playbackRate !== S.watchRate) video.playbackRate = S.watchRate;
    if (sound.muted !== !!settings.muted) setSound({ muted: !!settings.muted });
    const { a, b } = S.loop;
    if (S.quick) {
      if (t >= S.outT && lastT < S.outT) { video.pause(); seek(S.outT); }
    } else if (a != null && b != null && t >= b && seekTarget == null && !seeking) seek(a);
  } else if (S.path && !video.paused) {
    if (t >= S.outT && lastT < S.outT) {
      video.pause();
      seek(S.outT);
    }
    // Slow-mo preview
    const inSlow = S.slow.enabled && t >= S.slow.start && t < S.slow.end;
    const rate = inSlow ? S.slow.speed : 1;
    if (video.playbackRate !== rate) video.playbackRate = rate;
    setSound({ muted: !!settings.muted || (inSlow && S.slow.muteAudio) });
    // Sound effects the playhead just crossed
    for (const s of S.sfx) {
      if (s.at > lastT && s.at <= t && t - s.at < 0.3) playSfx(s, 0);
    }
    // Freeze frames the playhead just reached
    const jh = S.justHeld && S.freezes.find((f) => f.id === S.justHeld);
    if (S.justHeld && (!jh || t > jh.at + 0.25 || t < jh.at - 0.01)) S.justHeld = null;
    const fz = S.freezes.find((f) => f.id !== S.justHeld && f.at >= lastT - 1e-6 && f.at < t && t - f.at < 0.5 && f.at >= S.inT);
    if (fz) startHold(fz);
    // Keep the playhead in view when zoomed
    const span = S.view.end - S.view.start;
    if (span < duration() && (t > S.view.end || t < S.view.start)) setView(t - span * 0.1, t + span * 0.9);
  }
  lastT = t;
  if (MIX.state !== 'off' && !video.paused) mixTick();
  if (S.path) S.mode === 'edit' ? applyZoomPreview(t) : applyMagnify();
  if (S.path && S.mode === 'watch' && t !== lastWatchT) renderWatchTime(t);
  if (t !== lastShown) {
    lastShown = t;
    $('#time-current').textContent = fmt(t);
    $('#tl-playhead').style.left = `${tToX(t)}px`;
  }
  // Every frame while something moves; asleep once nothing has for a second, so an idle
  // window costs no CPU. Anything that can change what this draws wakes it (wakeTick).
  if (S.path && (!video.paused || S.holding || video.seeking)) tickActive = performance.now();
  if (performance.now() - tickActive < 1000) requestAnimationFrame(tick);
  else tickRunning = false;
}
var tickRunning = false; // var: syncAll() may wake it before this line has run
var tickActive = 0;
function wakeTick() {
  tickActive = performance.now();
  if (tickRunning) return;
  tickRunning = true;
  requestAnimationFrame(tick);
}
for (const e of ['play', 'pause', 'playing', 'seeking', 'seeked', 'timeupdate', 'loadedmetadata', 'loadeddata', 'ratechange', 'emptied']) {
  video.addEventListener(e, wakeTick);
}
for (const e of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'keyup', 'dragover', 'drop']) {
  document.addEventListener(e, wakeTick, { capture: true, passive: true });
}
window.addEventListener('resize', wakeTick);
wakeTick();

/** Sliders (.range-track): the fill runs up to the knob. */
const fillSlider = (el) => el.parentElement.style.setProperty('--p', (el.value - el.min) / (el.max - el.min));

/** Player volume (and mute) apply in both modes; in Edit the clip's own volume scales it too. */
function applyPreviewVolume() {
  const clip = S.mode === 'edit' ? Math.min(1, S.origVolume) : 1;
  setSound({ volume: clamp(settings.previewVolume * clip, 0, 1), muted: !!settings.muted });
  const quiet = settings.muted || settings.previewVolume < 0.001;
  // One wave up to 33%, two up to 66%, then three
  $('#w-mute use').setAttribute('href', quiet ? '#i-mute' : `#i-volume-${Math.ceil(settings.previewVolume * 3)}`);
  $('#w-mute').title = quiet ? 'Unmute (M)' : 'Mute (M) · ↑ ↓ change the volume';
  const slider = $('#w-volume');
  if (document.activeElement !== slider) slider.value = settings.muted ? 0 : settings.previewVolume;
  fillSlider(slider);
}
function setVolume(v) {
  settings.previewVolume = Math.round(clamp(v, 0, 1) * 100) / 100;
  settings.muted = settings.previewVolume < 0.001;
  saveSettings();
  applyPreviewVolume();
}
function toggleMute() {
  if (settings.muted && settings.previewVolume < 0.001) settings.previewVolume = 1;
  settings.muted = !settings.muted;
  saveSettings();
  applyPreviewVolume();
  toast(settings.muted ? 'Muted' : `Volume ${Math.round(settings.previewVolume * 100)}%`, 900);
}
$('#w-mute').addEventListener('click', toggleMute);
$('#w-volume').addEventListener('input', (e) => setVolume(Number(e.target.value)));
$('#w-volume').addEventListener('change', (e) => e.target.blur()); // arrow keys go back to frame stepping

// ---------------------------------------------------------------------------
// Sound effects
// ---------------------------------------------------------------------------
const sfxAudio = new Map(); // sfx id -> HTMLAudioElement
const urlCache = new Map(); // file path -> media URL
async function mediaUrl(path) {
  if (!urlCache.has(path)) urlCache.set(path, await invoke('media_url', { path }));
  return urlCache.get(path);
}
async function audioFor(s) {
  let el = sfxAudio.get(s.id);
  if (!el) {
    el = new Audio(await mediaUrl(s.path));
    el.preload = 'auto';
    sfxAudio.set(s.id, el);
    el.addEventListener('loadedmetadata', () => {
      s.duration = el.duration;
      renderTimeline();
    });
  }
  return el;
}
async function playSfx(s, offset) {
  const el = await audioFor(s);
  el.volume = clamp(s.volume * settings.previewVolume, 0, 1);
  el.currentTime = offset;
  el.play().catch(() => {});
}
function startSfxAt(t) {
  for (const s of S.sfx) if (s.duration && t > s.at && t < s.at + s.duration) playSfx(s, t - s.at);
}
let previewEl = null;
function stopAllSfx() {
  for (const el of sfxAudio.values()) el.pause();
  if (previewEl) previewEl.pause();
}
async function previewLibrarySound(item) {
  if (!previewEl) previewEl = new Audio();
  const url = await mediaUrl(item.path);
  if (previewEl.src === url && !previewEl.paused) return previewEl.pause();
  previewEl.src = url;
  previewEl.volume = settings.previewVolume;
  previewEl.play().catch(() => toast("Can't play that sound file"));
}

function placeSound(item, at = currentT()) {
  if (!S.path) return toast('Open a video first');
  const s = { id: uid(), path: item.path, name: item.name, at: clamp(at, 0, duration()), volume: 1, duration: 0 };
  S.sfx.push(s);
  S.selectedSfx = s.id;
  audioFor(s);
  syncAll();
}
function removeSfx(id) {
  const el = sfxAudio.get(id);
  if (el) el.pause();
  sfxAudio.delete(id);
  S.sfx = S.sfx.filter((s) => s.id !== id);
  if (S.selectedSfx === id) S.selectedSfx = null;
  syncAll();
}

function addToLibrary(paths) {
  let added = 0;
  for (const p of paths) {
    if (library.some((l) => l.path === p)) continue;
    library.push({ id: uid(), name: stemOf(p), path: p });
    added++;
  }
  saveLibrary();
  if (added && S.tool !== 'sound') toast(`Added ${added} sound${added > 1 ? 's' : ''}. Press 1–9 to drop one at the playhead`);
}

function openSfxItem(s) {
  S.selectedSfx = s.id;
  if (S.tool !== 'sound') setTool('sound');
  else syncAll();
}

// ---------------------------------------------------------------------------
// Timeline geometry + rendering
// ---------------------------------------------------------------------------
const tToX = (t) => ((t - S.view.start) / (S.view.end - S.view.start || 1)) * strip.clientWidth;
const xToT = (x) => S.view.start + (x / (strip.clientWidth || 1)) * (S.view.end - S.view.start);

// Narrowest view: about 8 frames across the whole timeline.
const minSpan = () => Math.min(duration(), Math.max(0.12, 8 / fps()));
const isZoomed = () => S.view.end - S.view.start < duration() - 1e-6;

function setView(start, end) {
  const d = duration();
  const span = clamp(end - start, minSpan(), d);
  start = clamp(start, 0, d - span);
  S.view = { start, end: start + span };
  renderTimeline();
  requestDetail();
}
/** Keep the playhead where it is on screen if it's visible, else zoom around the middle. */
function zoomAnchor() {
  const t = currentT();
  return t >= S.view.start && t <= S.view.end ? t : (S.view.start + S.view.end) / 2;
}
function zoomToSpan(span, anchorT = zoomAnchor()) {
  const { start, end } = S.view;
  const rel = end > start ? (anchorT - start) / (end - start) : 0.5;
  span = clamp(span, minSpan(), duration());
  setView(anchorT - rel * span, anchorT - rel * span + span);
}
function zoomToSelection() {
  if (!S.path) return;
  const pad = Math.max((S.outT - S.inT) * 0.06, 2 / fps());
  setView(S.inT - pad, S.outT + pad);
}
// The zoom slider is logarithmic: equal steps feel equal at any zoom level.
const spanToSlider = (span) => {
  const d = duration();
  const m = minSpan();
  return d > m ? Math.round((Math.log(span / d) / Math.log(m / d)) * 1000) : 0;
};
const sliderToSpan = (v) => duration() * (minSpan() / duration()) ** (v / 1000);
function zoom(factor, anchorT = zoomAnchor()) {
  const { start, end } = S.view;
  const span = end - start;
  const rel = span ? (anchorT - start) / span : 0.5;
  const ns = span * factor;
  setView(anchorT - rel * ns, anchorT - rel * ns + ns);
}

const slowActive = () =>
  S.slow.enabled && Math.abs(S.slow.speed - 1) > 1e-6 && Math.min(S.slow.end, S.outT) - Math.max(S.slow.start, S.inT) > 0.01;

function renderTimeline() {
  const w = strip.clientWidth;
  const has = !!S.path;
  const xi = has ? tToX(S.inT) : 0;
  const xo = has ? tToX(S.outT) : w;
  const place = (el, left, width) => {
    el.style.left = `${left}px`;
    if (width != null) el.style.width = `${Math.max(0, width)}px`;
  };
  place($('#tl-dim-left'), 0, clamp(xi, 0, w));
  place($('#tl-dim-right'), clamp(xo, 0, w), w - clamp(xo, 0, w));
  place($('#tl-trim'), xi, xo - xi);
  place($('#tl-handle-in'), xi);
  place($('#tl-handle-out'), xo);
  for (const id of ['#tl-handle-in', '#tl-handle-out', '#tl-trim', '#tl-playhead']) $(id).hidden = !has;

  // Effects lane: slow motion as a clip bar (+ a tint on the video clip)
  const slowEl = $('#tl-slow');
  const tint = $('#tl-slow-tint');
  slowEl.hidden = tint.hidden = !(has && S.slow.enabled && S.slow.end > S.slow.start);
  if (!slowEl.hidden) {
    const x0 = tToX(S.slow.start);
    const x1 = tToX(S.slow.end);
    place(slowEl, x0, x1 - x0);
    place(tint, x0, x1 - x0);
    const speed = `${fmtSpeed(S.slow.speed)}×`;
    const fast = S.slow.speed > 1;
    slowEl.classList.toggle('fast', fast);
    tint.classList.toggle('fast', fast);
    slowEl.querySelector('span').textContent = x1 - x0 > 170 ? `${fast ? 'Speed-up' : 'Slow motion'} · ${speed}` : speed;
  }

  const kf = $('#tl-keyframe');
  const showKf = has && !S.exact && !canExactCopy(S.info) && !slowActive() && S.keyframeIn != null && S.keyframeFor === S.inT && S.inT - S.keyframeIn > 0.0005;
  kf.hidden = !showKf;
  if (showKf) place(kf, tToX(S.keyframeIn));

  // Zoom clips
  const zBox = $('#tl-zooms');
  zBox.innerHTML = '';
  $('#lane-zoom').classList.toggle('has', has && (S.zooms.length > 0 || S.tool === 'zoom'));
  for (const z of S.zooms) {
    const x0 = tToX(z.start);
    const x1 = tToX(z.end);
    const m = document.createElement('div');
    m.className = 'zoom-clip' + (z.id === S.selectedZoom ? ' selected' : '');
    m.dataset.id = z.id;
    m.title = `Zoom ${z.amount}× from ${fmt(z.start)} to ${fmt(z.end)}. Drag to move, drag the ends to resize`;
    const ramp = Math.max(0, tToX(z.start + zoomRamp(z)) - x0);
    m.innerHTML = `<i class="ramp in" style="width:${ramp}px"></i><i class="ramp out" style="width:${ramp}px"></i>${icon('zoomfx')}<span>${x1 - x0 > 90 ? `Zoom ${z.amount}×` : `${z.amount}×`}</span>`;
    place(m, x0, x1 - x0);
    zBox.appendChild(m);
  }

  // Sound-effect clips
  const sfxBox = $('#tl-sfx');
  sfxBox.innerHTML = '';
  $('#lane-sfx').classList.toggle('has', has && S.sfx.length > 0);
  for (const s of S.sfx) {
    const m = document.createElement('div');
    m.className = 'sfx-marker' + (s.id === S.selectedSfx ? ' selected' : '');
    m.dataset.id = s.id;
    m.innerHTML = `${icon('sound')}<span></span>`;
    m.lastChild.textContent = s.name;
    m.title = `${s.name} at ${fmt(s.at)}. Drag to move, click for volume`;
    const width = s.duration ? tToX(s.at + s.duration) - tToX(s.at) : 40;
    place(m, tToX(s.at), Math.max(18, width));
    sfxBox.appendChild(m);
  }

  // Freeze frames: a marker on the held frame (the hold adds time, so it has no width here)
  const fzBox = $('#tl-freezes');
  fzBox.innerHTML = '';
  for (const f of S.freezes) {
    const m = document.createElement('div');
    m.className = 'freeze-clip' + (f.id === S.selectedFreeze ? ' selected' : '');
    m.dataset.id = f.id;
    m.title = `Holds the frame at ${fmt(f.at)} for ${fmtSpeed(f.hold)}s, then carries on. Drag to move`;
    m.innerHTML = `${icon('freeze')}<span>${fmtSpeed(f.hold)}s</span>`;
    place(m, tToX(f.at));
    fzBox.appendChild(m);
  }

  // Audio lane: the video's own sound, waveform scaled by its volume
  const audio = $('#tl-audio');
  const hasAudio = has && S.info.audioCount > 0;
  audio.classList.toggle('none', has && !hasAudio);
  audio.classList.toggle('boost', hasAudio && S.origVolume > 1.001);
  audio.classList.toggle('muted', hasAudio && S.origVolume < 0.001);
  const mixOf = has && S.info.audioCount > 1 ? heardTracks(S.info, S.tracks).map((h) => h.track) : [];
  const fromMix = mixOf.length === 1 && mixOf[0] === mixTrack(S.info);
  $('#tl-audio-label').textContent = !has ? '' : !hasAudio ? 'No sound in this video'
    : `Video sound${mixOf.length > 1 ? ` · ${mixOf.length} tracks` : fromMix ? ' · Mix track' : mixOf.length ? ` · ${trackLabel(mixOf[0])}` : ''}${Math.abs(S.origVolume - 1) > 1e-6 ? ` · ${Math.round(S.origVolume * 100)}%` : ''}`;
  // Keep the label inside the part that gets exported.
  $('#lane-audio .clip-label').style.left = `${clamp(xi + 18, 8, Math.max(8, w - 160))}px`;
  const img = $('#tl-wave-img');
  img.hidden = !(hasAudio && S.wave);
  if (!img.hidden) {
    img.style.width = `${(w * duration()) / (S.view.end - S.view.start || 1)}px`;
    img.style.left = `${tToX(0)}px`;
    img.style.webkitMaskImage = img.style.maskImage = `url('${S.wave}')`;
    img.style.transform = `scaleY(${clamp(S.origVolume / 2, 0.02, 1)})`;
  }
  renderTrackRows(w, xi);

  if (has) {
    const span = S.view.end - S.view.start;
    if (document.activeElement !== $('#zoom-slider')) $('#zoom-slider').value = spanToSlider(span);
    fillSlider($('#zoom-slider'));
    $('#zoom-fit').disabled = $('#zoom-out').disabled = !isZoomed();
    $('#zoom-in').disabled = span <= minSpan() + 1e-6;
  }
  $('#tl-playhead').style.left = `${tToX(currentT())}px`;
  renderRuler();
  renderScroll();
  renderThumbs();
}

// Ruler: labelled ticks with dots in between
function renderRuler() {
  const box = $('#tl-ticks');
  const w = strip.clientWidth;
  const span = S.view.end - S.view.start;
  if (!S.path || !w || !span) return (box.innerHTML = '');
  const f = 1 / fps();
  const steps = [f, 2 * f, 5 * f, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600]
    .filter((v, i, a) => i === 0 || v > a[i - 1] + 1e-9);
  const step = steps.find((st) => (st / span) * w >= 90) || 3600;
  const dots = step >= 1 && step <= 2 ? step * 4 : 4;
  const first = Math.floor(S.view.start / step) * step;
  let html = '';
  for (let t = first; t <= S.view.end + step; t += step) {
    const x = tToX(t);
    if (x >= -20 && x <= w + 20) {
      const label = step < 0.1 ? fmt(t) : step < 1 ? fmt(t).replace(/(\.\d)\d$/, '$1') : formatTime(t, false);
      // Keep edge labels fully inside the ruler.
      const pos = x < 24 ? `left:${Math.max(0, x)}px;transform:none` : x > w - 24 ? `left:${Math.min(w, x)}px;transform:translateX(-100%)` : `left:${x}px`;
      if (x >= 0 && x <= w) html += `<span class="tick" style="${pos}">${label}</span>`;
    }
    for (let k = 1; k < dots; k++) {
      const xd = tToX(t + (step * k) / dots);
      // No dots right next to a label.
      const gap = Math.min(xd - x, tToX(t + step) - xd);
      if (xd > 0 && xd < w && gap > 24) html += `<i class="tdot" style="left:${xd}px"></i>`;
    }
  }
  box.innerHTML = html;
}

// Scroll bar: shows (and moves) the visible part of the timeline
function renderScroll() {
  const d = duration();
  const thumb = $('#tl-thumb');
  const w = $('#tl-scroll').clientWidth;
  if (!S.path || !d) return (thumb.hidden = true);
  thumb.hidden = false;
  thumb.style.left = `${(S.view.start / d) * w}px`;
  thumb.style.width = `${Math.max(24, ((S.view.end - S.view.start) / d) * w)}px`;
}
new ResizeObserver(() => renderTimeline()).observe(strip);

// Bubble showing the time under a handle while dragging
function bubble(t) {
  const b = $('#tl-bubble');
  if (t == null) return (b.hidden = true);
  $('#tl-hover').hidden = true;
  b.hidden = false;
  b.textContent = drag && drag.fine ? `${fmt(t)} · fine` : fmt(t);
  placeTip(b, tToX(t), strip.clientWidth);
}

// ---------------------------------------------------------------------------
// Timeline interaction
// ---------------------------------------------------------------------------
let drag = null;
track.addEventListener('pointerdown', (e) => {
  if (!S.path || e.button !== 0 || e.target.closest('.tl-head')) return;
  const rect = strip.getBoundingClientRect();
  const t = clamp(xToT(e.clientX - rect.left), 0, duration());
  const tgt = e.target;
  let mode = 'scrub';
  let ref = null;
  const sfxEl = tgt.closest('.sfx-marker');
  const fzEl = tgt.closest('.freeze-clip');
  if (tgt.closest('#tl-handle-in')) mode = 'in';
  else if (tgt.closest('#tl-handle-out')) mode = 'out';
  else if (fzEl) {
    mode = 'freeze';
    ref = S.freezes.find((f) => f.id === fzEl.dataset.id);
    if (ref) S.selectedFreeze = ref.id;
  } else if (sfxEl) {
    mode = 'sfx';
    ref = S.sfx.find((s) => s.id === sfxEl.dataset.id);
  } else if (tgt.closest('.zoom-clip')) {
    const el = tgt.closest('.zoom-clip');
    ref = S.zooms.find((z) => z.id === el.dataset.id);
    const zr = el.getBoundingClientRect();
    const ox = e.clientX - zr.left;
    mode = ox < 8 ? 'zoom-start' : ox > zr.width - 8 ? 'zoom-end' : 'zoom-move';
    S.selectedZoom = ref.id;
  } else if (tgt.closest('#tl-audio')) {
    mode = 'audio';
  } else if (tgt.closest('#tl-slow')) {
    const sr = $('#tl-slow').getBoundingClientRect();
    const ox = e.clientX - sr.left;
    mode = ox < 8 ? 'slow-start' : ox > sr.width - 8 ? 'slow-end' : 'slow-move';
  }
  drag = {
    mode, ref, t0: t, x0: e.clientX, lastX: e.clientX, acc: 0, fine: false, moved: false, edgeRaf: 0,
    in0: S.inT, out0: S.outT,
    at0: mode === 'sfx' && ref ? ref.at : 0, fz0: mode === 'freeze' && ref ? ref.at : 0,
    s0: S.slow.start, e0: S.slow.end,
    zs0: mode.startsWith('zoom') && ref ? ref.start : 0, ze0: mode.startsWith('zoom') && ref ? ref.end : 0,
  };
  if (mode === 'in' || mode === 'out') $(`#tl-handle-${mode}`).classList.add('active');
  if (['scrub', 'in', 'out', 'freeze'].includes(mode)) video.pause();
  track.setPointerCapture(e.pointerId);
  if (mode === 'scrub') seek(t);
});
track.addEventListener('pointermove', (e) => {
  if (!drag) return;
  if (Math.abs(e.clientX - drag.x0) > 3) drag.moved = true;
  const dx = e.clientX - drag.lastX;
  drag.lastX = e.clientX;
  if (!drag.moved) return;
  // Move by how far the pointer moved, so Shift can slow it down 10× for fine adjustment.
  drag.fine = e.shiftKey;
  drag.acc += pxToT(dx) * (e.shiftKey ? 0.1 : 1);
  applyDrag();
  if (!drag.edgeRaf) drag.edgeRaf = requestAnimationFrame(edgeScroll);
});
const pxToT = (px) => (px / (strip.clientWidth || 1)) * (S.view.end - S.view.start);
const snapFrame = (t) => Math.round(t * fps()) / fps();

// Dragging something against the edge of a zoomed timeline scrolls it along.
function edgeScroll() {
  if (!drag) return;
  drag.edgeRaf = 0;
  if (drag.mode === 'scrub' || drag.mode === 'audio' || !isZoomed()) return;
  const rect = strip.getBoundingClientRect();
  const x = drag.lastX - rect.left;
  const dir = x < 28 ? -1 : x > rect.width - 28 ? 1 : 0;
  if (!dir) return;
  const before = S.view.start;
  const step = (S.view.end - S.view.start) * 0.012 * dir;
  setView(S.view.start + step, S.view.end + step);
  const moved = S.view.start - before;
  if (moved) {
    drag.acc += moved;
    applyDrag();
  }
  drag.edgeRaf = requestAnimationFrame(edgeScroll);
}
track.addEventListener('pointerup', (e) => {
  if (!drag) return;
  track.releasePointerCapture(e.pointerId);
  if (drag.edgeRaf) cancelAnimationFrame(drag.edgeRaf);
  const { mode, moved, ref } = drag;
  drag = null;
  bubble(null);
  $$('.tl-handle').forEach((h) => h.classList.remove('active'));
  if (!moved) {
    // Plain clicks open the matching tool.
    if (mode === 'sfx' && ref) openSfxItem(ref);
    else if (mode === 'freeze' && ref) {
      S.tool = 'freeze';
      seek(ref.at + 0.5 / fps());
      syncAll();
    }
    else if (mode.startsWith('zoom')) {
      S.tool = 'zoom';
      video.pause();
      seek(clamp(xToT(e.clientX - strip.getBoundingClientRect().left), ref.start, ref.end));
      syncAll();
    }
    else if (mode.startsWith('slow')) setTool('slow');
    else if (mode === 'audio') {
      if (S.info.audioCount > 0) setTool('amp');
      seek(xToT(e.clientX - strip.getBoundingClientRect().left));
    }
    else if (mode === 'in' || mode === 'out') {
      setTool('trim');
      seek(mode === 'in' ? S.inT : S.outT);
    }
    return;
  }
  if (mode === 'in' || mode === 'out') requestKeyframe();
  syncAll();
});

function applyDrag() {
  const rect = strip.getBoundingClientRect();
  const d = duration();
  const dt = drag.acc;
  const minLen = Math.max(1 / fps(), 0.05);
  switch (drag.mode) {
    case 'scrub':
    case 'audio':
      seek(clamp(xToT(drag.lastX - rect.left), 0, d));
      break;
    case 'in':
      S.inT = clamp(snapFrame(drag.in0 + dt), 0, S.outT - minLen);
      seek(S.inT);
      bubble(S.inT);
      break;
    case 'out':
      S.outT = clamp(snapFrame(drag.out0 + dt), S.inT + minLen, d);
      seek(S.outT);
      bubble(S.outT);
      break;
    case 'freeze':
      if (drag.ref) {
        drag.ref.at = clamp(Math.floor((drag.fz0 + dt) * fps() + 1e-6) / fps(), S.inT, Math.max(S.inT, S.outT - 1 / fps()));
        seek(drag.ref.at + 0.5 / fps()); // show the exact frame being held
        bubble(drag.ref.at);
      }
      break;
    case 'sfx':
      if (drag.ref) {
        drag.ref.at = clamp(drag.at0 + dt, 0, d);
        bubble(drag.ref.at);
      }
      break;
    case 'zoom-start':
    case 'zoom-end':
    case 'zoom-move': {
      // Zooms can't overlap each other.
      const z = drag.ref;
      const i = S.zooms.indexOf(z);
      const lo = i > 0 ? S.zooms[i - 1].end : 0;
      const hi = i < S.zooms.length - 1 ? S.zooms[i + 1].start : d;
      if (drag.mode === 'zoom-start') z.start = clamp(snapFrame(drag.zs0 + dt), lo, z.end - 0.3);
      else if (drag.mode === 'zoom-end') z.end = clamp(snapFrame(drag.ze0 + dt), z.start + 0.3, hi);
      else {
        const len = drag.ze0 - drag.zs0;
        z.start = clamp(snapFrame(drag.zs0 + dt), lo, hi - len);
        z.end = z.start + len;
      }
      bubble(drag.mode === 'zoom-end' ? z.end : z.start);
      break;
    }
    case 'slow-start':
      S.slow.start = clamp(snapFrame(drag.s0 + dt), 0, S.slow.end - 0.05);
      bubble(S.slow.start);
      break;
    case 'slow-end':
      S.slow.end = clamp(snapFrame(drag.e0 + dt), S.slow.start + 0.05, d);
      bubble(S.slow.end);
      break;
    case 'slow-move': {
      const w = drag.e0 - drag.s0;
      S.slow.start = clamp(drag.s0 + dt, 0, d - w);
      S.slow.end = S.slow.start + w;
      bubble(S.slow.start);
      break;
    }
  }
  renderTimeline();
}

$('#tl').addEventListener(
  'wheel',
  (e) => {
    if (!S.path || e.target.closest('.tl-head')) return;
    e.preventDefault();
    const rect = strip.getBoundingClientRect();
    const x = clamp(e.clientX - rect.left, 0, rect.width);
    const span = S.view.end - S.view.start;
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const delta = ((e.deltaX || e.deltaY) / rect.width) * span;
      setView(S.view.start + delta, S.view.end + delta);
    } else {
      zoom(Math.exp(e.deltaY * 0.0015), xToT(x));
    }
  },
  { passive: false },
);
$('#zoom-fit').addEventListener('click', () => setView(0, duration()));
$('#zoom-sel').addEventListener('click', zoomToSelection);
$('#zoom-in').addEventListener('click', () => zoom(0.5));
$('#zoom-out').addEventListener('click', () => zoom(2));
$('#zoom-slider').addEventListener('input', (e) => zoomToSpan(sliderToSpan(Number(e.target.value))));

// Trim tool: type exact start / end times.
function bindTimeField(el, apply) {
  const commit = () => {
    const t = parseTime(el.value);
    if (isFinite(t)) apply(t);
    else syncAll();
  };
  el.addEventListener('change', commit);
  el.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') el.blur();
    if (e.key === 'Escape') { el.value = ''; el.blur(); syncAll(); }
  });
}

// ---------------------------------------------------------------------------
// Trim, slow-mo, keyframes
// ---------------------------------------------------------------------------
function setIn(t) {
  if (!S.path) return;
  // Start at the beginning of the frame on screen (Watch steps land mid-frame).
  t = Math.floor(t * fps() + 1e-6) / fps();
  // Never an empty selection: a start at the very end still leaves the shortest trim.
  S.inT = clamp(t, 0, Math.max(0, duration() - minTrim()));
  if (S.inT >= S.outT) S.outT = duration();
  afterTrimChange();
}
function setOut(t) {
  if (!S.path) return;
  S.outT = clamp(t, Math.min(minTrim(), duration()), duration());
  if (S.outT <= S.inT) S.inT = 0;
  afterTrimChange();
}
/** The shortest trim: one frame, or 50 ms for very high frame rates. */
const minTrim = () => Math.max(1 / fps(), 0.05);
function afterTrimChange() {
  requestKeyframe();
  syncAll();
}

let kfTimer = null;
let kfSeq = 0;
function requestKeyframe() {
  clearTimeout(kfTimer);
  kfTimer = setTimeout(() => ensureKeyframe().catch(() => {}), 120);
}
async function ensureKeyframe() {
  if (!S.path) return null;
  if (S.keyframeFor === S.inT && S.keyframeIn != null) return S.keyframeIn;
  const seq = ++kfSeq;
  const { inT, path } = S;
  const kfs = await invoke('keyframes_near', { path, t: inT, start: S.info.start });
  const k = snapToKeyframe(kfs, inT);
  if (seq === kfSeq && path === S.path && inT === S.inT) {
    S.keyframeIn = k;
    S.keyframeFor = inT;
    syncAll();
  }
  return k;
}

function addSlowAtPlayhead() {
  if (!S.path) return;
  const t = currentT();
  const half = Math.min(1, (S.outT - S.inT) / 4);
  S.slow.enabled = true;
  S.slow.start = clamp(t - half, S.inT, S.outT - 0.1);
  S.slow.end = clamp(S.slow.start + half * 2, S.slow.start + 0.1, S.outT);
  S.tool = 'slow';
  syncAll();
}

// ---------------------------------------------------------------------------
function syncAll() {
  wakeTick();
  const has = !!S.path;
  document.body.classList.toggle('empty', !has);
  document.body.classList.toggle('mode-watch', S.mode === 'watch');
  document.body.classList.toggle('mode-edit', S.mode === 'edit');
  // Watching a preview copy (format the webview can't decode)? Say so; exports still use the original.
  $('#w-proxy').hidden = $('#e-proxy').hidden = !(has && S.usingProxy);
  for (const id of ['#w-play', '#w-more', '#w-back5', '#w-fwd5', '#w-back10', '#w-fwd10', '#w-split']) $(id).disabled = !has;
  renderWatch();
  for (const id of ['#btn-play', '#btn-to-start', '#btn-back10', '#btn-back5', '#btn-fwd5', '#btn-fwd10', '#btn-export']) $(id).disabled = !has || (id === '#btn-export' && S.busy === 'export');

  // Rows (controls next to each lane) + the export sheet
  $$('.opt').forEach((o) => o.classList.toggle('active', o.dataset.for === S.tool));
  renderZoomBox();
  lastZoomCss = '!';
  renderRows();
  // Export
  $('#exact').checked = S.exact;
  // MP4/MOV-friendly files always start on the exact frame, losslessly: nothing to choose.
  $('#exact').closest('label').hidden = has && canExactCopy(S.info);
  // Only for videos with several audio tracks (a setting: it stays for the next ones).
  $('#keep-tracks').checked = !!settings.keepTracks;
  $('#keep-tracks').closest('label').hidden = !has || S.info.audioCount < 2;
  $('#set-quality').value = settings.quality;
  $('#set-encoder').value = settings.encoder;
  applyPreviewVolume();
  renderTimeline();
  updateExportInfo();
}

function currentEdit() {
  return {
    inT: S.inT,
    outT: S.outT,
    exact: S.exact,
    keyframeIn: S.keyframeFor === S.inT ? S.keyframeIn : S.inT,
    slow: { ...S.slow },
    sfx: S.sfx.map((s) => ({ path: s.path, at: s.at, volume: s.volume })),
    zooms: S.zooms.map(({ start, end, amount, fx, fy, ease }) => ({ start, end, amount, fx, fy, ease })),
    freezes: S.freezes.map(({ at, hold }) => ({ at, hold })),
    origVolume: S.origVolume,
    keepTracks: !!settings.keepTracks,
    tracks: heardTracks(S.info, S.tracks),
  };
}

function updateExportInfo() {
  if (!S.path) return;
  const plan = planExport(S.info, currentEdit());
  const nParts = 1;
  renderSave(plan.ext, nParts);

  const modeEl = $('#export-mode');
  modeEl.className = plan.mode === 'reencode' ? 'reencode' : '';
  modeEl.innerHTML = '<span class="dot"></span>';
  modeEl.append(
    plan.mode === 'copy' ? 'Lossless: original quality, bit for bit'
      : plan.mode === 'copy-video' ? (plan.onlyMixing ? `Lossless video, ${plan.audioTracks.length} audio tracks mixed into one` : 'Lossless video, sound remixed')
        : `Re-encoded for ${plan.reasons.join(' and ') || 'this edit'}, visually lossless`,
  );

  const lines = [];
  if (plan.mode === 'reencode') {
    const enc = pickEncoder(S.info, S.encoders, settings.encoder);
    lines.push(`Uses your ${enc.vendor === 'cpu' ? 'processor' : VENDOR_LABEL[enc.vendor]}.`);
  } else if (S.keyframeFor !== S.inT && !canExactCopy(S.info)) {
    lines.push('Finding the nearest keyframe…');
  } else if (plan.snapDelta > 0.0005) {
    lines.push(`Starts ${plan.snapDelta.toFixed(2)}s early, at the nearest keyframe. "Exact start frame" under Advanced avoids that.`);
  }
  const tracks = tracksNote(plan);
  if (tracks) lines.push(tracks);
  lines.push(nParts > 1 ? `${nParts} videos, ${fmt(plan.outDuration)} in total.` : `${fmt(plan.outDuration)} long.`);
  $('#export-detail').textContent = lines.join(' ');
}

/** What an export does with a video's audio tracks, when it has several (else ''); `where` says how to keep them apart. */
function tracksNote(plan, where = 'Advanced') {
  const n = S.info.audioCount;
  if (n < 2) return '';
  if (!plan.audioTracks) return `Keeps its ${n} audio tracks separate, as in the original (most players only play the first).`;
  if (plan.mixTrackOnly) return `Its sound is its Mix track, which already has the other ${n - 1} in it.`;
  // Not every track (a Mix track's parts): name the ones that are mixed.
  const which = plan.audioTracks.length < n ? `${listNames(plan.audioTracks.map(trackLabel))} tracks` : `${n} audio tracks`;
  if (settings.keepTracks) return `Its ${which} are mixed into one, as the sound changes need them together.`;
  return `Its ${which} are mixed into one, which every player plays (${where} keeps them separate).`;
}
/** An audio track's name as the editor shows it: its own ("Game", "Mic"), else "Track 2". */
const trackLabel = (i) => (S.info.audioNames && S.info.audioNames[i]) || `Track ${i + 1}`;
/** "A", "A and B", "A, B and C". */
const listNames = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
function setKeepTracks(on) {
  settings.keepTracks = !!on;
  saveSettings();
  syncAll();
}

// ---------------------------------------------------------------------------
// Save options
// ---------------------------------------------------------------------------
const cleanName = (n) => n.replace(/[\\/:*?"<>|]/g, '_');
const defaultSaveName = () => (S.path ? stemOf(S.path) + (settings.suffix || '') : '');
const saveMode = () => S.save.mode;

/** Name for output #part (0 = single file). */
function saveName(part = 0, pad = 1) {
  let base = cleanName(S.save.name.trim()) || defaultSaveName();
  if (!part) return base;
  if (!S.save.nameEdited) base = stemOf(S.path); // "clip_part1", not "clip_edit_part1"
  return `${base}_part${String(part).padStart(pad, '0')}`;
}

let savePreviewSeq = 0;
function renderSave(ext, nParts) {
  const mode = saveMode();
  $$('#save-seg button').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  });
  $('#save-new').hidden = mode !== 'new';
  $('#save-safe').hidden = mode !== 'new';
  $('#save-replace').hidden = mode !== 'replace';
  // One button: "Export" opens the options; in the Export tool it saves.
  const btn = $('#btn-export');
  const inExport = S.tool === 'export';
  btn.classList.toggle('replace', inExport && mode === 'replace');
  btn.classList.toggle('confirm', S.confirmReplace);
  $('#btn-export-label').textContent = !inExport ? 'Export'
    : S.busy === 'export' ? 'Saving…'
      : S.confirmReplace ? 'Click to confirm'
        : mode === 'replace' ? 'Replace original' : nParts > 1 ? `Save ${nParts} videos` : 'Save video';
  btn.title = !inExport ? 'Choose how to save (Ctrl+S saves right away)' : '';

  if (document.activeElement !== $('#save-name')) $('#save-name').value = S.save.name;
  $('#save-ext').textContent = nParts > 1 ? `_part1–${nParts}.${ext}` : `.${ext}`;
  $('#save-folder').textContent = settings.outDir || dirname(S.path);
  $('#save-folder-change').title = `${settings.outDir || dirname(S.path)}\nClick to choose another folder`;
  $('#save-folder-reset').hidden = !settings.outDir;
  $('#replace-name').textContent = basename(S.path);

  // Show the real name if that file already exists (we never overwrite).
  const seq = ++savePreviewSeq;
  const name = saveName(nParts > 1 ? 1 : 0, String(nParts).length);
  invoke('output_path', { src: S.path, ext, name, dir: settings.outDir || null }).then((p) => {
    if (seq !== savePreviewSeq) return;
    const wanted = `${name}.${ext}`;
    $('#save-note').textContent = basename(p) !== wanted ? `${wanted} exists already, so this saves as ${basename(p)}` : '';
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------
T.event.listen('ffmpeg-progress', (e) => {
  const { ratio, speed } = e.payload;
  if (S.busy === 'export' && S.quick) {
    $('#w-trim-save').textContent = `Saving… ${Math.round(ratio * 100)}%`;
  } else if (S.busy === 'export') {
    // Map this ffmpeg run's progress onto the whole (multi-part) export.
    const p = S.progress || { base: 0, weight: 1, label: '' };
    const overall = clamp(p.base + ratio * p.weight, 0, 1);
    $('#export-bar').style.width = `${(overall * 100).toFixed(1)}%`;
    $('#export-status').textContent = `${p.label}${Math.round(overall * 100)}%${speed && speed !== 'N/A' ? ` · ${speed}` : ''}`;
  } else if (S.busy === 'split') {
    const p = S.progress || { base: 0, weight: 1, label: '' };
    const overall = clamp(p.base + ratio * p.weight, 0, 1);
    $('#split-bar').style.width = `${(overall * 100).toFixed(1)}%`;
    $('#split-status').textContent = `${p.label}${Math.round(overall * 100)}%`;
  } else if (S.busy === 'proxy') {
    $('#overlay-bar').style.width = `${(ratio * 100).toFixed(1)}%`;
  }
});

// Stop was pressed. Every ffmpeg run checks this first: a click that lands between two
// parts of a split finds nothing running to stop, and must still stop the rest.
let cancelRequested = false;
const cancelJob = () => {
  cancelRequested = true;
  return invoke('cancel_ffmpeg');
};

let confirmTimer;
/** The Export button: first click shows the save options, the next one saves. */
function onExportButton() {
  if (!S.path || S.busy) return;
  if (S.tool !== 'export') {
    $('#export-result').hidden = true;
    return setTool('export');
  }
  doExport();
}

async function doExport() {
  if (!S.path || S.busy) return;
  if (S.outT - S.inT < 0.05) return toast('The selection is too short');
  if (S.tool !== 'export') {
    S.tool = 'export';
    syncAll();
  }
  video.pause();
  const replacing = saveMode() === 'replace';
  if (replacing && !S.confirmReplace) {
    // Replacing is the one destructive action: ask for a second click, inline.
    S.confirmReplace = true;
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => { S.confirmReplace = false; updateExportInfo(); }, 6000);
    updateExportInfo();
    return;
  }
  S.confirmReplace = false;
  clearTimeout(confirmTimer);
  // The video this export reads, pinned for the whole run.
  const src = { path: S.path, info: S.info };
  const source = src.path;
  const startedAt = performance.now();
  const result = $('#export-result');
  result.hidden = true;

  S.busy = 'export';
  cancelRequested = false;
  S.progress = null;
  $('#export-progress').hidden = false;
  $('#export-bar').style.width = '0%';
  $('#export-status').textContent = 'Starting…';
  syncAll();

  const saved = [];
  let current = null;
  let total = 1;
  try {
    const base = currentEdit();
    if (planExport(src.info, base).mode !== 'reencode') base.keyframeIn = await ensureKeyframe();
    else if (S.encodersReady) await S.encodersReady;
    const edits = [base];
    total = edits.length;
    const plans = edits.map((e) => planExport(src.info, e));
    const totalDur = plans.reduce((a, p) => a + p.outDuration, 0) || 1;
    const pad = String(total).length;

    let done = 0;
    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i];
      const outputPath = replacing
        ? await invoke('temp_output_path', { src: source, ext: plan.ext })
        : await invoke('output_path', { src: source, ext: plan.ext, name: saveName(total > 1 ? i + 1 : 0, pad), dir: settings.outDir || null });
      current = outputPath;
      S.progress = { base: done / totalDur, weight: plan.outDuration / totalDur, label: total > 1 ? `Part ${i + 1} of ${total} · ` : '' };
      await runExport(src, plan, outputPath);
      saved.push(outputPath);
      current = null;
      done += plan.outDuration;
    }

    let headline = total > 1 ? `Saved ${total} new videos` : 'Saved';
    if (replacing) {
      // Only now, with the edit fully written, is the original touched.
      $('#export-status').textContent = 'Replacing the original…';
      saved[0] = await invoke('replace_original', { original: source, temp: saved[0] });
      headline = 'Replaced (the old version is in the Recycle Bin)';
      await openVideo(saved[0], { afterReplace: true });
    }
    const secs = (performance.now() - startedAt) / 1000;
    const took = secs < 10 ? secs.toFixed(1) : Math.round(secs);
    result.innerHTML = `<span class="ok">${icon('check')}<b></b></span><span class="dim"></span>
      <button class="btn" data-a="reveal">Show in folder</button><button class="btn" data-a="open">Play</button>`;
    result.querySelector('b').textContent = `${headline} in ${took}s`;
    result.querySelector('.dim').textContent = total > 1 ? `${basename(saved[0])} … ${basename(saved[saved.length - 1])}` : basename(saved[0]);
    result.onclick = (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'reveal') invoke('reveal', { path: saved[0] });
      if (a === 'open') invoke('open_external', { path: saved[0] });
    };
  } catch (e) {
    if (current) invoke('remove_file', { path: current });
    const kept = saved.length ? ` ${saved.length} of ${total} parts were saved.` : '';
    result.innerHTML = '<span></span><div class="err"></div>';
    if (String(e) === 'cancelled') {
      result.firstChild.textContent = `Export cancelled.${kept}`;
      result.lastChild.remove();
    } else {
      result.firstChild.textContent = `Export failed.${kept}`;
      result.querySelector('.err').textContent = String(e);
    }
  } finally {
    S.busy = null;
    S.progress = null;
    result.hidden = false;
    $('#export-progress').hidden = true;
    syncAll(); // also refreshes the name preview: the one we just used is taken
  }
}

/**
 * Run one export of src ({ path, info }: the video as it was when the job started, whatever
 * is open by now); if a GPU encoder fails, retry once on the CPU.
 */
async function runExport(src, plan, outputPath) {
  let encoder = pickEncoder(src.info, S.encoders, settings.encoder, !!plan.discord);
  const run = async (enc) => {
    if (cancelRequested) throw 'cancelled';
    await invoke('run_ffmpeg', {
      args: buildExportArgs(src.info, plan, { inputPath: src.path, outputPath, encoder: enc, quality: settings.quality }),
      duration: plan.outDuration,
      output: outputPath,
    });
  };
  try {
    await run(encoder);
  } catch (e) {
    if (String(e) === 'cancelled' || plan.mode !== 'reencode' || encoder.vendor === 'cpu') throw e;
    $('#export-status').textContent = 'Graphics card encoder failed, retrying on the processor…';
    encoder = pickEncoder(src.info, S.encoders.filter((n) => n.startsWith('lib')), 'cpu', !!plan.discord);
    await run(encoder);
  }
}

// ---------------------------------------------------------------------------
// Watch mode: a player for investigating clips
// ---------------------------------------------------------------------------
function setMode(mode) {
  if (S.mode === mode) return;
  closeMenu(); // its button is about to be hidden
  // Marked a moment in Watch? Make it the trim when you start editing.
  if (mode === 'edit' && S.path) {
    const { a, b } = S.loop;
    const untouched = S.inT <= 0.001 && S.outT >= duration() - 0.001;
    if (a != null && b != null && untouched) {
      S.inT = Math.floor(a * fps() + 1e-6) / fps();
      S.outT = b;
      requestKeyframe();
      toast('Trim set to your loop');
    }
  }
  if (S.quick) S.quick = null;
  cancelHold();
  S.mode = mode;
  settings.mode = mode;
  saveSettings();
  S.confirmReplace = false;
  video.style.transform = 'none';
  lastMagCss = '';
  lastZoomCss = '!';
  syncAll();
}
$('#w-full-edit').addEventListener('click', () => setMode('edit'));
$('#e-back').addEventListener('click', () => setMode('watch'));

// Full screen (the whole window). Controls float over the video and fade while playing.
const appWindow = T.window.getCurrentWindow();
async function setFullscreen(on) {
  try {
    if (appWindow.setFullscreen) await appWindow.setFullscreen(on);
    else if (on) await document.documentElement.requestFullscreen();
    else if (document.fullscreenElement) await document.exitFullscreen();
  } catch {
    // Not supported here: ignore.
  }
  document.body.classList.toggle('fullscreen', on);
  $('#w-fullscreen use').setAttribute('href', on ? '#i-fullscreen-exit' : '#i-fullscreen');
  $('#w-fullscreen').title = on ? 'Exit full screen (Esc)' : 'Full screen (F, or double-click the video)';
  wakeControls();
  layoutFrame();
}
const isFullscreen = () => document.body.classList.contains('fullscreen');
const toggleFullscreen = () => setFullscreen(!isFullscreen());
$('#w-fullscreen').addEventListener('click', toggleFullscreen);
// Keep in sync if the OS takes the window out of full screen.
addEventListener('resize', async () => {
  if (!isFullscreen() || !appWindow.isFullscreen) return;
  if (!(await appWindow.isFullscreen())) setFullscreen(false);
});
// In full screen the Watch controls behave like an auto-hiding Dock: they slide away after a moment without
// mouse movement (playing or paused) and come straight back when the mouse moves.
const IDLE_MS = 900;
let idleTimer = null;
/** Is the bar in use right now? Then it stays. */
function controlsInUse() {
  const bar = $('#watchbar');
  const typing = document.activeElement && bar.contains(document.activeElement) && document.activeElement.matches('input:not([type="range"])');
  return S.mode !== 'watch' || !S.path || !!S.quick || pointerOverBar() || !!popMenu || clipsOpen()
    || !!document.querySelector('dialog[open]') || scrub.classList.contains('drag') || quickDragging || typing;
}
function hideControls() {
  clearTimeout(idleTimer);
  if (!isFullscreen()) return; // in a window the bar is docked below the video
  if (controlsInUse()) return (idleTimer = setTimeout(hideControls, IDLE_MS));
  document.body.classList.add('idle');
}
function wakeControls() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(hideControls, IDLE_MS);
}
// Only real movement counts: the webview also sends "moves" with the cursor standing still
// (e.g. when the bar itself fades under it), which would make it flicker back.
let lastPointer = '';
let pointerAt = null; // last cursor position in the window (null = outside it)
/** Cursor over the bar? (Not :hover: that isn't updated when the bar reappears under a still cursor.) */
function pointerOverBar() {
  const over = 18; // the seek bar's grab area and its pin's head reach this far above the bar
  if (!pointerAt) return false;
  const r = $('#watchbar').getBoundingClientRect();
  return pointerAt.x >= r.left && pointerAt.x <= r.right && pointerAt.y >= r.top - over && pointerAt.y <= r.bottom;
}
document.addEventListener('pointermove', (e) => {
  pointerAt = { x: e.clientX, y: e.clientY };
  const at = `${e.screenX},${e.screenY}`;
  if (at === lastPointer) return;
  lastPointer = at;
  wakeControls();
}, { passive: true });
for (const ev of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(ev, wakeControls, { passive: true });
// Mouse left the window: hide right away, like the Dock (unless it's busy, e.g. mid-drag).
document.addEventListener('mouseout', (e) => {
  if (e.relatedTarget) return;
  lastPointer = '';
  pointerAt = null;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(hideControls, 60);
});
video.addEventListener('pause', wakeControls);

// Seek bar + readouts
let lastWatchT = -1;
const frameCount = () => Math.max(1, Math.round(duration() * fps()));
const frameAt = (t) => clamp(Math.floor(t * fps() + 1e-6) + 1, 1, frameCount());
/** Watch speed: 1 -> "1.0", 0.25 -> "0.25" (like the design's "1.0"). */
/** The labels below the seek bar: whole seconds (the tooltips show the exact time). */
const fmtLabel = (t) => formatTime(t, false);
const fmtRate = (v) => (Number.isInteger(v) ? v.toFixed(1) : fmtSpeed(v));
function renderWatchTime(t) {
  lastWatchT = t;
  const d = duration() || 1;
  scrub.style.setProperty('--p', clamp(t / d, 0, 1));
  const n = frameAt(t);
  const time = $('#w-time');
  if (S.quick && S.mode === 'watch') return; // while trimming the labels show the trim's start and end
  time.textContent = settings.showFrames ? `Frame ${n.toLocaleString()}` : fmtLabel(t);
  time.title = `${settings.showFrames ? fmt(t) : `Frame ${n.toLocaleString()}`} of ${frameCount().toLocaleString()} · ${Math.round(fps() * 100) / 100} fps\nClick to show ${settings.showFrames ? 'the time' : 'frame numbers'}`;
}
function renderWatch() {
  renderClips();
  const r = S.watchRate;
  $('#w-speed-label').textContent = fmtRate(r);
  $('#w-speed').classList.toggle('changed', Math.abs(r - 1) > 1e-6);
  $('#w-total').textContent = !S.path ? '0:00' : settings.showFrames ? `of ${frameCount().toLocaleString()}` : formatTime(duration(), false);
  if (S.path) {
    // Room for the longest text: nothing moves as the numbers change.
    const d = duration();
    // Frame numbers are longer, so they only take their room while they're shown.
    const room = (frames) => (settings.showFrames ? frames : fmtLabel(d));
    $('#w-time').dataset.room = room(`Frame ${frameCount().toLocaleString()}`);
    $('#w-total').dataset.room = room(`of ${frameCount().toLocaleString()}`);
    $$('.pb-time').forEach((el) => el.classList.toggle('frames', !!settings.showFrames));
    // Edit-row time fields fit the longest time in this video (0:07.00 or 1:02:07.00)
    $('#editor').style.setProperty('--tch', fmt(d).length);
  }
  // Loop: yellow button, yellow section with two draggable ends on the seek bar
  const { a, b } = S.loop;
  const on = !!S.path && a != null && b != null;
  document.body.classList.toggle('looping', on && S.mode === 'watch');
  const btn = $('#w-loop-btn');
  btn.classList.toggle('on', on);
  btn.title = on ? `Looping ${fmt(a)} – ${fmt(b)}. Drag its ends on the seek bar. Click to stop (X)`
    : 'Loop what you just watched, then drag its ends on the seek bar (I / O set them to the playhead)';
  if (on) {
    const d = duration() || 1;
    scrub.style.setProperty('--la', a / d);
    scrub.style.setProperty('--lb', b / d);
  }
  renderQuickTrim();
  const mag = $('#w-mag');
  mag.hidden = S.mag.scale <= 1.0001;
  mag.textContent = `${Math.round(S.mag.scale * 100)}%`;
  lastWatchT = -1;
}
$('#w-time').addEventListener('click', () => {
  settings.showFrames = !settings.showFrames;
  saveSettings();
  renderWatch();
});

const scrub = $('#w-scrub');
const scrubT = (e) => {
  const r = scrub.getBoundingClientRect();
  return clamp((e.clientX - r.left) / r.width, 0, 1) * duration();
};
/** The time bubble above the seek bar while dragging a handle. */
/** Time tooltip over the bar. dx: set (even 0) when it belongs to an anchor, whose playhead then steps aside. */
function scrubBubble(t, kind, sub = '', dx = null) {
  const b = $('#w-bubble');
  document.body.classList.toggle('knobtip', t != null && (dx != null || kind === 'loop'));
  if (t == null) return (b.hidden = true);
  const w = scrub.clientWidth;
  b.hidden = false;
  b.className = `tip ${kind || ''}`;
  b.innerHTML = `<span></span>${sub ? '<small></small>' : ''}`;
  b.firstChild.textContent = fmt(t);
  if (sub) b.lastChild.textContent = sub;
  placeTip(b, (t / (duration() || 1)) * w + (dx || 0), w);
}
const KNOB_DX = { in: 0, out: 0 }; // anchors are centred on their time
/**
 * Put a tooltip over x (px within its container). The pill may extend past the container and stops 4px
 * from the window's edges. There its tail slides on towards x, all the way to the pill's end: the corner
 * it reaches loses its rounding, and the side of the tail that would stick out is cut off.
 */
function placeTip(el, x) {
  const half = el.offsetWidth / 2;
  const box = el.offsetParent ? el.offsetParent.getBoundingClientRect() : { left: 0 };
  const minL = -box.left + half + 4;
  const maxL = innerWidth - box.left - half - 4;
  const left = clamp(x, minL, Math.max(minL, maxL));
  el.style.left = `${left}px`;
  const tail = clamp(x - left, -half, half);
  el.style.setProperty('--tail', `${tail}px`);
  const TAIL = 16, CORNER = 13; // half the tail's width, the pill's corner radius (style.css)
  for (const [side, room] of [['l', half + tail], ['r', half - tail]]) {
    el.style.setProperty(`--corner-${side}`, `${clamp(room - TAIL, 0, CORNER)}px`);
    el.style.setProperty(`--cut-${side}`, `${Math.max(0, TAIL - room)}px`);
  }
}
scrub.addEventListener('pointerdown', (e) => {
  if (!S.path || e.button !== 0) return;
  const handle = S.quick && !S.quick.saved && e.target.closest('.w-handle');
  if (handle) return dragQuickHandle(e, handle.id === 'w-h-in' ? 'in' : 'out');
  const loopEnd = !S.quick && e.target.closest('.w-lhandle');
  if (loopEnd) return dragLoopEnd(e, loopEnd.id === 'w-la' ? 'a' : 'b');
  scrub.setPointerCapture(e.pointerId);
  scrub.classList.add('drag');
  const wasPlaying = !video.paused;
  video.pause();
  // Grabbed by the pin's head: it stays under the cursor where you took it, instead of jumping to it.
  const r = scrub.getBoundingClientRect();
  const off = e.target.id === 'w-head' ? e.clientX - r.left - (currentT() / duration()) * r.width : 0;
  const move = (ev) => seek(scrubT({ clientX: ev.clientX - off }));
  if (!off) move(e);
  const up = () => {
    scrub.classList.remove('drag');
    scrub.removeEventListener('pointermove', move);
    scrub.removeEventListener('pointerup', up);
    if (wasPlaying) video.play().catch(() => {});
  };
  scrub.addEventListener('pointermove', move);
  scrub.addEventListener('pointerup', up);
});
let quickDragging = false;
scrub.addEventListener('pointermove', (e) => {
  const hv = $('#w-hover');
  if (nudgeTip) {
    if (`${e.screenX},${e.screenY}` === lastPointer) return; // not a real move (see lastPointer)
    endNudgeTip();
  }
  if (!S.path || quickDragging || e.target.closest('.w-lhandle, .w-handle')) return (hv.hidden = true);
  const r = scrub.getBoundingClientRect();
  hv.hidden = false;
  hv.textContent = fmt(scrubT(e));
  placeTip(hv, clamp(e.clientX - r.left, 0, r.width)); // the bar can be grabbed a little past both ends of the video
});
scrub.addEventListener('pointerleave', () => ($('#w-hover').hidden = true));

// Frame stepping (in the ... menu) repeats while held, like the arrow keys.
function holdRepeat(btn, fn) {
  let timer = null;
  const stop = () => { clearTimeout(timer); clearInterval(timer); timer = null; };
  btn.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || btn.disabled) return;
    fn();
    // The menu can close mid-hold (Esc), and then no pointerup arrives.
    timer = setTimeout(() => { timer = setInterval(() => (btn.isConnected ? fn() : stop()), 70); }, 350);
  });
  btn.addEventListener('click', (e) => { if (!e.detail) fn(); }); // Enter on a focused button
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) btn.addEventListener(ev, stop);
}
$('#w-more').addEventListener('click', (e) => openMenu(e.currentTarget, [
  { icon: 'frame-back', label: 'Previous frame', hint: '←', hold: () => stepFrame(-1) },
  { icon: 'frame-fwd', label: 'Next frame', hint: '→', hold: () => stepFrame(1) },
]));
$('#w-play').addEventListener('click', togglePlay);
$('#w-back5').addEventListener('click', () => seek(currentT() - 5));
$('#w-fwd5').addEventListener('click', () => seek(currentT() + 5));
$('#w-back10').addEventListener('click', () => seek(currentT() - 10));
$('#w-fwd10').addEventListener('click', () => seek(currentT() + 10));

// Playback speed (Watch only; it's not an edit). The value opens a menu with a custom field.
const WATCH_SPEEDS = [0.1, 0.125, 0.25, 0.33, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 8, 16];
const MENU_SPEEDS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4, 8];
function setWatchRate(v) {
  S.watchRate = Math.round(clamp(v, 0.1, 16) * 1000) / 1000;
  settings.watchRate = S.watchRate;
  saveSettings();
  if (!video.paused && S.mode === 'watch') video.playbackRate = S.watchRate;
  renderWatch();
}
const nudgeWatchRate = (dir) => {
  const r = S.watchRate;
  const next = dir > 0 ? WATCH_SPEEDS.find((v) => v > r + 1e-6) : [...WATCH_SPEEDS].reverse().find((v) => v < r - 1e-6);
  if (next) setWatchRate(next);
};
function openSpeedMenu() {
  const r = S.watchRate;
  const custom = !MENU_SPEEDS.some((v) => Math.abs(v - r) < 1e-6);
  openMenu($('#w-speed'), [
    ...MENU_SPEEDS.map((v) => {
      const on = Math.abs(v - r) < 1e-6;
      return { label: `${fmtRate(v)}×`, on, hint: v === 1 ? 'Normal' : '', run: () => setWatchRate(v) };
    }),
    '-',
    { input: { label: 'Custom', value: custom ? fmtSpeed(r) : '', placeholder: '0.1–16',
      apply: (t) => { const v = parseSpeed(t); if (!(v >= 0.1 && v <= 16)) return false; setWatchRate(v); } } },
  ]);
}
$('#w-speed-btn').addEventListener('click', openSpeedMenu);
$('#w-speed-val').addEventListener('click', openSpeedMenu);

// Loop: a yellow section on the seek bar. It's what you just watched, up to the playhead; drag either end to adjust.
const minLoop = () => Math.max(2 / fps(), 0.1);
const defaultLoopLen = () => Math.min(duration(), clamp(duration() * 0.1, 1, 10));
function startLoop() {
  if (!S.path) return;
  const len = defaultLoopLen();
  const t = clamp(currentT(), 0, duration());
  if (t < 0.5) { // nothing to replay yet: loop what comes next
    const a = Math.min(t, duration() - len);
    S.loop = { a, b: a + len };
  } else {
    const ended = video.ended;
    S.loop = { a: Math.max(0, t - len), b: t };
    seek(S.loop.a);
    if (ended) video.play().catch(() => {}); // it only stopped because the clip was over
  }
  renderWatch();
}
// A loop up to the very end of the clip: the video stops there by itself.
video.addEventListener('ended', () => {
  if (S.mode !== 'watch' || S.quick || S.loop.a == null) return;
  seek(S.loop.a);
  video.play().catch(() => {});
});
const clearLoop = () => { S.loop = { a: null, b: null }; renderWatch(); };
const toggleLoop = () => (S.loop.a != null ? clearLoop() : startLoop());
/** I / O: move the loop's start / end to the playhead (starting a loop if there isn't one). */
function setLoopPoint(which) {
  if (!S.path) return;
  const t = currentT();
  const d = duration();
  const len = defaultLoopLen();
  let { a, b } = S.loop;
  if (a == null) {
    a = which === 'a' ? t : Math.max(0, t - len);
    b = which === 'b' ? t : Math.min(d, t + len);
  } else if (which === 'a') {
    a = t;
    if (b - a < minLoop()) b = Math.min(d, a + len);
  } else {
    b = t;
    if (b - a < minLoop()) a = Math.max(0, b - len);
  }
  S.loop = { a, b };
  renderWatch();
}
function dragLoopEnd(e, which) {
  const el = $(which === 'a' ? '#w-la' : '#w-lb');
  el.classList.add('active');
  quickDragging = true;
  $('#w-hover').hidden = true;
  scrub.setPointerCapture(e.pointerId);
  const wasPlaying = !video.paused;
  video.pause();
  // The end sits beside its time (outside the loop): keep the grab point so it doesn't jump.
  const grab = scrubT(e) - S.loop[which];
  settleScrub();
  scrubBubble(S.loop[which], 'loop', '', KNOB_DX[which === 'a' ? 'in' : 'out']);
  const move = (ev) => {
    const t = snapFrame(scrubT(ev) - grab);
    if (which === 'a') S.loop.a = clamp(t, 0, S.loop.b - minLoop());
    else S.loop.b = clamp(t, S.loop.a + minLoop(), duration());
    seek(S.loop[which]); // show the frame under the handle
    scrubBubble(S.loop[which], 'loop', '', KNOB_DX[which === 'a' ? 'in' : 'out']);
    renderWatch();
  };
  const up = () => {
    el.classList.remove('active');
    quickDragging = false;
    scrubBubble(null);
    scrub.removeEventListener('pointermove', move);
    scrub.removeEventListener('pointerup', up);
    if (wasPlaying) { seek(S.loop.a); video.play().catch(() => {}); }
  };
  scrub.addEventListener('pointermove', move);
  scrub.addEventListener('pointerup', up);
}
$('#w-loop-btn').addEventListener('click', toggleLoop);

// Picture zoom: scroll on the video to zoom in where the mouse is, drag to look around.
let lastMagCss = '';
function clampMag() {
  const m = S.mag;
  const W = vframe.clientWidth;
  const H = vframe.clientHeight;
  m.scale = clamp(m.scale, 1, 8);
  m.x = clamp(m.x, W - W * m.scale, 0);
  m.y = clamp(m.y, H - H * m.scale, 0);
}
function applyMagnify() {
  const m = S.mag;
  const css = m.scale > 1.0001 ? `translate(${m.x}px, ${m.y}px) scale(${m.scale})` : 'none';
  document.body.classList.toggle('magnified', m.scale > 1.0001 && S.mode === 'watch');
  if (css === lastMagCss) return;
  lastMagCss = css;
  video.style.transformOrigin = '0 0';
  video.style.transform = css;
}
function magnifyAt(factor, cx, cy) {
  const m = S.mag;
  const s1 = clamp(m.scale * factor, 1, 8);
  m.x = cx - (cx - m.x) * (s1 / m.scale);
  m.y = cy - (cy - m.y) * (s1 / m.scale);
  m.scale = s1;
  clampMag();
  renderWatch();
}
const resetMag = () => { S.mag = { scale: 1, x: 0, y: 0 }; renderWatch(); };
$('#w-mag').addEventListener('click', resetMag);
vframe.addEventListener('wheel', (e) => {
  if (S.mode !== 'watch' || !S.path) return;
  e.preventDefault();
  if (swipeWheel(e)) return; // two fingers sideways: previous / next clip
  const r = vframe.getBoundingClientRect();
  magnifyAt(Math.exp(-e.deltaY * 0.002), e.clientX - r.left, e.clientY - r.top);
}, { passive: false });
vframe.addEventListener('pointerdown', (e) => {
  if (S.mode !== 'watch' || !S.path || e.button !== 0) return;
  const x0 = e.clientX;
  const y0 = e.clientY;
  const m0 = { ...S.mag };
  let moved = false;
  let swiped = false; // a finger moving sideways over a picture that isn't zoomed in
  vframe.setPointerCapture(e.pointerId);
  const move = (ev) => {
    if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > 4) moved = true;
    if (!moved) return;
    if (S.mag.scale <= 1.0001) {
      if (e.pointerType === 'touch' && canSwipe() && (swiped || Math.abs(ev.clientX - x0) > Math.abs(ev.clientY - y0))) {
        swiped = true;
        swipeFollow(x0 - ev.clientX);
      }
      return;
    }
    document.body.classList.add('panning');
    S.mag.x = m0.x + (ev.clientX - x0);
    S.mag.y = m0.y + (ev.clientY - y0);
    clampMag();
  };
  const up = (ev) => {
    document.body.classList.remove('panning');
    vframe.removeEventListener('pointermove', move);
    vframe.removeEventListener('pointerup', up);
    vframe.removeEventListener('pointercancel', up);
    if (swiped) swipeRelease(ev.type === 'pointercancel' ? 0 : x0 - ev.clientX, TOUCH_SWIPE);
    else if (!moved && ev.type === 'pointerup') togglePlay(); // click the picture to play / pause, like most players
  };
  vframe.addEventListener('pointermove', move);
  vframe.addEventListener('pointerup', up);
  vframe.addEventListener('pointercancel', up);
});
vframe.addEventListener('dblclick', () => {
  if (S.mode === 'watch' && S.path) toggleFullscreen();
});
new ResizeObserver(() => { clampMag(); lastMagCss = ''; }).observe(vframe);

// ---------------------------------------------------------------------------
// Clips: the other videos in this one's folder, by name. Swipe sideways on the video (two fingers
// on a touchpad, a finger on a touch screen), click the arrows at its edges or press PgUp / PgDn
// for the previous / next one, which starts playing. The tray (C) shows them all.
// ---------------------------------------------------------------------------
async function loadSiblings(token = S.openToken) {
  if (!S.path) return;
  const list = await invoke('sibling_videos', { path: S.path }).catch(() => null);
  if (!list || token !== S.openToken) return;
  S.siblings = list;
  renderClips();
  if (clipsOpen()) renderClipsTray();
}
// New recordings show up when you come back to the window.
window.addEventListener('focus', () => S.path && loadSiblings());

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const WHEEL_SWIPE = 120; // px of sideways scrolling that goes to the next clip
const TOUCH_SWIPE = 80; // px a finger moves sideways
const canSwipe = () => S.mode === 'watch' && !!S.path && !S.quick && S.mag.scale <= 1.0001 && !working();
let changingClip = false; // the picture is sliding out to one clip and in with the next
let playWhenReady = 0; // the open token of a clip that should start playing when it can

/** While swiping, the picture follows the fingers (dx > 0: towards the next clip). Past either end of
 *  the folder it only gives a little, like a rubber band. */
function swipeFollow(dx) {
  if (changingClip) return;
  const dir = Math.sign(dx);
  const shift = sibling(dir)
    ? -dx * 0.4
    : -dir * 36 * (1 - Math.exp(-Math.abs(dx) / 120));
  vframe.style.translate = `${shift}px 0`;
  vframe.style.opacity = sibling(dir) ? String(1 - Math.min(0.3, Math.abs(dx) / 800)) : '';
}
/** Not far enough: the picture springs back to where it was. */
function swipeBack() {
  if (changingClip || !vframe.style.translate) return;
  const from = { translate: vframe.style.translate, opacity: vframe.style.opacity || '1' };
  vframe.style.translate = vframe.style.opacity = '';
  vframe.animate([from, { translate: '0px 0', opacity: '1' }], { duration: 220, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1)' });
}
/** The fingers let go after moving dx sideways. */
function swipeRelease(dx, far) {
  if (Math.abs(dx) >= far) stepClip(Math.sign(dx));
  else swipeBack();
}
function atEndToast(delta) {
  if (S.siblings.length > 1) toast(delta > 0 ? 'That was the last clip in this folder' : 'This is the first clip in this folder', 1500);
}

// Two fingers on a touchpad arrive as wheel events. One gesture is a run of them with no pause; it
// counts as sideways or not from its first few pixels, so zooming (up / down) never changes clip.
let wheelSwipe = null; // { dx, dy, axis: null | 'x' | 'y', done, timer }
/** Handles a wheel event on the video if it's part of a sideways swipe (returns true). */
function swipeWheel(e) {
  if (e.ctrlKey) return false; // a pinch: zoom
  const g = (wheelSwipe ||= { dx: 0, dy: 0, axis: null, done: false, timer: 0 });
  clearTimeout(g.timer);
  g.timer = setTimeout(() => {
    wheelSwipe = null;
    if (g.axis !== 'x' || g.done) return;
    if (Math.abs(g.dx) >= WHEEL_SWIPE && canSwipe()) atEndToast(Math.sign(g.dx)); // pushed past the end
    swipeBack();
  }, 160);
  const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1; // lines / pages to pixels
  g.dx += e.deltaX * unit;
  g.dy += e.deltaY * unit;
  if (!g.axis) {
    if (Math.abs(g.dx) + Math.abs(g.dy) < 8) return true; // not sure of the direction yet: neither zoom nor swipe
    g.axis = Math.abs(g.dx) > Math.abs(g.dy) ? 'x' : 'y';
  }
  if (g.axis !== 'x') return false;
  if (g.done || !canSwipe()) return true;
  const dir = Math.sign(g.dx);
  if (Math.abs(g.dx) >= WHEEL_SWIPE && sibling(dir)) {
    g.done = true; // the rest of this gesture (and its momentum) does nothing more
    stepClip(dir);
  } else {
    swipeFollow(g.dx);
  }
  return true;
}

/** Previous (-1) / next (1) clip in the folder. */
function stepClip(delta) {
  const next = sibling(delta);
  if (!next) {
    swipeBack();
    return atEndToast(delta);
  }
  showClip(next.path, delta);
}
/** Open another clip of this folder and play it. The picture slides out towards `dir` (-1 / 1) and the
 *  new one slides in from the other side. */
async function showClip(path, dir) {
  if (changingClip || path === S.path) return;
  if (working()) { swipeBack(); return openVideo(path); } // says why it can't
  changingClip = true;
  try {
    const still = reduceMotion.matches;
    const travel = still ? 0 : Math.min(vframe.clientWidth * 0.25, 240);
    const from = { translate: vframe.style.translate || '0px 0', opacity: vframe.style.opacity || '1' };
    const gone = { translate: still ? from.translate : `${-dir * travel}px 0`, opacity: '0' };
    Object.assign(vframe.style, gone);
    await vframe.animate([from, gone], { duration: 140, easing: 'cubic-bezier(0.4, 0, 1, 1)' }).finished.catch(() => {});
    const shown = new Promise((resolve) => {
      video.addEventListener('loadeddata', resolve, { once: true });
      setTimeout(resolve, 700); // didn't open (it says why), or it's slow: show what's there
    });
    await openVideo(path);
    playWhenReady = S.openToken; // a preview copy plays once it's made (fallbackToProxy)
    await shown;
    if (S.path === path && !S.usingProxy && video.paused) togglePlay();
    Object.assign(vframe.style, { translate: '', opacity: '' });
    await vframe.animate([{ translate: `${dir * travel}px 0`, opacity: '0' }, { translate: '0px 0', opacity: '1' }],
      { duration: 220, easing: 'cubic-bezier(0.2, 0.9, 0.3, 1)' }).finished.catch(() => {});
  } finally {
    Object.assign(vframe.style, { translate: '', opacity: '' });
    changingClip = false;
  }
}

// The arrows at the video's edges: shown while the mouse is near that edge.
const stage = $('#stage');
stage.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch') return;
  const r = stage.getBoundingClientRect();
  const x = e.clientX - r.left;
  const near = clamp(r.width * 0.18, 72, 180);
  document.body.classList.toggle('near-left', x < near);
  document.body.classList.toggle('near-right', x > r.width - near);
}, { passive: true });
stage.addEventListener('pointerleave', () => document.body.classList.remove('near-left', 'near-right'));
$('#clip-prev').addEventListener('click', () => stepClip(-1));
$('#clip-next').addEventListener('click', () => stepClip(1));
// A mouse's back / forward buttons
document.addEventListener('mouseup', (e) => {
  if ((e.button !== 3 && e.button !== 4) || S.mode !== 'watch' || !S.path || S.quick || document.querySelector('dialog[open]')) return;
  e.preventDefault();
  stepClip(e.button === 3 ? -1 : 1);
});

/** Arrows, the tray button and the tray's highlighted clip follow the open video. */
function renderClips() {
  const watching = S.mode === 'watch' && !!S.path;
  const prev = watching && !S.quick && sibling(-1);
  const next = watching && !S.quick && sibling(1);
  $('#clip-prev').classList.toggle('can', !!prev);
  $('#clip-next').classList.toggle('can', !!next);
  $('#clip-prev').disabled = !prev;
  $('#clip-next').disabled = !next;
  $('#clip-prev').title = prev ? `Previous clip: ${prev.name} (PgUp)` : '';
  $('#clip-next').title = next ? `Next clip: ${next.name} (PgDn)` : '';
  $('#w-clips').disabled = !S.path;
  if (clipsOpen() && (!watching || S.quick)) setClipsOpen(false);
  if (clipsOpen()) markCurrentClip();
}

const clipsTray = $('#clips');
const clipsRow = $('#clips-row');
const clipsOpen = () => clipsTray.classList.contains('open');
// Thumbnails load as their cards scroll into view: a folder can hold hundreds of clips.
const clipThumbs = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    clipThumbs.unobserve(en.target);
    en.target.loadThumb?.();
  }
}, { root: clipsRow, rootMargin: '0px 400px' });
function setClipsOpen(on) {
  if (on && (!S.path || S.mode !== 'watch' || S.quick)) return;
  if (on === clipsOpen()) return;
  clipsTray.classList.toggle('open', on);
  clipsTray.inert = !on;
  $('#w-clips').setAttribute('aria-expanded', String(on));
  $('#w-clips').classList.toggle('on', on);
  if (on) {
    renderClipsTray();
    markCurrentClip(true);
    loadSiblings(); // anything new in the folder
  } else if (clipsTray.contains(document.activeElement)) {
    document.activeElement.blur();
  }
  wakeControls();
}
function renderClipsTray() {
  fillGrid(clipsRow, S.siblings, () => ({ lazy: clipThumbs, open: (v) => openFromTray(v) }));
  const dir = S.path ? dirname(S.path) : '';
  $('#clips-folder').textContent = basename(dir) || dir;
  $('#clips-folder').title = dir;
  markCurrentClip();
}
/** Highlight the open clip and bring it into view (jump: no scrolling animation). */
function markCurrentClip(jump = false) {
  let cur = null;
  for (const card of clipsRow.children) {
    const on = card.dataset.path === S.path;
    card.classList.toggle('current', on);
    if (on) cur = card;
  }
  const i = S.siblings.findIndex((v) => v.path === S.path);
  $('#clips-count').textContent = i >= 0 ? `${i + 1} of ${S.siblings.length}` : `${S.siblings.length} clips`;
  if (!cur || (!jump && clipsRow.dataset.shown === S.path)) return;
  clipsRow.dataset.shown = S.path;
  const left = cur.offsetLeft - (clipsRow.clientWidth - cur.offsetWidth) / 2;
  clipsRow.scrollTo({ left, behavior: jump || reduceMotion.matches ? 'instant' : 'smooth' });
}
function openFromTray(v) {
  const from = S.siblings.findIndex((x) => x.path === S.path);
  const to = S.siblings.findIndex((x) => x.path === v.path);
  showClip(v.path, from >= 0 && to < from ? -1 : 1);
}
$('#w-clips').addEventListener('click', () => setClipsOpen(!clipsOpen()));
// A clicked card lets go of the focus, so Space and ← → go back to the player.
clipsRow.addEventListener('click', (e) => e.detail && document.activeElement?.blur());
$('#clips-close').addEventListener('click', () => setClipsOpen(false));
// Scrolling up / down moves along the row; ← → move between clips.
clipsRow.addEventListener('wheel', (e) => {
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
  e.preventDefault();
  clipsRow.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 40 : 1);
}, { passive: false });
clipsRow.addEventListener('keydown', (e) => {
  const card = e.target.closest('.vcard');
  if (!card || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  e.preventDefault();
  e.stopPropagation();
  (e.key === 'ArrowLeft' ? card.previousElementSibling : card.nextElementSibling)?.focus();
});

// ---------------------------------------------------------------------------
// Quick trim: trim straight from the player, no editor
// ---------------------------------------------------------------------------
function startQuickTrim() {
  if (!S.path || S.busy) return;
  closeMenu(); // its button is about to be hidden
  video.pause();
  S.quick = { prevIn: S.inT, prevOut: S.outT, saved: null, exact: !canExactCopy(S.info) };
  // Start from the A-B loop if one is set, else what you've played: the beginning up to the playhead
  // (the whole clip when that's nothing).
  const { a, b } = S.loop;
  if (a != null && b != null) {
    S.inT = Math.floor(a * fps() + 1e-6) / fps();
    S.outT = b;
  } else {
    const t = currentT();
    S.inT = 0;
    S.outT = t < minLoop() ? duration() : Math.min(t, duration());
  }
  requestKeyframe();
  syncAll();
}
function endQuickTrim(keep) {
  if (!S.quick) return;
  if (!keep) {
    S.inT = S.quick.prevIn;
    S.outT = S.quick.prevOut;
    requestKeyframe();
  }
  S.quick = null;
  syncAll();
}
function quickSet(which, t) {
  const d = duration();
  const minLen = Math.max(1 / fps(), 0.05);
  endNudgeTip();
  // Past the other end: that end makes room, so I then O works anywhere in the clip.
  if (which === 'in' && t > S.outT - minLen) S.outT = d;
  if (which === 'out' && t < S.inT + minLen) S.inT = 0;
  if (which === 'in') S.inT = clamp(Math.floor(t * fps() + 1e-6) / fps(), 0, S.outT - minLen);
  else S.outT = clamp(t, S.inT + minLen, d);
  requestKeyframe();
  renderWatch();
}
// -1s / +1s: move one end of the trim by a second and show the frame it lands on.
const NUDGES = [...$$('.nudge button')].map((btn) => ({ btn, which: btn.parentElement.id === 'w-nudge-in' ? 'in' : 'out', by: +btn.dataset.by }));
/** Where that takes the end: up to the clip's edge, but never through the other end (null: it can't move). */
function nudged(which, by) {
  const from = which === 'in' ? S.inT : S.outT;
  const t = clamp(snapFrame(from + by), 0, duration());
  const room = which === 'in' ? S.outT - t : t - S.inT;
  return Math.abs(t - from) < 1e-6 || room < Math.max(1 / fps(), 0.05) ? null : t;
}
for (const { btn, which, by } of NUDGES) {
  btn.addEventListener('click', () => {
    const t = S.quick && !S.quick.saved && !S.busy ? nudged(which, by) : null;
    if (t == null) return;
    video.pause();
    settleScrub();
    if (which === 'in') S.inT = t;
    else S.outT = t;
    seek(t);
    requestKeyframe();
    startNudgeTip(which);
    renderWatch();
  });
  // The one you're on from the keyboard is only dimmed at its limit (see renderQuickTrim).
  btn.addEventListener('blur', () => { btn.disabled = btn.ariaDisabled === 'true'; });
}
// The knob they move shows its time, until a second after the last press or the playhead goes elsewhere.
let nudgeTip = null; // { which, timer }
function startNudgeTip(which) {
  clearTimeout(nudgeTip?.timer);
  $('#w-hover').hidden = true;
  nudgeTip = { which, timer: setTimeout(endNudgeTip, 1000) };
}
function endNudgeTip() {
  if (!nudgeTip) return;
  clearTimeout(nudgeTip.timer);
  nudgeTip = null;
  knobTip();
}
/** The tooltip over a trim knob: the one a button just moved, else the one under the mouse. (Dragging shows its own.) */
function knobTip() {
  if (quickDragging) return;
  if (nudgeTip) scrubBubble(nudgeTip.which === 'in' ? S.inT : S.outT, '', '', KNOB_DX[nudgeTip.which]);
  else if (hoverHandle && S.quick) quickTip(hoverHandle);
  else scrubBubble(null);
}
addEventListener('resize', () => nudgeTip && knobTip());
function dragQuickHandle(e, which) {
  const handle = $(which === 'in' ? '#w-h-in' : '#w-h-out');
  handle.classList.add('active');
  quickDragging = true;
  $('#w-hover').hidden = true;
  scrub.setPointerCapture(e.pointerId);
  video.pause();
  const grab = scrubT(e) - (which === 'in' ? S.inT : S.outT);
  settleScrub();
  scrubBubble(which === 'in' ? S.inT : S.outT, '', '', KNOB_DX[which]);
  const move = (ev) => {
    const t = snapFrame(scrubT(ev) - grab);
    const minLen = Math.max(1 / fps(), 0.05);
    if (which === 'in') S.inT = clamp(t, 0, S.outT - minLen);
    else S.outT = clamp(t, S.inT + minLen, duration());
    const at = which === 'in' ? S.inT : S.outT;
    seek(at); // show the exact frame under the handle
    scrubBubble(at, '', '', KNOB_DX[which]);
    renderQuickTrim();
  };
  const up = () => {
    handle.classList.remove('active');
    quickDragging = false;
    scrubBubble(null);
    if (hoverHandle) quickTip(hoverHandle);
    scrub.removeEventListener('pointermove', move);
    scrub.removeEventListener('pointerup', up);
    requestKeyframe();
    renderWatch();
  };
  scrub.addEventListener('pointermove', move);
  scrub.addEventListener('pointerup', up);
}
/** Switch the bar in or out of quick trim, and note what the seek bar is morphing to or from (see style.css). */
function showQuickTrim(on) {
  const body = document.body.classList;
  const was = body.contains('quicktrim');
  const looping = body.contains('looping');
  body.toggle('quicktrim', on);
  body.toggle('via-swap', looping && !on && (was || body.contains('via-swap')));
  if (on || looping) { // otherwise it's going back to the plain line, from whichever it was
    body.toggle('via-trim', on);
    body.toggle('via-loop', !on);
  }
}
/** A knob grabbed mid-morph follows the pointer at once. */
function settleScrub() {
  for (const a of scrub.getAnimations()) a.finish();
}
function renderQuickTrim() {
  const q = S.quick;
  showQuickTrim(!!q && S.mode === 'watch');
  if (!q || q.saved || S.busy || S.mode !== 'watch') endNudgeTip();
  if (!q || !S.path) return;
  const d = duration() || 1;
  scrub.style.setProperty('--sa', S.inT / d);
  scrub.style.setProperty('--sb', S.outT / d);
  // Lossless cuts start on a keyframe: the start knob's tooltip and Save ▾ say where.
  const plan = planExport(S.info, { ...quickEdit(), exact: false });
  q.lead = !q.exact && !settings.discord && S.keyframeFor === S.inT && plan.snapDelta > 0.0005 ? plan.snapDelta : 0;
  // The labels below the bar show the trim's start and end.
  $('#w-time').textContent = fmtLabel(S.inT);
  $('#w-total').textContent = fmtLabel(S.outT);
  $('#w-time').title = 'Start of the trim';
  $('#w-total').title = `End of the trim · ${fmt(S.outT - S.inT)} long`;
  const exactCopy = canExactCopy(S.info);
  const chosen = planExport(S.info, quickEdit());
  const tracks = settings.discord ? '' : tracksNote(chosen, 'Save ▾');
  $('#w-trim-save').title = `Save these ${fmt(S.outT - S.inT)} as a new video, ${settings.discord ? `an MP4 that plays in Discord, under ${DISCORD_PLANS[settings.discord].size} (${discordResult(settings.discord)})` : exactCopy ? 'lossless, starting on the exact frame' : q.exact ? 'starting on the exact frame (re-encodes)' : q.lead ? `lossless (starts ${q.lead.toFixed(2)}s earlier, at a keyframe)` : 'lossless'}. ${tracks ? `${tracks} ` : ''}Your original stays untouched (Enter)`;
  $('#w-save-opts').disabled = !!S.busy;
  if (nudgeTip || hoverHandle) knobTip(); // e.g. the keyframe just arrived
  $('#w-quick-edit').hidden = !!q.saved;
  $('#w-quick-done').hidden = !q.saved;
  if (q.saved) $('#w-saved-name').textContent = `Saved ${basename(q.saved)}`;
  if (!S.busy) $('#w-trim-save').innerHTML = `<span>Save<span class="wide"> ${settings.discord ? 'for Discord' : 'trim'}</span></span>`;
  for (const { btn, which, by } of NUDGES) {
    const stuck = nudged(which, by) == null;
    btn.ariaDisabled = String(stuck);
    btn.disabled = stuck && btn !== document.activeElement; // disabling it would drop the focus, and the next Enter would save
  }
  $('#w-trim-save').disabled = $('#w-trim-cancel').disabled = !!S.busy;
}
/** Quick trim = a plain lossless trim (or one for Discord), without any Edit-mode effects. */
function quickEdit() {
  return {
    inT: S.inT, outT: S.outT, exact: !!(S.quick && S.quick.exact),
    keyframeIn: S.keyframeFor === S.inT ? S.keyframeIn : S.inT,
    slow: { enabled: false, start: 0, end: 0, speed: 1 }, sfx: [], zooms: [], origVolume: 1,
    keepTracks: !!settings.keepTracks, discord: settings.discord,
  };
}
/** What saving this trim for a Discord plan makes of it: "1440p, 60 fps", "lossless"... */
function discordResult(tier) {
  const plan = planExport(S.info, { ...quickEdit(), discord: tier });
  const t = plan.discordTarget;
  if (!t) return 'lossless';
  return `${Math.min(t.width, t.height)}p, ${Math.round(t.fps)} fps${t.soft ? ', soft' : ''}`;
}
/** Choose how quick trims are saved: for a Discord plan, or ('') in their original quality (with an exact start or not). */
function setQuickSave(discord, exact = S.quick.exact) {
  S.quick.exact = exact;
  settings.discord = discord;
  saveSettings();
  renderQuickTrim();
}
async function quickSave() {
  if (!S.quick || S.busy || !S.path) return;
  if (S.outT - S.inT < 0.05) return toast('The selection is too short');
  video.pause();
  const src = { path: S.path, info: S.info };
  S.busy = 'export';
  cancelRequested = false;
  renderQuickTrim();
  $('#w-trim-save').textContent = 'Saving…';
  let outputPath = null;
  try {
    const edit = quickEdit();
    edit.keyframeIn = await ensureKeyframe(); // decides lossless-exact vs keyframe vs re-encode
    let plan = planExport(src.info, edit);
    if (plan.mode === 'reencode' && S.encodersReady) await S.encodersReady;
    outputPath = await invoke('output_path', { src: src.path, ext: plan.ext, name: edit.discord ? `${stemOf(src.path)}_discord` : defaultSaveName(), dir: settings.outDir || null });
    await runExport(src, plan, outputPath);
    let note = '';
    if (edit.discord) {
      // Encoders can overshoot: a file over the plan's limit is made again, a bit smaller.
      const { bytes, size: limit } = DISCORD_PLANS[edit.discord];
      const sizeNow = async () => (await invoke('stat_videos', { paths: [outputPath] }))[0]?.size ?? 0;
      let size = await sizeNow();
      for (let tries = 0; size > bytes && tries < 3; tries++) {
        edit.discordFit = (edit.discordFit ?? 1) * (plan.mode === 'reencode' ? (bytes / size) * 0.96 : 0.999);
        plan = planExport(src.info, edit);
        if (S.encodersReady) await S.encodersReady;
        await runExport(src, plan, outputPath);
        size = await sizeNow();
      }
      note = ` · ${fmtSize(size)}${size > bytes ? `, over Discord's ${limit}: try a shorter trim` : ''}`;
    }
    if (S.quick) S.quick.saved = outputPath;
    toast(`Saved ${basename(outputPath)}${note}`, 3500);
  } catch (e) {
    if (outputPath) invoke('remove_file', { path: outputPath });
    if (String(e) !== 'cancelled') toast(`Couldn't save the trim: ${String(e).slice(0, 160)}`, 6000);
  } finally {
    S.busy = null;
    syncAll();
  }
}
$('#w-trim').addEventListener('click', startQuickTrim);
// Hover a handle: its exact time (and where a lossless cut really starts)
const quickTip = (which) => {
  const q = S.quick;
  const t = which === 'in' ? S.inT : S.outT;
  scrubBubble(t, '', which === 'in' && q && q.lead ? `lossless from ${fmt(t - q.lead)}` : '', KNOB_DX[which]);
};
let hoverHandle = null;
for (const [sel, which] of [['#w-h-in', 'in'], ['#w-h-out', 'out']]) {
  $(sel).addEventListener('pointerenter', () => { hoverHandle = which; knobTip(); });
  $(sel).addEventListener('pointerleave', () => { hoverHandle = null; knobTip(); });
}
// Save ▾: original quality (for files that can't start on any frame losslessly: from a keyframe,
// or re-encoded from the exact frame), or for Discord
$('#w-save-opts').addEventListener('click', (e) => {
  const q = S.quick;
  if (!q || q.saved || S.busy) return;
  const items = [{ title: 'Save the trim' }];
  if (canExactCopy(S.info)) {
    items.push({ label: 'Original quality', hint: 'lossless', on: !settings.discord, run: () => setQuickSave('') });
  } else {
    items.push(
      { label: 'Lossless', hint: q.lead ? `starts ${q.lead.toFixed(2)}s early, on a keyframe` : 'original quality, instant', on: !settings.discord && !q.exact, run: () => setQuickSave('', false) },
      { label: 'Frame-exact start', hint: 're-encodes, visually lossless', on: !settings.discord && !!q.exact, run: () => setQuickSave('', true) },
    );
  }
  items.push('-', { title: 'For Discord, at the best quality that fits' });
  for (const [tier, { label, size }] of Object.entries(DISCORD_PLANS)) {
    const on = settings.discord === tier; // (a chosen item shows a check mark in place of its hint)
    items.push({ label: `${label} (${size})${on ? ` · ${discordResult(tier)}` : ''}`, hint: discordResult(tier), on, run: () => setQuickSave(tier) });
  }
  // For Discord the tracks are always mixed: it only plays the first.
  if (S.info.audioCount > 1 && !settings.discord) {
    items.push(
      '-',
      { title: `Its ${S.info.audioCount} audio tracks` },
      { label: 'Mix into one', hint: 'every player plays them', on: !settings.keepTracks, run: () => setKeepTracks(false) },
      { label: 'Keep audio tracks separate', on: !!settings.keepTracks, run: () => setKeepTracks(true) },
    );
  }
  openMenu(e.currentTarget, items);
});
$('#w-trim-cancel').addEventListener('click', () => endQuickTrim(false));
$('#w-trim-save').addEventListener('click', quickSave);
$('#w-trim-done').addEventListener('click', () => endQuickTrim(true));
$('#w-saved-reveal').addEventListener('click', () => S.quick?.saved && invoke('reveal', { path: S.quick.saved }));

// ---------------------------------------------------------------------------
// Split: turn one video into several, from a small dialog. Whole video, lossless.
// ---------------------------------------------------------------------------
const SPLIT_MAX = 200;
const SP = {
  mode: settings.splitMode === 'length' ? 'length' : 'count',
  count: clamp(Math.round(Number(settings.splitCount)) || 4, 2, 99),
  len: Number(settings.splitLen) > 0 ? Number(settings.splitLen) : 3600,
  points: [], // cut times after snapping to keyframes
  dts: new Map(), // cut time -> that keyframe's decode time, so parts join exactly
  snapping: null, // promise while keyframes are being looked up
  seq: 0,
  saved: [],
};
const splitDlg = $('#split');
/** Where we'd like to cut, before keyframes. */
function wantedSplitPoints() {
  const d = duration();
  return SP.mode === 'count' ? evenSplitPoints(0, d, SP.count) : fixedSplitPoints(0, d, SP.len);
}
/** Move every cut onto the nearest keyframe so each part is a stream copy. */
function snapSplit() {
  const seq = ++SP.seq;
  const path = S.path;
  const wanted = wantedSplitPoints();
  SP.points = wanted;
  SP.dts = new Map();
  if (wanted.length > SPLIT_MAX - 1) { SP.snapping = null; return renderSplit(); }
  SP.snapping = (async () => {
    await null; // finish assigning SP.snapping before this can clear it
    const d = duration();
    const snapped = [];
    const dts = new Map();
    for (const t of wanted) {
      const kfs = await invoke('keyframes_near', { path, t, start: S.info.start });
      const k = nearestKeyframe(kfs, t, snapped.length ? snapped[snapped.length - 1] : 0, d);
      snapped.push(k.t);
      if (k.dts != null) dts.set(k.t, k.dts);
    }
    if (seq !== SP.seq || path !== S.path) return;
    // Two cuts can land on one keyframe when parts are shorter than the keyframe gap.
    SP.points = partsFromPoints(0, d, snapped).slice(1).map((p) => p.inT);
    SP.dts = dts;
    SP.snapping = null;
    renderSplit();
  })();
  SP.snapping.catch((e) => {
    if (seq === SP.seq) SP.snapping = null;
    toast(`Couldn't find keyframes: ${String(e).slice(0, 160)}`, 5000);
  });
  renderSplit();
}
let splitTimer = null;
const resnapSplit = () => {
  clearTimeout(splitTimer);
  splitTimer = setTimeout(() => { splitTimer = null; snapSplit(); }, 250);
  renderSplit();
};

function renderSplit() {
  if (!S.path) return;
  const d = duration();
  const running = S.busy === 'split';
  const done = !running && SP.saved.length > 0;
  $$('#split-mode button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === SP.mode)));
  $$('#split .split-field').forEach((f) => (f.hidden = f.dataset.for !== SP.mode));
  if (document.activeElement !== $('#split-count')) $('#split-count').value = SP.count;
  if (document.activeElement !== $('#split-len')) $('#split-len').value = formatTime(SP.len, false);
  $$('#split-presets button').forEach((b) => b.classList.toggle('on', Number(b.dataset.v) === SP.len));
  for (const el of $$('#split-mode button, #split .split-field button, #split .split-field input')) el.disabled = running || done;

  const tooMany = wantedSplitPoints().length > SPLIT_MAX - 1;
  const parts = partsFromPoints(0, d, SP.points);
  const n = parts.length;
  $('#split-each').textContent = `parts of about ${formatTime(d / SP.count, false)}`;
  // The list of parts, with their real (keyframe) times once known
  const list = $('#split-list');
  const show = parts.length > 14 ? [...parts.slice(0, 12), null, parts[parts.length - 1]] : parts;
  list.innerHTML = tooMany ? '' : show.map((p) => (p
    ? `<li><span class="i">${p.index}</span><span>${formatTime(p.inT, false)} → ${formatTime(p.outT, false)}</span><b>${formatTime(p.outT - p.inT, false)}</b></li>`
    : `<li class="more">… ${parts.length - 13} more</li>`)).join('');
  list.classList.toggle('pending', !!SP.snapping || !!splitTimer);
  const note = $('#split-note');
  if (tooMany) note.textContent = `That makes more than ${SPLIT_MAX} parts. Choose a longer length.`;
  else if (n < 2) note.textContent = SP.mode === 'length' ? 'The video is shorter than that, so there is nothing to split.' : 'This video is too short to split.';
  else if (SP.snapping || splitTimer) note.textContent = 'Finding the cut points…';
  else {
    const fewer = SP.mode === 'count' && n < SP.count ? ` Only ${n} parts fit: lossless cuts start on a keyframe and this video has few of them.` : '';
    const plan = planExport(S.info, { inT: 0, outT: d, keyframeIn: 0, sfx: [], origVolume: 1, keepTracks: !!settings.keepTracks });
    const how = plan.mixesTracks ? `Lossless video: each part's picture is copied bit for bit, cut at the nearest keyframe, and its ${plan.audioTracks.length} audio tracks are mixed into one.`
      : `Lossless: each part is copied bit for bit${plan.mixTrackOnly ? ' (with its Mix audio track)' : ''}, cut at the nearest keyframe.`;
    note.textContent = `${how} Saved next to the original as ${stemOf(S.path)}_part1… Your original stays untouched.${fewer}`;
  }
  const go = $('#split-go');
  go.textContent = running ? 'Splitting…' : n >= 2 ? `Split into ${n} videos` : 'Split';
  go.disabled = running || tooMany || n < 2;
  $('#split-cancel').textContent = running ? 'Stop' : 'Cancel';
  $('#split-progress').hidden = !running;
  $('#split-actions').hidden = done;
  $('#split-done').hidden = !done;
}

function openSplit() {
  if (!S.path || S.busy) return;
  video.pause();
  closeMenu();
  SP.saved = [];
  $('#split-src').textContent = `${basename(S.path)} · ${formatTime(duration(), false)}`;
  splitDlg.showModal();
  snapSplit();
}
function setSplitMode(mode) { SP.mode = mode; settings.splitMode = mode; saveSettings(); resnapSplit(); }
function setSplitCount(n) {
  SP.count = clamp(Math.round(n) || 2, 2, 99);
  settings.splitCount = SP.count;
  saveSettings();
  resnapSplit();
}
function setSplitLen(sec) {
  SP.len = Math.max(1, sec);
  settings.splitLen = SP.len;
  saveSettings();
  resnapSplit();
}

async function runSplit() {
  if (!S.path || S.busy) return;
  if (splitTimer) { clearTimeout(splitTimer); splitTimer = null; snapSplit(); }
  if (SP.snapping) await SP.snapping;
  const d = duration();
  const parts = partsFromPoints(0, d, SP.points);
  if (parts.length < 2) return;
  // The video being split, pinned for the whole run: every part must come from it.
  const src = { path: S.path, info: S.info };
  S.busy = 'split';
  cancelRequested = false;
  SP.saved = [];
  const startedAt = performance.now();
  let current = null;
  renderSplit();
  try {
    const edits = parts.map((p) => ({
      inT: p.inT, outT: p.outT, exact: false, keyframeIn: p.inT,
      endDts: p.index < parts.length ? SP.dts.get(p.outT) ?? null : null,
      slow: { enabled: false, start: 0, end: 0, speed: 1 }, sfx: [], zooms: [], origVolume: 1, keepTracks: !!settings.keepTracks,
    }));
    const plans = edits.map((e) => planExport(src.info, e));
    const pad = String(plans.length).length;
    let done = 0;
    for (let i = 0; i < plans.length; i++) {
      const name = `${stemOf(src.path)}_part${String(i + 1).padStart(pad, '0')}`;
      const outputPath = await invoke('output_path', { src: src.path, ext: plans[i].ext, name, dir: settings.outDir || null });
      current = outputPath;
      S.progress = { base: done / d, weight: plans[i].outDuration / d, label: `Part ${i + 1} of ${plans.length} · ` };
      await runExport(src, plans[i], outputPath);
      SP.saved.push(outputPath);
      current = null;
      done += plans[i].outDuration;
    }
    const secs = (performance.now() - startedAt) / 1000;
    $('#split-saved').textContent = `Saved ${SP.saved.length} videos in ${secs < 10 ? secs.toFixed(1) : Math.round(secs)}s`;
  } catch (e) {
    if (current) invoke('remove_file', { path: current });
    const kept = SP.saved.length ? ` ${SP.saved.length} of ${parts.length} parts were saved.` : '';
    toast(String(e) === 'cancelled' ? `Split stopped.${kept}` : `Split failed: ${String(e).slice(0, 160)}.${kept}`, 6000);
    if (SP.saved.length) $('#split-saved').textContent = `Saved ${SP.saved.length} of ${parts.length} videos`;
  } finally {
    S.busy = null;
    S.progress = null;
    syncAll();
    renderSplit();
  }
}

$('#w-split').addEventListener('click', openSplit);
$$('#split-mode button').forEach((b) => b.addEventListener('click', () => setSplitMode(b.dataset.mode)));
$('#split-minus').addEventListener('click', () => setSplitCount(SP.count - 1));
$('#split-plus').addEventListener('click', () => setSplitCount(SP.count + 1));
$('#split-count').addEventListener('input', (e) => { const n = Number(e.target.value); if (n >= 2 && n <= 99) setSplitCount(n); });
$('#split-count').addEventListener('change', () => renderSplit());
$('#split-len').addEventListener('input', (e) => {
  const v = parseDuration(e.target.value);
  e.target.classList.toggle('invalid', e.target.value.trim() !== '' && !(v > 0));
  if (v > 0) setSplitLen(v);
});
$('#split-len').addEventListener('change', (e) => { e.target.classList.remove('invalid'); renderSplit(); });
$('#split-presets').addEventListener('click', (e) => {
  const v = Number(e.target.closest('button')?.dataset.v);
  if (v) setSplitLen(v);
});
for (const el of [$('#split-count'), $('#split-len')]) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runSplit(); } });
$('#split-go').addEventListener('click', runSplit);
$('#split-cancel').addEventListener('click', () => (S.busy === 'split' ? cancelJob() : splitDlg.close()));
$('#split-close').addEventListener('click', () => splitDlg.close());
$('#split-reveal').addEventListener('click', () => SP.saved[0] && invoke('reveal', { path: SP.saved[0] }));
// Don't let Esc or the X close it mid-split.
splitDlg.addEventListener('cancel', (e) => { if (S.busy === 'split') e.preventDefault(); });
$('#split-x').addEventListener('click', (e) => { if (S.busy === 'split') e.preventDefault(); });

function watchKey(e, k, handled) {
  if (k === 'Escape' && clipsOpen()) { handled(); return setClipsOpen(false); }
  if (S.quick) {
    if (k === 'Enter') { handled(); return S.quick.saved ? endQuickTrim(true) : quickSave(); }
    if (k === 'Escape') { handled(); return S.quick.saved ? endQuickTrim(true) : endQuickTrim(false); }
    if (k === 'i' || k === 'I') return quickSet('in', currentT());
    if (k === 'o' || k === 'O') return quickSet('out', currentT());
    if (k === 'Home') { handled(); return seek(S.inT); }
    if (k === 'End') { handled(); return seek(S.outT); }
  } else if (k === 't' || k === 'T') return startQuickTrim();
  else if (k === 'p' || k === 'P') return openSplit();
  if (k === 'f' || k === 'F') return toggleFullscreen();
  if (k === 'Escape' && isFullscreen()) return setFullscreen(false);
  if (k === ' ' || k === 'k' || k === 'K') { handled(); togglePlay(); }
  else if (k === 'ArrowLeft') { handled(); e.shiftKey ? seek(currentT() - 1) : stepFrame(-1); }
  else if (k === 'ArrowRight') { handled(); e.shiftKey ? seek(currentT() + 1) : stepFrame(1); }
  else if (k === 'j' || k === 'J') seek(currentT() - (e.shiftKey ? 10 : 5));
  else if (k === 'l' || k === 'L') seek(currentT() + (e.shiftKey ? 10 : 5));
  else if (k === 'm' || k === 'M') toggleMute();
  else if (k === 'ArrowUp') { handled(); setVolume((settings.muted ? 0 : settings.previewVolume) + 0.05); toast(`Volume ${Math.round(settings.previewVolume * 100)}%`, 700); }
  else if (k === 'ArrowDown') { handled(); setVolume(settings.previewVolume - 0.05); toast(settings.muted ? 'Muted' : `Volume ${Math.round(settings.previewVolume * 100)}%`, 700); }
  else if (k === '[') nudgeWatchRate(-1);
  else if (k === ']') nudgeWatchRate(1);
  else if (k === 'r' || k === 'R') setWatchRate(1);
  else if (k === 'i' || k === 'I') setLoopPoint('a');
  else if (k === 'o' || k === 'O') setLoopPoint('b');
  else if (k === 'x' || k === 'X') clearLoop();
  else if (k === '+' || k === '=') magnifyAt(1.25, vframe.clientWidth / 2, vframe.clientHeight / 2);
  else if (k === '-' || k === '_') magnifyAt(0.8, vframe.clientWidth / 2, vframe.clientHeight / 2);
  else if (k === '0') resetMag();
  else if (k === 'Home') { handled(); seek(S.loop.a ?? 0); }
  else if (k === 'End') { handled(); seek(S.loop.b ?? duration()); }
  else if (k === 'PageUp') { handled(); if (!S.quick) stepClip(-1); }
  else if (k === 'PageDown') { handled(); if (!S.quick) stepClip(1); }
  else if (k === 'c' || k === 'C') setClipsOpen(!clipsOpen());
  else if (k === '?') $('#help').showModal();
}

// ---------------------------------------------------------------------------
// Encoder detection
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// First launch: download the video engine (ffmpeg) once
// ---------------------------------------------------------------------------
async function ensureEngine() {
  if (await invoke('engine_ready')) return;
  const stages = { download: 'Downloading', verify: 'Checking', unpack: 'Unpacking' };
  const unlisten = await T.event.listen('engine-progress', (e) => {
    const { ratio, stage } = e.payload;
    overlay(`Setting up Clipster. This one-time download (78 MB) is the video engine that keeps your edits lossless. ${stages[stage] || ''}${stage === 'download' ? ` ${Math.round(ratio * 100)}%` : '…'}`, ratio);
  });
  $('#empty-state').hidden = true;
  for (;;) {
    overlay('Setting up Clipster. This one-time download (78 MB) is the video engine that keeps your edits lossless.', 0);
    $('#overlay-retry').hidden = true;
    try {
      await invoke('install_engine');
      if (await invoke('engine_ready')) break;
      throw new Error('The video engine was installed but does not start.');
    } catch (e) {
      overlay(`Setup didn't finish: ${String(e).slice(0, 220)}`, 0);
      $('#overlay-retry').hidden = false;
      await new Promise((r) => $('#overlay-retry').addEventListener('click', r, { once: true }));
    }
  }
  unlisten();
  overlay(null);
  $('#overlay-retry').hidden = true;
  if (!S.path) { $('#empty-state').hidden = false; renderHome(); }
}
const engineReady = ensureEngine();

// ---------------------------------------------------------------------------
// In-app updates
// ---------------------------------------------------------------------------
// One card (#update-card) shows all of it. On Home it sits in the top right corner. With a video open that corner
// is the picture, so the Watch bar has a button that opens the card, like a menu. Editing shows neither.
let pendingUpdate = null;
let updating = null;    // while downloading: { ratio (null = size unknown), amount }
let updateError = '';
const updateCard = $('#update-card'); // these are kept because closeMenu() takes the card off the page
const updateUi = { title: $('#upd-title'), text: $('#upd-text'), amount: $('#upd-amount'), bar: $('#upd-bar'), go: $('#upd-go') };
function renderUpdate() {
  const btn = $('#btn-update');
  updateCard.hidden = btn.hidden = !pendingUpdate;
  if (!pendingUpdate) return;
  const { version, notes } = pendingUpdate;
  const state = updating ? 'updating' : updateError ? 'failed' : 'available';
  const title = { updating: updating?.ratio === 1 ? 'Restarting…' : 'Downloading update', failed: 'Update failed', available: 'New version available' }[state];
  updateCard.dataset.state = btn.dataset.state = state;
  updateCard.title = updateError || notes || '';
  btn.title = `${title} (v${version})${updateError || notes ? `\n${updateError || notes}` : ''}`;
  btn.setAttribute('aria-label', title);
  if (updateUi.title.textContent !== title) updateUi.title.textContent = title; // read out only when it changes
  updateUi.text.textContent = updateError || `v${version}`;
  updateUi.amount.textContent = $('#btn-update-amount').textContent = updating ? updating.amount : '';
  updateUi.bar.hidden = updating?.ratio == null;
  updateUi.bar.firstElementChild.style.width = `${(updating?.ratio || 0) * 100}%`;
  updateUi.go.hidden = !!updating;
  updateUi.go.textContent = updateError ? 'Try again' : 'Update';
}
async function checkForUpdate(manual = false) {
  const status = $('#update-status');
  if (manual) status.textContent = 'Checking…';
  let found;
  try {
    found = await invoke('check_update');
  } catch (e) {
    if (manual) status.textContent = `Couldn't check (${String(e).slice(0, 80)})`;
    return;
  }
  if (!updating) { // else it's already on its way
    pendingUpdate = found;
    updateError = '';
    renderUpdate();
  }
  if (found) status.textContent = `Version ${found.version} is available`;
  else if (manual) status.textContent = "You're up to date";
}
async function installUpdate() {
  if (!pendingUpdate || updating) return;
  if (working()) return toast(`Finish or cancel the ${S.busy === 'split' ? 'split' : 'export'} first`);
  closeMenu(); // off the video: the button in the bar shows the progress
  updateError = '';
  updating = { ratio: 0, amount: '0%' };
  renderUpdate();
  const unlisten = await T.event.listen('update-progress', (e) => {
    if (!updating) return;
    const { downloaded, total } = e.payload;
    const ratio = total ? Math.min(1, downloaded / total) : null;
    updating = { ratio, amount: total ? `${Math.floor(ratio * 100)}%` : `${Math.round(downloaded / 1e6)} MB` };
    renderUpdate();
  });
  try {
    await invoke('install_update'); // the app restarts into the new version
  } catch (e) {
    unlisten();
    updating = null;
    updateError = String(e).slice(0, 160) || 'Something went wrong';
    renderUpdate();
    // Not on screen (a video is open, or Home is scrolled down)? Say it where it's seen.
    if (updateCard.getBoundingClientRect().bottom <= 0) toast(`Update failed: ${updateError}`, 6000);
  }
}
updateUi.go.addEventListener('click', installUpdate);
$('#btn-update').addEventListener('click', (e) => {
  if (popMenu?.el === updateCard) return closeMenu();
  closeMenu();
  updateCard.classList.add('pop');
  showMenu(e.currentTarget, updateCard);
});
video.addEventListener('play', () => popMenu?.el === updateCard && closeMenu()); // never over a video you start watching
$('#btn-check-update').addEventListener('click', () => checkForUpdate(true));
invoke('app_version').then((v) => ($('#app-version').textContent = `v${v}`));
// Check right away so the home screen can offer the update before a video is opened.
engineReady.then(() => checkForUpdate(false));

S.encodersReady = engineReady.then(() => invoke('detect_encoders', { candidates: ENCODER_CANDIDATES }))
  .then((list) => {
    S.encoders = list;
    const byVendor = {};
    for (const [fam, vendors] of Object.entries(ENCODERS)) {
      for (const [vendor, name] of Object.entries(vendors)) {
        if (name && list.includes(name)) (byVendor[vendor] ||= []).push(fam.toUpperCase());
      }
    }
    $('#set-encoders-found').textContent = 'Found: ' + (Object.entries(byVendor).map(([v, f]) => `${VENDOR_LABEL[v]} (${f.join(', ')})`).join(' · ') || 'none');
    updateExportInfo();
  })
  .catch((e) => {
    $('#set-encoders-found').textContent = `ffmpeg not found: ${e}`;
    toast("ffmpeg wasn't found. Keep the ffmpeg folder in the app's folder", 8000);
  });

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
async function pickAndOpen() {
  const p = await invoke('pick_video', { dir: settings.lastDir || null });
  if (p) openVideo(p);
}
$('#btn-open').addEventListener('click', pickAndOpen);
$('#btn-open-empty').addEventListener('click', pickAndOpen);

// ---------------------------------------------------------------------------
// Home screen (no video open): recent videos + the videos in a folder
// ---------------------------------------------------------------------------
let recent = JSON.parse(localStorage.getItem('qc.recent') || '[]'); // paths, newest first
const saveRecent = () => localStorage.setItem('qc.recent', JSON.stringify(recent));
function rememberRecent(path) {
  recent = [path, ...recent.filter((p) => p !== path)].slice(0, 30);
  saveRecent();
}
const videosDirP = invoke('videos_dir').catch(() => null);
const homeDir = async () => settings.homeDir || settings.lastDir || (await videosDirP);

function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  const d = new Date(ms);
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 864e5);
  if (days === 0) return `${Math.floor(s / 3600)} hr ago`;
  if (days === 1) return 'Yesterday';
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}
function fmtSize(b) {
  if (b >= 1e9) return `${(b / 1e9).toFixed(b >= 1e10 ? 0 : 1)} GB`;
  if (b >= 1e6) return `${Math.round(b / 1e6)} MB`;
  return `${Math.max(1, Math.round(b / 1e3))} KB`;
}

// Poster frames: a few at a time (each one is an ffmpeg run), cached per file version.
const thumbs = new Map();
const thumbQueue = [];
let thumbsRunning = 0;
function thumbFor(v) {
  const key = `${v.path}|${v.size}|${v.modified}`;
  if (!thumbs.has(key)) {
    thumbs.set(key, new Promise((resolve) => {
      const run = async () => {
        thumbsRunning++;
        try {
          await engineReady;
          const [file, len] = await invoke('thumbnail', { path: v.path, height: 270 });
          resolve({ url: await invoke('media_url', { path: file }), len });
        } catch {
          resolve(null);
        } finally {
          thumbsRunning--;
          thumbQueue.shift()?.();
        }
      };
      if (thumbsRunning < 3) run(); else thumbQueue.push(run);
    }));
  }
  return thumbs.get(key);
}

/** lazy: an IntersectionObserver that loads the thumbnail once the card is in view (calls el.loadThumb).
 *  open: what picking the card does (default: open the video). */
function videoCard(v, { forget, lazy, open = (x) => openVideo(x.path) } = {}) {
  const el = document.createElement('div');
  el.className = 'vcard';
  el.tabIndex = 0;
  el.title = v.path;
  el.dataset.path = v.path;
  // Name, date · size and length sit on a dark strip along the bottom of the thumbnail.
  el.innerHTML = `<div class="vthumb">${icon('film')}<img alt="" draggable="false"><div class="vinfo"><div class="vtext"><div class="vname"></div><div class="vmeta"></div></div><span class="vdur"></span></div></div>`;
  el.querySelector('.vname').textContent = v.name;
  el.querySelector('.vmeta').textContent = `${ago(v.modified)} · ${fmtSize(v.size)}`;
  if (forget) {
    const b = document.createElement('button');
    b.className = 'vforget';
    b.title = 'Remove from Recent';
    b.innerHTML = icon('x');
    b.addEventListener('click', (e) => { e.stopPropagation(); forget(); });
    el.append(b);
  }
  el.addEventListener('click', () => open(v));
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); open(v); }
  });
  el.loadThumb = () => thumbFor(v).then((t) => {
    if (!t) return;
    const img = el.querySelector('img');
    img.onload = () => img.classList.add('ready');
    img.src = t.url;
    if (t.len > 0) el.querySelector('.vdur').textContent = formatTime(t.len, false);
  });
  if (lazy) lazy.observe(el);
  else el.loadThumb();
  return el;
}

/** Replace a grid's cards, unless the list is unchanged (keeps refreshes flicker-free). */
function fillGrid(grid, list, opts) {
  const sig = list.map((v) => `${v.path}|${v.size}|${v.modified}`).join('\n');
  if (grid.dataset.sig === sig) return;
  grid.dataset.sig = sig;
  grid.replaceChildren(...list.map((v) => videoCard(v, opts?.(v))));
}

let homeSeq = 0;
async function renderHome() {
  if (S.path) return;
  const seq = ++homeSeq;
  let dir = null, rec = [], inDir = [];
  try {
    dir = await homeDir();
    [rec, inDir] = await Promise.all([
      invoke('stat_videos', { paths: recent }),
      dir ? invoke('folder_videos', { dir, limit: 60 }) : [],
    ]);
  } catch { /* nothing to show */ }
  if (seq !== homeSeq || S.path) return;
  rec = rec.slice(0, 10);
  fillGrid($('#recent-grid'), rec, (v) => ({
    forget: () => { recent = recent.filter((p) => p !== v.path); saveRecent(); renderHome(); },
  }));
  fillGrid($('#folder-grid'), inDir);
  $('#home-recent').hidden = !rec.length;
  $('#home-folder').hidden = !dir;
  $('#folder-none').hidden = !!inDir.length;
  $('#home-folder-name').textContent = dir ? basename(dir.replace(/[\\/]+$/, '')) || dir : '';
  $('#home-folder-change').title = dir ? `${dir}\nChoose which folder to show here` : '';
}
$('#home-folder-change').addEventListener('click', async () => {
  const d = await invoke('pick_folder', { title: 'Show videos from this folder' });
  if (d) { settings.homeDir = d; saveSettings(); renderHome(); }
});
// New recordings show up when you come back to the window.
window.addEventListener('focus', renderHome);
renderHome();
$('#btn-help').addEventListener('click', () => $('#help').showModal());
$('#e-help').addEventListener('click', () => $('#help').showModal());
$('#btn-play').addEventListener('click', togglePlay);
$('#btn-to-start').addEventListener('click', () => seek(S.inT));
$('#btn-back5').addEventListener('click', () => seek(currentT() - 5));
$('#btn-fwd5').addEventListener('click', () => seek(currentT() + 5));
$('#btn-back10').addEventListener('click', () => seek(currentT() - 10));
$('#btn-fwd10').addEventListener('click', () => seek(currentT() + 10));

// Hover time on the ruler / lanes
track.addEventListener('pointermove', (e) => {
  const pill = $('#tl-hover');
  if (!S.path || drag || e.target.closest('.tl-head')) return (pill.hidden = true);
  const x = e.clientX - strip.getBoundingClientRect().left;
  if (x < 0) return (pill.hidden = true);
  pill.hidden = false;
  pill.textContent = fmt(xToT(x));
  placeTip(pill, x, strip.clientWidth);
  pill.style.left = `${parseFloat(pill.style.left) + 8}px`; // the ruler has 8px padding
});
track.addEventListener('pointerleave', () => ($('#tl-hover').hidden = true));

// Scroll bar dragging
$('#tl-scroll').addEventListener('pointerdown', (e) => {
  if (!S.path) return;
  const bar = e.currentTarget;
  const thumb = $('#tl-thumb');
  const w = bar.clientWidth;
  const d = duration();
  const span = S.view.end - S.view.start;
  if (e.target !== thumb) {
    // Click on the track: center the view there.
    const t = ((e.clientX - bar.getBoundingClientRect().left) / w) * d;
    setView(t - span / 2, t + span / 2);
  }
  const x0 = e.clientX;
  const s0 = S.view.start;
  thumb.classList.add('active');
  bar.setPointerCapture(e.pointerId);
  const move = (ev) => {
    const start = s0 + ((ev.clientX - x0) / w) * d;
    setView(start, start + span);
  };
  const up = () => {
    thumb.classList.remove('active');
    bar.removeEventListener('pointermove', move);
    bar.removeEventListener('pointerup', up);
  };
  bar.addEventListener('pointermove', move);
  bar.addEventListener('pointerup', up);
});

// ---------------------------------------------------------------------------
// Timeline rows: each effect's controls sit at the left of its lane
// ---------------------------------------------------------------------------
// Pop-up menu. items: { label, icon, hint, on, run, extras: [{ icon, title, run }] }, with `hold` instead
// of `run` for an action that repeats while held and leaves the menu open,
// { title }, '-', or { input: { label, value, placeholder, apply(text) -> false if invalid } }.
let popMenu = null;
function closeMenu() {
  if (!popMenu) return;
  popMenu.el.remove();
  popMenu.anchor.classList.remove('menu-open');
  popMenu = null;
}
function openMenu(anchor, items) {
  if (popMenu && popMenu.anchor === anchor) return closeMenu();
  closeMenu();
  const el = document.createElement('div');
  el.className = 'menu pop';
  for (const it of items) {
    if (it === '-') { el.insertAdjacentHTML('beforeend', '<div class="sep"></div>'); continue; }
    if (it.title) {
      const d = document.createElement('div');
      d.className = 'title';
      d.textContent = it.title;
      el.appendChild(d);
      continue;
    }
    if (it.input) {
      const l = document.createElement('label');
      l.textContent = it.input.label;
      const inp = document.createElement('input');
      Object.assign(inp, { value: it.input.value ?? '', placeholder: it.input.placeholder || '', spellcheck: false, autocomplete: 'off' });
      inp.addEventListener('input', () => inp.classList.remove('invalid'));
      inp.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') closeMenu();
        if (e.key !== 'Enter') return;
        if (it.input.apply(inp.value) === false) inp.classList.add('invalid');
        else closeMenu();
      });
      l.appendChild(inp);
      el.appendChild(l);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = it.on ? 'on' : '';
    const label = document.createElement('span');
    label.textContent = it.label;
    if (it.icon) { label.className = 'lead'; label.insertAdjacentHTML('afterbegin', icon(it.icon)); }
    b.appendChild(label);
    if (it.on) b.insertAdjacentHTML('beforeend', icon('check'));
    else if (it.hint) {
      const k = document.createElement('span');
      k.className = 'k';
      k.textContent = it.hint;
      b.appendChild(k);
    }
    if (it.hold) holdRepeat(b, it.hold);
    else b.addEventListener('click', () => { closeMenu(); it.run(); });
    if (!it.extras) { el.appendChild(b); continue; }
    const row = document.createElement('div');
    row.className = 'item-row';
    row.appendChild(b);
    for (const x of it.extras) {
      const m = document.createElement('button');
      m.type = 'button';
      m.className = 'mini';
      m.title = x.title;
      m.innerHTML = icon(x.icon);
      m.addEventListener('click', x.run);
      row.appendChild(m);
    }
    el.appendChild(row);
  }
  showMenu(anchor, el);
}
/** Put a menu (or the update card) on screen next to the button that opens it, until closeMenu(). */
function showMenu(anchor, el) {
  document.body.appendChild(el);
  // Below the button if it fits, else above (clear of the whole Watch bar).
  const r = anchor.getBoundingClientRect();
  const over = (anchor.closest('#watchbar') || anchor).getBoundingClientRect().top;
  const below = r.bottom + 6 + el.offsetHeight <= innerHeight - 8;
  el.classList.toggle('over-bar', !below && !!anchor.closest('#watchbar'));
  el.style.top = `${below ? r.bottom + 6 : Math.max(8, over - 6 - el.offsetHeight)}px`;
  el.style.left = `${clamp(r.left, 8, innerWidth - el.offsetWidth - 8)}px`;
  popMenu = { el, anchor };
  anchor.classList.add('menu-open');
}
document.addEventListener('pointerdown', (e) => {
  if (popMenu && !popMenu.el.contains(e.target) && !popMenu.anchor.contains(e.target)) closeMenu();
});
addEventListener('resize', closeMenu);

const pct = (v) => (v < 0.001 ? 'Muted' : `${Math.round(v * 100)}%`);
const parsePct = (text) => {
  const v = Number(String(text).replace('%', '').trim()) / 100;
  return isFinite(v) && v >= 0 && v <= 2 ? v : NaN;
};
const VOLUMES = [0, 0.5, 1, 1.5, 2];
const volumeItems = (current, set) => [
  ...VOLUMES.map((v) => ({ label: v === 0 ? 'Mute' : pct(v), on: Math.abs(current - v) < 1e-6, hint: v === 1 ? 'Original' : '', run: () => set(v) })),
  '-',
  { input: { label: 'Custom %', value: VOLUMES.some((v) => Math.abs(v - current) < 1e-6) ? '' : Math.round(current * 100), placeholder: '0–200',
    apply: (t) => { const v = parsePct(t); if (!isFinite(v)) return false; set(v); } } },
];

/** Zoom centre in video pixels (what the X / Y fields show). */
function zoomCenterPx(z) {
  const k = 1 / z.amount;
  return [Math.round((z.fx * (1 - k) + k / 2) * S.info.width), Math.round((z.fy * (1 - k) + k / 2) * S.info.height)];
}

function renderRows() {
  const has = !!S.path;
  $$('.tl-row[data-row]').forEach((r) => r.classList.toggle('focus', has && r.dataset.row === S.tool));
  // Trim
  if (document.activeElement !== $('#in-time')) $('#in-time').value = has ? fmt(S.inT) : '';
  if (document.activeElement !== $('#out-time')) $('#out-time').value = has ? fmt(S.outT) : '';
  $('#btn-reset-trim').hidden = !(has && (S.inT > 0.001 || S.outT < duration() - 0.001));
  // Amplitude
  const hasAudio = has && S.info.audioCount > 0;
  $('#amp-pick').disabled = !hasAudio;
  $('#amp-label').textContent = pct(S.origVolume);
  $('#amp-hint').textContent = !has ? '' : !hasAudio ? 'This video has no sound' : S.origVolume > 1.001 ? 'Loud parts may distort' : '';
  // A Mix track next to its parts: which of the two makes the sound
  $('#tracks-pick').hidden = !(has && mixTrack(S.info) >= 0);
  $('#tracks-label').textContent = S.tracks.separate ? 'Separate' : 'Mix';
  // Zoom: controls for the selected zoom
  if (!selectedZoom() && S.zooms.length) {
    const t = currentT();
    S.selectedZoom = (S.zooms.find((z) => t >= z.start && t <= z.end) || S.zooms[0]).id;
  }
  const z = selectedZoom();
  $('.tl-row[data-row="zoom"]').classList.toggle('is-on', !!z);
  if (z) {
    $('#zoom-label').textContent = `${fmtSpeed(z.amount)}×`;
    const [x, y] = zoomCenterPx(z);
    if (document.activeElement !== $('#zoom-x')) $('#zoom-x').value = x;
    if (document.activeElement !== $('#zoom-y')) $('#zoom-y').value = y;
  }
  // Speed
  $('.tl-row[data-row="slow"]').classList.toggle('is-on', S.slow.enabled);
  $('#speed-label').textContent = `${fmtSpeed(S.slow.speed)}×`;
  $('#speed-pick .muted').toggleAttribute('hidden', !S.slow.muteAudio); // SVG has no .hidden property
  $('#speed-pick').title = `${describeSpeed(S.slow.speed)}. Click to change the speed or its sound`;
  if (document.activeElement !== $('#slow-start')) $('#slow-start').value = fmt(S.slow.start);
  if (document.activeElement !== $('#slow-end')) $('#slow-end').value = fmt(S.slow.end);
  // Freeze
  if (!selectedFreeze()) S.selectedFreeze = S.freezes[0]?.id ?? null;
  const fz = selectedFreeze();
  $('.tl-row[data-row="freeze"]').classList.toggle('is-on', !!fz);
  if (fz) {
    $('#freeze-label').textContent = `${fmtSpeed(fz.hold)}s`;
    if (document.activeElement !== $('#freeze-at')) $('#freeze-at').value = fmt(fz.at);
  }
  // Sounds
  const sel = S.sfx.find((x) => x.id === S.selectedSfx);
  $('.tl-row[data-row="sound"]').classList.toggle('is-on', !!sel);
  if (sel) {
    $('#sfx-item-name').textContent = sel.name;
    $('#sfx-vol-pick').title = `${sel.name} at ${fmt(sel.at)}. Click to change its volume`;
    $('#sfx-vol-label').textContent = pct(sel.volume);
  }
}

// Clicking a row's controls makes it the focused row (keys T M Z N A do the same).
$$('.tl-row[data-row] .tl-head').forEach((h) => h.addEventListener('pointerdown', () => {
  const row = h.closest('.tl-row').dataset.row;
  if (S.path && S.tool !== row) setTool(row);
}));

// Trim
bindTimeField($('#in-time'), (t) => setIn(t));
bindTimeField($('#out-time'), (t) => setOut(t));
$('#btn-reset-trim').addEventListener('click', () => { S.inT = 0; S.outT = duration(); afterTrimChange(); });
// Amplitude
$('#amp-pick').addEventListener('click', (e) => openMenu(e.currentTarget, volumeItems(S.origVolume, (v) => { S.origVolume = v; syncAll(); })));
$('#tracks-pick').addEventListener('click', (e) => {
  const parts = listNames(separateTracks(S.info).map(trackLabel));
  const pick = (separate) => () => {
    if (S.tracks.separate === separate) return;
    S.tracks.separate = separate;
    tracksChanged();
  };
  openMenu(e.currentTarget, [
    { title: 'Sound from' },
    { label: 'Mix track', hint: 'everything, as recorded', on: !S.tracks.separate, run: pick(false) },
    { label: 'Separate tracks', hint: parts, on: S.tracks.separate, run: pick(true) },
  ]);
});
// Track rows: each separate track's level (Mute is one of them)
$('#tl-tracks').addEventListener('click', (e) => {
  const btn = e.target.closest('.track-vol');
  if (!btn || !S.path) return;
  const t = Number(btn.closest('.track-row').dataset.track);
  openMenu(btn, volumeItems(S.tracks.volumes[t] ?? 1, (v) => { S.tracks.volumes[t] = v; tracksChanged(); }));
});

/**
 * One row per separate audio track under Amplitude, when they make up the sound: a video with
 * several tracks and no Mix track, or "Separate tracks" picked. Each has its level and its own
 * waveform; clicking the lane scrubs, like the other lanes. `w` is the lane width, `xi` where
 * the kept part starts (for the label).
 */
function renderTrackRows(w, xi) {
  const box = $('#tl-tracks');
  const has = !!S.path && S.info.audioCount > 1;
  const list = has && (mixTrack(S.info) < 0 || S.tracks.separate) ? separateTracks(S.info) : [];
  const key = list.length ? `${S.openToken}|${list.join(',')}` : '';
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.replaceChildren(...list.map((t) => {
      const row = document.createElement('div');
      row.className = 'tl-row track-row';
      row.dataset.track = t;
      row.innerHTML = `<div class="tl-head"><span class="tl-label tl-sub"></span>`
        + `<button class="pill pick track-vol" title="This track's volume"><span class="track-vol-label">100%</span><svg class="caret"><use href="#i-chev-down"/></svg></button>`
        + `<span class="tl-hint"></span></div>`
        + `<div class="lane track-lane"><div class="track-clip"><div class="track-wave"></div>`
        + `<span class="clip-label"><svg><use href="#i-speaker"/></svg><span class="track-name"></span></span></div></div>`;
      row.querySelector('.tl-label').textContent = row.querySelector('.track-name').textContent = trackLabel(t);
      return row;
    }));
    for (const t of list) if (!S.trackWaves[t]) loadTrackWave(S.openToken, t);
  }
  for (const row of box.children) {
    const t = Number(row.dataset.track);
    const v = S.tracks.volumes[t] ?? 1;
    row.querySelector('.track-vol-label').textContent = pct(v);
    row.querySelector('.tl-hint').textContent = v > 1.001 ? 'Loud parts may distort' : '';
    const clip = row.querySelector('.track-clip');
    clip.classList.toggle('muted', v < 0.001);
    clip.classList.toggle('boost', v > 1.001);
    row.querySelector('.clip-label').style.left = `${clamp(xi + 18, 8, Math.max(8, w - 160))}px`;
    const img = row.querySelector('.track-wave');
    img.hidden = !S.trackWaves[t];
    if (!img.hidden) {
      img.style.width = `${(w * duration()) / (S.view.end - S.view.start || 1)}px`;
      img.style.left = `${tToX(0)}px`;
      img.style.webkitMaskImage = img.style.maskImage = `url('${S.trackWaves[t]}')`;
      img.style.transform = `scaleY(${clamp(v / 2, 0.02, 1)})`;
    }
  }
}
async function loadTrackWave(token, t) {
  try {
    const file = await invoke('waveform', { path: S.path, tracks: [t], width: 4000, height: 120 });
    if (!file || token !== S.openToken) return;
    S.trackWaves[t] = await invoke('media_url', { path: file });
    renderTimeline();
  } catch {
    // The waveform is a nice-to-have.
  }
}

// Zoom
$('#zoom-add').addEventListener('click', addZoomAtPlayhead);
$('#zoom-add-another').addEventListener('click', addZoomAtPlayhead);
$('#zoom-remove').addEventListener('click', () => S.selectedZoom && removeZoom(S.selectedZoom));
const ZOOMS = [1.25, 1.5, 2, 3];
const EASES = [['smooth', 'Smooth', 'gentle'], ['quick', 'Quick', ''], ['snap', 'Snap', 'punch in']];
$('#zoom-pick').addEventListener('click', (e) => {
  const z = selectedZoom();
  if (!z) return;
  const set = (patch) => { Object.assign(z, patch); S.tool = 'zoom'; syncAll(); };
  openMenu(e.currentTarget, [
    { title: 'Zoom in' },
    ...ZOOMS.map((v) => ({ label: `${v}×`, on: z.amount === v, run: () => set({ amount: v }) })),
    { input: { label: 'Custom ×', value: ZOOMS.includes(z.amount) ? '' : fmtSpeed(z.amount), placeholder: '1.1–8',
      apply: (t) => { const v = parseSpeed(t); if (!(v >= 1.05 && v <= 8)) return false; set({ amount: Math.round(v * 100) / 100 }); } } },
    '-',
    { title: 'Ease' },
    ...EASES.map(([v, label, hint]) => ({ label, hint, on: z.ease === v, run: () => set({ ease: v }) })),
  ]);
});
/** X / Y: move the zoom's centre to a pixel of the video. */
function bindZoomAxis(el, axis) {
  const commit = () => {
    const z = selectedZoom();
    const v = Number(el.value);
    if (z && isFinite(v)) {
      const [x, y] = zoomCenterPx(z);
      const W = S.info.width;
      const H = S.info.height;
      aimAt(z, (axis === 'x' ? v : x) / W, (axis === 'y' ? v : y) / H);
      renderZoomBox();
      updateExportInfo();
    }
    syncAll();
  };
  el.addEventListener('change', commit);
  el.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' || e.key === 'Escape') { if (e.key === 'Escape') el.value = ''; el.blur(); if (e.key === 'Escape') syncAll(); }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      el.value = Math.round(Number(el.value) || 0) + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1);
      commit();
    }
  });
}
bindZoomAxis($('#zoom-x'), 'x');
bindZoomAxis($('#zoom-y'), 'y');

// Speed multiplier: any value from 0.1× to 16× ("2", "0.25", "1/4", "3x").
const SPEED_MIN = 0.1;
const SPEED_MAX = 16;
function parseSpeed(text) {
  const t = String(text).trim().toLowerCase().replace(/[×x\s]/g, '').replace(',', '.');
  const frac = /^(\d*\.?\d+)\/(\d*\.?\d+)$/.exec(t);
  const v = frac ? Number(frac[1]) / Number(frac[2]) : Number(t);
  return isFinite(v) && v > 0 ? v : NaN;
}
function setSpeed(v) {
  S.slow.speed = Math.round(clamp(v, SPEED_MIN, SPEED_MAX) * 1000) / 1000;
  syncAll();
}
const SPEEDS = [0.25, 0.5, 0.75, 1.5, 2, 4];
$('#slow-add').addEventListener('click', addSlowAtPlayhead);
$('#slow-remove').addEventListener('click', () => { S.slow.enabled = false; syncAll(); });
$('#speed-pick').addEventListener('click', (e) => openMenu(e.currentTarget, [
  { title: 'Speed' },
  ...SPEEDS.map((v) => ({ label: `${v}×`, hint: describeSpeed(v), on: Math.abs(S.slow.speed - v) < 1e-6, run: () => setSpeed(v) })),
  { input: { label: 'Custom ×', value: SPEEDS.some((v) => Math.abs(S.slow.speed - v) < 1e-6) ? '' : fmtSpeed(S.slow.speed), placeholder: '0.1–16',
    apply: (t) => { const v = parseSpeed(t); if (!(v >= SPEED_MIN && v <= SPEED_MAX)) return false; setSpeed(v); } } },
  '-',
  { title: 'Sound' },
  { label: 'Keep', hint: 'natural pitch', on: !S.slow.muteAudio, run: () => { S.slow.muteAudio = false; syncAll(); } },
  { label: 'Mute', on: S.slow.muteAudio, run: () => { S.slow.muteAudio = true; syncAll(); } },
]));
bindTimeField($('#slow-start'), (t) => {
  S.slow.start = clamp(t, 0, S.slow.end - 0.1);
  syncAll();
});
bindTimeField($('#slow-end'), (t) => {
  S.slow.end = clamp(t, S.slow.start + 0.1, duration());
  syncAll();
});

// Freeze frames: hold one frame for a few seconds, then carry on (adds time; silent while held)
function addFreezeAtPlayhead() {
  if (!S.path) return;
  const f1 = 1 / fps();
  const at = clamp(Math.floor(currentT() * fps() + 1e-6) / fps(), S.inT, Math.max(S.inT, S.outT - f1));
  let f = S.freezes.find((x) => Math.abs(x.at - at) < f1 / 2);
  if (!f) {
    f = { id: uid(), at, hold: Number(settings.freezeHold) > 0 ? Number(settings.freezeHold) : 2 };
    S.freezes.push(f);
    S.freezes.sort((a, b) => a.at - b.at);
  }
  S.selectedFreeze = f.id;
  S.tool = 'freeze';
  video.pause();
  syncAll();
}
function removeFreeze(id) {
  S.freezes = S.freezes.filter((f) => f.id !== id);
  if (S.selectedFreeze === id) S.selectedFreeze = null;
  syncAll();
}
function selectedFreeze() { return S.freezes.find((f) => f.id === S.selectedFreeze) || null; }
$('#freeze-add').addEventListener('click', addFreezeAtPlayhead);
$('#freeze-add-another').addEventListener('click', addFreezeAtPlayhead);
$('#freeze-remove').addEventListener('click', () => S.selectedFreeze && removeFreeze(S.selectedFreeze));
const HOLDS = [0.5, 1, 2, 3, 5];
$('#freeze-pick').addEventListener('click', (e) => {
  const f = selectedFreeze();
  if (!f) return;
  const set = (v) => {
    f.hold = Math.round(clamp(v, 0.1, 60) * 100) / 100;
    settings.freezeHold = f.hold; // the next freeze starts with the same hold
    saveSettings();
    S.tool = 'freeze';
    syncAll();
  };
  openMenu(e.currentTarget, [
    { title: 'Hold the frame for' },
    ...HOLDS.map((v) => ({ label: `${v}s`, on: Math.abs(f.hold - v) < 1e-6, run: () => set(v) })),
    { input: { label: 'Seconds', value: HOLDS.includes(f.hold) ? '' : fmtSpeed(f.hold), placeholder: '0.1–60',
      apply: (t) => { const v = /^\s*\d*\.?\d+\s*$/.test(t) ? Number(t) : parseDuration(t); if (!(v >= 0.1 && v <= 60)) return false; set(v); } } },
  ]);
});
bindTimeField($('#freeze-at'), (t) => {
  const f = selectedFreeze();
  if (!f) return syncAll();
  f.at = clamp(Math.floor(t * fps() + 1e-6) / fps(), S.inT, Math.max(S.inT, S.outT - 1 / fps()));
  S.freezes.sort((a, b) => a.at - b.at);
  video.pause();
  seek(f.at + 0.5 / fps());
  syncAll();
});

// Sounds: the library lives in the Add menu (1–9 drop one at the playhead)
function openSoundMenu(anchor) {
  const items = library.map((item, i) => ({
    label: item.name,
    hint: i < 9 ? String(i + 1) : '',
    run: () => placeSound(item),
    extras: [
      { icon: 'play', title: 'Listen', run: () => previewLibrarySound(item) },
      { icon: 'x', title: 'Remove from this list', run: () => {
        library = library.filter((l) => l.id !== item.id);
        saveLibrary();
        closeMenu();
        openSoundMenu(anchor);
      } },
    ],
  }));
  if (!items.length) items.push({ title: 'No sounds yet. Add your own MP3 or WAV files' });
  items.push('-', { label: 'Choose sound files…', run: async () => addToLibrary(await invoke('pick_sounds')) });
  openMenu(anchor, items);
}
$('#sfx-add').addEventListener('click', (e) => openSoundMenu(e.currentTarget));
$('#sfx-vol-pick').addEventListener('click', (e) => {
  const s = S.sfx.find((x) => x.id === S.selectedSfx);
  if (s) openMenu(e.currentTarget, volumeItems(s.volume, (v) => { s.volume = v; syncAll(); }));
});
$('#sfx-item-remove').addEventListener('click', () => S.selectedSfx && removeSfx(S.selectedSfx));

$('#adv-toggle').addEventListener('click', (e) => {
  const adv = $('#advanced');
  adv.hidden = !adv.hidden;
  e.currentTarget.classList.toggle('open', !adv.hidden);
});

// Export sheet
$$('#save-seg button').forEach((b) => b.addEventListener('click', () => {
  S.save.mode = b.dataset.mode;
  S.confirmReplace = false;
  updateExportInfo();
}));
$('#save-name').addEventListener('input', (e) => {
  S.save.name = e.target.value;
  S.save.nameEdited = true;
  updateExportInfo();
});
$('#save-name').addEventListener('change', (e) => {
  if (!e.target.value.trim()) {
    S.save.name = defaultSaveName();
    S.save.nameEdited = false;
  }
  updateExportInfo();
});
$('#save-name').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.target.blur(); doExport(); }
});
$('#save-folder-change').addEventListener('click', async () => {
  const d = await invoke('pick_folder');
  if (d) { settings.outDir = d; saveSettings(); updateExportInfo(); }
});
$('#save-folder-reset').addEventListener('click', () => { settings.outDir = ''; saveSettings(); updateExportInfo(); });
$('#exact').addEventListener('change', (e) => {
  S.exact = e.target.checked;
  syncAll();
});
$('#keep-tracks').addEventListener('change', (e) => setKeepTracks(e.target.checked));
$('#set-quality').addEventListener('change', (e) => { settings.quality = e.target.value; saveSettings(); updateExportInfo(); });
$('#set-encoder').addEventListener('change', (e) => { settings.encoder = e.target.value; saveSettings(); updateExportInfo(); });
$('#btn-export').addEventListener('click', onExportButton);
$('#btn-cancel').addEventListener('click', cancelJob);

// Keyboard
document.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  const typing = tag === 'input' && !['range', 'checkbox'].includes(e.target.type);
  const ctrl = e.ctrlKey || e.metaKey;
  if (document.querySelector('dialog[open]')) return;
  if (popMenu && e.key === 'Escape') { e.preventDefault(); return closeMenu(); }

  if (ctrl && (e.key === 's' || e.key === 'e')) { e.preventDefault(); if (S.mode !== 'edit') setMode('edit'); return doExport(); }
  if (ctrl && e.key === 'o') { e.preventDefault(); return pickAndOpen(); }
  if (e.key === 'Escape' && S.confirmReplace) { S.confirmReplace = false; return updateExportInfo(); }
  if (typing || tag === 'select' || ctrl || e.altKey) return;

  const k = e.key;
  const handled = () => e.preventDefault();
  if ((k === 'Enter' || k === ' ') && e.target.closest('.nudge')) return; // press it
  if (k === 'w' || k === 'W') return setMode('watch');
  if (k === 'e' || k === 'E') return setMode('edit');
  if (S.mode === 'watch') return watchKey(e, k, handled);
  if (k === ' ' || k === 'k' || k === 'K') { handled(); togglePlay(); }
  else if (k === 'ArrowLeft') { handled(); e.shiftKey ? seek(currentT() - 1) : step(-1); }
  else if (k === 'ArrowRight') { handled(); e.shiftKey ? seek(currentT() + 1) : step(1); }
  else if (k === 'j' || k === 'J') seek(currentT() - (e.shiftKey ? 10 : 5));
  else if (k === 'l' || k === 'L') seek(currentT() + (e.shiftKey ? 10 : 5));
  else if (k === 'i' || k === 'I') setIn(currentT());
  else if (k === 'o' || k === 'O') setOut(currentT());
  else if (k === 'Home') { handled(); seek(S.inT); }
  else if (k === 'End') { handled(); seek(S.outT); }
  else if (k === 'x' || k === 'X') { S.inT = 0; S.outT = duration(); afterTrimChange(); }
  else if (k === 's' || k === 'S') addSlowAtPlayhead();
  else if (k === 'h' || k === 'H') addFreezeAtPlayhead();
  else if (k === 't' || k === 'T') setTool('trim');
  else if (k === 'm' || k === 'M') setTool('slow');
  else if (k === 'n' || k === 'N') setTool('sound');
  else if (k === 'a' || k === 'A') setTool('amp');
  else if (k === 'p' || k === 'P') openSplit();
  else if (k === 'PageUp') { handled(); gotoSibling(-1); }
  else if (k === 'PageDown') { handled(); gotoSibling(1); }
  else if (k === 'Delete' || k === 'Backspace') {
    if (S.tool === 'freeze' && S.selectedFreeze) removeFreeze(S.selectedFreeze);
    else if (S.tool === 'zoom' && S.selectedZoom) removeZoom(S.selectedZoom);
    else if (S.selectedSfx) removeSfx(S.selectedSfx);
  }
  else if (k === 'f' || k === 'F') zoomToSelection();
  else if (k === 'z' || k === 'Z') setTool('zoom');
  else if (k === '+' || k === '=') zoom(0.5);
  else if (k === '-' || k === '_') zoom(2);
  else if (k === '0') setView(0, duration());
  else if (k === '?') $('#help').showModal();
  else if (/^[1-9]$/.test(k)) {
    const item = library[Number(k) - 1];
    if (item) placeSound(item);
    else { setTool('sound'); toast(`No sound #${k} yet. Add some with "Add sounds"`); }
  }
});

// Blur buttons after click so Space keeps meaning play/pause. (Not -1s / +1s pressed from the keyboard, to press again.)
document.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b && (e.detail || !b.closest('.nudge'))) b.blur(); });
document.addEventListener('contextmenu', (e) => { if (!e.target.closest('input')) e.preventDefault(); });

// Drag & drop files onto the window
T.webview.getCurrentWebview().onDragDropEvent(async (e) => {
  const p = e.payload;
  $('#drop-target').hidden = !(p.type === 'enter' || p.type === 'over');
  if (p.type !== 'drop' || !p.paths?.length) return;
  const [videos, audio] = await invoke('classify', { paths: p.paths });
  if (audio.length) addToLibrary(audio);
  if (videos.length) openVideo(videos[0]);
  else if (!audio.length) toast("That file type isn't supported");
});

// Startup
syncAll();
invoke('startup_file').then((p) => p && openVideo(p));
