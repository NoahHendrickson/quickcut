#!/usr/bin/env node
// How long does saving a trim take? Times Clipster's quick trim end to end, with the
// app's own ffmpeg command lines (src/ffargs.js), and the same trim saved by a full
// re-encode for comparison (what editors that re-encode, such as Windows Photos, do).
//
//   node scripts/bench-trim.mjs [options]
//
//   --dir DIR           work folder for the test clips and outputs (default: OS temp/clipster-bench)
//   --ffmpeg PATH       ffmpeg to use (default: ffmpeg on PATH); ffprobe is looked up next to it
//   --profiles LIST     comma-separated profile ids (default: all, see PROFILES)
//   --reps N            Clipster saves per case; the median is reported (default 3)
//   --reencode LIST     re-encoders to time (default: whichever of h264_mf, h264_videotoolbox,
//                       h264_nvenc, h264_qsv, h264_amf work here, plus libx264). "none" skips them.
//   --full-reencode     really re-encode the long trims instead of extrapolating from 30 s
//   --json FILE         also write the raw results as JSON
//
// The test clips are synthetic (a moving test pattern with film grain, so encoders have to
// work), encoded once at realistic bitrates and looped to length by stream copy.

import { spawnSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, cpus, totalmem, platform, arch } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { parseProbe, planExport, buildExportArgs, snapToKeyframe } from '../src/ffargs.js';

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? def : argv[i + 1];
};
const flag = (name) => argv.includes(`--${name}`);

const FFMPEG = opt('ffmpeg', 'ffmpeg');
const FFPROBE = FFMPEG === 'ffmpeg' ? 'ffprobe' : join(dirname(FFMPEG), basename(FFMPEG).replace(/ffmpeg/i, 'ffprobe'));
const DIR = opt('dir', join(tmpdir(), 'clipster-bench'));
const REPS = Math.max(1, Number(opt('reps', 3)));
const FULL = flag('full-reencode');
mkdirSync(DIR, { recursive: true });

// Typical sources: a 1080p60 game capture, 4K30 phone/camera footage, 4K60 HEVC (phone or GPU capture).
const PROFILES = [
  { id: '1080p60-h264', label: '1080p60 H.264, 20 Mbps', w: 1920, h: 1080, fps: 60, codec: 'h264', mbps: 20 },
  { id: '2160p30-h264', label: '4K30 H.264, 50 Mbps', w: 3840, h: 2160, fps: 30, codec: 'h264', mbps: 50 },
  { id: '2160p60-hevc', label: '4K60 HEVC, 50 Mbps', w: 3840, h: 2160, fps: 60, codec: 'hevc', mbps: 50 },
];
// What is kept. Starts are mid-GOP on purpose, like a real cut.
const CASES = [
  { id: '30s-of-1min', src: 60, inT: 15.5, outT: 45.5 },
  { id: '30s-of-10min', src: 600, inT: 240.5, outT: 270.5 },
  { id: '9min-of-10min', src: 600, inT: 30.5, outT: 570.5 },
];

const profiles = opt('profiles') ? PROFILES.filter((p) => opt('profiles').split(',').includes(p.id)) : PROFILES;

function run(bin, args, { capture = false } = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: capture ? 'pipe' : ['ignore', 'ignore', 'pipe'] });
  if (r.status !== 0) throw new Error(`${bin} ${args.join(' ')}\n${(r.stderr || '').slice(-2000)}`);
  return r.stdout;
}
/** Run and time it (wall clock, seconds), like the app does: the process is spawned and awaited. */
function timed(bin, args) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const p = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', reject);
    p.on('close', (code) => {
      const s = Number(process.hrtime.bigint() - t0) / 1e9;
      code === 0 ? resolve(s) : reject(new Error(`${bin} exited ${code}: ${err}`));
    });
  });
}
const size = (f) => statSync(f).size;
const mb = (b) => `${(b / 1e6).toFixed(0)} MB`;
const secs = (s) => (s < 10 ? s.toFixed(2) : s < 100 ? s.toFixed(1) : s.toFixed(0)) + ' s';
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const probe = (f) => parseProbe(run(FFPROBE, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', f], { capture: true }));

// ---------------------------------------------------------------------------
// Test clips
// ---------------------------------------------------------------------------
function makeSource(p, length) {
  const file = join(DIR, `${p.id}-${length}s.mp4`);
  if (existsSync(file)) return file;
  const base = join(DIR, `${p.id}-base.mp4`);
  if (!existsSync(base)) {
    console.error(`making ${basename(base)} …`);
    const g = p.fps; // a keyframe every second, like most phones and capture tools
    const rate = [`-b:v`, `${p.mbps}M`, '-maxrate', `${p.mbps * 1.2}M`, '-bufsize', `${p.mbps * 2}M`];
    const enc = p.codec === 'hevc'
      ? ['-c:v', 'libx265', '-preset', 'ultrafast', ...rate, '-x265-params', `keyint=${g}:min-keyint=${g}:scenecut=0:log-level=error`, '-tag:v', 'hvc1']
      : ['-c:v', 'libx264', '-preset', 'veryfast', ...rate, '-g', g, '-keyint_min', g, '-sc_threshold', 0];
    run(FFMPEG, [
      '-v', 'error', '-y',
      // Grain is drawn at half size and scaled up: cheaper, and it still keeps the encoder busy.
      '-f', 'lavfi', '-i', `testsrc2=s=${p.w / 2}x${p.h / 2}:r=${p.fps},noise=alls=14:allf=t,scale=${p.w}:${p.h}:flags=bicubic`,
      '-f', 'lavfi', '-i', 'sine=f=440:r=48000,aformat=channel_layouts=stereo',
      '-t', '10', ...enc.map(String), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', base,
    ]);
  }
  console.error(`making ${basename(file)} …`);
  run(FFMPEG, ['-v', 'error', '-y', '-stream_loop', '-1', '-i', base, '-t', String(length), '-c', 'copy', '-movflags', '+faststart', file]);
  return file;
}

// ---------------------------------------------------------------------------
// Clipster: the quick trim's save, as src/app.js quickSave() does it
// ---------------------------------------------------------------------------
/** src-tauri/src/main.rs keyframes_near: keyframes in a widening window before t. */
function keyframesNear(path, t, start) {
  for (const window of [8, 30, 120, Infinity]) {
    const from = Math.max(0, t - window);
    const interval = window === Infinity ? `%${(start + t + 0.5).toFixed(3)}` : `${(start + from).toFixed(3)}%${(start + t + 0.5).toFixed(3)}`;
    const out = run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', interval,
      '-show_entries', 'packet=pts_time,dts_time,flags', '-of', 'csv=p=0', path], { capture: true });
    const kfs = out.split('\n').map((l) => l.split(',')).filter((f) => f.length >= 3 && f[2].includes('K'))
      .map(([pts, dts]) => [Number(pts) - start, Number.isFinite(Number(dts)) ? Number(dts) - start : Number(pts) - start]);
    if (kfs.some((k) => k[0] <= t + 0.0005)) return kfs;
  }
  return [[0, 0]];
}

async function clipsterSave(path, info, c, out) {
  const t0 = process.hrtime.bigint();
  // In the app the keyframe is looked up as soon as a knob stops moving, so it is usually
  // ready before Save is pressed. It is counted here anyway.
  const keyframeIn = snapToKeyframe(keyframesNear(path, c.inT, info.start), c.inT);
  const lookup = Number(process.hrtime.bigint() - t0) / 1e9;
  const plan = planExport(info, {
    inT: c.inT, outT: c.outT, exact: false, keyframeIn,
    slow: { enabled: false, start: 0, end: 0, speed: 1 }, sfx: [], zooms: [], origVolume: 1,
  });
  const args = buildExportArgs(info, plan, { inputPath: path, outputPath: out, encoder: null });
  const save = await timed(FFMPEG, args);
  return { lookup, save, total: lookup + save, plan, args };
}

// ---------------------------------------------------------------------------
// A re-encoding editor: decode the kept part and encode it again as H.264 MP4
// ---------------------------------------------------------------------------
const REENCODERS = {
  h264_mf: { label: 'Media Foundation H.264 (Windows)', args: (b) => ['-c:v', 'h264_mf', '-hw_encoding', '1', '-rate_control', 'cbr', '-b:v', b] },
  h264_mf_sw: { label: 'Media Foundation H.264, software', args: (b) => ['-c:v', 'h264_mf', '-rate_control', 'cbr', '-b:v', b] },
  h264_videotoolbox: { label: 'VideoToolbox H.264 (Apple hardware)', args: (b) => ['-c:v', 'h264_videotoolbox', '-b:v', b] },
  h264_nvenc: { label: 'NVENC H.264 (NVIDIA)', args: (b) => ['-c:v', 'h264_nvenc', '-preset', 'p4', '-b:v', b] },
  h264_qsv: { label: 'Quick Sync H.264 (Intel)', args: (b) => ['-c:v', 'h264_qsv', '-b:v', b] },
  h264_amf: { label: 'AMF H.264 (AMD)', args: (b) => ['-c:v', 'h264_amf', '-b:v', b] },
  libx264: { label: 'x264 medium (CPU)', args: (b) => ['-c:v', 'libx264', '-preset', 'medium', '-b:v', b] },
};
function reencodeArgs(name, path, c, bitrate, out) {
  return ['-hide_banner', '-y', '-nostdin', '-loglevel', 'error', '-hwaccel', 'auto',
    '-ss', String(c.inT), '-t', String(c.outT - c.inT), '-i', path,
    '-map', '0:v:0', '-map', '0:a:0?', ...REENCODERS[name].args(bitrate), '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out];
}
/** Hardware encoders are listed even without the hardware: keep the ones that encode a frame. */
function workingReencoders() {
  const want = opt('reencode');
  if (want === 'none') return [];
  const names = want ? want.split(',') : ['h264_mf', 'h264_mf_sw', 'h264_videotoolbox', 'h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'];
  return names.filter((n) => {
    if (!REENCODERS[n]) throw new Error(`unknown re-encoder ${n}`);
    const r = spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30', '-frames:v', '5',
      ...REENCODERS[n].args('8M'), '-pix_fmt', 'yuv420p', '-f', 'null', '-'], { encoding: 'utf8' });
    return r.status === 0;
  });
}

// ---------------------------------------------------------------------------
const reencoders = workingReencoders();
const ffver = run(FFMPEG, ['-version'], { capture: true }).split('\n')[0];
const machine = `${platform()} ${arch()}, ${cpus()[0]?.model.trim()} (${cpus().length} threads), ${(totalmem() / 2 ** 30).toFixed(0)} GB RAM`;
console.error(`${machine}\n${ffver}\nre-encoders: ${reencoders.join(', ') || 'none'}\n`);

const results = [];
for (const p of profiles) {
  for (const c of CASES) {
    const path = makeSource(p, c.src);
    const info = { ...probe(path), ext: 'mp4' };
    const out = join(DIR, `out-clipster.mp4`);
    const runs = [];
    for (let i = 0; i < REPS; i++) { rmSync(out, { force: true }); runs.push(await clipsterSave(path, info, c, out)); }
    const got = probe(out);
    const r = {
      profile: p.id, label: p.label, case: c.id, kept: c.outT - c.inT, sourceBytes: size(path),
      clipster: {
        mode: runs[0].plan.mode, editList: runs[0].plan.editList, args: runs[0].args,
        lookup: median(runs.map((x) => x.lookup)), save: median(runs.map((x) => x.save)), total: median(runs.map((x) => x.total)),
        runs: runs.map((x) => x.total), bytes: size(out), duration: got.duration,
      },
      reencode: {},
    };
    for (const name of reencoders) {
      const reout = join(DIR, `out-${name}.mp4`);
      const bitrate = `${p.mbps}M`; // same bitrate as the source
      const long = c.outT - c.inT > 60 && !FULL;
      if (long) {
        // Re-encoding time grows with the length kept: scale up the 30 s trim of the same file.
        const short = results.find((x) => x.profile === p.id && x.case === '30s-of-10min')?.reencode[name];
        if (short) r.reencode[name] = { seconds: (short.seconds * (c.outT - c.inT)) / short.kept, extrapolated: true };
        continue;
      }
      rmSync(reout, { force: true });
      try {
        const seconds = await timed(FFMPEG, reencodeArgs(name, path, c, bitrate, reout));
        r.reencode[name] = { seconds, kept: c.outT - c.inT, bytes: size(reout), extrapolated: false };
      } catch (e) {
        r.reencode[name] = { error: String(e.message).slice(0, 300) };
      }
      rmSync(reout, { force: true });
    }
    rmSync(out, { force: true });
    results.push(r);
    const re = Object.entries(r.reencode).map(([n, v]) => `${n} ${v.seconds ? secs(v.seconds) + (v.extrapolated ? '*' : '') : 'failed'}`).join(', ');
    console.error(`${p.id} ${c.id}: Clipster ${secs(r.clipster.total)} (${r.clipster.mode}${r.clipster.editList ? ', edit list' : ''}, ${got.duration.toFixed(2)} s out)${re ? ` | ${re}` : ''}`);
  }
}

// Markdown table
const lines = [`Machine: ${machine}  `, `ffmpeg: ${ffver}  `, `Clipster: median of ${REPS} saves; keyframe lookup included. * = extrapolated from the 30 s re-encode of the same file.`, ''];
lines.push(`| Source | Kept | Source size | Clipster save | Clipster output | ${reencoders.map((n) => `Re-encode: ${REENCODERS[n].label}`).join(' | ')} |`);
lines.push(`|---|---|---|---|---|${reencoders.map(() => '---|').join('')}`);
for (const r of results) {
  const cell = (v) => (!v ? '' : v.error ? 'failed' : `${secs(v.seconds)}${v.extrapolated ? '*' : ''}`);
  lines.push(`| ${r.label} | ${r.case.replace(/-/g, ' ')} | ${mb(r.sourceBytes)} | ${secs(r.clipster.total)} | ${mb(r.clipster.bytes)}, ${r.clipster.duration.toFixed(2)} s | ${reencoders.map((n) => cell(r.reencode[n])).join(' | ')} |`);
}
console.log(lines.join('\n'));
if (opt('json')) writeFileSync(opt('json'), JSON.stringify({ machine, ffmpeg: ffver, reps: REPS, results }, null, 2));
