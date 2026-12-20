// Pure ffmpeg command building. No DOM or Tauri APIs, so it is unit-testable in Node.
//
// Quality strategy:
//   * Trim only            -> stream copy: the video AND audio bits are untouched.
//                             The start snaps to the keyframe at/before the in-point.
//   * Trim + sound effects -> video stream copied untouched, only audio re-encoded.
//   * Slow motion / exact  -> video re-encoded at near-lossless quality, on the GPU if possible.
//   * Several audio tracks -> mixed into one (most players and Discord only play the first),
//                             video still copied; or kept as they are (edit.keepTracks).
//   * For Discord          -> an H.264 MP4 with one AAC track, which plays in the chat; stream copy
//                             when the clip is H.264 already, else re-encoded (edit.discord).

export const ENCODERS = {
  h264: { nvenc: 'h264_nvenc', amf: 'h264_amf', qsv: 'h264_qsv', cpu: 'libx264' },
  hevc: { nvenc: 'hevc_nvenc', amf: 'hevc_amf', qsv: 'hevc_qsv', cpu: 'libx265' },
  av1: { nvenc: 'av1_nvenc', amf: 'av1_amf', qsv: 'av1_qsv', cpu: null },
};

export const ENCODER_CANDIDATES = [
  ...new Set(Object.values(ENCODERS).flatMap((f) => Object.values(f)).filter(Boolean)),
];

export const VENDOR_LABEL = { nvenc: 'NVIDIA GPU', amf: 'AMD GPU', qsv: 'Intel GPU', cpu: 'CPU' };

// Constant-quality levels. Lower = better. "high" is visually lossless for
// gameplay/camera footage; "max" is for when file size doesn't matter at all.
export const QUALITY = {
  high: { cpu264: 16, cpu265: 18, hw: 18 },
  max: { cpu264: 12, cpu265: 14, hw: 14 },
};

// A video for Discord: H.264, 8-bit, in an MP4. AV1 and HEVC uploads often show up as a plain
// file instead of playing in the chat. `edit.discord` is the sender's plan, which sets the largest file.
export const DISCORD_PLANS = {
  free: { label: 'Free', size: '20 MB', bytes: 20e6 },
  basic: { label: 'Nitro Basic', size: '50 MB', bytes: 50e6 },
  nitro: { label: 'Nitro', size: '1 GB', bytes: 1e9 },
};
// Measured with VMAF on a busy 1440p 120 fps game clip: 40 Mbps at 60 fps looks like the original
// (97; 120 fps needs far more for less: 94 at 50 Mbps), and more only makes uploads slower.
const DISCORD_RATE = 40e6;
const DISCORD_COPY_RATE = 60e6; // H.264 above this is re-encoded: too much to stream smoothly
const DISCORD_QUALITY = { cpu264: 20, hw: 23 };
const DISCORD_MAX_SIDE = 4096; // the largest picture GPU H.264 encoders take
// Picture sizes (the short side) and frame rates, best first, with the bits per pixel below which
// the next one looks better: a smaller clean picture beats a larger blocky one (same measurements).
const DISCORD_SHAPES = [
  { side: 1440, fps: 60, bpp: 0.09 },
  { side: 1080, fps: 60, bpp: 0.065 },
  { side: 720, fps: 60, bpp: 0.06 },
  { side: 720, fps: 30, bpp: 0.05 },
  { side: 540, fps: 30, bpp: 0 },
];

/**
 * How to fit `dur` seconds of a video in a Discord plan's limit at the best quality: the picture size,
 * frame rate and bitrates. `fit` (below 1) aims lower, for when a file came out too big.
 */
export function discordTarget(src, dur, tier, fit = 1) {
  const { bytes } = DISCORD_PLANS[tier] || DISCORD_PLANS.free;
  const total = Math.min(DISCORD_RATE, (bytes * 0.97 * 8 * fit) / (dur + 0.5));
  const tight = total < 8e6; // then the sound counts too
  const audioRate = total < 3e6 ? 96e3 : tight ? 128e3 : 192e3;
  const maxRate = Math.max(1e5, total - (tight ? audioRate : 320e3));
  const srcFps = src.fps || 30;
  for (const { side, fps: top, bpp } of DISCORD_SHAPES) {
    const k = Math.min(1, side / Math.min(src.width, src.height), DISCORD_MAX_SIDE / Math.max(src.width, src.height));
    const even = (n) => Math.max(2, 2 * Math.round((n * k) / 2));
    const [width, height] = [even(src.width), even(src.height)];
    // An even fraction of the source's frame rate if there is one (119.88 -> 59.94), so motion stays smooth.
    const part = srcFps / Math.max(1, Math.round(srcFps / top));
    const fps = srcFps <= top * 1.01 ? srcFps : Math.abs(part - top) < top * 0.01 ? part : top;
    const got = maxRate / (width * height * fps);
    if (got < bpp) continue;
    // Below about 0.09 bits per pixel fast games get visibly blocky, whatever the size.
    return { tier, bytes, width, height, fps: Math.abs(fps - Math.round(fps)) < 0.01 ? Math.round(fps) : fps, maxRate, audioRate, tight, soft: got < 0.09 && side < 1080 };
  }
}

const COPY_EXTS = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'ts', 'm2ts', 'mts'];
const EPS = 0.001;

const fmt = (n) => (Math.round(n * 1e6) / 1e6).toString();

/**
 * A track's name, as ffprobe reports it: a title (MKV, or set by other tools), `name` (an MP4
 * track title) or the MP4 handler name, which is where rewind writes "Mix", "Game", "Mic"...
 */
function trackName(stream) {
  const tags = Object.fromEntries(Object.entries(stream.tags || {}).map(([k, v]) => [k.toLowerCase(), v]));
  return String(tags.title ?? tags.name ?? tags.handler_name ?? '').trim();
}

/**
 * Which audio tracks make up a video's sound (indexes among its audio tracks): what the preview
 * plays, the default export mixes and the waveform shows. Normally all of them: recorders like
 * rewind put each sound on exactly one track ("Game", "PC sound", "Mic"). But a track named
 * "Mix" next to others already contains them (older rewind clips: Mix + Game + Mic), so then
 * it's that track alone; mixing them all would play the game and the mic twice.
 */
export function soundTracks(src) {
  const mix = mixTrack(src);
  return mix >= 0 ? [mix] : allTracks(src);
}

const allTracks = (src) => Array.from({ length: src.audioCount || 0 }, (_, i) => i);

/** The index of a "Mix" track next to other tracks (so it already has them in it), or -1. */
export function mixTrack(src) {
  const n = src.audioCount || 0;
  const mix = (src.audioNames || []).findIndex((name) => /^mix$/i.test(String(name || '').trim()));
  return n > 1 && mix >= 0 && mix < n ? mix : -1;
}

/** The separate tracks: every track but a Mix track (with no Mix track, all of them). */
export function separateTracks(src) {
  const mix = mixTrack(src);
  return allTracks(src).filter((i) => i !== mix);
}

/**
 * What the edited sound is made of, as [{ track, volume }]. `choice` is the editor's
 * { separate, volumes }: for a video with a Mix track, `separate` uses its separate tracks
 * instead of it; `volumes` (by track index, 1 when missing; 0 mutes) set each separate
 * track's level. No choice: the same tracks as soundTracks, at their own level.
 */
export function heardTracks(src, choice) {
  const useMix = mixTrack(src) >= 0 && !(choice && choice.separate);
  if (useMix) return soundTracks(src).map((track) => ({ track, volume: 1 }));
  return separateTracks(src).map((track) => ({ track, volume: choice?.volumes?.[track] ?? 1 }));
}

/** Summarise ffprobe JSON into what the editor needs. */
export function parseProbe(json) {
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  const streams = data.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const rate = (r) => {
    if (!r || r === '0/0') return 0;
    const [a, b] = r.split('/').map(Number);
    return b ? a / b : a;
  };
  const fps = v ? rate(v.avg_frame_rate) || rate(v.r_frame_rate) || 30 : 30;
  // Phone videos store rotation as metadata; ffmpeg auto-rotates, so swap W/H for 90°.
  const rotation = v ? Math.abs(Number((v.side_data_list || []).find((d) => d.rotation != null)?.rotation ?? v.tags?.rotate ?? 0)) % 180 : 0;
  const pixfmt = (v && v.pix_fmt) || '';
  const bitDepth = /p1[02]|10le|12le|p010/.test(pixfmt) ? 10 : 8;
  const fmtInfo = data.format || {};
  const formatName = fmtInfo.format_name || '';
  const duration = Number(fmtInfo.duration) || Number(v && v.duration) || 0;
  return {
    duration,
    start: Number(fmtInfo.start_time) || 0,
    size: Number(fmtInfo.size) || 0,
    bitrate: Number(fmtInfo.bit_rate) || 0,
    hasVideo: !!v,
    vcodec: v ? v.codec_name : null,
    width: v ? (rotation === 90 ? v.height : v.width) : 0,
    height: v ? (rotation === 90 ? v.width : v.height) : 0,
    fps,
    pixfmt,
    bitDepth,
    hdr: !!v && ['smpte2084', 'arib-std-b67'].includes(v.color_transfer),
    audioCount: audio.length,
    audioCodec: audio[0] ? audio[0].codec_name : null,
    audioCodecs: audio.map((a) => a.codec_name),
    audioNames: audio.map(trackName),
    sampleRate: audio[0] ? Number(audio[0].sample_rate) || 48000 : 48000,
    // MP4/MOV seek by PTS. For other containers ffmpeg pulls the seek point back
    // ~0.13s when the video has B-frames, so lossless cuts must aim a bit later.
    seekToPts: /(^|,)(mov|mp4)(,|$)/.test(formatName),
  };
}

/** Pick the encoder family to match the source (always H.264 for Discord), then the best available vendor. */
export function pickEncoder(src, available, pref = 'auto', discord = false) {
  let family = src.vcodec === 'hevc' ? 'hevc' : src.vcodec === 'av1' ? 'av1' : 'h264';
  if (family === 'h264' && src.bitDepth > 8) family = 'hevc'; // keep 10-bit / HDR
  if (discord) family = 'h264';
  const vendors = pref === 'cpu' ? ['cpu'] : ['nvenc', 'amf', 'qsv', 'cpu'];
  const families = family === 'av1' ? ['av1', 'hevc'] : [family];
  for (const fam of families) {
    for (const vendor of vendors) {
      const name = ENCODERS[fam][vendor];
      if (name && available.includes(name)) return { name, vendor, family: fam };
    }
  }
  return { name: 'libx264', vendor: 'cpu', family: 'h264' };
}

export function encoderArgs(enc, quality, ext) {
  const q = QUALITY[quality] || QUALITY.high;
  let a;
  switch (enc.vendor) {
    case 'nvenc':
      a = ['-c:v', enc.name, '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', q.hw, '-b:v', '0'];
      break;
    case 'amf':
      a = ['-c:v', enc.name, '-quality', 'quality', '-rc', 'cqp', '-qp_i', q.hw, '-qp_p', q.hw + 2];
      if (enc.family === 'h264') a.push('-qp_b', q.hw + 2);
      break;
    case 'qsv':
      a = ['-c:v', enc.name, '-preset', 'slow', '-global_quality', q.hw];
      break;
    default:
      a =
        enc.name === 'libx265'
          ? ['-c:v', 'libx265', '-preset', 'medium', '-crf', q.cpu265, '-x265-params', 'log-level=error']
          : ['-c:v', 'libx264', '-preset', 'medium', '-crf', q.cpu264];
  }
  if (enc.family === 'hevc' && ['mp4', 'mov', 'm4v'].includes(ext)) a.push('-tag:v', 'hvc1');
  return a.map(String);
}

/** H.264 for Discord: constant quality, with a cap that keeps the file under its limit (see discordTarget). */
function discordEncoderArgs(enc, target) {
  const cap = Math.round(target.maxRate);
  // AMD and Intel can't combine constant quality with a cap: they aim for a bitrate that suits the picture.
  const aim = Math.round(Math.min(cap * 0.95, 0.17 * target.width * target.height * target.fps));
  const limit = ['-maxrate', cap, '-bufsize', cap * 2];
  const q = DISCORD_QUALITY;
  const a = {
    nvenc: ['-c:v', enc.name, '-preset', 'p5', '-tune', 'hq', '-multipass', 'fullres', '-rc', 'vbr', '-cq', q.hw, '-b:v', 0, ...limit],
    amf: ['-c:v', enc.name, '-quality', 'quality', '-rc', 'vbr_peak', '-b:v', aim, ...limit],
    qsv: ['-c:v', enc.name, '-preset', 'slow', '-b:v', aim, ...limit],
  }[enc.vendor] || ['-c:v', 'libx264', '-preset', 'medium', '-crf', q.cpu264, ...limit];
  return a.map(String);
}

/** The picture for Discord: its size and frame rate, 8-bit 4:2:0, and HDR turned into normal colours. */
function discordFilter(src, target) {
  const scale = [];
  if (target.width !== src.width || target.height !== src.height) scale.push(`w=${target.width}`, `h=${target.height}`, 'flags=lanczos');
  if (src.hdr) scale.push('out_color_matrix=bt709', 'out_primaries=bt709', 'out_transfer=bt709', 'out_range=tv');
  return [
    target.fps < (src.fps || 30) - 0.01 ? `fps=${fmt(target.fps)}:round=up:start_time=0` : '', // (the defaults can drop the first frame)
    scale.length ? `scale=${scale.join(':')}` : '',
    'format=yuv420p',
  ].filter(Boolean).join(',');
}

/** atempo only accepts 0.5..2 per instance, so chain it for bigger changes. */
export function atempoChain(speed) {
  const parts = [];
  let s = speed;
  while (s < 0.5 - 1e-9) {
    parts.push(0.5);
    s /= 0.5;
  }
  while (s > 2 + 1e-9) {
    parts.push(2);
    s /= 2;
  }
  if (Math.abs(s - 1) > 1e-9 || parts.length === 0) parts.push(Math.round(s * 1e6) / 1e6);
  return parts.map((p) => `atempo=${p}`).join(',');
}

// Keyframe lists are [[pts, dts], ...] (seconds from file start) as returned by
// the backend; plain numbers (pts only) are accepted too.
const kPts = (k) => (Array.isArray(k) ? k[0] : k);

// ---------------------------------------------------------------------------
// Zoom effect (After Effects-style punch-in: ease in, hold, ease out)
// ---------------------------------------------------------------------------
// A zoom: { start, end, amount, fx, fy, ease } in source seconds. (fx, fy) is the
// anchor in 0..1 frame coordinates: that point stays put while everything
// scales around it, exactly like scaling a layer around its anchor point in AE.

export const ZOOM_EASES = { smooth: 0.6, quick: 0.3, snap: 0.12 }; // ramp seconds

/** Ramp length for a zoom, never more than half its length. */
export const zoomRamp = (z) => Math.min(ZOOM_EASES[z.ease] ?? ZOOM_EASES.smooth, (z.end - z.start) / 2);

/** Smootherstep: zero velocity and acceleration at both ends, like AE "Easy Ease". */
const ease = (p) => p * p * p * (p * (p * 6 - 15) + 10);

/** Zoom state at source time t: { scale, fx, fy }. */
export function zoomAt(zooms, t) {
  for (const z of zooms || []) {
    if (t <= z.start || t >= z.end) continue;
    const r = zoomRamp(z);
    const p = Math.min(1, (t - z.start) / r, (z.end - t) / r);
    return { scale: 1 + (z.amount - 1) * ease(Math.max(0, p)), fx: z.fx, fy: z.fy };
  }
  return { scale: 1, fx: 0.5, fy: 0.5 };
}

/**
 * Filter graph that applies the zooms (times relative to the output's t=0),
 * from label `inp` to label `out`. Each frame is scaled up and laid onto a
 * fixed W×H canvas at an offset that keeps the anchor point still. Positions
 * round at output resolution (<= 1px) and 10-bit / HDR stays 10-bit.
 * (crop can't be used: it clamps to the first frame's size.)
 */
export function zoomGraph(zooms, w, h, inp, out, pixfmt = '') {
  const parts = zooms.map((z) => {
    const r = fmt(zoomRamp(z));
    return `st(0,clip((t-${fmt(z.start)})/${r},0,1));st(1,clip((${fmt(z.end)}-t)/${r},0,1));` +
      `st(2,max(min(ld(0),ld(1)),0)*between(t,${fmt(z.start)},${fmt(z.end)}));` +
      `st(3,ld(3)+${fmt(z.amount - 1)}*ld(2)*ld(2)*ld(2)*(ld(2)*(ld(2)*6-15)+10))`;
  });
  const Z = `(st(3,1);${parts.join(';')};ld(3))`;
  const anchor = (k) => zooms.map((z) => `between(t,${fmt(z.start)},${fmt(z.end)})*${fmt(z[k])}`).join('+');
  const sw = `2*trunc(${w}*${Z}/2)`;
  const sh = `2*trunc(${h}*${Z}/2)`;
  return `${inp}split[zbase][zsrc];` +
    `[zsrc]scale=w='${sw}':h='${sh}':eval=frame:flags=bicubic[zbig];` +
    `[zbase][zbig]overlay=x='-(${sw}-${w})*(${anchor('fx')})':y='-(${sh}-${h})*(${anchor('fy')})':eval=frame:format=auto` +
    // overlay may pick a format with alpha; go back to the source's own format.
    `${/^[a-z0-9]+$/.test(pixfmt) ? `,format=${pixfmt}` : ''}${out}`;
}

// Codecs an MP4 can hold as-is (stream copy, no re-encoding).
const MP4_VIDEO = ['h264', 'hevc', 'av1', 'vp9', 'mpeg4'];
const MP4_AUDIO = ['aac', 'mp3', 'opus', 'ac3', 'eac3', 'alac'];
/**
 * Can a lossless copy start on any frame? MP4/MOV "edit lists" can: the copy begins at the
 * keyframe before (frames only decode from a keyframe) and the file tells players to start
 * at the chosen frame, hiding the lead-in. True for MP4/MOV, and for other containers whose
 * codecs fit in an MP4 (those are saved as .mp4).
 */
export function canExactCopy(src) {
  if (['mp4', 'm4v', 'mov'].includes((src.ext || '').toLowerCase())) return true;
  return MP4_VIDEO.includes(src.vcodec) && (src.audioCodecs || []).every((c) => MP4_AUDIO.includes(c));
}

/** Choose the keyframe the lossless cut will actually start on. */
export function snapToKeyframe(keyframes, t) {
  if (!keyframes || !keyframes.length) return 0;
  let best = null;
  for (const k of keyframes.map(kPts)) if (k <= t + 0.0005 && (best === null || k > best)) best = k;
  return best === null ? Math.min(...keyframes.map(kPts)) : best;
}

/**
 * Work out how an export will be done.
 * edit = { inT, outT, exact, keyframeIn, slow:{enabled,start,end,speed,muteAudio},
 *          sfx:[{path,at,volume}], origVolume, zooms, freezes:[{at, hold}], keepTracks,
 *          tracks:[{track, volume}], discord, discordFit }
 * A freeze holds the frame at source time `at` for `hold` seconds (with silence),
 * then carries on: it adds time to the video.
 * A source with several audio tracks gets one track with all of its sound (see soundTracks),
 * unless keepTracks: then they stay as they are when the sound is copied (sound effects,
 * volume, speed and freezes still need them mixed into one). `tracks` (see heardTracks) picks
 * which tracks make up the sound and sets each one's level; by default, soundTracks at full.
 * `discord` (a key of DISCORD_PLANS) makes a video that plays in a Discord chat and fits that plan's
 * limit: always an MP4 with one sound track, starting on the exact frame. It's copied when it's H.264
 * already and small enough, else re-encoded as discordTarget says (`discordFit` below 1: re-encoded, smaller).
 */
export function planExport(src, edit) {
  const slowOn =
    !!edit.slow &&
    edit.slow.enabled &&
    Math.abs(edit.slow.speed - 1) > 1e-6 &&
    Math.min(edit.slow.end, edit.outT) - Math.max(edit.slow.start, edit.inT) > 0.01;
  const zoomsIn = (edit.zooms || []).filter((z) => z.amount > 1.001 && z.end > edit.inT && z.start < edit.outT);
  const freezes = (edit.freezes || [])
    .filter((f) => f.hold > 0.01 && f.at >= edit.inT - 1e-6 && f.at <= edit.outT + 1e-6)
    .sort((a, b) => a.at - b.at);
  // A start between keyframes: an edit list keeps it lossless; otherwise "exact" re-encodes.
  // (Keyframe not looked up yet? Assume there may be one: the edit-list path is right either way.)
  const leadIn = edit.keyframeIn == null ? edit.inT > 0.0005 : edit.keyframeIn < edit.inT - 0.0005;
  const discord = !!edit.discord;
  const discordFit = edit.discordFit ?? 1;
  const exactCopy = discord || canExactCopy(src); // an H.264 picture always fits in an MP4
  const exactNeedsEncode = !!edit.exact && leadIn && !exactCopy;
  const discordNeedsEncode = discord && !(src.vcodec === 'h264' && /^yuvj?420p$/.test(src.pixfmt || '') && !src.hdr && discordFit >= 1
    && src.bitrate <= DISCORD_COPY_RATE
    && (src.bitrate / 8) * (edit.outT - (edit.keyframeIn ?? edit.inT)) <= (DISCORD_PLANS[edit.discord] || DISCORD_PLANS.free).bytes);
  const copyVideo = !slowOn && !exactNeedsEncode && !discordNeedsEncode && zoomsIn.length === 0 && freezes.length === 0 && src.hasVideo;
  const editList = copyVideo && leadIn && exactCopy;
  const reasons = [];
  if (slowOn) reasons.push(edit.slow.speed < 1 ? 'slow motion' : 'speed-up');
  if (zoomsIn.length) reasons.push('zoom');
  if (freezes.length) reasons.push('freeze frame');
  if (exactNeedsEncode) reasons.push('frame-exact start');
  if (discordNeedsEncode) reasons.push('Discord');

  const start = copyVideo && !editList ? Math.min(edit.keyframeIn ?? edit.inT, edit.inT) : edit.inT;
  const dur = Math.max(0, edit.outT - start);

  // Speed segments in output-relative time (0 = start).
  const segments = [];
  if (slowOn) {
    const a = Math.max(0, Math.min(dur, edit.slow.start - start));
    const b = Math.max(0, Math.min(dur, edit.slow.end - start));
    if (a > EPS) segments.push({ from: 0, to: a, speed: 1 });
    segments.push({ from: a, to: b, speed: edit.slow.speed, slow: true });
    if (dur - b > EPS) segments.push({ from: b, to: dur, speed: 1 });
  } else {
    segments.push({ from: 0, to: dur, speed: 1 });
  }
  // Freezes: a "hold" segment between the two halves of whatever segment they land in.
  for (const f of freezes) {
    const p = Math.max(0, Math.min(dur, f.at - start));
    const i = segments.findIndex((s) => !s.hold && p >= s.from - 1e-9 && p <= s.to + 1e-9);
    const hold = { from: p, to: p, speed: 1, hold: f.hold };
    if (i < 0) { segments.push(hold); continue; }
    const s = segments[i];
    if (p - s.from <= EPS) segments.splice(i, 0, hold);
    else if (s.to - p <= EPS) segments.splice(i + 1, 0, hold);
    else segments.splice(i, 1, { ...s, to: p }, hold, { ...s, from: p });
  }
  const segLen = (s) => (s.hold ? s.hold : (s.to - s.from) / s.speed);
  const outDuration = segments.reduce((acc, s) => acc + segLen(s), 0);

  const target = discord && !copyVideo ? discordTarget(src, outDuration, edit.discord, discordFit) : null;

  // Map a source timestamp to output time (a freeze at t pushes everything after t later).
  const mapTime = (t) => {
    const rel = t - start;
    let acc = 0;
    for (const s of segments) {
      if (s.hold) { if (rel > s.from + 1e-9) acc += s.hold; continue; }
      if (rel <= s.to + 1e-9) return acc + Math.max(0, rel - s.from) / s.speed;
      acc += segLen(s);
    }
    return acc;
  };

  const sfx = (edit.sfx || [])
    .map((s) => ({ ...s, outAt: mapTime(s.at) }))
    .filter((s) => s.at >= start - 1e-6 && s.outAt < outDuration - 0.01 && s.volume > 0);

  const origVolume = edit.origVolume ?? 1;
  // Several tracks into one, as players and Discord only play the first: a mix of the
  // tracks that make up the sound, or the one "Mix" track that already has them all.
  const heard = src.audioCount > 0 ? edit.tracks || soundTracks(src).map((track) => ({ track, volume: 1 })) : [];
  const tracks = heard.map((h) => h.track);
  const trackVolumes = heard.map((h) => h.volume);
  const trackLevels = trackVolumes.some((v) => Math.abs(v - 1) > 1e-6);
  const oneTrack = src.audioCount > 1 && (!edit.keepTracks || discord);
  const audioToAac = discord && tracks.length > 0 && (!!target?.tight || tracks.some((t) => (src.audioCodecs || [])[t] !== 'aac'));
  const audioProcessed =
    sfx.length > 0 || Math.abs(origVolume - 1) > 1e-6 || ((slowOn || freezes.length > 0) && src.audioCount > 0) ||
    (oneTrack && tracks.length > 1) || trackLevels || audioToAac;
  // The source audio tracks that become the export's one sound track (copied when it's a single
  // track and nothing changes its sound, like a "Mix" track); null: every track copied as it is.
  const audioTracks = src.audioCount === 0 ? [] : !audioProcessed && !oneTrack ? null : tracks;
  const mixesTracks = !!audioTracks && audioTracks.length > 1;
  const mixTrackOnly = !!audioTracks && src.audioCount > 1 && audioTracks.length === 1;

  let ext = (src.ext || 'mp4').toLowerCase();
  if (copyVideo) {
    if (!COPY_EXTS.includes(ext)) ext = 'mkv';
    if (editList && !['mp4', 'm4v', 'mov'].includes(ext)) ext = 'mp4'; // edit lists are an MP4/MOV feature
    if (audioProcessed && ext === 'webm') ext = 'mkv'; // AAC can't go in WebM
  } else {
    ext = ext === 'mkv' ? 'mkv' : ext === 'mov' ? 'mov' : 'mp4';
  }

  if (discord) ext = 'mp4';

  // Only mixing the tracks: nothing else changes the sound.
  const onlyMixing = mixesTracks && !trackLevels && sfx.length === 0 && Math.abs(origVolume - 1) <= 1e-6 && !slowOn && freezes.length === 0;
  let mode, summary;
  if (copyVideo && !audioProcessed) {
    mode = 'copy';
    summary = mixTrackOnly ? 'Lossless: video and the Mix audio track copied untouched' : 'Lossless: video and audio copied untouched';
  } else if (copyVideo) {
    mode = 'copy-video';
    summary = onlyMixing ? `Lossless video (copied untouched), ${audioTracks.length} audio tracks mixed into one`
      : 'Lossless video (copied untouched), audio remixed';
  } else {
    mode = 'reencode';
    summary = `High-quality re-encode (${reasons.join(' + ') || 'required'})`;
  }
  if (mode !== 'copy-video' || !onlyMixing) {
    if (mixesTracks) summary += `; ${audioTracks.length} audio tracks mixed into one`;
    else if (mixTrackOnly && audioProcessed) summary += '; sound from the Mix audio track';
  }
  if (src.audioCount > 1 && !audioTracks) summary += `; ${src.audioCount} audio tracks kept separate`;

  return {
    // Zooms relative to the output's start (before any slow-mo is applied).
    zooms: zoomsIn.map((z) => ({ ...z, start: z.start - start, end: z.end - start })),
    mode, summary, reasons, start, dur, outDuration, segments, sfx, ext,
    audioProcessed, audioTracks, trackVolumes: audioTracks ? trackVolumes : null, mixesTracks, mixTrackOnly, onlyMixing, origVolume, slowOn,
    freezes, segmented: slowOn || freezes.length > 0, mapTime,
    muteSlow: slowOn && !!edit.slow.muteAudio,
    snapDelta: copyVideo ? edit.inT - start : 0,
    // Lossless, but starting on the exact frame (the keyframe lead-in is hidden by an edit list).
    editList,
    discord, discordTarget: target,
    // How far past the keyframe to put -ss so ffmpeg lands exactly on it.
    seekPad: copyVideo && !editList ? (src.seekToPts ? 0.001 : 0.135) : 0,
    // Where stream copy stops reading. When the out-point is the next part's
    // keyframe, stop just before that keyframe's decode time so B-frame
    // reordering can't pull it (and its neighbours) into this part.
    copyEnd: copyVideo && edit.endDts != null && edit.endDts <= edit.outT ? edit.endDts - 0.0005 : edit.outT,
  };
}

/** Build the audio part of a filter graph. Returns { graph: string[], label } or null. */
function audioGraph(src, plan, audioInput, sfxInputBase) {
  const g = [];
  let label;
  const tracks = plan.audioTracks || [];
  // Each track's own level (heardTracks), when it isn't 100%.
  const level = (i) => {
    const v = plan.trackVolumes ? plan.trackVolumes[i] ?? 1 : 1;
    return Math.abs(v - 1) > 1e-6 ? `volume=${fmt(v)}` : '';
  };
  if (src.audioCount === 0) {
    g.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${fmt(plan.outDuration)}[abase]`);
    label = 'abase';
  } else if (tracks.length === 1) {
    label = `${audioInput}:a:${tracks[0]}`;
    if (level(0)) {
      g.push(`[${label}]${level(0)}[alevel]`);
      label = 'alevel';
    }
  } else {
    // amix ignores when each input starts, so a track that starts late (after the cut's start)
    // is padded with silence first. And each goes to stereo: amix takes one layout for all
    // its inputs, and a mono mic next to stereo game sound would turn the whole mix mono.
    tracks.forEach((t, i) => g.push(`[${audioInput}:a:${t}]aresample=async=1:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo${level(i) ? `,${level(i)}` : ''}[am${i}]`));
    g.push(`${tracks.map((_, i) => `[am${i}]`).join('')}amix=inputs=${tracks.length}:duration=longest:normalize=0[amerged]`);
    label = 'amerged';
  }

  if (plan.segmented && src.audioCount > 0) {
    const n = plan.segments.length;
    const real = plan.segments.filter((s) => !s.hold);
    const lastReal = real[real.length - 1];
    // Holds are silence; concat needs every piece in one format, so pin it when there are any.
    const norm = plan.freezes.length ? ',aformat=sample_rates=48000:channel_layouts=stereo' : '';
    g.push(real.length > 1 ? `[${label}]asplit=${real.length}${real.map((_, k) => `[ar${k}]`).join('')}` : `[${label}]anull[ar0]`);
    let k = 0;
    plan.segments.forEach((s, i) => {
      if (s.hold) {
        g.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${fmt(s.hold)}[as${i}]`);
        return;
      }
      const trim = s === lastReal ? `atrim=start=${fmt(s.from)}` : `atrim=start=${fmt(s.from)}:end=${fmt(s.to)}`;
      let chain = `[ar${k++}]${trim},asetpts=PTS-STARTPTS`;
      if (s.speed !== 1) chain += `,${atempoChain(s.speed)}`;
      if (s.slow && plan.muteSlow) chain += ',volume=0';
      g.push(`${chain}${norm}[as${i}]`);
    });
    g.push(`${plan.segments.map((_, i) => `[as${i}]`).join('')}concat=n=${n}:v=0:a=1[aseg]`);
    label = 'aseg';
  }

  if (Math.abs(plan.origVolume - 1) > 1e-6) {
    g.push(`[${label}]volume=${fmt(plan.origVolume)}[avol]`);
    label = 'avol';
  }

  if (plan.sfx.length) {
    // In stereo, like the tracks above: a mono sound effect would otherwise make it all mono.
    const stereo = 'aformat=sample_rates=48000:channel_layouts=stereo';
    g.push(`[${label}]${stereo}[abase2]`);
    const mixIns = ['[abase2]'];
    plan.sfx.forEach((s, i) => {
      const ms = Math.max(0, Math.round(s.outAt * 1000));
      g.push(`[${sfxInputBase + i}:a]${stereo},volume=${fmt(s.volume)},adelay=${ms}:all=1[sfx${i}]`);
      mixIns.push(`[sfx${i}]`);
    });
    g.push(`${mixIns.join('')}amix=inputs=${mixIns.length}:duration=first:dropout_transition=0:normalize=0[aout]`);
    label = 'aout';
  }

  // Nothing to change but the format (see audioToAac): through the graph too, so it gets encoded.
  if (!g.length && plan.discord) {
    g.push(`[${label}]anull[aout]`);
    label = 'aout';
  }
  if (!g.length) return null;
  return { graph: g, label };
}

/** Full ffmpeg argument list for an export. */
export function buildExportArgs(src, plan, opts) {
  const { inputPath, outputPath, encoder, quality = 'high' } = opts;
  const args = ['-hide_banner', '-y', '-nostdin', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1'];

  const end = plan.copyEnd ?? plan.start + plan.dur;
  let audioInput = 0;
  if (plan.mode === 'reencode') {
    args.push('-hwaccel', 'auto', '-ss', fmt(plan.start), '-t', fmt(plan.dur), '-i', inputPath);
  } else if (plan.editList) {
    // Exact start, still a stream copy: ffmpeg reads from the keyframe before the start and
    // gives the lead-in negative timestamps; the MP4/MOV muxer then writes an edit list that
    // makes players begin on the chosen frame. The decoded audio input starts there exactly.
    // (Half a millisecond early as a safety margin against rounding: far less than a frame.)
    const ss = Math.max(0, plan.start - 0.0005);
    args.push('-ss', fmt(ss), '-t', fmt(plan.dur), '-i', inputPath);
    if (plan.mode === 'copy-video' && src.audioCount > 0) {
      args.push('-ss', fmt(ss), '-t', fmt(plan.dur), '-i', inputPath);
      audioInput = 1;
    }
  } else {
    // Stream copy: aim just past the keyframe so the demuxer lands exactly on it.
    const ss = plan.start + plan.seekPad;
    if (plan.mode === 'copy-video') {
      // Shift the copied video back so it starts at 0 like the decoded audio input.
      args.push('-itsoffset', fmt(plan.seekPad));
    }
    args.push('-ss', fmt(ss), '-t', fmt(end - ss), '-i', inputPath);
    if (plan.mode === 'copy-video' && src.audioCount > 0) {
      // Decoded audio seeks sample-accurately, so give it its own input starting
      // exactly on the keyframe the video copy starts on.
      args.push('-ss', fmt(plan.start), '-t', fmt(plan.dur), '-i', inputPath);
      audioInput = 1;
    }
  }
  const sfxBase = audioInput + 1;
  plan.sfx.forEach((s) => args.push('-i', s.path));

  const graph = [];
  let vMap = '0:V:0';
  let vSrc = '[0:V:0]';
  if (plan.mode === 'reencode' && plan.zooms && plan.zooms.length) {
    graph.push(zoomGraph(plan.zooms, src.width, src.height, '[0:V:0]', '[vzoom]', src.pixfmt));
    vSrc = '[vzoom]';
    vMap = '[vzoom]';
  }
  if (plan.mode === 'reencode' && plan.segmented) {
    const n = plan.segments.length;
    const half = 0.5 / (src.fps || 30);
    const lastReal = plan.segments.filter((s) => !s.hold).pop();
    graph.push(
      n > 1
        ? `${vSrc}split=${n}${plan.segments.map((_, i) => `[vs${i}in]`).join('')}`
        : `${vSrc}null[vs0in]`,
    );
    plan.segments.forEach((s, i) => {
      if (s.hold) {
        // The one frame on screen at that moment, repeated for the hold.
        const at = Math.max(0, Math.min(s.from, plan.dur - 2 * half));
        graph.push(`[vs${i}in]trim=start=${fmt(Math.max(0, at - half))}:end=${fmt(at + half)},setpts=PTS-STARTPTS,` +
          `tpad=stop_mode=clone:stop_duration=${fmt(s.hold)},trim=duration=${fmt(s.hold)},setpts=PTS-STARTPTS[vs${i}]`);
        return;
      }
      const trim = s === lastReal ? `trim=start=${fmt(s.from)}` : `trim=start=${fmt(s.from)}:end=${fmt(s.to)}`;
      // Sped-up parts drop frames back to the source frame rate instead of
      // packing them in (a 60 fps clip at 4x would otherwise become 240 fps).
      const pts = s.speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${fmt(s.speed)}${s.speed > 1 ? `,fps=${fmt(src.fps || 30)}` : ''}`;
      graph.push(`[vs${i}in]${trim},setpts=${pts}[vs${i}]`);
    });
    graph.push(`${plan.segments.map((_, i) => `[vs${i}]`).join('')}concat=n=${n}:v=1:a=0[vout]`);
    vMap = '[vout]';
  }
  if (plan.mode === 'reencode' && plan.discord) {
    graph.push(`${vMap === '0:V:0' ? '[0:V:0]' : vMap}${discordFilter(src, plan.discordTarget)}[vdiscord]`);
    vMap = '[vdiscord]';
  }

  let aMap = null;
  if (plan.audioProcessed) {
    const ag = audioGraph(src, plan, audioInput, sfxBase);
    if (ag) {
      graph.push(...ag.graph);
      aMap = ag.label.includes(':') ? ag.label : `[${ag.label}]`;
    }
  }

  if (graph.length) args.push('-filter_complex', graph.join(';'));

  if (src.hasVideo) args.push('-map', vMap);
  if (aMap) args.push('-map', aMap);
  else if (plan.audioTracks && plan.audioTracks.length === 1) args.push('-map', `0:a:${plan.audioTracks[0]}`); // e.g. the Mix track
  else if (src.audioCount > 0) args.push('-map', '0:a?');

  if (plan.mode === 'reencode') {
    args.push(...(plan.discord ? discordEncoderArgs(encoder, plan.discordTarget) : encoderArgs(encoder, quality, plan.ext)));
    if (plan.segmented) args.push('-fps_mode', 'vfr');
  } else {
    args.push('-c:v', 'copy');
  }

  if (aMap || (plan.mode === 'reencode' && src.audioCount > 0 && plan.audioProcessed)) {
    args.push('-c:a', 'aac', '-b:a', plan.discord ? String(plan.discordTarget?.audioRate ?? 192000) : '320k');
  } else if (src.audioCount > 0) {
    args.push('-c:a', 'copy');
  }

  args.push('-map_metadata', '0', '-map_chapters', '-1');
  // (Not for edit-list copies: their lead-in must keep its negative timestamps to stay hidden.)
  if (plan.mode !== 'reencode' && !plan.editList) args.push('-avoid_negative_ts', 'make_zero');
  // HEVC in MP4/MOV as hvc1, the form every player (incl. Apple's) accepts.
  if (plan.mode !== 'reencode' && src.vcodec === 'hevc' && ['mp4', 'm4v', 'mov'].includes(plan.ext)) args.push('-tag:v', 'hvc1');
  if (['mp4', 'mov', 'm4v'].includes(plan.ext)) args.push('-movflags', '+faststart');
  // Copied sound next to a re-encoded picture: the copy begins at the keyframe before the
  // start (that's where the demuxer seeks to), and Matroska, unlike MP4, can't hide that
  // lead-in: the whole video would start late, behind sound from before the cut. Leave out
  // what comes before the start (at most one audio packet, ~20 ms, of the wanted sound goes too).
  if (plan.mode === 'reencode' && !aMap && src.audioCount > 0 && plan.ext === 'mkv') args.push('-ss', '0');
  args.push('-max_muxing_queue_size', '4096');
  args.push(outputPath);
  return args;
}

/**
 * Preview copy for videos the webview can't decode (e.g. HEVC without Windows' HEVC
 * extension): up to 1080p, high quality, same frame rate, keyframes every 15 frames
 * so scrubbing stays quick. Only for watching: exports always use the original.
 */
export function buildProxyArgs(inputPath, outputPath) {
  return [
    '-hide_banner', '-y', '-nostdin', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1',
    '-hwaccel', 'auto', '-i', inputPath,
    '-map', '0:V:0', '-map', '0:a:0?',
    '-vf', "scale=-2:'min(1080,ih)':flags=lanczos,format=yuv420p",
    '-c:v', 'libx264', '-preset', 'superfast', '-crf', '18', '-g', '15',
    '-c:a', 'aac', '-b:a', '192k', '-ac', '2',
    '-movflags', '+faststart',
    outputPath,
  ];
}

export function formatTime(t, withMs = true) {
  if (!isFinite(t) || t < 0) t = 0;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const ms = Math.floor((t - Math.floor(t)) * 1000);
  const mm = String(m).padStart(h ? 2 : 1, '0');
  const ss = String(s).padStart(2, '0');
  const base = h ? `${h}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
  return withMs ? `${base}.${String(ms).padStart(3, '0')}` : base;
}

/** Parse "1:23.4", "83.4", "1:02:03" into seconds. NaN for anything else, including "". */
export function parseTime(str) {
  const parts = String(str).trim().split(':').map((p) => p.trim());
  // Number('') is 0: an emptied field must not count as "0:00".
  if (parts.some((p) => p === '' || !isFinite(Number(p)))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
}

// ---------------------------------------------------------------------------
// Splitting into parts
// ---------------------------------------------------------------------------

/**
 * A length typed by a person: "2h", "1h30m", "45m", "90s", "1.5h", "1:30:00", "30:00".
 * A plain number means minutes (people think of parts in minutes). Returns seconds, or NaN.
 */
export function parseDuration(text) {
  const t = String(text).trim().toLowerCase().replace(/\s+/g, '').replace(',', '.');
  if (!t) return NaN;
  if (t.includes(':')) return parseTime(t);
  if (/^\d*\.?\d+$/.test(t)) return Number(t) * 60;
  const re = /(\d*\.?\d+)(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/g;
  let total = 0;
  let used = 0;
  for (let m; (m = re.exec(t)); ) {
    const unit = m[2][0];
    total += Number(m[1]) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
    used += m[0].length;
  }
  return used === t.length && total > 0 ? total : NaN;
}

/** Split points every `len` seconds inside [inT, outT]; the last part gets what's left. */
export function fixedSplitPoints(inT, outT, len, minLast = 0.5) {
  const pts = [];
  if (!(len > 0)) return pts;
  for (let t = inT + len; t < outT - minLast; t += len) pts.push(t);
  return pts;
}

/** n-1 evenly spaced split points inside [inT, outT]. */
export function evenSplitPoints(inT, outT, n) {
  const pts = [];
  for (let i = 1; i < n; i++) pts.push(inT + ((outT - inT) * i) / n);
  return pts;
}

/**
 * Nearest keyframe to t, strictly inside (lo, hi), as {t: pts, dts}.
 * Falls back to {t, dts: null} when there is none in range.
 */
export function nearestKeyframe(keyframes, t, lo, hi) {
  let best = null;
  for (const k of keyframes || []) {
    const pts = kPts(k);
    if (pts <= lo + 0.01 || pts >= hi - 0.01) continue;
    if (best === null || Math.abs(pts - t) < Math.abs(best.t - t)) best = { t: pts, dts: Array.isArray(k) ? k[1] : pts };
  }
  return best || { t, dts: null };
}

/**
 * Turn split points into [{index, inT, outT}] parts. Points are sorted, clamped
 * to the range, and points closer than minGap to a neighbour are dropped (e.g.
 * two points that snapped to the same keyframe).
 */
export function partsFromPoints(inT, outT, points, minGap = 0.05) {
  const cuts = [inT];
  for (const p of [...points].sort((a, b) => a - b)) {
    if (p - cuts[cuts.length - 1] >= minGap && outT - p >= minGap) cuts.push(p);
  }
  cuts.push(outT);
  const parts = [];
  for (let i = 0; i < cuts.length - 1; i++) parts.push({ index: i + 1, inT: cuts[i], outT: cuts[i + 1] });
  return parts;
}
