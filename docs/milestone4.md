# Milestone 4: tray app and settings

## Status: built and verified (2026-12-05)

Windows 10 19045, RTX 3060, Electron 45.4.1, bundled FFmpeg 8.1.2.

| Check | Result |
|---|---|
| Unit tests; helper build | 82 of 82 pass; builds |
| `npm run verify-app` | all checks pass |
| CLI recorder after the refactor (`verify --orphan --recorder`) | all checks pass |
| Software (libx264) capture, 720p30, 6 s | works; about 2.7 CPU-seconds against 0.5 for NVENC on a light desktop |
| Second monitor, 720p30 | records 1280x720 |
| 1440p on a 1080p monitor at 60 fps | capped to 1920x1080 |
| AMF, Quick Sync | untested; no hardware for either on this PC |

Processes while recording 720p60 with the window closed (5 s sample, light desktop):

| Process | Private working set | CPU, share of one core |
|---|---|---|
| electron (main) | 30.5 MB | 0.15% |
| electron network service | 7.0 MB | 0% |
| ffmpeg | 46.4 MB | 5.2% |
| audio-helper | 3.0 MB | 0% |
| two conhost (one per console child) | 11.4 MB | 0% |
| Total | 98.3 MB (267 MB working set) | 5.4% |

No renderer or GPU process remains. Chromium's network service cannot be removed by the switches used.

**Not verified:** the tray icon and menu by eye, rebinding the hotkey by hand, a real "Start with
Windows" entry (stubbed in tests), the microphone, sleep/wake, lock, display off, unplugging monitors,
a running game, and the notification toast.

## Use

```powershell
npm start                 # builds, then starts the app
```

Closing the window leaves the app in the tray (click the icon to reopen). Quit from the tray menu.
If `npm start` shows nothing and exits at once, check `$env:ELECTRON_RUN_AS_NODE` is not set, and
whether Clip Tool is already in the tray.

## Design

| Module | Job |
|---|---|
| `src/service/recorderService.ts` | the orchestration formerly in the CLI: lock, buffer session, supervisor, saver, pause/resume, shutdown. Used by CLI and app |
| `src/settings/` | schema, validation, migration, atomic storage |
| `src/app/controller.ts` | app behaviour without Electron: probing, planning capture, hotkey, saving, view |
| `src/app/` (rest) | Electron entry, window, tray, icons, sound, recovery, self-test |
| `src/ipc/` | contract, validation, handlers |
| `src/ui/` | preload, page, style, window script (plain HTML/CSS/TS, no libraries) |
| `src/recorder/target.ts` | monitor choice and output size |

The only new dependency is Electron. No video passes through JavaScript.

### Window security

Context isolation, sandbox, no Node integration. CSP `default-src 'none'` with own scripts and styles
only; non-file requests, navigation, new windows, webviews and permissions are refused. The preload
exposes a fixed list of requests. The main process checks the sender (the app's own top frame) and
every argument. The window cannot send paths: the folder comes from a dialog opened by the main
process, and monitors and microphones must be ones the main process offered.

### Processes

Closing the window destroys it. To reduce what stays: hardware acceleration is disabled, the GPU work
runs inside the main process (`in-process-gpu`) and no spare renderer is kept. Chromium will probably
still keep at least a network utility process. Setting `$env:CLIPTOOL_DEFAULT_CHROMIUM=1` before
`npm start` removes these three switches, for comparison.

`scripts\app-processes.ps1` lists the whole tree with private working set, working set, commit and
CPU. The PowerShell desktop helper is not used by the app. PowerShell still runs for a second or two
to list monitors at each capture start and when the window opens.

### Settings

Stored in `%APPDATA%\clip-tool\settings.json`, written to a temporary file, flushed and renamed.
A corrupt file or invalid field gives defaults plus a warning, and the old file is copied to
`settings.json.bad`. Missing fields get defaults silently.

Resolution, frame rate, clip length, bitrate, encoder, monitor and audio settings restart capture and
empty the buffer, with a message. Saves already requested are finished first.

- **Resolution:** a preset fixes the shorter side; the other follows the monitor's aspect ratio. It is
  capped at the monitor's size, and the window says so.
- **Encoder:** found by test encodes. Auto takes the first working of NVENC, AMF, Quick Sync. An
  explicit choice that fails its test stops recording with an error. Software (libx264) downloads and
  converts frames on the CPU and shows a warning while selected. The test encode uses synthetic
  frames, so for AMF and Quick Sync it does not prove that the capture path works.
- **Monitor:** remembered by its device interface path (the `\\.\DISPLAYn` name only if there is
  none). If absent, the primary is recorded and a warning shown; it is used again after the next
  capture restart once it returns.
- **Hotkey:** Electron `globalShortcut`. A new key that cannot be registered leaves the old one. The
  Pause key is not supported by Electron.
- **Microphone:** a saved device that is absent stays selected, is marked "not connected" and is
  recorded as silence until it returns.
- **Start with Windows:** a login item running the app with `--hidden`; unpackaged, it runs
  `electron.exe "<repository>" --hidden`. It is written only when the box changes.
- Additional: save sound (on) and Windows notification (off). Unpackaged apps may not be allowed to
  show notifications.

### System events and recovery

`powerMonitor` gives sleep, resume, lock and unlock; `screen` gives display added, removed and
changed. Electron has no display-off event. A powered-off display either keeps working or makes
capture fail; after the usual limited retries it gives up. Then, each time the user returns (system
idle for 60 s or more, then active), one more limited round is tried. Display changes, unlock, resume
and "Retry recording" also retry. Keyboard and mouse define "idle"; a gamepad does not.

The CLI's "nudge" for a static screen has no equivalent in the app. Milestone 2 found that
`gfxcapture` keeps delivering on this PC. On a PC where it does not, a motionless screen would be
treated as a stall.

### Notification

`audio-helper.exe --tone=ok|fail` plays a short tone and exits. It opens no window. Like any system
sound it is part of the system audio being recorded. If the helper is not built there is no sound, and
the log says so.

### Quitting and crashes

Quit finishes pending saves (limit 150 s), stops capture and removes the buffer. FFmpeg and the audio
helper are in the job object libuv creates, and the helper also watches its parent and stdin;
`verify-app` kills the main process to check this inside Electron. The next start removes leftovers.

One recorder at a time: Electron's lock for the app, plus the buffer lock shared with
`npm run record`.

Log: `%APPDATA%\clip-tool\logs\app.log` plus one older file, 2 MB each, including FFmpeg's warnings
and errors. "Open log" opens it.

## Known limits

- Holding the hotkey down may save more than one clip (not checked whether Windows auto-repeat
  reaches `globalShortcut`).
- Settings changes made during a game restart capture and run no new encoder tests; "Check ...
  again" does, and uses the GPU briefly.
- The yellow capture border stays. No clip library (milestone 5), no installer (milestone 6).

## How to test (PowerShell, from the repository folder)

Recordings show your screen and contain system sound. Close anything private and delete test clips.
Quit `npm run record` and the app before the automatic checks.

### 1. Automatic

```powershell
npm view electron version
npm install
npm test
npm run build-helper
npm run verify          # the CLI still works; the black-screen part must not be touched
npm run verify-app      # about 2 minutes
Invoke-Item logs\verify-app\ui.png
```

`verify-app` uses temporary settings, clips and buffer folders, the hotkey Ctrl+Alt+Shift+F20, no
microphone and no real startup entry. It opens the window, takes the screenshot, changes the frame
rate, saves a clip, closes the window, lists the remaining processes with memory and CPU, then kills a
second instance while it records and looks for survivors. It deletes the temporary folders.

### 2. Tray and window

```powershell
npm start
```

- Tray icon: red dot while recording. "Stop recording" gives a grey ring; Win+L and unlock shows
  paused, then recording. Tooltip and first menu line match.
- Close the window, wait 15 s, then in a second PowerShell window:
  `powershell -ExecutionPolicy Bypass -File scripts\app-processes.ps1`. Expect no `renderer`
  process. Note the totals; repeat with `$env:CLIPTOOL_DEFAULT_CHROMIUM=1` for comparison.
- Start `npm start` again: no second instance; the first one's window opens.

### 3. Saving and hotkey

- If a warning says Alt+F10 is taken, change it in the window (or in the NVIDIA overlay).
- In a full-screen game or video, press the hotkey: a sound, no focus change, a new file in
  `Videos\Clips`. Try three quick presses, and one long press (note how many files).
- Try to rebind to a key another program holds: warning, old key still works.

### 4. Settings

- Change each setting; capture settings announce the reset. Quit and restart: all kept.
- Choose AMF: an error, no recording. Choose Auto: recording resumes.
- Choose Software: warning shown; save a clip, check it plays, then switch back.
- Choose 1440p on a 1080p monitor: "capped" shown; check with `npm run analyze -- <clip>`.
- Choose the second monitor, save, check the picture. Unplug it: warning, primary recorded. Replug.
- Choose a microphone only if you want it recorded; unplug it and look for the warning.
- Change the clips folder; save; the file lands there.
- Corrupt the file and restart (quit the app first):
  `Set-Content "$env:APPDATA\clip-tool\settings.json" "{ broken"`. Expect defaults and a warning.

### 5. Start with Windows

Tick the box, then:

```powershell
Get-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Run
```

Expect an entry running `electron.exe` with the quoted repository path and `--hidden`. Sign out and
in: tray icon, no window, recording. Untick; the entry disappears.

### 6. Events and failures

- Sleep and wake; turn the displays off for a few minutes and return; change the resolution. The
  tray should return to recording each time and a save should work.
- `Get-Process ffmpeg | Stop-Process`: restarts.
- With `npm run record` running, `npm start` reports that another recorder is running (and the other
  way round, the CLI refuses).
- `Stop-Process -Name electron -Force`, wait 3 s:
  `Get-Process ffmpeg, audio-helper, electron -ErrorAction SilentlyContinue` shows nothing.
- Press the hotkey and immediately Quit: the clip is still written.

### Clean up

Delete test clips from your clips folder. `logs\verify-app\` holds a screenshot and logs.
