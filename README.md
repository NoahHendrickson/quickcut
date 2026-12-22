# Clipster

A small, fast Windows video editor for clips: trim, split, speed (slow-mo or speed-up), zoom, sound effects and volume. Trims and splits keep your original quality bit for bit.

**[Download for Windows](https://github.com/NoahHendrickson/quickcut/releases/latest/download/Clipster-Setup.exe)** (Windows 10/11, 64-bit)

![Clipster](screenshots/71-loop.png)

## Two modes

The file name and its details are in the window's title bar, and one bar of controls is docked along the bottom, below the video. In full screen it lies over the bottom of the picture and slides away after a moment without mouse movement (like an auto-hiding Dock): play, ±5 / ±10 s, **...** (frame steps), volume, the seek bar, **Loop** (replays what you just watched, up to the playhead; drag its two yellow ends on the seek bar to adjust), playback speed, **Edit**, **Trim** and full screen (or press F, or double-click the video).

- **Watch**: a clean player for investigating clips. Step frame by frame (hold ← → to keep going), play at any speed from 0.1× to 16×, loop an A–B section, and scroll on the video to zoom into the picture. **Trim** right from the player: it starts with what you've played, from the beginning to the playhead; drag the two handles on the seek bar or move either end a second at a time (**−1s** / **+1s**), play the selection to check it, and save. It's lossless by default, with an optional exact start. The arrow next to **Save** can save it **for Discord** instead: pick your plan once (Free, Nitro Basic or Nitro) and every trim becomes an MP4 that plays in the chat (AV1 and HEVC clips often show up as a plain file), at the best quality that fits that plan's upload limit, in its own `_discord` file.
- **Clips**: go through the other videos in the same folder. Swipe sideways on the video (two fingers on a touchpad, or a finger on a touch screen), click the arrow that appears near either edge, or press PgUp / PgDn: the next clip slides in and starts playing. The clips button in the bar (or C) opens a tray with every clip in the folder, in name order, with the open one marked.
- **Split** (or press P): turn one video into several. Choose a number of equal parts, or a length per part (`2h`, `30m`, `1:30:00`; the last part gets what's left). The dialog lists every part, then saves them as new videos next to the original, losslessly.
- **Edit**: one row per effect: Trim, Amplitude, Zoom, Speed, Freeze (hold a frame for a few seconds, then carry on; press H) and Sounds. Each row shows its controls on the left (exact times, amounts, the zoom centre in pixels…) lined up with its lane on the timeline, where you can also drag things directly. Switching from Watch with a loop set starts your trim on that loop.

## Install

1. Run `Clipster-Setup.exe`. It installs for your user only (no admin prompt).
2. Windows SmartScreen may say "Windows protected your PC" because the app isn't code-signed with a paid certificate: click **More info → Run anyway**.
3. On first launch Clipster downloads its video engine (ffmpeg, 78 MB, checksum-verified) once.

Clipster checks for updates when it starts. When there's a new version, a **New version available** card appears in the top right of the home screen: **Update** downloads, installs and restarts. With a video open, the update icon with a green dot in the player bar opens the same card, so it never covers the video on its own. Updates are signed; the app refuses any update not signed with the project's key.

## Quality

| Edit | What happens | Quality |
|---|---|---|
| Trim / split | Video and audio stream-copied | Bit-for-bit identical |
| Sound effects / volume | Video copied, audio remixed | Video untouched |
| Speed change (slow-mo or speed-up) / zoom / freeze frame / exact start | Re-encoded on your GPU (NVIDIA/AMD/Intel) or CPU | Visually lossless; 10-bit/HDR stays 10-bit |
| Trim for Discord | Copied when it's H.264 already and fits; else re-encoded to 8-bit H.264 | Up to 1440p 60 fps; a long clip on a small plan gets a smaller picture instead of a blocky one (`discordTarget` in `src/ffargs.js`) |
| Several audio tracks (game, mic, ...) | Mixed into one AAC track (video still copied); Advanced > Keep audio tracks separate keeps them as they are | Video untouched |

A clip that already has a track named "Mix" next to others (older Clipster and recorder exports) uses just that track for the preview, the waveform and the mixed export, so nothing is heard twice. `soundTracks` in `src/ffargs.js` makes that choice for all of them.

In the editor, the Amplitude row of such a clip has a **Mix / Separate** choice. Separate plays and exports the tracks the Mix was made from (for a rewind recording: Game, PC sounds and Mic) instead, each in its own row under Amplitude with its own volume, so you can mute or turn down one of them. A video with several tracks and no Mix track shows those rows straight away. `heardTracks` in `src/ffargs.js` turns the choice into the tracks and levels that the preview, the export and the waveform use.

## Development

Tauri 2 (Rust) + plain HTML/JS UI, driving ffmpeg.

- `src/ffargs.js`: all ffmpeg command building (pure, unit-tested)
- `src/app.js`, `src/index.html`, `src/style.css`: the UI
- `src-tauri/src/main.rs`: commands (probe, keyframes, thumbnails, waveform, mixed preview sound, export runner, ffmpeg setup, updates)
- `src-tauri/src/server.rs`: localhost range-request server that streams big videos to the preview

The webview's `<video>` only plays a file's first audio track. For a file with several, `mixed_audio` mixes them into a small audio-only `.m4a` in the preview cache, and the hidden `#mix-audio` element plays it while the video plays muted. It follows the video's play, pause, seek and speed, and the frame loop jumps it back whenever it is more than 40 ms off. Until the file is ready, the video plays its own first track.

```sh
npm install
npm test                      # ffmpeg end-to-end tests (incl. A/V sync, lossless splits, zoom) + Rust tests
npm run test:ui               # every UI flow in headless Chrome (needs Google Chrome installed)
node test/run-ui.mjs flow     # just one of them: test/ui-flow.mjs
```

The UI scripts (`test/ui-*.mjs`) share `test/harness.mjs`: the real frontend with a mock Tauri bridge that runs real ffmpeg, served under the app's Content-Security-Policy (from `tauri.conf.json`). A script fails if a step times out, a `check` fails, or the page logs an error, which includes anything the policy blocks. They write their screenshots to `/tmp/qc-demo/shots`.

### Building on macOS for Windows

```sh
brew install llvm lld nsis
cargo install --locked cargo-xwin
rustup target add x86_64-pc-windows-msvc
```

### The icon

`src-tauri/icons/icon.svg` is the app icon. Sizes up to 64px in `icon.ico` are drawn from `icon-small.svg`, which has a larger, simpler mark. The PNG, ICO and ICNS files are exported from these two.

### The old name

Clipster was called QuickCut up to 1.5.3. These keep the old name on purpose, so installed copies keep their settings and keep updating: the app's identifier (`com.quickcut.app`), `quickcut.exe`, the preview cache folder, the `.quickcut-tmp` marker on unfinished exports, the signing key and this repo. `src-tauri/windows/hooks.nsh` turns an installed QuickCut into Clipster when it updates; `.github/workflows/installer-upgrade.yml` tests that on Windows.

### Releasing an update

```sh
node scripts/release.mjs 1.1.0 "What changed"
```

This bumps the version, runs the tests, builds and signs the installer, and publishes a GitHub release with `latest.json`, which installed apps check for updates.

The update signing key lives at `~/.tauri/quickcut.key` and must never be committed. **Back it up**: without it, installed copies can't verify new updates and would need a manual reinstall.

### Website

`site/` is Clipster's website, published with GitHub Pages at https://noahhendrickson.github.io/quickcut/. The hero is the owner's Figma design (QuickCut UI kit, Website page); below it, sections that show playback, trimming, looping, splitting and the editor at work, then facts, install steps and a closing download button. It's plain HTML and CSS with no build step and one small inline script (it plays the video once it scrolls into view, unless the viewer prefers reduced motion), and it loads nothing from other sites. Its download buttons use `releases/latest/download/Clipster-Setup.exe`, so a new release needs no change to the page.

`.github/workflows/pages.yml` runs `node scripts/check-site.mjs` on pull requests that touch the site (every file it refers to exists, and every download button points at the installer), and publishes `site/` when it changes on `main`.

To turn it on (once):

1. In the repo's **Settings → Pages**, set **Build and deployment → Source** to **GitHub Actions**. Nothing else there needs changing, and no custom domain is needed.
2. Run **Actions → Website → Run workflow** on `main` (or push a change to `site/`). If the workflow already ran on `main` before step 1, its publish step failed: re-run it.
3. Optional: under the repo's **About**, set **Website** to the address above, so it shows on the repo page.

To preview locally: `python3 -m http.server -d site`, then open http://localhost:8000.

The hero's window shows a still from the owner's Destiny 2 clip. The playback section plays 7 seconds of that clip at its original 2560×1440 and 120 fps, muted and looping: AV1 (`site/video/clip-av1.mp4`, 24 MB) with an H.264 fallback at the same size and frame rate (`clip-h264.mp4`, 37 MB). The trim, loop, split and editor sections each play a short recording of the real app editing that clip (`site/video/demo-*.mp4`, H.264, 1440×916, 0.4 to 6 MB, with a mid-edit poster). They were recorded from the frontend running in the UI-test harness (`test/harness.mjs`), frame by frame on a virtual clock at 2× pixel density with a drawn cursor, the way the owner's portfolio records its Clipster clips. Each one ends with the cursor back where it started and dissolves into its first frames, so it repeats without a jump. Only the video most on screen plays, from its start; nothing loads until it scrolls into view, and viewers who prefer reduced motion see the posters and download no video. Destiny 2 is © Bungie and used with the owner's OK, credited in the footer. `site/fonts/` holds Cinnabar Interface cut down to Latin characters (`pyftsubset`, from fontTools), under the same license as `src/fonts/`.

## Licenses

Clipster downloads a GPL build of [FFmpeg](https://ffmpeg.org) ([BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds), source: [FFmpeg release/8.1](https://github.com/FFmpeg/FFmpeg/tree/release/8.1)). Cinnabar Interface and Cinnabar Interface Mono fonts (modified versions of Geist and Inter): SIL Open Font License (`src/fonts/LICENSE.txt`). Icons: [Hugeicons](https://hugeicons.com) free set (MIT).
