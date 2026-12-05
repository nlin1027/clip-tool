# Milestone 2: rolling buffer and hotkey save (video only)

## Status: built and verified (2026-12-05)

Windows 10 19045, RTX 3060, bundled FFmpeg 8.1.2.

| Check | Result |
|---|---|
| Unit tests | 44 of 44 pass |
| FFmpeg after its parent Node process is killed | ends with it |
| Three saves 0.2 s apart (15 s clips) | three files, 15.00 s, 450 frames, continuous timestamps, faststart, decode cleanly |
| FFmpeg killed while recording | restarted; the next save spans the restart (14.97 s, largest frame spacing 72 ms) |
| Static screen (black window, cursor hidden), no nudges | 12 segments in 12 s: `gfxcapture` keeps delivering |
| Registered hotkey (synthetic Ctrl+Alt+Shift+F23) | saves; a window shown 0.3 s before the press is in the clip, which ends about 0.9 s after the press |
| Default Alt+F10 | registered without warning |
| Second instance | refused |
| Cost over 60 s of 720p30 on a light desktop | FFmpeg 4.6% of one core, 81 MB; Node about 0%, 36 MB; helper about 0%, 68 MB |
| Temp buffer and clips folder after quit | no leftovers |

**Not verified:** pressing the physical Alt+F10, hearing the notification sound, display or resolution
changes, sleep/wake, lock/unlock, display off, giving up after repeated failures on real hardware, a
running game (including exclusive fullscreen or one run as administrator), long sessions, and playback
in Windows players.

## Use

```powershell
npm run record
npm run record -- --length=90 --fps=60 --resolution=1080p --bitrate=8M --hotkey=Ctrl+Alt+F10 --folder="D:\Clips"
```

| Flag | Default | Values |
|---|---|---|
| `--length` | 60 | 15 s to 10 min (`90`, `90s`, `5m`) |
| `--fps` | 30 | 30, 60 |
| `--resolution` | 720p | 720p, 1080p, 1440p, native |
| `--bitrate` | 5000 | kbit/s (`8M` also works), 500k to 100M |
| `--folder` | Videos known folder + `\Clips` | any folder |
| `--hotkey` | Alt+F10 | e.g. `Ctrl+Alt+F10`, `F9` |
| `--no-sound` | | no notification sound |

While running, type `save`, `status`, `restart` or `quit`. Ctrl+C quits cleanly; a second Ctrl+C
leaves at once. Closing the input (end of a pipe) also quits.

The NVIDIA overlay uses Alt+F10 by default. If registration fails the recorder says so; change the
key in the overlay or pass `--hotkey`.

## Design

| Module | Job |
|---|---|
| `src/recorder/captureRun.ts` | one FFmpeg process writing the buffer |
| `src/buffer/` | segment list parsing, retention and pinning, selection, temp folders |
| `src/saver/` | file names, waiting for the right segment, joining and publishing |
| `src/supervisor/` | restart, backoff and stall policy |
| `src/platform/`, `scripts/win-helper.ps1` | hotkey, system events, sound (`Desktop` interface), single instance |
| `src/cli/` | options and the command-line program |

No video passes through JavaScript: Node only reads segment names and times.

### Buffer

The milestone 1 pipeline feeds FFmpeg's segment muxer: 1 s MPEG-TS files with a forced IDR at each
boundary. `-segment_list pipe:1` reports each finished segment on stdout. The newest
`length + 5` seconds are kept; older files are deleted as segments arrive. Segments that a save needs
are pinned until it has finished. At 5 Mbit/s a 60 s buffer is about 41 MB, 10 min about 380 MB.

### Saving

1. At the press, everything buffered is pinned.
2. The recorder waits for the first segment reaching the press time plus 0.5 s. Press time is mapped
   to video time using the smallest observed delay between a segment's end and its announcement.
3. It walks back until `length` seconds are collected, so a clip should be `length` to `length + 1` s
   and end up to about 1.5 s after the press.
4. FFmpeg's concat demuxer stream-copies to `.cliptool-<random>.partial` in the clips folder with
   faststart. The finished file is hard-linked to `Clip YYYY-MM-DD HH-mm-ss.mp4` (` (2)` and so on if
   taken), which cannot overwrite. File systems without hard links use check-then-rename.

Joins run one at a time. Recording is a separate process and is not interrupted. The wait is capped at
8 s; if capture delivers nothing by then, what exists is saved with a warning.

### Restarts

- **FFmpeg exits:** retry after 0.5, 1, 2, 5, 10 s, then give up, show and log the error. 20 s of
  healthy recording resets the count. After giving up, `restart`, a display change, unlock or wake
  tries again. The buffer survives restarts; gaps up to 30 s are cut out of a clip. The unfinished
  segment of a crashed run is kept if it holds data.
- **Stall:** no finished segment for 10 s (15 s at start-up) means the capture is lost; it is
  restarted and counts as a failure.
- **Display change:** restarted 2 s after the last notification, which re-resolves the primary
  monitor. With `--resolution=native`, footage of another size is not joined.
- **Sleep:** capture stops, and footage from before the sleep is never joined to footage after it. A
  jump of the system clock over 20 s is treated the same way.
- **Lock and display off:** capture pauses, so these do not use up retries.

### Static screens

`gfxcapture` kept producing segments on a motionless screen on this PC. A fallback remains in case it
does not elsewhere: after 1.6 s without a segment the helper "nudges" by changing the opacity of a
1x1, practically invisible, click-through, never-focused window; only silence despite that counts as a
stall. A save never waits more than 8 s.

### No orphaned processes

- libuv (inside Node) puts non-detached children in a job object that Windows closes when Node dies,
  however it dies. `npm run verify -- --orphan` checks that FFmpeg ends with it.
- The helper also exits when its stdin closes or the parent process ends.
- `npm run record` puts npm and cmd above Node. Killing only those can leave Node (and so FFmpeg)
  running; `node dist\src\cli\record.js` avoids the layers.

### Temp files

The buffer is `%TEMP%\clip-tool-buffer\session-<random>`, with a marker file. A named pipe allows one
instance. Exit removes the session folder; the next start removes leftovers. Only folders with a valid
marker (or empty ones with the exact name pattern) are touched, only files matching the app's own
names are deleted, nothing is recursive, and a folder written in the last 3 s is left alone. A
half-written clip is removed only if a journal in the session folder names it.

### Helper and log

`scripts/win-helper.ps1` blocks in a Windows message loop; there is no polling. `status` (and one line
10 s after start) reports its memory and CPU time. It uses about 68 MB of RAM and no measurable CPU
while idle. Electron can replace it through the `Desktop` interface.

The log is `logs\recorder.log` plus one older file, 2 MB each, with FFmpeg's warnings and errors.

## Known limits

- No audio, UI or saved settings (later milestones). Primary monitor only. NVENC verified in
  milestone 1; AMF untested; QSV not implemented.
- The encoder is detected once per start.
- The yellow capture border stays.
- A save after a restart can be shorter than requested or contain a cut where the gap was; its timing
  at the salvaged segment is estimated and may show a brief freeze or jump.
- Effects not yet known: behaviour in exclusive fullscreen, HDR, hours-long sessions, modern
  standby.
- No FPS-loss measurement in a game yet.

## How to test (PowerShell, from the repository folder)

Recordings show your screen. Delete test clips afterwards.

### 1. Build, unit tests, automatic hardware checks

```powershell
npm install
npm test
npm run verify
```

`verify` kills a recording process and looks for a surviving FFmpeg; covers the primary monitor with a
black window for about 45 s to test the static case (**do not touch mouse or keyboard**); then runs
the recorder with three quick saves, kills FFmpeg, saves again and checks the files. It deletes what
it records. Quit any running recorder first.

### 2. Clip length and continuity

Start a visible clock or stopwatch on the primary monitor, then:

```powershell
npm run record -- --length=20 --folder="$env:TEMP\clip-test"
```

After 30 s press Alt+F10 (or the key you chose) with the stopwatch visible, and note the reading.
Expect a sound, no focus change and a `saved:` line. Then:

```powershell
$f = (Get-ChildItem "$env:TEMP\clip-test\*.mp4" | Sort-Object LastWriteTime | Select-Object -Last 1).FullName
npm run analyze -- $f
Invoke-Item $f
```

Expect 1280x720, 30 fps, 20 to 21 s, keyframe intervals of 1.0, the stopwatch running without jumps,
and the noted reading visible near the end.

### 3. Quick successive saves

Press the hotkey three times within two seconds, then once more 5 s later. Expect four files, the
same-second ones suffixed ` (2)`, ` (3)`, each playable.

### 4. Recovery from a killed FFmpeg

With the recorder running for 30 s, in a second PowerShell window:

```powershell
Get-Process ffmpeg | Stop-Process
Start-Sleep 5; Get-Process ffmpeg      # a new process id
```

The recorder should log the failure and a retry. Save about 10 s later: the clip should hold footage
from both sides, with a short cut.

### 5. Parent killed

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*record.js*' |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep 3
Get-Process ffmpeg -ErrorAction SilentlyContinue    # expect nothing
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object CommandLine -like '*win-helper*'   # expect nothing
```

Start the recorder again: it should remove the leftover buffer (if the kill was under 3 s earlier it
warns and removes it next time). Also try closing the recorder's console window.

### 6. Other checks

- Start a second recorder: it must refuse.
- Leave Alt+F10 to the NVIDIA overlay: expect the registration warning.
- Type `status`: note the helper's memory and CPU time, wait a minute, type it again. CPU time should
  barely move. Task Manager should show no steady CPU for that `powershell.exe`.
- Leave the screen untouched for two minutes, then save. No restarts should appear in the log.
- At your discretion: change resolution, lock and unlock, sleep and wake, turn the display off; after
  each, `status` should return to `recording` and a save should work.
- Play a game and save during it.

### Clean up

```powershell
Remove-Item "$env:TEMP\clip-test\*.mp4"
```
