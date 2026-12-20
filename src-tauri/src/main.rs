// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod icons;
#[cfg(any(windows, test))]
mod profile;
mod server;

use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::collections::HashSet;
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;

/// ffmpeg is downloaded once on first launch into the app's local data folder,
/// so app updates stay small (~5 MB) instead of re-shipping 78 MB of ffmpeg.
const FFMPEG_URL: &str = "https://github.com/NoahHendrickson/quickcut/releases/download/ffmpeg-8.1/ffmpeg-8.1-win64.zip";
const FFMPEG_SHA256: &str = "255fbc96564b7e72c816bc289f49b0aa2fb670690e8ff12f1c871bb40b3e64db";
const FFMPEG_BYTES: u64 = 78_393_898;
static ENGINE_DIR: OnceLock<PathBuf> = OnceLock::new();

const VIDEO_EXTS: &[&str] = &["mp4", "mov", "mkv", "m4v", "webm", "avi", "ts", "m2ts", "mts", "flv", "wmv"];
const AUDIO_EXTS: &[&str] = &["mp3", "wav", "ogg", "opus", "m4a", "aac", "flac", "wma"];

/// The one ffmpeg job (export or preview copy) that may run at a time.
struct Job {
    id: u64,
    child: Child,
    /// The file it is writing: removed if the app quits before it finishes.
    output: Option<PathBuf>,
}

struct AppState {
    server: server::MediaServer,
    job: Mutex<Option<Job>>,
    next_job: AtomicU64,
}

type CmdResult<T> = Result<T, String>;

/// Kill a job's ffmpeg and wait until it is gone. Returns the file it was writing.
fn stop_job(mut job: Job) -> Option<PathBuf> {
    let _ = job.child.kill();
    let _ = job.child.wait();
    job.output
}

/// How a job's wait ended.
#[derive(Debug)]
enum JobEnd {
    Exited(ExitStatus),
    /// Cancelled, or replaced by a newer job: either way its ffmpeg was killed on purpose.
    Stopped,
    Lost,
}

/// One look at job `id`: None while it is still running. The slot is only locked
/// for the look itself, so a cancel can always get in.
fn poll_job(slot: &Mutex<Option<Job>>, id: u64) -> Option<JobEnd> {
    let mut slot = slot.lock().unwrap();
    match slot.as_mut() {
        Some(job) if job.id == id => match job.child.try_wait() {
            Ok(Some(status)) => {
                slot.take();
                Some(JobEnd::Exited(status))
            }
            Ok(None) => None,
            Err(_) => {
                if let Some(job) = slot.take() {
                    stop_job(job);
                }
                Some(JobEnd::Lost)
            }
        },
        // The slot is empty or holds another job: this one was taken out and killed.
        _ => Some(JobEnd::Stopped),
    }
}

// ---------------------------------------------------------------------------
// Preview cache (thumbnails, filmstrips, waveforms, preview copies) in the temp folder
// ---------------------------------------------------------------------------

const CACHE_MAX_AGE: Duration = Duration::from_secs(30 * 24 * 3600);
const CACHE_MAX_BYTES: u64 = 10 << 30;

fn cache_dir() -> CmdResult<PathBuf> {
    let dir = std::env::temp_dir().join("Clipster-previews");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Is this cache file there and complete? Using it also marks it as just used,
/// so pruning removes the least recently used files first.
fn cache_hit(p: &Path) -> bool {
    let ok = p.metadata().map(|m| m.is_file() && m.len() > 0).unwrap_or(false);
    if ok {
        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(p) {
            let _ = f.set_modified(SystemTime::now());
        }
    }
    ok
}

/// The name a cache file is written under before it is moved into place. Same
/// folder and extension (ffmpeg picks the format from it), unique per attempt.
fn part_path(out: &Path) -> PathBuf {
    static N: AtomicU64 = AtomicU64::new(0);
    let stem = out.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
    let ext = out.extension().and_then(|s| s.to_str()).unwrap_or("tmp");
    let n = N.fetch_add(1, Ordering::Relaxed);
    out.with_file_name(format!("{stem}.{}-{n}.part.{ext}", std::process::id()))
}

/// Produce a cache file: `make` writes it under a temporary name, and it only
/// gets its real name once complete. An interrupted or failed run can then never
/// leave a broken file that is served from the cache for good.
fn write_cached(out: &Path, make: impl FnOnce(&Path) -> CmdResult<()>) -> CmdResult<()> {
    let part = part_path(out);
    let made = make(&part).and_then(|_| match part.metadata() {
        Ok(m) if m.len() > 0 => Ok(()),
        _ => Err("nothing was produced".to_string()),
    });
    let moved = made.and_then(|_| std::fs::rename(&part, out).map_err(|e| e.to_string()));
    if moved.is_err() {
        let _ = std::fs::remove_file(&part);
        // Another request for the same file may have finished first (and be in use).
        if cache_hit(out) {
            return Ok(());
        }
    }
    moved
}

/// Keep the cache from growing forever: drop files not used for `max_age`, then
/// the least recently used ones until the rest fits in `max_bytes` (the most
/// recently used file always stays, however big).
fn prune_cache(dir: &Path, max_age: Duration, max_bytes: u64) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let now = SystemTime::now();
    let mut kept: Vec<(SystemTime, u64, PathBuf)> = vec![];
    for e in rd.flatten() {
        let Ok(m) = e.metadata() else { continue };
        if !m.is_file() {
            continue;
        }
        let used = m.modified().unwrap_or(now);
        let age = now.duration_since(used).unwrap_or_default();
        // A day-old ".part." file is what an interrupted run left behind.
        let stale_part = e.file_name().to_string_lossy().contains(".part.") && age > Duration::from_secs(24 * 3600);
        if age > max_age || stale_part {
            let _ = std::fs::remove_file(e.path());
        } else {
            kept.push((used, m.len(), e.path()));
        }
    }
    let mut total: u64 = kept.iter().map(|k| k.1).sum();
    kept.sort();
    kept.pop(); // the most recently used one stays
    for (_, len, path) in kept {
        if total <= max_bytes {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total -= len;
        }
    }
}

// ---------------------------------------------------------------------------
// ffmpeg / ffprobe discovery and spawning
// ---------------------------------------------------------------------------

/// Find ffmpeg / ffprobe: next to the app (portable zip), in the downloaded
/// engine folder, else on PATH.
fn tool_path(name: &str) -> PathBuf {
    let file = if cfg!(windows) { format!("{name}.exe") } else { name.to_string() };
    let mut candidates = vec![];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.extend([dir.join(&file), dir.join("ffmpeg").join(&file), dir.join("bin").join(&file)]);
        }
    }
    if let Some(dir) = ENGINE_DIR.get() {
        candidates.push(dir.join(&file));
    }
    candidates.into_iter().find(|c| c.is_file()).unwrap_or_else(|| PathBuf::from(file))
}

fn tool(name: &str) -> Command {
    let mut c = Command::new(tool_path(name));
    c.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

fn run_capture(mut c: Command) -> CmdResult<String> {
    let out = c
        .output()
        .map_err(|e| format!("Couldn't start ffmpeg/ffprobe ({e}). Make sure ffmpeg.exe and ffprobe.exe are in the app's folder."))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> CmdResult<T> + Send + 'static) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// A video passed on the command line ("Open with Clipster", drag onto the exe). Always
/// a full path: a relative one starting with "-" would reach ffmpeg as an option.
#[tauri::command]
fn startup_file() -> Option<String> {
    std::env::args()
        .skip(1)
        .find(|a| Path::new(a).is_file())
        .and_then(|a| std::path::absolute(a).ok())
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
async fn probe(path: String) -> CmdResult<String> {
    blocking(move || {
        let mut c = tool("ffprobe");
        c.args(["-v", "error", "-show_format", "-show_streams", "-of", "json"]).arg(&path);
        run_capture(c)
    })
    .await
}

/// Keyframes near `t` as [pts, dts] pairs (seconds, relative to file start).
/// Only reads packet headers in a window around `t`, so it is fast on huge files.
/// The dts matters for splitting: a lossless part must stop reading *before*
/// the next part's keyframe in decode order, or B-frame reordering drags it in.
#[tauri::command]
async fn keyframes_near(path: String, t: f64, start: f64) -> CmdResult<Vec<[f64; 2]>> {
    blocking(move || {
        for window in [8.0, 30.0, 120.0, f64::INFINITY] {
            let from = (t - window).max(0.0);
            let interval = if window.is_infinite() {
                format!("%{:.3}", start + t + 0.5)
            } else {
                format!("{:.3}%{:.3}", start + from, start + t + 0.5)
            };
            let mut c = tool("ffprobe");
            c.args(["-v", "error", "-select_streams", "v:0", "-read_intervals", &interval])
                .args(["-show_entries", "packet=pts_time,dts_time,flags", "-of", "csv=p=0"])
                .arg(&path);
            let out = run_capture(c)?;
            let kfs: Vec<[f64; 2]> = out
                .lines()
                .filter_map(|l| {
                    let mut f = l.split(',');
                    let (pts, dts, flags) = (f.next()?, f.next()?, f.next()?);
                    if !flags.contains('K') {
                        return None;
                    }
                    let pts = pts.trim().parse::<f64>().ok()? - start;
                    let dts = dts.trim().parse::<f64>().map(|d| d - start).unwrap_or(pts);
                    Some([pts, dts])
                })
                .collect();
            if kfs.iter().any(|k| k[0] <= t + 0.0005) {
                return Ok(kfs);
            }
        }
        Ok(vec![[0.0, 0.0]])
    })
    .await
}

/// Which of the candidate encoders actually work on this machine.
/// Hardware encoders are listed by ffmpeg even without a matching GPU, so each
/// one is test-encoded briefly (in parallel).
#[tauri::command]
async fn detect_encoders(candidates: Vec<String>) -> CmdResult<Vec<String>> {
    blocking(move || {
        let mut c = tool("ffmpeg");
        c.args(["-hide_banner", "-encoders"]);
        let listing = run_capture(c)?;
        let listed: Vec<String> = candidates
            .into_iter()
            .filter(|name| listing.split_whitespace().any(|w| w == name))
            .collect();

        let handles: Vec<_> = listed
            .into_iter()
            .map(|name| {
                std::thread::spawn(move || {
                    if name.starts_with("lib") {
                        return Some(name);
                    }
                    let mut c = tool("ffmpeg");
                    c.args(["-v", "error", "-f", "lavfi", "-i", "color=black:s=1280x720:r=30:d=0.2"])
                        .args(["-frames:v", "3", "-c:v", &name, "-f", "null", "-"])
                        .stdout(Stdio::null())
                        .stderr(Stdio::null());
                    match c.status() {
                        Ok(s) if s.success() => Some(name),
                        _ => None,
                    }
                })
            })
            .collect();
        Ok(handles.into_iter().filter_map(|h| h.join().ok().flatten()).collect())
    })
    .await
}

#[derive(Clone, Serialize)]
struct Progress {
    ratio: f64,
    speed: String,
}

/// Run ffmpeg with the given args, streaming progress events ("ffmpeg-progress").
/// `duration` is the expected output length in seconds (for the progress ratio).
/// `output` is the file being written, so quitting mid-job can clean it up.
#[tauri::command]
async fn run_ffmpeg(
    app: AppHandle,
    state: State<'_, AppState>,
    args: Vec<String>,
    duration: f64,
    output: Option<String>,
) -> CmdResult<()> {
    let mut child = tool("ffmpeg")
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Couldn't start ffmpeg ({e}). Make sure ffmpeg.exe is in the app's folder."))?;

    let stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let id = state.next_job.fetch_add(1, Ordering::Relaxed);
    {
        let mut slot = state.job.lock().unwrap();
        if let Some(old) = slot.take() {
            stop_job(old);
        }
        *slot = Some(Job { id, child, output: output.map(PathBuf::from) });
    }

    // Drain stderr on its own thread so ffmpeg never blocks on a full pipe.
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        s
    });

    let app2 = app.clone();
    let progress_thread = std::thread::spawn(move || {
        let mut speed = String::new();
        let mut last_emit = std::time::Instant::now() - std::time::Duration::from_secs(1);
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(v) = line.strip_prefix("speed=") {
                speed = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("out_time_us=") {
                if let Ok(us) = v.trim().parse::<f64>() {
                    if last_emit.elapsed().as_millis() >= 100 {
                        last_emit = std::time::Instant::now();
                        let ratio = if duration > 0.0 { (us / 1e6 / duration).clamp(0.0, 1.0) } else { 0.0 };
                        let _ = app2.emit("ffmpeg-progress", Progress { ratio, speed: speed.clone() });
                    }
                }
            }
        }
    });

    // Wait for exit without holding the lock (so cancel can kill it).
    let end = loop {
        if let Some(end) = poll_job(&state.job, id) {
            break end;
        }
        tokio_sleep(50).await;
    };
    let _ = progress_thread.join();
    let err = err_thread.join().unwrap_or_default();

    match end {
        JobEnd::Stopped => Err("cancelled".into()),
        JobEnd::Exited(s) if s.success() => {
            let _ = app.emit("ffmpeg-progress", Progress { ratio: 1.0, speed: String::new() });
            Ok(())
        }
        _ => {
            let tail: Vec<&str> = err.lines().rev().take(12).collect();
            let tail: Vec<&str> = tail.into_iter().rev().collect();
            Err(if tail.is_empty() { "ffmpeg failed".into() } else { tail.join("\n") })
        }
    }
}

async fn tokio_sleep(ms: u64) {
    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
}

#[tauri::command]
fn cancel_ffmpeg(state: State<'_, AppState>) {
    let job = state.job.lock().unwrap().take();
    if let Some(job) = job {
        stop_job(job);
    }
}

#[tauri::command]
fn media_url(state: State<'_, AppState>, path: String) -> String {
    state.server.url_for(Path::new(&path))
}

/// Where the low-res preview copy of an unplayable video lives (temp dir, keyed
/// by path + size + mtime). Returns (path, already_exists, name to write it under):
/// the copy is made under the temporary name, then `commit_proxy` moves it into place.
#[tauri::command]
fn proxy_path(path: String) -> CmdResult<(String, bool, String)> {
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    let mut h = DefaultHasher::new();
    path.hash(&mut h);
    meta.len().hash(&mut h);
    if let Ok(m) = meta.modified() {
        m.hash(&mut h);
    }
    // "-1080": copies from older versions (720p, lower quality) are never reused.
    let p = cache_dir()?.join(format!("{:016x}-1080.mp4", h.finish()));
    let exists = cache_hit(&p);
    Ok((p.to_string_lossy().to_string(), exists, part_path(&p).to_string_lossy().to_string()))
}

/// A finished preview copy gets its real name (see `proxy_path`). Only inside the cache folder.
#[tauri::command]
fn commit_proxy(part: String, path: String) -> CmdResult<()> {
    let dir = cache_dir()?;
    let (part, path) = (PathBuf::from(part), PathBuf::from(path));
    if part.parent() != Some(dir.as_path()) || path.parent() != Some(dir.as_path()) {
        return Err("not a preview file".into());
    }
    std::fs::rename(&part, &path).map_err(|e| e.to_string())
}

/// Filmstrip for the timeline: `count` thumbnails `height` px tall, evenly spread
/// over [start, start + duration], stacked side by side in one JPEG. Cached.
///
/// * Long ranges (the whole video): one keyframe per thumbnail via fast seeks, so a
///   1-hour video costs the same as a 1-minute one.
/// * Short ranges (zoomed in, <= 30 s): decode that stretch and take exact frames,
///   so precise trimming shows the real frames, not repeated keyframes.
#[tauri::command]
async fn filmstrip(path: String, start: Option<f64>, duration: f64, count: u32, height: u32) -> CmdResult<String> {
    blocking(move || {
        let start = start.unwrap_or(0.0).max(0.0);
        let count = count.clamp(2, 96);
        let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        let mut h = DefaultHasher::new();
        (&path, meta.len(), count, height, (start * 1000.0) as i64, (duration * 1000.0) as i64).hash(&mut h);
        if let Ok(m) = meta.modified() {
            m.hash(&mut h);
        }
        let out = cache_dir()?.join(format!("strip-{:016x}.jpg", h.finish()));
        if cache_hit(&out) {
            return Ok(out.to_string_lossy().to_string());
        }

        let mut c = tool("ffmpeg");
        c.args(["-v", "error", "-y"]);
        if duration <= 30.0 {
            c.args(["-hwaccel", "auto", "-ss", &format!("{start:.3}"), "-t", &format!("{duration:.3}"), "-i"]).arg(&path);
            let vf = format!(
                "fps={count}/{duration:.4},scale=-2:{height}:flags=fast_bilinear,setsar=1,tile={count}x1,scale=out_range=full,format=yuvj420p"
            );
            c.args(["-an", "-vf", &vf]);
        } else {
            let times: Vec<f64> = (0..count).map(|i| start + (i as f64 + 0.5) * duration / count as f64).collect();
            let mut pieces = vec![];
            let made = write_cached(&out, |part| {
                for chunk in times.chunks(STRIP_CHUNK) {
                    let piece = part_path(&out.with_extension("nut"));
                    pieces.push(piece.clone());
                    strip_piece(&path, chunk, height, &piece)?;
                }
                let mut c = tool("ffmpeg");
                c.args(["-v", "error", "-y"]);
                let mut stack = String::new();
                for (i, piece) in pieces.iter().enumerate() {
                    c.arg("-i").arg(piece);
                    stack.push_str(&format!("[{i}:v]"));
                }
                let join = if pieces.len() > 1 { format!("hstack=inputs={},", pieces.len()) } else { String::new() };
                c.args(["-filter_complex", &format!("{stack}{join}scale=out_range=full,format=yuvj420p")]);
                c.args(["-frames:v", "1", "-update", "1", "-q:v", "5"]).arg(part);
                run_capture(c).map(|_| ())
            });
            for piece in &pieces {
                let _ = std::fs::remove_file(piece);
            }
            made?;
            return Ok(out.to_string_lossy().to_string());
        }
        c.args(["-frames:v", "1", "-update", "1", "-q:v", "5"]);
        write_cached(&out, |part| {
            c.arg(part);
            run_capture(c).map(|_| ())
        })?;
        Ok(out.to_string_lossy().to_string())
    })
    .await
}

/// How many thumbnails of a long-range filmstrip are taken in one ffmpeg run. Each one is
/// its own input with its own decoder, and all 49 of a 16:9 strip at once took 8.7 GB on
/// a 4K HEVC video (3 GB on 1080p H.264). Eight at a time stays under 300 MB.
const STRIP_CHUNK: usize = 8;

/// One piece of a long-range filmstrip: a thumbnail per time in `times` (one fast seek
/// each), side by side, as one uncompressed frame in `piece`. The pieces are joined into
/// the strip afterwards, so the result is the same as taking them all in one run.
fn strip_piece(path: &str, times: &[f64], height: u32, piece: &Path) -> CmdResult<()> {
    // Each decoder needs one frame and a fast seek lands on a keyframe, so one thread and
    // keyframes only are enough (and far smaller). A video whose seek point has no keyframe
    // flag then gives nothing: that piece is taken again, decoding every frame.
    for keyframes_only in [true, false] {
        let mut c = tool("ffmpeg");
        c.args(["-v", "error", "-y", "-progress", "pipe:1", "-nostats"]);
        let mut graph = String::new();
        let mut stack = String::new();
        for (i, t) in times.iter().enumerate() {
            c.args(["-threads", "1"]);
            if keyframes_only {
                c.args(["-skip_frame", "nokey"]);
            }
            c.args(["-ss", &format!("{t:.3}"), "-noaccurate_seek", "-i"]).arg(path);
            graph.push_str(&format!(
                "[{i}:V:0]trim=end_frame=1,setpts=0,scale=-2:{height}:flags=fast_bilinear,setsar=1[t{i}];"
            ));
            stack.push_str(&format!("[t{i}]"));
        }
        if times.len() > 1 {
            graph.push_str(&format!("{stack}hstack=inputs={}", times.len()));
        } else {
            graph.push_str(&format!("{stack}null"));
        }
        c.args(["-filter_complex", &graph, "-frames:v", "1", "-c:v", "rawvideo", "-f", "nut"]).arg(piece);
        match run_capture(c) {
            Ok(progress) if progress.lines().any(|l| l.trim() == "frame=1") => return Ok(()),
            Err(e) if !keyframes_only => return Err(e),
            _ => {}
        }
    }
    Err("no thumbnail frame".into())
}

/// The start of a filter graph that mixes a video's audio `tracks` (indexes among its audio
/// tracks: soundTracks in ffargs.js) into one stereo sound, open for the next filter. amix
/// ignores when each input starts, so a track that starts late is padded with silence first;
/// and each goes to stereo, as amix takes one layout for all inputs and a mono mic would
/// otherwise make the whole mix mono. `volumes`, when given, is each track's level (heardTracks
/// in ffargs.js; 0 mutes it). (The same as the export's mix in ffargs.js.)
fn mix_graph(tracks: &[u32], volumes: Option<&[f64]>) -> String {
    let level = |i: usize| match volumes.and_then(|v| v.get(i)) {
        Some(&v) if (v - 1.0).abs() > 1e-6 => format!(",volume={}", (v.max(0.0) * 1e6).round() / 1e6),
        _ => String::new(),
    };
    match tracks {
        [t] => match level(0) {
            l if l.is_empty() => format!("[0:a:{t}]"),
            l => format!("[0:a:{t}]{},", &l[1..]),
        },
        _ => {
            let mut g: String = tracks
                .iter()
                .enumerate()
                .map(|(i, t)| {
                    format!("[0:a:{t}]aresample=async=1:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo{}[m{i}];", level(i))
                })
                .collect();
            g.extend((0..tracks.len()).map(|i| format!("[m{i}]")));
            g.push_str(&format!("amix=inputs={}:duration=longest:normalize=0,", tracks.len()));
            g
        }
    }
}

/// A cache file's name for `path` (its size and modified time too, so an edited file gets a new one).
fn cache_key(path: &str, extra: impl Hash) -> CmdResult<String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let mut h = DefaultHasher::new();
    (path, meta.len(), extra).hash(&mut h);
    if let Ok(m) = meta.modified() {
        m.hash(&mut h);
    }
    Ok(format!("{:016x}", h.finish()))
}

/// Audio waveform of the whole video (its sound tracks mixed: `tracks`) as a transparent PNG,
/// used to show loudness under the filmstrip. Cached. None if there's no audio.
#[tauri::command]
async fn waveform(path: String, tracks: Vec<u32>, width: u32, height: u32) -> CmdResult<Option<String>> {
    blocking(move || {
        if tracks.is_empty() {
            return Ok(None);
        }
        let out = cache_dir()?.join(format!("wave-{}.png", cache_key(&path, (&tracks, width, height))?));
        if cache_hit(&out) {
            return Ok(Some(out.to_string_lossy().to_string()));
        }
        let mix = mix_graph(&tracks, None);
        let graph = format!(
            "{mix}aformat=channel_layouts=mono,showwavespic=s={width}x{height}:colors=white:scale=sqrt:draw=full:filter=peak"
        );
        let mut c = tool("ffmpeg");
        c.args(["-v", "error", "-y", "-i"]).arg(&path);
        c.args(["-vn", "-filter_complex", &graph, "-frames:v", "1", "-update", "1"]);
        write_cached(&out, |part| {
            c.arg(part);
            run_capture(c).map(|_| ())
        })?;
        Ok(Some(out.to_string_lossy().to_string()))
    })
    .await
}

/// The ffmpeg run making a preview sound (`mixed_audio`), while there is one. Separate from
/// `AppState::job` so it never stops an export, or an export it.
static MIX_JOB: Mutex<Option<Job>> = Mutex::new(None);
static NEXT_MIX: AtomicU64 = AtomicU64::new(1);

/// The sound of a video with several audio tracks for the preview, as one AAC .m4a in the
/// preview cache: the webview's <video> only plays a file's first audio track. `tracks` are the
/// ones that make up its sound (soundTracks in ffargs.js). Its time 0 is the video's (the
/// page plays it next to the muted video), so silence fills in if the sound starts late.
/// `volumes` (optional, one per track) are the levels the editor set for each track.
/// Asking for another one stops one still being made.
#[tauri::command]
async fn mixed_audio(path: String, tracks: Vec<u32>, volumes: Option<Vec<f64>>) -> CmdResult<String> {
    if tracks.is_empty() {
        return Err("no audio".into());
    }
    let dir = cache_dir()?;
    // Levels in the cache key as whole thousandths (f64 isn't Hash).
    let levels: Vec<i64> = volumes.iter().flatten().map(|v| (v * 1000.0).round() as i64).collect();
    let out = dir.join(format!("mix-{}.m4a", cache_key(&path, ("mix1", &tracks, &levels))?));
    if cache_hit(&out) {
        return Ok(out.to_string_lossy().to_string());
    }
    let id = NEXT_MIX.fetch_add(1, Ordering::Relaxed);
    let made = blocking({
        let out = out.clone();
        move || {
            write_cached(&out, |part| {
                let graph = format!("{}aresample=async=1:first_pts=0[a]", mix_graph(&tracks, volumes.as_deref()));
                let mut c = tool("ffmpeg");
                c.args(["-v", "error", "-y", "-nostdin", "-i"]).arg(&path);
                c.args(["-vn", "-sn", "-dn", "-filter_complex", &graph, "-map", "[a]"]);
                c.args(["-c:a", "aac", "-b:a", "192k", "-ac", "2", "-movflags", "+faststart"]).arg(part);
                run_job(&MIX_JOB, id, c, part)
            })
        }
    })
    .await;
    made.map(|_| out.to_string_lossy().to_string())
}

/// Run `c` as job `id` in `slot` (stopping the job there before it) and wait for it to finish:
/// Err("cancelled") if another job replaces it or it's stopped. `output` is removed on quit.
fn run_job(slot: &Mutex<Option<Job>>, id: u64, mut c: Command, output: &Path) -> CmdResult<()> {
    let mut child = c
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Couldn't start ffmpeg ({e})"))?;
    let mut stderr = child.stderr.take().unwrap();
    // Drained on its own thread so ffmpeg never blocks on a full pipe.
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        s
    });
    if let Some(old) = slot.lock().unwrap().replace(Job { id, child, output: Some(output.to_path_buf()) }) {
        stop_job(old);
    }
    let end = loop {
        if let Some(end) = poll_job(slot, id) {
            break end;
        }
        std::thread::sleep(Duration::from_millis(30));
    };
    let err = err_thread.join().unwrap_or_default();
    match end {
        JobEnd::Exited(s) if s.success() => Ok(()),
        JobEnd::Stopped => Err("cancelled".into()),
        _ => Err(if err.trim().is_empty() { "ffmpeg failed".into() } else { err.trim().to_string() }),
    }
}

/// The files the app has said it will write (`output_path`, `temp_output_path`): the
/// only ones outside the preview cache that `remove_file` may delete.
static WRITTEN: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);

fn will_write(p: PathBuf) -> String {
    let s = p.to_string_lossy().to_string();
    WRITTEN.lock().unwrap().insert(p);
    s
}

/// Delete what a cancelled or failed job left behind: a file the app was writing, or a
/// preview file. Never anything else, whatever the page asks for.
#[tauri::command]
fn remove_file(path: String) {
    let p = PathBuf::from(path);
    let in_cache = cache_dir().is_ok_and(|dir| p.parent() == Some(dir.as_path()));
    if in_cache || WRITTEN.lock().unwrap().remove(&p) {
        let _ = std::fs::remove_file(p);
    }
}

fn has_ext(p: &Path, exts: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| exts.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// All videos in the same folder as `path`, sorted by name: previous / next clip and the clips tray.
/// Skips Clipster's own half-written temp files.
#[tauri::command]
fn sibling_videos(path: String) -> Vec<VideoFile> {
    let p = Path::new(&path);
    let Some(dir) = p.parent() else { return vec![] };
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut v: Vec<VideoFile> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| has_ext(p, VIDEO_EXTS))
        .filter_map(|p| video_file(&p))
        .collect();
    v.sort_by_key(|f| f.name.to_lowercase());
    v
}

// ---------------------------------------------------------------------------
// Home screen: recent videos and a folder of videos, with thumbnails
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct VideoFile {
    path: String,
    name: String,
    size: u64,
    /// Last modified, in milliseconds since 1970.
    modified: f64,
}

fn video_file(p: &Path) -> Option<VideoFile> {
    let name = p.file_name()?.to_string_lossy();
    if name.contains(".clipster-tmp") || name.contains(".quickcut-tmp") {
        return None;
    }
    let m = std::fs::metadata(p).ok()?;
    if !m.is_file() {
        return None;
    }
    let modified = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    Some(VideoFile {
        path: p.to_string_lossy().to_string(),
        name: name.into_owned(),
        size: m.len(),
        modified,
    })
}

/// Videos in `dir`, newest first (at most `limit`). Skips Clipster's own
/// half-written temp files.
#[tauri::command]
fn folder_videos(dir: String, limit: usize) -> Vec<VideoFile> {
    let Ok(rd) = std::fs::read_dir(&dir) else { return vec![] };
    let mut v: Vec<VideoFile> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| has_ext(p, VIDEO_EXTS))
        .filter_map(|p| video_file(&p))
        .collect();
    v.sort_by(|a, b| b.modified.total_cmp(&a.modified));
    v.truncate(limit);
    v
}

/// The given files that still exist, in the same order.
#[tauri::command]
fn stat_videos(paths: Vec<String>) -> Vec<VideoFile> {
    paths.iter().filter_map(|p| video_file(Path::new(p))).collect()
}

/// The user's Videos folder (default for the home screen).
#[tauri::command]
fn videos_dir(app: AppHandle) -> Option<String> {
    app.path().video_dir().ok().filter(|d| d.is_dir()).map(|d| d.to_string_lossy().to_string())
}

/// A poster frame for the home screen (`height` px tall JPEG) and the video's
/// length in seconds. Cached by path + size + modified time.
#[tauri::command]
async fn thumbnail(path: String, height: u32) -> CmdResult<(String, f64)> {
    blocking(move || {
        let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        let mut h = DefaultHasher::new();
        (&path, meta.len(), height).hash(&mut h);
        if let Ok(m) = meta.modified() {
            m.hash(&mut h);
        }
        let dir = cache_dir()?;
        let key = format!("{:016x}", h.finish());
        let out = dir.join(format!("thumb-{key}.jpg"));
        let len_file = dir.join(format!("thumb-{key}.txt"));
        if cache_hit(&out) {
            cache_hit(&len_file); // keep the pair the same age
            let len = std::fs::read_to_string(&len_file).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0.0);
            return Ok((out.to_string_lossy().to_string(), len));
        }

        let mut c = tool("ffprobe");
        c.args(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"]).arg(&path);
        let len: f64 = run_capture(c).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0.0);

        // A frame a little way in: the very first one is often black or a fade.
        let at = if len > 0.0 { (len * 0.1).min(10.0) } else { 0.0 };
        let vf = format!("scale=-2:{height}:flags=bilinear,setsar=1,scale=out_range=full,format=yuvj420p");
        for t in [at, 0.0] {
            let mut c = tool("ffmpeg");
            // One decoder thread: there is one frame to decode, and each extra thread holds
            // frames of its own (a 4K HEVC poster took 436 MB with the default, 12 MB with one).
            c.args(["-v", "error", "-y", "-threads", "1", "-ss", &format!("{t:.3}"), "-noaccurate_seek", "-i"]).arg(&path);
            c.args(["-an", "-vf", &vf, "-frames:v", "1", "-update", "1", "-q:v", "4"]);
            let made = write_cached(&out, |part| {
                c.arg(part);
                run_capture(c).map(|_| ())
            });
            if made.is_ok() {
                let _ = std::fs::write(&len_file, len.to_string());
                return Ok((out.to_string_lossy().to_string(), len));
            }
        }
        Err("no thumbnail".into())
    })
    .await
}

/// Strip characters Windows doesn't allow in file names.
fn clean_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if "<>:\"/\\|?*".contains(c) || c.is_control() { '_' } else { c })
        .collect();
    cleaned.trim().trim_end_matches('.').to_string()
}

fn unique(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let mut candidate = dir.join(format!("{stem}.{ext}"));
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem} ({n}).{ext}"));
        n += 1;
    }
    candidate
}

/// Path for a *new* video: `<dir or source dir>/<name>.<ext>`, adding " (2)",
/// " (3)"… if that name is taken. Never returns the source path or any existing file.
#[tauri::command]
fn output_path(src: String, ext: String, name: String, dir: Option<String>) -> CmdResult<String> {
    let src = Path::new(&src);
    let dir = match dir.filter(|d| !d.is_empty() && Path::new(d).is_dir()) {
        Some(d) => PathBuf::from(d),
        None => src.parent().map(Path::to_path_buf).ok_or("bad path")?,
    };
    let mut stem = clean_name(&name);
    if stem.is_empty() {
        stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("clip").to_string() + "_edit";
    }
    Ok(will_write(unique(&dir, &stem, &ext)))
}

/// Temporary file next to the original, used when replacing it. The original is
/// only touched after this has been fully written (see `replace_original`).
#[tauri::command]
fn temp_output_path(src: String, ext: String) -> CmdResult<String> {
    let src = Path::new(&src);
    let dir = src.parent().ok_or("bad path")?;
    let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("clip");
    Ok(will_write(unique(dir, &format!("{stem}.clipster-tmp"), &ext)))
}

/// Swap a finished export in for the original: the original goes to the Recycle
/// Bin (restorable), the export takes its name and its modified date (so the clip
/// keeps its place when sorted by date). Returns the final path.
#[tauri::command]
async fn replace_original(original: String, temp: String) -> CmdResult<String> {
    blocking(move || {
        let orig = PathBuf::from(&original);
        let tmp = PathBuf::from(&temp);
        if !tmp.is_file() {
            return Err("The exported file is missing.".into());
        }
        let modified = std::fs::metadata(&orig).and_then(|m| m.modified()).ok();
        let ext = tmp.extension().and_then(|e| e.to_str()).unwrap_or("mp4").to_string();

        trash::delete(&orig).map_err(|e| {
            format!("Couldn't move the original to the Recycle Bin ({e}). Nothing was replaced; your edit is saved as {temp}")
        })?;

        // Same name as the original; if the container changed (e.g. .ts -> .mkv)
        // and that name is already taken by another file, don't overwrite it.
        let mut target = orig.with_extension(&ext);
        if target != orig && target.exists() {
            let stem = orig.file_stem().and_then(|s| s.to_str()).unwrap_or("clip").to_string();
            target = unique(orig.parent().unwrap_or(Path::new(".")), &stem, &ext);
        }
        std::fs::rename(&tmp, &target).map_err(|e| {
            format!("The original is in the Recycle Bin, but renaming the edit failed ({e}). Your edit is saved as {temp}")
        })?;
        if let Some(m) = modified {
            if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&target) {
                let _ = f.set_modified(m);
            }
        }
        Ok(target.to_string_lossy().to_string())
    })
    .await
}

/// A path that can go into a quoted command line argument for Explorer. (Windows file
/// names can't hold a quote, so only a made-up path is refused.)
fn quotable(path: &str) -> bool {
    !path.contains('"')
}

#[tauri::command]
fn reveal(path: String) {
    if !quotable(&path) {
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("explorer").raw_arg(format!("/select,\"{path}\"")).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg("-R").arg(&path).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(dir) = Path::new(&path).parent() {
            let _ = Command::new("xdg-open").arg(dir).spawn();
        }
    }
}

/// Play a saved video in the default player. Only videos: opening any other file this
/// way would run it if it were a program.
#[tauri::command]
fn open_external(path: String) {
    let p = Path::new(&path);
    if !quotable(&path) || !p.is_file() || !has_ext(p, VIDEO_EXTS) {
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("explorer").raw_arg(format!("\"{path}\"")).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(&path).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(&path).spawn();
    }
}

#[tauri::command]
fn is_file(path: String) -> bool {
    Path::new(&path).is_file()
}

#[tauri::command]
fn classify(paths: Vec<String>) -> (Vec<String>, Vec<String>) {
    let mut videos = vec![];
    let mut audio = vec![];
    for p in paths {
        let path = Path::new(&p);
        if has_ext(path, VIDEO_EXTS) {
            videos.push(p);
        } else if has_ext(path, AUDIO_EXTS) {
            audio.push(p);
        }
    }
    (videos, audio)
}

#[tauri::command]
async fn pick_video(app: AppHandle, dir: Option<String>) -> Option<String> {
    let mut d = app.dialog().file().set_title("Open video").add_filter("Videos", VIDEO_EXTS);
    if let Some(dir) = dir.filter(|d| Path::new(d).is_dir()) {
        d = d.set_directory(dir);
    }
    d.blocking_pick_file().and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
async fn pick_sounds(app: AppHandle) -> Vec<String> {
    app.dialog()
        .file()
        .set_title("Add sound effects")
        .add_filter("Audio", AUDIO_EXTS)
        .blocking_pick_files()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .map(|p| p.to_string_lossy().to_string())
        .collect()
}

#[tauri::command]
async fn pick_folder(app: AppHandle, title: Option<String>) -> Option<String> {
    app.dialog()
        .file()
        .set_title(title.unwrap_or_else(|| "Choose export folder".into()))
        .blocking_pick_folder()
        .and_then(|f| f.into_path().ok())
        .map(|p| p.to_string_lossy().to_string())
}

// ---------------------------------------------------------------------------
// One-time ffmpeg download ("video engine")
// ---------------------------------------------------------------------------

/// True when ffmpeg and ffprobe can be started.
#[tauri::command]
async fn engine_ready() -> bool {
    blocking(|| {
        let ok = |n: &str| tool(n).arg("-version").stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false);
        Ok(ok("ffmpeg") && ok("ffprobe"))
    })
    .await
    .unwrap_or(false)
}

#[derive(Clone, Serialize)]
struct EngineProgress {
    ratio: f64,
    stage: &'static str,
}

/// Download, verify (SHA-256) and unpack ffmpeg into the app's data folder.
/// Uses curl.exe and tar.exe, which ship with Windows 10 and 11.
#[tauri::command]
async fn install_engine(app: AppHandle) -> CmdResult<()> {
    blocking(move || {
        if !cfg!(windows) {
            return Err("Install ffmpeg with your package manager (e.g. brew install ffmpeg).".into());
        }
        let dir = ENGINE_DIR.get().ok_or("no data folder")?.clone();
        let parent = dir.parent().ok_or("bad data folder")?.to_path_buf();
        std::fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
        let zip = parent.join("ffmpeg-download.zip");
        let _ = std::fs::remove_file(&zip);

        let mut child = Command::new("curl.exe");
        child.args(["-L", "--fail", "--silent", "--show-error", "--retry", "3", "-o"]).arg(&zip).arg(FFMPEG_URL);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            child.creation_flags(0x0800_0000);
        }
        let mut child = child.stdin(Stdio::null()).stderr(Stdio::piped()).spawn().map_err(|e| format!("Couldn't start the download ({e})"))?;
        let status = loop {
            if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
                break st;
            }
            let got = std::fs::metadata(&zip).map(|m| m.len()).unwrap_or(0);
            let _ = app.emit("engine-progress", EngineProgress { ratio: (got as f64 / FFMPEG_BYTES as f64).min(0.99), stage: "download" });
            std::thread::sleep(std::time::Duration::from_millis(200));
        };
        if !status.success() {
            let mut err = String::new();
            if let Some(mut e) = child.stderr.take() {
                let _ = e.read_to_string(&mut err);
            }
            let _ = std::fs::remove_file(&zip);
            return Err(format!("Download failed. Check your internet connection and try again. ({})", err.trim()));
        }

        let _ = app.emit("engine-progress", EngineProgress { ratio: 1.0, stage: "verify" });
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        let mut f = std::fs::File::open(&zip).map_err(|e| e.to_string())?;
        std::io::copy(&mut f, &mut hasher).map_err(|e| e.to_string())?;
        drop(f);
        let hash = format!("{:x}", hasher.finalize());
        if hash != FFMPEG_SHA256 {
            let _ = std::fs::remove_file(&zip);
            return Err("The download was corrupted (checksum mismatch). Please try again.".into());
        }

        let _ = app.emit("engine-progress", EngineProgress { ratio: 1.0, stage: "unpack" });
        let tmp = parent.join("ffmpeg-unpacking");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        let mut t = Command::new("tar.exe");
        t.arg("-xf").arg(&zip).arg("-C").arg(&tmp);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            t.creation_flags(0x0800_0000);
        }
        run_capture(t).map_err(|e| format!("Couldn't unpack ffmpeg: {e}"))?;
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::rename(&tmp, &dir).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&zip);
        Ok(())
    })
    .await
}

// ---------------------------------------------------------------------------
// In-app updates (signed; see scripts/release.mjs)
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct UpdateInfo {
    version: String,
    notes: Option<String>,
}

#[tauri::command]
fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
async fn check_update(app: AppHandle) -> CmdResult<Option<UpdateInfo>> {
    let update = app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())?;
    Ok(update.map(|u| UpdateInfo { version: u.version.clone(), notes: u.body.clone() }))
}

#[derive(Clone, Serialize)]
struct UpdateProgress {
    downloaded: u64,
    total: Option<u64>,
}

/// Download + install the update, then restart into the new version.
#[tauri::command]
async fn install_update(app: AppHandle) -> CmdResult<()> {
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("You're already on the latest version.")?;
    let mut downloaded = 0u64;
    let app2 = app.clone();
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = app2.emit("update-progress", UpdateProgress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    app.restart();
}

fn main() {
    #[cfg(windows)]
    if std::env::args_os().nth(1).is_some_and(|a| a == "--refresh-icons") {
        icons::refresh();
        return;
    }
    // Tauri opens configured windows before the app's setup callback runs.
    let context = tauri::generate_context!();
    #[cfg(windows)]
    if let Err(error) = profile::prepare(&context.config().identifier) {
        rfd::MessageDialog::new()
            .set_title("Clipster")
            .set_level(rfd::MessageLevel::Error)
            .set_description(format!("Couldn't copy your previous settings. Your original data is safe. Close any running copies and try again.\n\n{error}"))
            .show();
        return;
    }
    let server = server::MediaServer::start().expect("failed to start local media server");
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            if let Ok(dir) = app.path().app_local_data_dir() {
                let _ = ENGINE_DIR.set(dir.join("ffmpeg"));
            }
            // Old previews go, off the main thread (the folder can hold many files).
            std::thread::spawn(|| {
                if let Ok(dir) = cache_dir() {
                    prune_cache(&dir, CACHE_MAX_AGE, CACHE_MAX_BYTES);
                }
            });
            Ok(())
        })
        .manage(AppState { server, job: Mutex::new(None), next_job: AtomicU64::new(1) })
        .invoke_handler(tauri::generate_handler![
            startup_file,
            probe,
            keyframes_near,
            detect_encoders,
            run_ffmpeg,
            cancel_ffmpeg,
            media_url,
            proxy_path,
            commit_proxy,
            filmstrip,
            waveform,
            mixed_audio,
            remove_file,
            sibling_videos,
            folder_videos,
            stat_videos,
            videos_dir,
            thumbnail,
            output_path,
            temp_output_path,
            replace_original,
            reveal,
            open_external,
            is_file,
            classify,
            pick_video,
            pick_sounds,
            pick_folder,
            engine_ready,
            install_engine,
            app_version,
            check_update,
            install_update,
        ])
        .build(context)
        .expect("error while running Clipster")
        .run(|app, event| {
            // Quitting mid-export: stop ffmpeg (on Windows it would carry on in the
            // background without us) and don't leave its half-written file behind.
            if let tauri::RunEvent::Exit = event {
                let state = app.state::<AppState>();
                let jobs = [state.job.lock().unwrap().take(), MIX_JOB.lock().unwrap().take()];
                for out in jobs.into_iter().flatten().filter_map(stop_job) {
                    let _ = std::fs::remove_file(out);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_lists_ignore_unfinished_exports_from_both_names() {
        let dir = fresh_dir("clipster-video-list-test");
        for name in ["clip.mp4", "clip.quickcut-tmp.mp4", "clip.clipster-tmp (2).mp4"] {
            std::fs::write(dir.join(name), b"video").unwrap();
        }
        let path = dir.join("clip.mp4").to_string_lossy().into_owned();
        for videos in [sibling_videos(path), folder_videos(dir.to_string_lossy().into_owned(), 10)] {
            assert_eq!(videos.len(), 1);
            assert_eq!(videos[0].name, "clip.mp4");
        }
    }

    #[test]
    fn new_video_paths_never_overwrite() {
        let dir = std::env::temp_dir().join("clipster-naming-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("clip.mp4");
        std::fs::write(&src, b"original").unwrap();
        let src_s = src.to_string_lossy().to_string();

        let p = output_path(src_s.clone(), "mp4".into(), "clip_edit".into(), None).unwrap();
        assert_eq!(Path::new(&p), dir.join("clip_edit.mp4"));
        std::fs::write(&p, b"x").unwrap();
        let p2 = output_path(src_s.clone(), "mp4".into(), "clip_edit".into(), None).unwrap();
        assert_eq!(Path::new(&p2), dir.join("clip_edit (2).mp4"));

        // Asking for the source's own name must not return the source.
        let same = output_path(src_s.clone(), "mp4".into(), "clip".into(), None).unwrap();
        assert_eq!(Path::new(&same), dir.join("clip (2).mp4"));

        // Illegal Windows characters are replaced; empty falls back to <stem>_edit.
        let bad = output_path(src_s.clone(), "mp4".into(), "a:b/c?".into(), None).unwrap();
        assert_eq!(Path::new(&bad).file_name().unwrap(), "a_b_c_.mp4");
        let empty = output_path(src_s.clone(), "mp4".into(), "  ".into(), None).unwrap();
        assert_eq!(Path::new(&empty).file_name().unwrap(), "clip_edit (2).mp4");

        let tmp = temp_output_path(src_s, "mp4".into()).unwrap();
        assert_eq!(Path::new(&tmp), dir.join("clip.clipster-tmp.mp4"));
        assert_eq!(std::fs::read(&src).unwrap(), b"original");
    }

    #[test]
    fn remove_file_only_takes_what_the_app_writes() {
        let dir = fresh_dir("clipster-remove-test");
        let src = dir.join("clip.mp4");
        std::fs::write(&src, b"original").unwrap();
        let src_s = src.to_string_lossy().to_string();

        // Not something the app is writing: stays, whatever the page asks.
        remove_file(src_s.clone());
        assert!(src.exists());

        let out = output_path(src_s.clone(), "mp4".into(), "cut".into(), None).unwrap();
        std::fs::write(&out, b"half written").unwrap();
        remove_file(out.clone());
        assert!(!Path::new(&out).exists());
        // Only once: the same name can't be used to delete a file that takes its place later.
        std::fs::write(&out, b"someone else's").unwrap();
        remove_file(out.clone());
        assert!(Path::new(&out).exists());

        let tmp = temp_output_path(src_s, "mp4".into()).unwrap();
        std::fs::write(&tmp, b"x").unwrap();
        remove_file(tmp.clone());
        assert!(!Path::new(&tmp).exists());

        let preview = cache_dir().unwrap().join("clipster-remove-test.part.mp4");
        std::fs::write(&preview, b"x").unwrap();
        remove_file(preview.to_string_lossy().to_string());
        assert!(!preview.exists());
        assert_eq!(std::fs::read(&src).unwrap(), b"original");
    }

    fn fresh_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn file_aged(dir: &Path, name: &str, len: usize, age_secs: u64) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, vec![0u8; len]).unwrap();
        let f = std::fs::OpenOptions::new().write(true).open(&p).unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(age_secs)).unwrap();
        p
    }

    #[test]
    fn cache_prunes_old_then_least_recently_used() {
        let dir = fresh_dir("clipster-prune-test");
        let day = 24 * 3600;
        let ancient = file_aged(&dir, "ancient.jpg", 10, 40 * day);
        let stale_part = file_aged(&dir, "x.1-0.part.mp4", 10, 2 * day);
        let live_part = file_aged(&dir, "y.1-1.part.mp4", 10, 60);
        let old = file_aged(&dir, "old.mp4", 600, 3 * day);
        let mid = file_aged(&dir, "mid.mp4", 600, 2 * day);
        let new = file_aged(&dir, "new.mp4", 600, day);

        prune_cache(&dir, Duration::from_secs(30 * day), 1300);
        assert!(!ancient.exists(), "unused for longer than the limit");
        assert!(!stale_part.exists(), "left over from an interrupted run");
        assert!(live_part.exists(), "may still be being written");
        assert!(!old.exists(), "least recently used goes first when over the size limit");
        assert!(mid.exists() && new.exists());

        // Using a file makes it the most recent one, and that one always stays.
        assert!(cache_hit(&mid));
        prune_cache(&dir, Duration::from_secs(30 * day), 0);
        assert!(mid.exists() && !new.exists() && !live_part.exists());
    }

    #[test]
    fn cache_files_only_appear_when_complete() {
        let dir = fresh_dir("clipster-cache-write-test");
        let out = dir.join("strip-1.jpg");

        let failed = write_cached(&out, |part| {
            std::fs::write(part, b"half").unwrap();
            Err("ffmpeg died".into())
        });
        assert!(failed.is_err() && !out.exists());
        let empty = write_cached(&out, |part| std::fs::write(part, b"").map_err(|e| e.to_string()));
        assert!(empty.is_err() && !out.exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "no partial files left behind");

        write_cached(&out, |part| {
            assert_eq!(part.extension().unwrap(), "jpg");
            std::fs::write(part, b"done").map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), b"done");
        assert!(cache_hit(&out) && !cache_hit(&dir.join("missing.jpg")));
    }

    /// The whole-video filmstrip is taken a few thumbnails at a time: it must come out the
    /// same as taking every thumbnail in one ffmpeg run, as it was done before.
    #[test]
    fn filmstrip_in_pieces_matches_one_run() {
        let dir = fresh_dir("clipster-strip-test");
        let src = dir.join("long.mp4");
        let mut c = tool("ffmpeg");
        c.args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=45"])
            .args(["-c:v", "libx264", "-preset", "ultrafast", "-g", "45", "-bf", "2"])
            .arg(&src);
        run_capture(c).expect("ffmpeg makes the test video");
        let path = src.to_string_lossy().to_string();

        for count in [24, 49, 9] {
            let got = tauri::async_runtime::block_on(filmstrip(path.clone(), None, 45.0, count, 112)).unwrap();

            let want = dir.join(format!("one-run-{count}.jpg"));
            let mut c = tool("ffmpeg");
            c.args(["-v", "error", "-y"]);
            let (mut graph, mut stack) = (String::new(), String::new());
            for i in 0..count {
                let t = (i as f64 + 0.5) * 45.0 / count as f64;
                c.args(["-ss", &format!("{t:.3}"), "-noaccurate_seek", "-i"]).arg(&src);
                graph.push_str(&format!("[{i}:V:0]trim=end_frame=1,setpts=0,scale=-2:112:flags=fast_bilinear,setsar=1[t{i}];"));
                stack.push_str(&format!("[t{i}]"));
            }
            graph.push_str(&format!("{stack}hstack=inputs={count},scale=out_range=full,format=yuvj420p"));
            c.args(["-filter_complex", &graph, "-frames:v", "1", "-update", "1", "-q:v", "5"]).arg(&want);
            run_capture(c).unwrap();

            assert!(std::fs::read(&got).unwrap() == std::fs::read(&want).unwrap(), "{count} thumbnails");
            let _ = std::fs::remove_file(&got);
        }
        let leftovers: Vec<_> = std::fs::read_dir(cache_dir().unwrap())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".nut"))
            .collect();
        assert!(leftovers.is_empty(), "the pieces are removed");
    }

    /// When a 1 kHz beep starts in `file` (seconds), and how many audio streams and channels it has.
    fn beep_and_layout(file: &Path) -> (f64, String) {
        let mut c = tool("ffmpeg");
        c.args(["-hide_banner", "-nostats", "-i"]).arg(file);
        c.args(["-map", "0:a:0", "-af", "highpass=f=600,silencedetect=n=-40dB:d=0.05", "-f", "null", "-"]);
        let out = c.output().unwrap();
        let log = String::from_utf8_lossy(&out.stderr);
        let beep = log.split("silence_end: ").nth(1).and_then(|s| s.split_whitespace().next()).and_then(|s| s.parse().ok()).unwrap_or(-1.0);
        let mut p = tool("ffprobe");
        p.args(["-v", "error", "-show_entries", "stream=codec_name,channels", "-of", "csv=p=0"]).arg(file);
        (beep, run_capture(p).unwrap().trim().replace('\n', " "))
    }

    #[test]
    fn mix_graph_levels() {
        assert_eq!(mix_graph(&[2], None), "[0:a:2]");
        assert_eq!(mix_graph(&[2], Some(&[1.0])), "[0:a:2]");
        assert_eq!(mix_graph(&[2], Some(&[0.5])), "[0:a:2]volume=0.5,");
        let g = mix_graph(&[1, 3], Some(&[1.0, 0.0]));
        assert!(g.contains("[0:a:1]aresample=async=1:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo[m0];"), "{g}");
        assert!(g.contains("channel_layouts=stereo,volume=0[m1];"), "{g}");
        assert!(g.ends_with("amix=inputs=2:duration=longest:normalize=0,"), "{g}");
    }

    /// The preview sound of a clip with several tracks: one stereo AAC track with all of them in
    /// it (a mono one too), lined up with the video even when the sound starts after the picture.
    #[test]
    fn mixed_audio_mixes_the_tracks_on_the_video_clock() {
        let dir = fresh_dir("clipster-mix-test");
        let src = dir.join("tracks.mp4");
        // Track 1: quiet 300 Hz all along. Track 2 (mono): a 1 kHz beep 1.0 s into the track,
        // which itself starts 0.5 s after the video: so 1.5 s on the video's clock.
        let mut c = tool("ffmpeg");
        c.args(["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=4"]);
        c.args(["-f", "lavfi", "-i", "sine=f=300:r=48000:d=4,volume=0.1"]);
        c.args(["-itsoffset", "0.5", "-f", "lavfi", "-i", "sine=f=1000:r=48000:d=3:samples_per_frame=48,volume='between(t,1,2)':eval=frame"]);
        c.args(["-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", "libx264", "-c:a", "aac", "-ac:a:0", "2", "-ac:a:1", "1"]);
        c.arg(&src);
        run_capture(c).expect("ffmpeg makes the test video");
        let path = src.to_string_lossy().to_string();

        let got = tauri::async_runtime::block_on(mixed_audio(path.clone(), vec![0, 1], None)).unwrap();
        let got = PathBuf::from(got);
        assert!(got.starts_with(cache_dir().unwrap()) && got.extension().unwrap() == "m4a");
        let (beep, layout) = beep_and_layout(&got);
        assert_eq!(layout, "aac,2", "one stereo AAC track");
        assert!((beep - 1.5).abs() < 0.012, "the beep plays at 1.5 s on the video's clock, got {beep}");
        // The same request is served from the cache.
        assert_eq!(tauri::async_runtime::block_on(mixed_audio(path.clone(), vec![0, 1], None)).unwrap(), got.to_string_lossy());
        // Just the second track (as for the Mix track of an old clip).
        let only = tauri::async_runtime::block_on(mixed_audio(path.clone(), vec![1], None)).unwrap();
        assert_ne!(only, got.to_string_lossy());
        assert!((beep_and_layout(Path::new(&only)).0 - 1.5).abs() < 0.012);
        // The editor's levels: the beep's track muted, so no beep; a new file, not the cached one.
        let muted = tauri::async_runtime::block_on(mixed_audio(path.clone(), vec![0, 1], Some(vec![1.0, 0.0]))).unwrap();
        assert_ne!(muted, got.to_string_lossy());
        // (Silent all through: the only "end of silence" silencedetect reports is the file's end.)
        let b = beep_and_layout(Path::new(&muted)).0;
        assert!(b < 0.0 || b > 3.9, "no beep with its track muted, got {b}");
        // A single track at half level is still that track, beep and all.
        let half = tauri::async_runtime::block_on(mixed_audio(path, vec![1], Some(vec![0.5]))).unwrap();
        assert!((beep_and_layout(Path::new(&half)).0 - 1.5).abs() < 0.012);
        for f in [got, PathBuf::from(only), PathBuf::from(muted), PathBuf::from(half)] {
            let _ = std::fs::remove_file(f);
        }
    }

    /// Opening another clip while the last one's sound is still being mixed stops that one.
    #[cfg(unix)]
    #[test]
    fn a_newer_mix_stops_the_one_before() {
        static SLOT: Mutex<Option<Job>> = Mutex::new(None);
        let sleeper = || {
            let mut c = Command::new("sleep");
            c.arg("30");
            c
        };
        let first = std::thread::spawn(move || run_job(&SLOT, 1, sleeper(), Path::new("/nonexistent")));
        while SLOT.lock().unwrap().is_none() {
            std::thread::sleep(Duration::from_millis(5));
        }
        let second = std::thread::spawn(move || {
            let mut c = Command::new("true");
            c.arg("x");
            run_job(&SLOT, 2, c, Path::new("/nonexistent"))
        });
        assert_eq!(first.join().unwrap(), Err("cancelled".to_string()));
        assert_eq!(second.join().unwrap(), Ok(()));
    }

    #[cfg(unix)]
    #[test]
    fn a_job_only_ends_its_own_wait() {
        let sleeper = |secs: &str| Command::new("sleep").arg(secs).spawn().unwrap();
        let slot = Mutex::new(Some(Job { id: 1, child: sleeper("30"), output: None }));
        assert!(poll_job(&slot, 1).is_none(), "still running");

        // A newer job takes the slot: the old wait ends as stopped and leaves the new one alone.
        let old = slot.lock().unwrap().replace(Job { id: 2, child: sleeper("0"), output: None });
        stop_job(old.unwrap());
        assert!(matches!(poll_job(&slot, 1), Some(JobEnd::Stopped)));
        let end = loop {
            if let Some(end) = poll_job(&slot, 2) {
                break end;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        assert!(matches!(end, JobEnd::Exited(s) if s.success()));

        // Cancel empties the slot.
        *slot.lock().unwrap() = Some(Job { id: 3, child: sleeper("30"), output: None });
        let job = slot.lock().unwrap().take();
        stop_job(job.unwrap());
        assert!(matches!(poll_job(&slot, 3), Some(JobEnd::Stopped)));
    }
}
