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

The UI scripts (`test/ui-*.mjs`) share `test/harness.mjs`: the real frontend with a mock Tauri bridge that runs real ffmpeg, served under the app's Content-Security-Policy (from `tauri.conf.json`). A script fails if a step times out, a `check` fails, or the page logs an error, which includes anything the policy blocks. They write their screenshots to `/tmp/clipster-demo/shots`.

### Building on macOS for Windows

```sh
brew install llvm lld nsis
cargo install --locked cargo-xwin
rustup target add x86_64-pc-windows-msvc
```

### The icon

`src-tauri/icons/icon.svg` is the app icon. Sizes up to 64px in `icon.ico` are drawn from `icon-small.svg`, which has a larger, simpler mark. The PNG, ICO and ICNS files are exported from these two.

### The old name

Clipster now uses `clipster.exe`, `com.clipster.app`, `Clipster-previews` and `.clipster-tmp`. The remaining references support earlier installations and downloads.

- Windows upgrades keep the existing install directory, which can still be named `QuickCut`. The installer recognizes the old registry entries and shortcuts from QuickCut 1.5.3 and the `quickcut.exe` used through Clipster 1.10.0. It updates links, pins and file associations and removes the old executable.
- Before the first WebView opens, Clipster copies the profile and FFmpeg from `%LOCALAPPDATA%\com.quickcut.app` to `%LOCALAPPDATA%\com.clipster.app`. It leaves the source intact. The frontend imports `qc.settings`, `qc.library` and `qc.recent` only when the corresponding Clipster keys are missing.
- Video lists ignore unfinished `.quickcut-tmp` exports. Previews regenerate in the new cache.
- The Windows workflow downloads the original installers to test these migrations. The Rust and UI tests also use legacy filenames, storage keys and a release URL.
- Releases still include `QuickCut-Setup.exe` for old download links. The repository is still `NoahHendrickson/quickcut`, so the download, update, FFmpeg and publishing URLs use that path. Releases use the existing signing key at `~/.tauri/quickcut.key` so installed apps can verify updates.

### Releasing an update

```sh
node scripts/release.mjs 1.1.0 "What changed"
```

This bumps the version, runs the tests, builds and signs the installer, and publishes a GitHub release with `latest.json`, which installed apps check for updates.

The update signing key lives at `~/.tauri/quickcut.key` and must never be committed. **Back it up**: without it, installed copies can't verify new updates and would need a manual reinstall.

## Licenses

Clipster downloads a GPL build of [FFmpeg](https://ffmpeg.org) ([BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds), source: [FFmpeg release/8.1](https://github.com/FFmpeg/FFmpeg/tree/release/8.1)). Cinnabar Interface and Cinnabar Interface Mono fonts (modified versions of Geist and Inter): SIL Open Font License (`src/fonts/LICENSE.txt`). Icons: [Hugeicons](https://hugeicons.com) free set (MIT).
