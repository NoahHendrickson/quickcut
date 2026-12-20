// End-to-end tests: build ffmpeg args with src/ffargs.js, run real ffmpeg, verify output.
// Usage: node test/ffargs.test.js <dir with src.mp4 multi.mp4 noaudio.mkv boom.wav whoosh.mp3>
import { execFileSync, spawnSync } from 'node:child_process';
const require_spawn = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28 }); return (r.stderr || '') + (r.stdout || ''); };
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  parseProbe, planExport, buildExportArgs, pickEncoder, snapToKeyframe, atempoChain,
  evenSplitPoints, nearestKeyframe, partsFromPoints, zoomAt, parseDuration, fixedSplitPoints, canExactCopy,
  buildProxyArgs, ENCODER_CANDIDATES, parseTime, formatTime, soundTracks, heardTracks, mixTrack, separateTracks,
  discordTarget, DISCORD_PLANS,
} from '../src/ffargs.js';

const dir = process.argv[2] || '/tmp/clipster-test';
const out = path.join(dir, 'out');
mkdirSync(out, { recursive: true });

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!cond) failures++;
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// Split dialog: typed lengths and fixed-length parts
{
  const cases = [['2h', 7200], ['1h30m', 5400], ['45m', 2700], ['90s', 90], ['1.5h', 5400], ['1:30:00', 5400], ['30:00', 1800], ['10', 600], ['2 hours', 7200], ['abc', NaN], ['', NaN], ['5x', NaN]];
  const bad = cases.filter(([s, v]) => !(Number.isNaN(v) ? Number.isNaN(parseDuration(s)) : parseDuration(s) === v));
  check('parseDuration: 2h, 1h30m, 45m, 90s, 1:30:00, plain minutes, rejects junk', !bad.length, bad.map(([s]) => s).join(','));
  const pts = fixedSplitPoints(0, 9660, 7200); // 2:41:00 in 2-hour parts
  check('fixedSplitPoints: 2:41:00 in 2 h parts -> 2 parts, last 41 min', pts.length === 1 && pts[0] === 7200 && partsFromPoints(0, 9660, pts).at(-1).outT - 7200 === 2460);
  check('fixedSplitPoints: no sliver at the end', fixedSplitPoints(0, 600.2, 300).length === 1);
  check('fixedSplitPoints: length >= video -> one part', fixedSplitPoints(0, 100, 100).length === 0);
}

// What players see: frames decoded (edit lists honoured) and the first one shown.
const decodedFrames = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
  '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', f]).toString());
const grabFrame = (f, at, name) => {
  const p = path.join(out, `frame-${name}.png`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...(at == null ? [] : ['-ss', String(at)]), '-i', f, '-frames:v', '1', p]);
  return p;
};
const psnrOf = (a, b) => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-i', a, '-i', b, '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /average:([\d.inf]+)/.exec(r.stderr || '');
  return m ? (m[1] === 'inf' ? 99 : Number(m[1])) : 0;
};
const firstFrameScores = (outF, srcName, want, kf) => {
  const first = grabFrame(outF, null, `first-${path.basename(outF)}`);
  const a = psnrOf(first, grabFrame(path.join(dir, srcName), want, `want-${want}`));
  const b = psnrOf(first, grabFrame(path.join(dir, srcName), kf, `kf-${kf}`));
  return `${a.toFixed(1)} dB vs the ${want}s frame, ${b.toFixed(1)} dB vs the ${kf}s keyframe`;
};
const firstFrameIs = (outF, srcName, want) => {
  const first = grabFrame(outF, null, `first-${path.basename(outF)}`);
  return psnrOf(first, grabFrame(path.join(dir, srcName), want, `want-${want}`)) > 40;
};

const probe = (f) => {
  const j = execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', f]).toString();
  return { info: { ...parseProbe(j), ext: f.split('.').pop() }, raw: JSON.parse(j) };
};
const streamDur = (raw, type) => {
  const s = raw.streams.find((x) => x.codec_type === type);
  return s ? Number(s.duration || raw.format.duration) : NaN;
};
// Emulates the Rust keyframes_near command.
const keyframesNear = (f, t, start) => {
  const iv = `${(start + Math.max(0, t - 8)).toFixed(3)}%${(start + t + 0.5).toFixed(3)}`;
  return execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', iv,
    '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', f]).toString()
    .split('\n').filter((l) => l.includes('K')).map((l) => Number(l.split(',')[0]) - start);
};
const packetHashes = (f) =>
  execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_data_hash', 'MD5',
    '-show_entries', 'packet=data_hash', '-of', 'csv=p=0', f]).toString().trim().split('\n');

const available = ['libx264', 'libx265'];
const run = (name, file, edit, expect = {}) => {
  const { info } = probe(path.join(dir, file));
  const plan = planExport(info, edit);
  const enc = pickEncoder(info, available, 'auto', !!plan.discord);
  const outPath = path.join(out, `${name}.${plan.ext}`);
  const args = buildExportArgs(info, plan, { inputPath: path.join(dir, file), outputPath: outPath, encoder: enc, quality: 'high' });
  const t0 = Date.now();
  try {
    execFileSync('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    check(`${name}: ffmpeg ran`, false, e.stderr?.toString());
    console.log('  args:', args.join(' '));
    return null;
  }
  const res = probe(outPath);
  console.log(`----  ${name}: mode=${plan.mode} ext=${plan.ext} start=${plan.start} outDur=${plan.outDuration.toFixed(3)} (${Date.now() - t0}ms)`);
  return { plan, res, outPath, info };
};

// 1. Lossless trim, exact start: packets identical to the source (copied from the 4.0 keyframe),
//    and an MP4 edit list makes players start on the chosen 5.3 frame.
{
  const kfs = keyframesNear(path.join(dir, 'src.mp4'), 5.3, 0);
  const kIn = snapToKeyframe(kfs, 5.3);
  check('keyframe snap 5.3 -> 4.0', near(kIn, 4.0, 0.02), `got ${kIn} from ${kfs}`);
  const r = run('copy', 'src.mp4', { inT: 5.3, outT: 12, keyframeIn: kIn, sfx: [], origVolume: 1 });
  if (r) {
    check('copy: mode', r.plan.mode === 'copy');
    check('copy: exact start via edit list', r.plan.editList === true);
    // (A lossless copy can end up to the B-frame depth late, here 2 frames: the last frames need one after them.)
    check('copy: video ~6.7s (5.3 -> 12)', near(streamDur(r.res.raw, 'video'), 6.7, 0.1), String(streamDur(r.res.raw, 'video')));
    check('copy: audio exactly 6.7s', near(streamDur(r.res.raw, 'audio'), 6.7, 0.1), String(streamDur(r.res.raw, 'audio')));
    check('copy: plays the chosen frames (402 = 6.7s @60, end within 3 frames)', decodedFrames(r.outPath) - 402 >= 0 && decodedFrames(r.outPath) - 402 <= 3, String(decodedFrames(r.outPath)));
    check('copy: first frame shown is the 5.3s frame, not the keyframe', firstFrameIs(r.outPath, 'src.mp4', 5.3), firstFrameScores(r.outPath, 'src.mp4', 5.3, 4.0));
    const srcH = packetHashes(path.join(dir, 'src.mp4'));
    const outH = packetHashes(r.outPath);
    const idx = srcH.indexOf(outH[0]);
    check('copy: video packets byte-identical to source', idx >= 0 && outH.every((h, i) => srcH[idx + i] === h), `${outH.length} packets at src index ${idx}`);
    check('copy: data starts on the keyframe before (frame 240), hidden lead-in', idx === 240, `idx ${idx}`);
  }
}

// 2. Lossless video + sound effects (audio-only re-encode).
{
  const r = run('copy-sfx', 'src.mp4', {
    inT: 4, outT: 12, keyframeIn: 4, origVolume: 0.8,
    sfx: [{ path: path.join(dir, 'boom.wav'), at: 6, volume: 1 }, { path: path.join(dir, 'whoosh.mp3'), at: 11.5, volume: 0.5 }],
  });
  if (r) {
    check('copy-sfx: mode', r.plan.mode === 'copy-video');
    check('copy-sfx: video copied', r.res.raw.streams.find((s) => s.codec_type === 'video').codec_name === 'h264');
    check('copy-sfx: audio duration ~8s', near(streamDur(r.res.raw, 'audio'), 8, 0.1), String(streamDur(r.res.raw, 'audio')));
    const srcH = packetHashes(path.join(dir, 'src.mp4'));
    const outH = packetHashes(r.outPath);
    const idx = srcH.indexOf(outH[0]);
    check('copy-sfx: video packets byte-identical', idx >= 0 && outH.every((h, i) => srcH[idx + i] === h));
    check('copy-sfx: sfx at 2.0s output', near(r.plan.sfx[0].outAt, 2, 1e-6));
  }
}

// 3. Slow motion in the middle (0.25x), H.264.
{
  const r = run('slow', 'src.mp4', {
    inT: 2, outT: 10, slow: { enabled: true, start: 4, end: 6, speed: 0.25 },
    sfx: [{ path: path.join(dir, 'boom.wav'), at: 5, volume: 1 }], origVolume: 1,
  });
  if (r) {
    check('slow: mode', r.plan.mode === 'reencode');
    check('slow: planned 14s', near(r.plan.outDuration, 14, 1e-6));
    check('slow: video ~14s', near(streamDur(r.res.raw, 'video'), 14, 0.1), String(streamDur(r.res.raw, 'video')));
    check('slow: audio ~14s', near(streamDur(r.res.raw, 'audio'), 14, 0.15), String(streamDur(r.res.raw, 'audio')));
    check('slow: sfx mapped to 2+1/0.25=6s', near(r.plan.sfx[0].outAt, 6, 1e-6));
    check('slow: still 1080p', r.res.info.width === 1920 && r.res.info.height === 1080);
  }
}

// 4. 10-bit HEVC, 120fps, 2 audio tracks, slow-mo from the in-point to the end.
{
  const r = run('slow-hevc', 'multi.mp4', {
    inT: 3, outT: 9, slow: { enabled: true, start: 3, end: 9, speed: 0.5, muteAudio: true }, sfx: [], origVolume: 1,
  });
  if (r) {
    check('hevc: re-encoded as HEVC', r.res.raw.streams.find((s) => s.codec_type === 'video').codec_name === 'hevc');
    check('hevc: 10-bit kept', r.res.info.bitDepth === 10, r.res.info.pixfmt);
    check('hevc: hvc1 tag', r.res.raw.streams.find((s) => s.codec_type === 'video').codec_tag_string === 'hvc1');
    check('hevc: ~12s', near(streamDur(r.res.raw, 'video'), 12, 0.1), String(streamDur(r.res.raw, 'video')));
    check('hevc: tracks merged to 1', r.res.info.audioCount === 1);
  }
}

// 5. "Keep audio tracks separate": a lossless copy keeps all audio tracks.
{
  const kIn = snapToKeyframe(keyframesNear(path.join(dir, 'multi.mp4'), 5, 0), 5);
  const r = run('copy-multi', 'multi.mp4', { inT: 5, outT: 10, keyframeIn: kIn, sfx: [], origVolume: 1, keepTracks: true });
  if (r) {
    check('copy-multi: keyframe at 4.0 (240 frames @120fps... keyint 240=2s)', near(kIn, 4, 0.02), String(kIn));
    check('copy-multi: both audio tracks kept', r.res.info.audioCount === 2 && r.plan.mode === 'copy');
    check('copy-multi: 10-bit HEVC untouched', r.res.info.vcodec === 'hevc' && r.res.info.bitDepth === 10);
  }
}

// 6. Video with no audio + a sound effect.
{
  const r = run('noaudio-sfx', 'noaudio.mkv', {
    inT: 2, outT: 6, keyframeIn: 2, sfx: [{ path: path.join(dir, 'boom.wav'), at: 3, volume: 1 }], origVolume: 1,
  });
  if (r) {
    check('noaudio: mkv kept', r.plan.ext === 'mkv');
    check('noaudio: has audio now', r.res.info.audioCount === 1);
    check('noaudio: ~4s', near(r.res.info.duration, 4, 0.1), String(r.res.info.duration));
  }
}

// 7. Frame-exact start: lossless on MP4 (edit list) even with the keyframe unknown...
{
  const r = run('exact', 'src.mp4', { inT: 5.3, outT: 7.3, exact: true, sfx: [], origVolume: 1 });
  if (r) {
    check('exact: still a lossless copy on MP4', r.plan.mode === 'copy' && r.plan.editList);
    check('exact: ~2.0s (end within 3 frames)', near(streamDur(r.res.raw, 'video'), 2, 0.1), String(streamDur(r.res.raw, 'video')));
    check('exact: 120 frames @60fps shown (end within 3 frames)', decodedFrames(r.outPath) - 120 >= 0 && decodedFrames(r.outPath) - 120 <= 3, String(decodedFrames(r.outPath)));
    check('exact: first frame is the 5.3s frame', firstFrameIs(r.outPath, 'src.mp4', 5.3), firstFrameScores(r.outPath, 'src.mp4', 5.3, 4.0));
  }
}
// ...MKV with MP4-friendly codecs is saved as an exact, lossless .mp4...
{
  const { info } = probe(path.join(dir, 'sync.mkv'));
  const r = canExactCopy(info) ? run('exact-mkv', 'sync.mkv', { inT: 3.5, outT: 7, keyframeIn: 2, sfx: [], origVolume: 1 }) : null;
  check('exact mkv: codecs fit in MP4', canExactCopy(info), `${info.vcodec} / ${info.audioCodecs}`);
  if (r) {
    check('exact mkv: lossless copy into .mp4 with an exact start', r.plan.mode === 'copy' && r.plan.editList && r.plan.ext === 'mp4');
    check('exact mkv: 3.5s long (end within 6 frames)', streamDur(r.res.raw, 'video') >= 3.49 && streamDur(r.res.raw, 'video') <= 3.6, String(streamDur(r.res.raw, 'video')));
  }
}
// ...and a file that can't go into an MP4 (PCM audio in MKV) re-encodes for an exact start.
{
  const src = { ext: 'mkv', vcodec: 'h264', audioCodecs: ['pcm_s16le'], audioCount: 1, hasVideo: true, fps: 60 };
  const p = planExport(src, { inT: 5.3, outT: 7.3, keyframeIn: 4, exact: true, sfx: [], origVolume: 1 });
  const q = planExport(src, { inT: 6, outT: 7.3, keyframeIn: 6, exact: true, sfx: [], origVolume: 1 });
  check('exact pcm-mkv: re-encodes for an exact start', p.mode === 'reencode' && p.reasons.includes('frame-exact start'));
  check('exact pcm-mkv: no re-encode when the start is already a keyframe', q.mode === 'copy');
}

// 8. Whole clip slowed to 0.1x (atempo chaining).
{
  const r = run('slow-all', 'src.mp4', { inT: 1, outT: 2, slow: { enabled: true, start: 0, end: 20, speed: 0.1 }, sfx: [], origVolume: 1 });
  if (r) {
    check('slow-all: ~10s', near(streamDur(r.res.raw, 'video'), 10, 0.2), String(streamDur(r.res.raw, 'video')));
    check('slow-all: audio ~10s', near(streamDur(r.res.raw, 'audio'), 10, 0.2), String(streamDur(r.res.raw, 'audio')));
  }
}

// 9. Proxy generation.
{
  const p = path.join(out, 'proxy.mp4');
  execFileSync('ffmpeg', buildProxyArgs(path.join(dir, 'multi.mp4'), p), { stdio: ['ignore', 'ignore', 'pipe'] });
  const { info } = probe(p);
  check('proxy: h264 720p 8-bit', info.vcodec === 'h264' && info.height === 720 && info.bitDepth === 8);
  check('proxy: same duration', near(info.duration, 15, 0.1), String(info.duration));
}

// 10. A/V sync: sync.{mp4,mkv} have a white flash and a beep at exactly t=5.0.
const syncTimes = (f) => {
  const r = require_spawn('ffmpeg', ['-hide_banner', '-i', f, '-vf', 'signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG',
    '-af', 'silencedetect=n=-40dB:d=0.05', '-f', 'null', '-']);
  let flash = null, pts = null;
  for (const line of r.split('\n')) {
    const m = line.match(/pts_time:([\d.]+)/);
    if (m) pts = Number(m[1]);
    const y = line.match(/YAVG=([\d.]+)/);
    if (y && Number(y[1]) > 100 && flash === null) flash = pts;
  }
  const b = r.match(/silence_end: ([\d.]+)/);
  return { flash, beep: b ? Number(b[1]) : null };
};
for (const ext of ['mp4', 'mkv']) {
  const f = path.join(dir, `sync.${ext}`);
  const { info } = probe(f);
  const kIn = snapToKeyframe(keyframesNear(f, 3.5, info.start), 3.5);
  const cases = [
    ['copy', { inT: 3.5, outT: 8, keyframeIn: kIn, sfx: [], origVolume: 1 }, 5 - kIn],
    ['remix', { inT: 3.5, outT: 8, keyframeIn: kIn, sfx: [], origVolume: 0.9 }, 5 - kIn],
    ['sfx', { inT: 3.5, outT: 8, keyframeIn: kIn, sfx: [{ path: path.join(dir, 'boom.wav'), at: 5, volume: 1 }], origVolume: 0 }, 5 - kIn],
    ['slow', { inT: 3.5, outT: 8, slow: { enabled: true, start: 4, end: 6, speed: 0.5 }, sfx: [], origVolume: 1 }, 0.5 + 1 / 0.5],
    ['slow-sfx', { inT: 3.5, outT: 8, slow: { enabled: true, start: 4, end: 6, speed: 0.5 }, sfx: [{ path: path.join(dir, 'boom.wav'), at: 5, volume: 1 }], origVolume: 0 }, 0.5 + 1 / 0.5],
    // A 2s freeze at 4.5 pushes the flash and the beep 2s later, together.
    ['freeze', { inT: 3.5, outT: 8, freezes: [{ at: 4.5, hold: 2 }], sfx: [], origVolume: 1 }, 1.5 + 2],
    ['freeze-slow-sfx', { inT: 3.5, outT: 8, freezes: [{ at: 4.2, hold: 1 }], slow: { enabled: true, start: 4, end: 6, speed: 0.5 }, sfx: [{ path: path.join(dir, 'boom.wav'), at: 5, volume: 1 }], origVolume: 0 }, 0.5 + 1 / 0.5 + 1],
    // Zoom only: the picture is re-encoded from 3.5 while the sound is copied. The copy must
    // not bring along the sound from the keyframe before the start (3.0) and push the video later.
    ['zoom', { inT: 3.5, outT: 8, zooms: [{ start: 6, end: 7.5, amount: 2, fx: 0.5, fy: 0.5, ease: 'smooth' }], sfx: [], origVolume: 1 }, 1.5],
  ];
  for (let [name, edit, expected] of cases) {
    const r = run(`sync-${ext}-${name}`, `sync.${ext}`, edit);
    if (!r) continue;
    const t = syncTimes(r.outPath);
    if (name === 'zoom') {
      check(`sync ${ext} zoom: sound is copied, not re-encoded`, r.plan.mode === 'reencode' && !r.plan.audioProcessed);
      check(`sync ${ext} zoom: 4.5s long, nothing from before the start`, near(r.res.info.duration, 4.5, 0.04), String(r.res.info.duration));
    }
    // Video may start up to ~2 frames late in MP4 (B-frame delay, players start there);
    // what matters is that picture and sound stay together: within one 60fps frame.
    // Lossless copies now start on the exact frame (edit list), so the flash is at 5.0 - 3.5.
    if (r.plan.editList) expected = 5 - edit.inT;
    const ok = t.flash !== null && t.beep !== null && near(t.flash, expected, 0.04) && Math.abs(t.beep - t.flash) <= 0.017;
    check(`sync ${ext} ${name}: flash at ${expected.toFixed(3)}s, beep within 1 frame`, ok, `flash=${t.flash} beep=${t.beep} offset=${t.flash !== null && t.beep !== null ? ((t.beep - t.flash) * 1000).toFixed(1) + 'ms' : '?'}`);
  }
}

// 11. Split into 4 lossless parts: concatenated, the parts' video packets must be
// exactly the source's (no missing or repeated frames at the cuts).
const keyframesWithDts = (f, t, start) => {
  const iv = `${(start + Math.max(0, t - 8)).toFixed(3)}%${(start + t + 0.5).toFixed(3)}`;
  return execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', iv,
    '-show_entries', 'packet=pts_time,dts_time,flags', '-of', 'csv=p=0', f]).toString()
    .split('\n').filter((l) => l.includes('K')).map((l) => { const x = l.split(','); return [Number(x[0]) - start, Number(x[1]) - start]; });
};
for (const file of ['src.mp4', 'sync.mkv', 'multi.mp4']) {
  const f = path.join(dir, file);
  const { info } = probe(f);
  const snapped = evenSplitPoints(0, info.duration, 4).map((p) => nearestKeyframe(keyframesWithDts(f, p, info.start), p, 0, info.duration));
  const dts = new Map(snapped.map((k) => [k.t, k.dts]));
  const parts = partsFromPoints(0, info.duration, snapped.map((k) => k.t));
  let all = [];
  let ok = true;
  for (const p of parts) {
    const plan = planExport(info, { inT: p.inT, outT: p.outT, keyframeIn: p.inT, endDts: dts.get(p.outT) ?? null, sfx: [], origVolume: 1 });
    const outPath = path.join(out, `split-${file}-${p.index}.${plan.ext}`);
    try {
      execFileSync('ffmpeg', buildExportArgs(info, plan, { inputPath: f, outputPath: outPath }), { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) { ok = false; console.log(e.stderr?.toString()); }
    all = all.concat(packetHashes(outPath));
  }
  const src = packetHashes(f);
  check(`split ${file} into ${parts.length}: parts join byte-identically`, ok && parts.length === 4 && all.length === src.length && all.every((h, i) => h === src[i]),
    `${parts.map((p) => `${p.inT.toFixed(2)}-${p.outT.toFixed(2)}`).join(', ')}; ${all.length}/${src.length} packets`);
}
check('partsFromPoints drops duplicate cuts', partsFromPoints(0, 10, [4, 4, 4.01, 8]).length === 3);
check('nearestKeyframe stays inside range', nearestKeyframe([[0, 0], [2, 1.9], [4, 3.9]], 0.5, 0, 10).t === 2);

// 13. Speed-up: 4x between 4s and 8s of a 2..10s trim -> 2 + 1 + 2 = 5s, still 60 fps.
const fpsOf = (f) => {
  const n = Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', f]).toString());
  return n;
};
{
  const r = run('speedup', 'src.mp4', { inT: 2, outT: 10, slow: { enabled: true, start: 4, end: 8, speed: 4 }, sfx: [], origVolume: 1 });
  if (r) {
    check('speed-up: reason', r.plan.reasons.includes('speed-up'));
    check('speed-up: 5s long', near(streamDur(r.res.raw, 'video'), 5, 0.1), String(streamDur(r.res.raw, 'video')));
    check('speed-up: audio 5s', near(streamDur(r.res.raw, 'audio'), 5, 0.15), String(streamDur(r.res.raw, 'audio')));
    const frames = fpsOf(r.outPath);
    check('speed-up: stays 60 fps (~300 frames, not 600)', Math.abs(frames - 300) <= 3, `${frames} frames`);
  }
}
{
  // Odd typed multiplier
  const r = run('speed-137', 'src.mp4', { inT: 0, outT: 6, slow: { enabled: true, start: 0, end: 6, speed: 1.37 }, sfx: [], origVolume: 1 });
  if (r) check('speed 1.37x: 6/1.37 = 4.38s', near(streamDur(r.res.raw, 'video'), 6 / 1.37, 0.06), String(streamDur(r.res.raw, 'video')));
}
for (const ext of ['mp4', 'mkv']) {
  // flash + beep at 5.0s inside a 2x section starting at 4.0s; trim from 3.5 -> lands at 0.5 + 1/2 = 1.0s
  const r = run(`sync-${ext}-fast`, `sync.${ext}`, { inT: 3.5, outT: 8, slow: { enabled: true, start: 4, end: 6, speed: 2 }, sfx: [], origVolume: 1 });
  if (r) {
    const t = syncTimes(r.outPath);
    check(`sync ${ext} speed-up: flash at 1.0s, beep within 1 frame`, t.flash !== null && t.beep !== null && near(t.flash, 1.0, 0.04) && Math.abs(t.beep - t.flash) <= 0.017, `flash=${t.flash} beep=${t.beep}`);
  }
}

// 12. Zoom effect: 2x into the center from 3s to 7s.
const zoom2x = { start: 3, end: 7, amount: 2, fx: 0.5, fy: 0.5, ease: 'smooth' };
const psnr = (a, b) => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-i', a, '-i', b, '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /average:([\d.inf]+)/.exec(r.stderr || '');
  return m ? (m[1] === 'inf' ? 99 : Number(m[1])) : 0;
};
// 10b. Freeze frame: src.mp4 has a frame counter burned in, so the held picture can be checked exactly.
{
  const r = run('freeze', 'src.mp4', { inT: 4, outT: 8, freezes: [{ at: 5, hold: 1.5 }], sfx: [], origVolume: 1 });
  if (r) {
    check('freeze: re-encoded because of the freeze', r.plan.mode === 'reencode' && r.plan.reasons.includes('freeze frame'));
    const vd = streamDur(r.res.raw, 'video');
    const ad = streamDur(r.res.raw, 'audio');
    check('freeze: 4s + 1.5s hold = 5.5s, sound as long as picture', near(vd, 5.5, 0.05) && near(ad, 5.5, 0.06), `video ${vd} audio ${ad}`);
    const grab = (file, at, name) => { const p = path.join(out, `freeze-${name}.png`); execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', file, '-frames:v', '1', p]); return p; };
    const src = path.join(dir, 'src.mp4');
    const held = grab(src, 5, 'src-5.000');
    const next = grab(src, 5 + 1 / 60, 'src-5.017');
    const h1 = grab(r.outPath, 1.1, 'out-1.1');
    const h2 = grab(r.outPath, 2.4, 'out-2.4');
    const after = grab(r.outPath, 3.0, 'out-3.0');
    const s55 = grab(src, 5.5, 'src-5.500');
    check('freeze: the held picture is exactly the chosen frame (start and end of the hold)', psnr(h1, held) > 40 && psnr(h2, held) > 40 && psnr(h1, next) < psnr(h1, held) - 3,
      `${psnr(h1, held).toFixed(1)} / ${psnr(h2, held).toFixed(1)} dB vs the frame, ${psnr(h1, next).toFixed(1)} dB vs the next frame`);
    check('freeze: playback resumes from that frame afterwards (out 3.0 = source 5.5)', psnr(after, s55) > 35, `${psnr(after, s55).toFixed(1)}dB`);
  }
}

{
  const r = run('zoom', 'src.mp4', { inT: 2, outT: 8, zooms: [zoom2x], sfx: [], origVolume: 1 });
  if (r) {
    check('zoom: re-encoded because of zoom', r.plan.mode === 'reencode' && r.plan.reasons.includes('zoom'));
    check('zoom: same resolution', r.res.info.width === 1920 && r.res.info.height === 1080);
    check('zoom: 6s long', near(streamDur(r.res.raw, 'video'), 6, 0.05), String(streamDur(r.res.raw, 'video')));
    // Output at 3.0s (= source 5.0s, fully zoomed) should equal the source's center quarter scaled 2x.
    const outF = path.join(out, 'zoom-out.png');
    const refF = path.join(out, 'zoom-ref.png');
    const unz = path.join(out, 'zoom-unzoomed.png');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '3', '-i', r.outPath, '-frames:v', '1', outF]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '5', '-i', path.join(dir, 'src.mp4'), '-frames:v', '1', '-vf', 'crop=960:540:480:270,scale=1920:1080:flags=bicubic', refF]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '5', '-i', path.join(dir, 'src.mp4'), '-frames:v', '1', unz]);
    const p1 = psnr(outF, refF);
    const p2 = psnr(outF, unz);
    check('zoom: fully zoomed frame matches a 2x center crop', p1 > 28 && p1 > p2 + 5, `PSNR vs 2x crop ${p1.toFixed(1)}dB, vs unzoomed ${p2.toFixed(1)}dB`);
    // Before the zoom starts (output 0.5s = source 2.5s) the frame is untouched.
    const early = path.join(out, 'zoom-early.png');
    const earlyRef = path.join(out, 'zoom-early-ref.png');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '0.5', '-i', r.outPath, '-frames:v', '1', early]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '2.5', '-i', path.join(dir, 'src.mp4'), '-frames:v', '1', earlyRef]);
    check('zoom: frames before the zoom are unchanged', psnr(early, earlyRef) > 35, `${psnr(early, earlyRef).toFixed(1)}dB`);
  }
}
{
  const r = run('zoom-10bit', 'multi.mp4', { inT: 2, outT: 8, zooms: [{ ...zoom2x, fx: 0.2, fy: 0.8 }], sfx: [], origVolume: 1 });
  if (r) check('zoom: 10-bit HEVC stays 10-bit', r.res.info.bitDepth === 10 && r.res.info.vcodec === 'hevc', r.res.info.pixfmt);
}
{
  const r = run('zoom-slow', 'src.mp4', { inT: 2, outT: 10, zooms: [zoom2x], slow: { enabled: true, start: 4, end: 6, speed: 0.5 }, sfx: [], origVolume: 1 });
  if (r) check('zoom + slow-mo: 10s long', near(streamDur(r.res.raw, 'video'), 10, 0.1), String(streamDur(r.res.raw, 'video')));
}
{
  // Trim starts in the middle of the zoom: first frame is already zoomed, size must still be right.
  const r = run('zoom-mid', 'src.mp4', { inT: 5, outT: 9, zooms: [zoom2x], sfx: [], origVolume: 1 });
  if (r) check('zoom: trim starting mid-zoom keeps 1920x1080', r.res.info.width === 1920 && r.res.info.height === 1080);
}
check('zoomAt: none before', zoomAt([zoom2x], 2).scale === 1);
check('zoomAt: full in the middle', Math.abs(zoomAt([zoom2x], 5).scale - 2) < 1e-9);
check('zoomAt: halfway up the ramp is 1.5x', Math.abs(zoomAt([zoom2x], 3.3).scale - 1.5) < 1e-9);

// 14. Several audio tracks (tracks2/tracks3/mixclip from make-media.sh): the flash is at 5.0 s and
//     the mic's 220 Hz "voice" starts at exactly 5.0 s, on the mic track only; the game is 2 kHz.
{
  // What ffprobe says about a rewind clip: track names in the MP4 handler name.
  const probeOf = (names, key = 'handler_name') => parseProbe({
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '8' },
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 640, height: 360, avg_frame_rate: '60/1', pix_fmt: 'yuv420p' },
      ...names.map((n) => ({ codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', ...(n == null ? {} : { tags: { [key]: n } }) }))],
  });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check('track names: from the MP4 handler name (rewind)', same(probeOf(['Mix', 'Game', 'Mic']).audioNames, ['Mix', 'Game', 'Mic']));
  check('track names: a title wins over the handler name, any case',
    parseProbe({ streams: [{ codec_type: 'audio', tags: { TITLE: 'Mix', HANDLER_NAME: 'SoundHandler' } }] }).audioNames[0] === 'Mix');
  check('soundTracks: new layout, 2 tracks -> both', same(soundTracks(probeOf(['PC sound', 'Mic'])), [0, 1]));
  check('soundTracks: new layout, 3 tracks -> all three', same(soundTracks(probeOf(['Game', 'PC sound', 'Mic'])), [0, 1, 2]));
  check('soundTracks: old Mix + Game + Mic -> only Mix', same(soundTracks(probeOf(['Mix', 'Game', 'Mic'])), [0]));
  check('soundTracks: Mix anywhere, any case, as a title', same(soundTracks(probeOf(['Game', ' mix ', 'Mic'], 'title')), [1]));
  check('soundTracks: one track -> that one, even named Mix', same(soundTracks(probeOf(['Mix'])), [0]) && same(soundTracks(probeOf(['SoundHandler'])), [0]));
  check('soundTracks: unnamed or other names -> all', same(soundTracks(probeOf([null, null])), [0, 1]) && same(soundTracks(probeOf(['Mixer', 'Mix 2', 'SoundHandler'])), [0, 1, 2]));
  check('soundTracks: no audio -> none', same(soundTracks(probeOf([])), []));

  // The editor's track choice: the Mix track, or its parts at their own levels.
  const mixed = probeOf(['Mix', 'Game', 'PC sounds', 'Mic']);
  check('mixTrack / separateTracks: Mix first, then its parts', mixTrack(mixed) === 0 && same(separateTracks(mixed), [1, 2, 3])
    && mixTrack(probeOf(['Game', 'Mic'])) === -1 && same(separateTracks(probeOf(['Game', 'Mic'])), [0, 1]) && mixTrack(probeOf(['Mix'])) === -1);
  check('heardTracks: no choice -> the same tracks as soundTracks, at full level',
    same(heardTracks(mixed), [{ track: 0, volume: 1 }]) && same(heardTracks(probeOf(['Game', 'Mic'])), [{ track: 0, volume: 1 }, { track: 1, volume: 1 }]));
  check('heardTracks: Mix picked -> the Mix track; levels of the parts don\'t touch it', same(heardTracks(mixed, { separate: false, volumes: [, 0, 0, 0] }), [{ track: 0, volume: 1 }]));
  check('heardTracks: separate -> the parts, each at its level (missing = 100%)',
    same(heardTracks(mixed, { separate: true, volumes: [, 1, 0, 0.5] }), [{ track: 1, volume: 1 }, { track: 2, volume: 0 }, { track: 3, volume: 0.5 }])
    && same(heardTracks(mixed, { separate: true, volumes: [] }).map((h) => h.volume), [1, 1, 1]));
  check('heardTracks: no Mix track -> every track at its level, "separate" or not',
    same(heardTracks(probeOf(['Game', 'Mic']), { separate: false, volumes: [0.5] }), [{ track: 0, volume: 0.5 }, { track: 1, volume: 1 }]));

  // How each layout is planned (no ffmpeg needed).
  const trim = { inT: 2, outT: 7.5, keyframeIn: 2, sfx: [], origVolume: 1 };
  const plan = (names, edit = {}) => {
    const src = { ...probeOf(names), ext: 'mp4' };
    const p = planExport(src, { ...trim, ...edit });
    const args = buildExportArgs(src, p, { inputPath: 'in.mp4', outputPath: 'out.mp4', encoder: { name: 'libx264', vendor: 'cpu', family: 'h264' } });
    const maps = args.flatMap((a, i) => (a === '-map' ? [args[i + 1]] : []));
    const graph = args.includes('-filter_complex') ? args[args.indexOf('-filter_complex') + 1] : '';
    return { ...p, maps, graph, aac: args.includes('aac') };
  };
  const two = plan(['PC sound', 'Mic']);
  check('plan 2 tracks: video copied, the 2 tracks mixed into one AAC track', two.mode === 'copy-video' && same(two.audioTracks, [0, 1]) && two.mixesTracks
    && two.maps.length === 2 && two.aac && /\[1:a:0\].*\[1:a:1\].*amix=inputs=2/.test(two.graph), `${two.maps} ${two.graph}`);
  check('plan 2 tracks: the summary says so', two.summary === 'Lossless video (copied untouched), 2 audio tracks mixed into one', two.summary);
  const three = plan(['Game', 'PC sound', 'Mic']);
  check('plan 3 tracks: all three mixed, each made stereo first', three.mode === 'copy-video' && /amix=inputs=3/.test(three.graph)
    && (three.graph.match(/channel_layouts=stereo/g) || []).length === 3, three.graph);
  const old = plan(['Mix', 'Game', 'Mic']);
  check('plan Mix + Game + Mic: only the Mix track, copied (lossless, nothing doubled)', old.mode === 'copy' && same(old.maps, ['0:V:0', '0:a:0']) && !old.aac && !old.graph,
    `${old.mode} ${old.maps}`);
  check('plan Mix + Game + Mic: the summary says so', old.summary === 'Lossless: video and the Mix audio track copied untouched', old.summary);
  const single = plan(['SoundHandler']);
  check('plan single track: unchanged lossless copy of everything', single.mode === 'copy' && same(single.maps, ['0:V:0', '0:a?']) && single.audioTracks === null && !single.aac);
  const keep3 = plan(['Game', 'PC sound', 'Mic'], { keepTracks: true });
  const keepOld = plan(['Mix', 'Game', 'Mic'], { keepTracks: true });
  check('plan keep-separate: every track copied as it is', keep3.mode === 'copy' && same(keep3.maps, ['0:V:0', '0:a?']) && keepOld.mode === 'copy' && same(keepOld.maps, ['0:V:0', '0:a?']));
  check('plan keep-separate: the summary says so', keep3.summary.endsWith('3 audio tracks kept separate'), keep3.summary);
  check('plan keep-separate on a single track: same as before', same(plan(['SoundHandler'], { keepTracks: true }).maps, single.maps));
  const vol3 = plan(['Game', 'PC sound', 'Mic'], { origVolume: 0.5 });
  check('plan 3 tracks + volume: mixed, then the volume', vol3.mode === 'copy-video' && /amix=inputs=3[^;]*\[amerged\];\[amerged\]volume=0.5/.test(vol3.graph), vol3.graph);
  const oldVol = plan(['Mix', 'Game', 'Mic'], { origVolume: 0.5 });
  check('plan Mix + volume: the Mix track alone, no amix (was: all 3 mixed, game and mic twice)', oldVol.mode === 'copy-video' && oldVol.graph === '[1:a:0]volume=0.5[avol]', oldVol.graph);
  const monoSfx = plan(['SoundHandler'], { sfx: [{ path: 'boom.wav', at: 3, volume: 1 }] });
  check('plan sound effect: the mix stays stereo (a mono effect used to make it mono)', (monoSfx.graph.match(/channel_layouts=stereo/g) || []).length === 2, monoSfx.graph);
  const oldKeepSfx = plan(['Mix', 'Game', 'Mic'], { keepTracks: true, sfx: [{ path: 'boom.wav', at: 3, volume: 1 }] });
  check('plan keep-separate + sound effect: mixed into one for the effect, still only the Mix track', oldKeepSfx.mode === 'copy-video' && !/amix=inputs=3/.test(oldKeepSfx.graph)
    && oldKeepSfx.graph.startsWith('[1:a:0]aformat') && !oldKeepSfx.graph.includes('1:a:1') && oldKeepSfx.maps.length === 2, oldKeepSfx.graph);
  const slow2 = plan(['PC sound', 'Mic'], { slow: { enabled: true, start: 3, end: 4, speed: 0.5 } });
  check('plan 2 tracks + slow-mo: mixed before the speed change', slow2.mode === 'reencode' && /amix=inputs=2[^;]*\[amerged\];\[amerged\]asplit/.test(slow2.graph), slow2.graph);
  check('plan 2 tracks + slow-mo: the summary says the tracks are mixed', slow2.summary.endsWith('; 2 audio tracks mixed into one'), slow2.summary);
  const sepOld = plan(['Mix', 'Game', 'Mic'], { tracks: [{ track: 1, volume: 1 }, { track: 2, volume: 1 }] });
  check('plan Mix clip, separate tracks: Game and Mic mixed, not the Mix track', sepOld.mode === 'copy-video' && same(sepOld.audioTracks, [1, 2])
    && /\[1:a:1\].*\[1:a:2\].*amix=inputs=2/.test(sepOld.graph) && !sepOld.graph.includes('1:a:0') && sepOld.maps.length === 2 && sepOld.onlyMixing, sepOld.graph);
  const sepMute = plan(['Mix', 'Game', 'Mic'], { tracks: [{ track: 1, volume: 1 }, { track: 2, volume: 0 }] });
  check('plan separate tracks, mic muted: the mic at volume 0 in the mix, game untouched', /stereo\[am0\]/.test(sepMute.graph)
    && /stereo,volume=0\[am1\]/.test(sepMute.graph) && !sepMute.onlyMixing && sepMute.summary.includes('audio remixed'), sepMute.graph);
  const sepKeep = plan(['Mix', 'Game', 'Mic'], { keepTracks: true, tracks: [{ track: 1, volume: 1 }, { track: 2, volume: 1 }] });
  check('plan separate tracks + keep separate, levels untouched: every track copied', sepKeep.mode === 'copy' && same(sepKeep.maps, ['0:V:0', '0:a?']), `${sepKeep.maps}`);
  const sepKeepLvl = plan(['Mix', 'Game', 'Mic'], { keepTracks: true, tracks: [{ track: 1, volume: 0.5 }, { track: 2, volume: 1 }] });
  check('plan separate tracks + keep separate + a level: mixed into one for the level', sepKeepLvl.mode === 'copy-video' && /volume=0.5\[am0\]/.test(sepKeepLvl.graph)
    && sepKeepLvl.maps.length === 2, sepKeepLvl.graph);
  const oneLvl = plan(['Game', 'Mic'], { keepTracks: true, tracks: [{ track: 1, volume: 0.5 }] });
  check('plan one track at a level: a volume filter on it alone', oneLvl.graph === '[1:a:1]volume=0.5[alevel]' && oneLvl.maps.includes('[alevel]'), oneLvl.graph);
  const zoomOld = plan(['Mix', 'Game', 'Mic'], { zooms: [{ start: 3, end: 5, amount: 2, fx: 0.5, fy: 0.5, ease: 'smooth' }] });
  check('plan Mix + zoom: picture re-encoded, the Mix track copied', zoomOld.mode === 'reencode' && zoomOld.maps.includes('0:a:0') && !zoomOld.aac, `${zoomOld.maps}`);

  // Loudness of a band of one track: lowpass keeps the 220 Hz mic voice, highpass the 2 kHz game.
  const BAND = { mic: 'lowpass=f=400,lowpass=f=400,lowpass=f=400', game: 'highpass=f=1500,highpass=f=1500,highpass=f=1500' };
  const rms = (f, band, from, len, sel = 'a:0') => {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-ss', String(from), '-t', String(len), '-i', f, '-map', `0:${sel}`,
      '-af', `${BAND[band]},astats=measure_perchannel=none`, '-f', 'null', '-'], { encoding: 'utf8' });
    const m = [...(r.stderr || '').matchAll(/RMS level dB: (-?[\d.]+|-inf)/g)].pop();
    return !m || m[1] === '-inf' ? -200 : Number(m[1]);
  };
  // When the picture flashes and when the mic starts talking, in the output. (The detector
  // hears the voice a few ms after it starts: `lag` is that, measured on the source's mic track.)
  const micOnset = (f, sel) => {
    const r = require_spawn('ffmpeg', ['-hide_banner', '-i', f, '-map', `0:${sel}`, '-af', `${BAND.mic},silencedetect=n=-30dB:d=0.05`, '-f', 'null', '-']);
    const m = r.match(/silence_end: ([\d.]+)/);
    return m ? Number(m[1]) : null;
  };
  const lag = micOnset(path.join(dir, 'tracks2.mp4'), 'a:1') - 5;
  check('mic fixture: the detector hears the voice within 10 ms of its start', lag >= 0 && lag < 0.01, `${(lag * 1000).toFixed(1)} ms`);
  const micSync = (f) => {
    const m = micOnset(f, 'a:0');
    return { flash: syncTimes(f).flash, mic: m == null ? null : m - lag };
  };
  const audioCodecs = (r) => r.res.raw.streams.filter((s) => s.codec_type === 'audio').map((s) => `${s.codec_name}/${s.channels}ch`).join(',');
  const videoIdentical = (r, file) => {
    const srcH = packetHashes(path.join(dir, file));
    const outH = packetHashes(r.outPath);
    const idx = srcH.indexOf(outH[0]);
    return idx >= 0 && outH.every((h, i) => srcH[idx + i] === h);
  };
  // Source levels: the mic talks from 5 s; the game is there all along. tracks3's mic is mono: in a
  // stereo mix it goes to both sides at -3 dB each (ffmpeg's usual pan law), like tracks2's stereo one.
  const srcMic = rms(path.join(dir, 'tracks2.mp4'), 'mic', 5.5, 1, 'a:1');
  const srcGame = rms(path.join(dir, 'tracks3.mp4'), 'game', 5.5, 1, 'a:0');
  check('mono mic fixture: 3 dB above the same voice in stereo', Math.abs(rms(path.join(dir, 'tracks3.mp4'), 'mic', 5.5, 1, 'a:2') - srcMic - 3) < 0.5);

  // Trim only, two tracks: one AAC track with the mic in it, the video still copied, in sync.
  const r2 = run('tracks2-trim', 'tracks2.mp4', { ...trim, keyframeIn: 2 });
  if (r2) {
    check('tracks2 trim: copy-video, one audio track', r2.plan.mode === 'copy-video' && r2.res.info.audioCount === 1, audioCodecs(r2));
    check('tracks2 trim: video packets byte-identical', videoIdentical(r2, 'tracks2.mp4'));
    const micIn = rms(r2.outPath, 'mic', 3.5, 1);
    const micBefore = rms(r2.outPath, 'mic', 1, 1);
    check('tracks2 trim: the mic (only on track 2) is in the mixed track, at its own level', Math.abs(micIn - srcMic) < 1 && micIn - micBefore > 30,
      `mic ${micIn.toFixed(1)} dB while talking (source ${srcMic.toFixed(1)}), ${micBefore.toFixed(1)} dB before`);
    const game = rms(r2.outPath, 'game', 1, 1);
    check('tracks2 trim: track 1 (game + PC sounds) is in it too', Math.abs(game - srcGame) < 1, `game ${game.toFixed(1)} dB, source ${srcGame.toFixed(1)}`);
    const t = micSync(r2.outPath);
    check('tracks2 trim: the mic starts with the flash (within 1 frame)', t.flash !== null && t.mic !== null && near(t.flash, 3, 0.04) && Math.abs(t.mic - t.flash) <= 0.017,
      `flash=${t.flash} mic=${t.mic}`);
  }
  // Three tracks with a mono mic, exact start (an edit list): still lossless video, a stereo mix.
  const r3 = run('tracks3-exact', 'tracks3.mp4', { ...trim, inT: 2.5, keyframeIn: 2, exact: true });
  if (r3) {
    check('tracks3 exact: copy-video with an edit list, one stereo AAC track', r3.plan.mode === 'copy-video' && r3.plan.editList && audioCodecs(r3) === 'aac/2ch', audioCodecs(r3));
    const mic = rms(r3.outPath, 'mic', 3, 1);
    const game = rms(r3.outPath, 'game', 3, 1);
    check('tracks3 exact: mic and game both at their own level (mono mic not lost)', Math.abs(mic - srcMic) < 1.5 && Math.abs(game - srcGame) < 1.5,
      `mic ${mic.toFixed(1)} (source ${srcMic.toFixed(1)}), game ${game.toFixed(1)} (source ${srcGame.toFixed(1)}) dB`);
    const t = micSync(r3.outPath);
    check('tracks3 exact: the mic starts with the flash (within 1 frame)', t.flash !== null && t.mic !== null && near(t.flash, 2.5, 0.04) && Math.abs(t.mic - t.flash) <= 0.017,
      `flash=${t.flash} mic=${t.mic}`);
  }
  // A mic track that starts after the picture: still in its place in the mix (amix alone would pull it 0.5 s early).
  const rl = run('latemic-trim', 'latemic.mp4', { ...trim, inT: 0, outT: 7, keyframeIn: 0 });
  if (rl) {
    const t = micSync(rl.outPath);
    check('latemic: the late track keeps its place in the mix', t.mic !== null && near(t.flash, 5, 0.04) && Math.abs(t.mic - t.flash - 0.5) <= 0.017, `flash=${t.flash} mic=${t.mic}`);
  }
  // Keep audio tracks separate: today's lossless copy, every track.
  const rk = run('tracks3-keep', 'tracks3.mp4', { ...trim, keepTracks: true });
  if (rk) check('tracks3 keep-separate: lossless copy, all 3 tracks', rk.plan.mode === 'copy' && rk.res.info.audioCount === 3, audioCodecs(rk));
  // Old Mix + Game + Mic clips: the Mix track alone, copied bit for bit.
  const srcMixGame = rms(path.join(dir, 'mixclip.mp4'), 'game', 5.5, 1, 'a:0');
  const srcMixMic = rms(path.join(dir, 'mixclip.mp4'), 'mic', 5.5, 1, 'a:0');
  const audioHashes = (f, sel) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_data_hash', 'MD5',
    '-show_entries', 'packet=data_hash', '-of', 'csv=p=0', f]).toString().trim().split('\n');
  const rm = run('mixclip-trim', 'mixclip.mp4', { ...trim });
  if (rm) {
    check('mixclip trim: lossless copy, one track', rm.plan.mode === 'copy' && rm.res.info.audioCount === 1, audioCodecs(rm));
    const srcH = audioHashes(path.join(dir, 'mixclip.mp4'), 'a:0');
    const outH = audioHashes(rm.outPath, 'a:0');
    // (A steady tone makes packets repeat, so look for the place where all of them match.)
    const at = srcH.findIndex((_, k) => outH.slice(1).every((h, i) => srcH[k + i] === h));
    check('mixclip trim: it is the Mix track, packet for packet', at > 0 && outH.length > 200, `${outH.length} packets, from source packet ${at}`);
    const game = rms(rm.outPath, 'game', 3.5, 1);
    const mic = rms(rm.outPath, 'mic', 3.5, 1);
    check('mixclip trim: game and mic once, not twice (Mix level, not +6 dB)', Math.abs(game - srcMixGame) < 1 && Math.abs(mic - srcMixMic) < 1,
      `game ${game.toFixed(1)} (Mix ${srcMixGame.toFixed(1)}), mic ${mic.toFixed(1)} (Mix ${srcMixMic.toFixed(1)}) dB`);
  }
  const rkm = run('mixclip-keep', 'mixclip.mp4', { ...trim, keepTracks: true });
  if (rkm) check('mixclip keep-separate: all 3 tracks kept', rkm.plan.mode === 'copy' && rkm.res.info.audioCount === 3, audioCodecs(rkm));
  // The editor's separate tracks of a Mix clip: Game alone (the Mic muted), from its own track.
  const rsep = run('mixclip-separate', 'mixclip.mp4', { ...trim, tracks: [{ track: 1, volume: 1 }, { track: 2, volume: 0 }] });
  if (rsep) {
    const game = rms(rsep.outPath, 'game', 3.5, 1);
    const mic = rms(rsep.outPath, 'mic', 3.5, 1);
    const srcGameTrack = rms(path.join(dir, 'mixclip.mp4'), 'game', 5.5, 1, 'a:1');
    check('mixclip separate, mic muted: one track, the game at its own level, no mic', rsep.res.info.audioCount === 1
      && Math.abs(game - srcGameTrack) < 1 && mic < srcMixMic - 30, `game ${game.toFixed(1)} (track ${srcGameTrack.toFixed(1)}), mic ${mic.toFixed(1)} dB`);
  }
  const rmk = run('mixclip-mkv', 'mixclip.mkv', { ...trim, keyframeIn: null });
  if (rmk) check('mixclip.mkv (names as titles): only the Mix track', rmk.res.info.audioCount === 1 && Math.abs(rms(rmk.outPath, 'game', 3.5, 1) - srcMixGame) < 1, audioCodecs(rmk));

  // Exports that process the sound.
  const sfx = [{ path: path.join(dir, 'boom.wav'), at: 3, volume: 1 }];
  const rv = run('tracks3-volume', 'tracks3.mp4', { ...trim, origVolume: 0.5 });
  if (rv) {
    const mic = rms(rv.outPath, 'mic', 3.5, 1);
    check('tracks3 + volume 50%: one track, the mic in it 6 dB down', rv.plan.mode === 'copy-video' && rv.res.info.audioCount === 1 && Math.abs(mic - (srcMic - 6)) < 1,
      `mic ${mic.toFixed(1)} dB, source ${srcMic.toFixed(1)}`);
  }
  // (Slow-mo after the mic starts: sound after a slowed part lands a few tens of ms early, on one
  // track as on several, because atempo's output isn't exactly as long as asked.)
  const rs = run('tracks2-slow', 'tracks2.mp4', { ...trim, slow: { enabled: true, start: 6, end: 7, speed: 0.5 } });
  if (rs) {
    check('tracks2 + slow-mo: re-encoded, one track, 6.5 s', rs.plan.mode === 'reencode' && rs.res.info.audioCount === 1 && near(streamDur(rs.res.raw, 'audio'), 6.5, 0.15));
    const t = micSync(rs.outPath);
    check('tracks2 + slow-mo: the mic is in it, with the flash', t.mic !== null && near(t.flash, 3, 0.04) && Math.abs(t.mic - t.flash) <= 0.017, `flash=${t.flash} mic=${t.mic}`);
    const slowMic = rms(rs.outPath, 'mic', 4.2, 1.5); // source 6-7, slowed to 4-6
    check('tracks2 + slow-mo: the mic slowed down too', Math.abs(slowMic - srcMic) < 1.5, `${slowMic.toFixed(1)} dB`);
  }
  const rf = run('tracks3-freeze-sfx', 'tracks3.mp4', { ...trim, freezes: [{ at: 4, hold: 1 }], sfx });
  if (rf) {
    const t = micSync(rf.outPath);
    check('tracks3 + freeze + sound effect: one track, the mic 1 s later with the flash', rf.res.info.audioCount === 1 && t.mic !== null && near(t.flash, 4, 0.04) && Math.abs(t.mic - t.flash) <= 0.017,
      `flash=${t.flash} mic=${t.mic}`);
  }
  const rms2 = run('mixclip-sfx', 'mixclip.mp4', { ...trim, sfx });
  if (rms2) {
    const game = rms(rms2.outPath, 'game', 3.5, 1);
    check('mixclip + sound effect: from the Mix track only, game not doubled, still stereo', rms2.plan.mode === 'copy-video' && audioCodecs(rms2) === 'aac/2ch' && Math.abs(game - srcMixGame) < 1,
      `game ${game.toFixed(1)} dB, Mix ${srcMixGame.toFixed(1)}; ${audioCodecs(rms2)}`);
  }
  const rks = run('tracks3-keep-sfx', 'tracks3.mp4', { ...trim, keepTracks: true, sfx });
  if (rks) check('tracks3 keep-separate + sound effect: mixed into one (as before), the mic in it', rks.res.info.audioCount === 1 && Math.abs(rms(rks.outPath, 'mic', 3.5, 1) - srcMic) < 1);
  const rz = run('tracks2-zoom', 'tracks2.mp4', { ...trim, zooms: [{ start: 3, end: 5, amount: 2, fx: 0.5, fy: 0.5, ease: 'smooth' }] });
  if (rz) {
    const t = micSync(rz.outPath);
    check('tracks2 + zoom: re-encoded, one mixed track in sync', rz.plan.mode === 'reencode' && rz.res.info.audioCount === 1 && t.mic !== null && Math.abs(t.mic - t.flash) <= 0.017,
      `flash=${t.flash} mic=${t.mic}`);
  }
}

// For Discord: always an H.264 8-bit MP4 with at most one AAC track that fits the plan's limit, copied when it's H.264 already.
{
  const discordOk = (r) => {
    const v = r.res.raw.streams.find((x) => x.codec_type === 'video');
    const a = r.res.raw.streams.filter((x) => x.codec_type === 'audio');
    return r.outPath.endsWith('.mp4') && v.codec_name === 'h264' && v.pix_fmt === 'yuv420p' && a.length === Math.min(1, r.info.audioCount) && a.every((x) => x.codec_name === 'aac');
  };
  const about = (r) => `${r.plan.mode} ${r.res.info.vcodec} ${r.res.info.pixfmt} ${r.res.info.audioCodecs} ${streamDur(r.res.raw, 'video').toFixed(2)}s`;
  const save = (name, file, edit, mode) => {
    const f = path.join(dir, file);
    const keyframeIn = snapToKeyframe(keyframesNear(f, edit.inT, probe(f).info.start), edit.inT);
    const r = run(`discord-${name}`, file, { sfx: [], origVolume: 1, discord: 'nitro', keyframeIn, ...edit });
    if (r) check(`discord: ${file} -> H.264 MP4 that plays in the chat (${mode})`, discordOk(r) && r.plan.mode === mode && near(streamDur(r.res.raw, 'video'), edit.outT - edit.inT, 0.2), about(r));
    return r;
  };
  save('h264', 'src.mp4', { inT: 5.3, outT: 12 }, 'copy');
  save('av1', 'av1.mp4', { inT: 1.3, outT: 4 }, 'reencode');
  const multi = save('hevc10', 'multi.mp4', { inT: 3, outT: 6, keepTracks: true }, 'reencode');
  if (multi) check('discord: keeps the size, 120 fps becomes 60', multi.res.info.width === 1280 && multi.res.info.height === 720 && near(multi.res.info.fps, 60, 0.5), `${multi.res.info.width}x${multi.res.info.height} ${multi.res.info.fps}`);
  const mkv = save('mkv', 'mixclip.mkv', { inT: 2.5, outT: 6, keepTracks: true }, 'copy');
  if (mkv) check('discord: the Mix track alone, even when tracks are kept separate elsewhere', mkv.plan.mixTrackOnly);
  for (const [name, inT] of [['flac', 2], ['flac-exact', 3.5]]) {
    const r = save(name, 'h264flac.mkv', { inT, outT: 7 }, 'copy-video');
    if (r) check(`discord: h264flac.mkv from ${inT}s starts on that frame`, firstFrameIs(r.outPath, 'h264flac.mkv', inT));
  }
  save('noaudio', 'noaudio.mkv', { inT: 1.5, outT: 5 }, probe(path.join(dir, 'noaudio.mkv')).info.pixfmt === 'yuv420p' ? 'copy' : 'reencode');
  const hdr = save('hdr', 'hdr.mp4', { inT: 0, outT: 2 }, 'reencode');
  if (hdr) {
    const [r, g, b] = execFileSync('ffmpeg', ['-v', 'error', '-i', hdr.outPath, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    check('discord: HDR red is still a strong red', !hdr.res.info.hdr && r > 200 && g < 60 && b < 60, `rgb ${r},${g},${b}`);
  }
  // A whole clip on the free plan: smaller, and really under the limit (noise is as hard as it gets to encode)
  const noisy = path.join(dir, 'noise.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=60,noise=alls=60:allf=t', '-f', 'lavfi', '-i', 'sine=f=440:r=48000', '-t', '12',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', noisy]);
  const free = save('free', 'noise.mp4', { inT: 0, outT: 12, discord: 'free' }, 'reencode');
  if (free) check('discord: 12 s of noise on the free plan is under 20 MB, and uses most of it', free.res.info.size < 20e6 && free.res.info.size > 16e6, `${(free.res.info.size / 1e6).toFixed(1)} MB ${free.res.info.width}x${free.res.info.height}`);

  // 144 fps with a frame missing, to 60, from just before a frame (a white one): still starts on that frame
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "color=black:s=640x360:r=144:d=2,drawbox=t=fill:color=white:enable='eq(n,72)',select='not(eq(n,10))'", '-fps_mode', 'vfr', '-c:v', 'libx265', '-x265-params', 'log-level=error', path.join(dir, 'fps144.mp4')]);
  const r144 = save('fps144', 'fps144.mp4', { inT: 0.498, outT: 2 }, 'reencode');
  if (r144) check('discord: 144 fps to 60 keeps the first frame', firstFrameIs(r144.outPath, 'fps144.mp4', 0.498) && Number(r144.res.raw.streams[0].start_time) === 0 && near(r144.res.info.fps, 60, 0.1), String(r144.res.info.fps));

  // What each plan and length gets
  const big = { vcodec: 'h264', bitDepth: 8, pixfmt: 'yuv420p', width: 2560, height: 1440, fps: 120, hasVideo: true, ext: 'mp4', audioCount: 0, bitrate: 50e6 };
  const shape = (dur, tier, src = big) => { const t = discordTarget(src, dur, tier); return `${t.width}x${t.height}@${t.fps}`; };
  check('discord: 10 s and 2 min both stay 1440p 60 with Nitro', shape(10, 'nitro') === '2560x1440@60' && shape(120, 'nitro') === '2560x1440@60');
  check('discord: a longer clip on the free plan gets a smaller picture', [5, 10, 30, 60, 120].map((d) => shape(d, 'free')).join(' ') === '2560x1440@60 1920x1080@60 1280x720@60 1280x720@30 960x540@30', [5, 10, 30, 60, 120].map((d) => shape(d, 'free')).join(' '));
  check('discord: never made bigger or faster than it is', shape(10, 'nitro', { ...big, width: 1280, height: 720, fps: 30 }) === '1280x720@30');
  check('discord: portrait, ultrawide, 4K, 119.88 fps', shape(10, 'nitro', { ...big, width: 1440, height: 2560 }) === '1440x2560@60' && shape(10, 'nitro', { ...big, width: 5120 }) === '4096x1152@60'
    && shape(10, 'nitro', { ...big, width: 3840, height: 2160 }) === '2560x1440@60' && near(discordTarget({ ...big, fps: 120000 / 1001 }, 10, 'nitro').fps, 59.94, 0.001));
  check('discord: every plan and length fits its limit', Object.entries(DISCORD_PLANS).every(([tier, { bytes }]) => [1, 10, 60, 120, 600].every((d) => {
    const t = discordTarget(big, d, tier);
    return ((t.maxRate + (t.tight ? t.audioRate : 320e3)) * d) / 8 <= bytes;
  })));
  const at = (outT, tier, src = big, more = {}) => planExport(src, { inT: 0, outT, keyframeIn: 0, sfx: [], discord: tier, ...more });
  check('discord: H.264 is copied only while it fits the plan, and streams', at(60, 'nitro').mode === 'copy' && at(600, 'nitro').mode === 'reencode' && at(2, 'free').mode === 'copy' && at(10, 'free').mode === 'reencode'
    && at(10, 'nitro', { ...big, bitrate: 200e6 }).mode === 'reencode' && at(10, 'free', { ...big, bitrate: 15.7e6 }).mode === 'copy' && at(10, 'nitro', { ...big, hdr: true }).mode === 'reencode');
  check('discord: a file that came out too big is made again, smaller', at(60, 'nitro', big, { discordFit: 0.999 }).mode === 'reencode' && at(60, 'free', big, { discordFit: 0.8 }).discordTarget.maxRate < at(60, 'free').discordTarget.maxRate);
  check('discord off: nothing changes for AV1', planExport({ ...big, vcodec: 'av1' }, { inT: 0, outT: 5, keyframeIn: 0, sfx: [] }).mode === 'copy');
  const av1 = { ...big, vcodec: 'av1' };
  for (const vendor of ['nvenc', 'amf', 'qsv', 'cpu']) {
    const encoder = pickEncoder(av1, vendor === 'cpu' ? ['libx264'] : [`h264_${vendor}`, `av1_${vendor}`], 'auto', true);
    const args = buildExportArgs(av1, at(30, 'nitro', av1), { inputPath: 'in.mp4', outputPath: 'out.mp4', encoder }).join(' ');
    check(`discord on ${vendor}: H.264 with a bitrate cap, at 60 fps`, encoder.family === 'h264' && encoder.vendor === vendor && args.includes('-maxrate 39680000') && args.includes('fps=60:round=up:start_time=0,format=yuv420p'));
  }
}

// Unit bits
check('atempo 0.25',atempoChain(0.25) === 'atempo=0.5,atempo=0.5');
check('atempo 0.1', atempoChain(0.1) === 'atempo=0.5,atempo=0.5,atempo=0.5,atempo=0.8');
check('atempo 4', atempoChain(4) === 'atempo=2,atempo=2');
check('pickEncoder 10-bit h264 -> hevc', pickEncoder({ vcodec: 'h264', bitDepth: 10 }, ENCODER_CANDIDATES).family === 'hevc');
check('pickEncoder prefers nvenc', pickEncoder({ vcodec: 'h264', bitDepth: 8 }, ['libx264', 'h264_nvenc', 'h264_qsv']).name === 'h264_nvenc');
check('pickEncoder cpu pref', pickEncoder({ vcodec: 'h264', bitDepth: 8 }, ['libx264', 'h264_nvenc'], 'cpu').name === 'libx264');
check('pickEncoder av1 w/o av1 enc -> hevc', pickEncoder({ vcodec: 'av1', bitDepth: 8 }, ['libx265', 'hevc_amf']).name === 'hevc_amf');
check('parseTime', parseTime('1:02.5') === 62.5 && parseTime('1:00:00') === 3600 && parseTime(' 7 ') === 7);
check('parseTime: an empty field is not 0:00', ['', '  ', '1:', ':30', 'abc'].every((s) => Number.isNaN(parseTime(s))));
check('formatTime', formatTime(62.5) === '1:02.500' && formatTime(3725.25) === '1:02:05.250');

console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
process.exit(failures ? 1 : 0);
