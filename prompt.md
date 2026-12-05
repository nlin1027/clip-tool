# Build a lightweight game clipping app for Windows

## Goal
Build a desktop app, similar to Medal's instant replay, that keeps a rolling buffer of my screen and, when I press a hotkey, saves the last N seconds as an MP4 into a folder I choose. I can then browse, play and rename clips inside the app.

**Top priority: minimal impact on game performance.** When this conflicts with features or convenience, performance wins.

## Platform and stack
- Windows 10 and 11, 64-bit.
- Electron with TypeScript for the app and UI. Use whatever UI library keeps it simple.
- FFmpeg as a separate child process for capture, encoding and muxing. Bundle a known version (8.1 or later) and document its license.
- Do NOT record with Electron's `desktopCapturer` + `MediaRecorder`. No video frames should pass through JavaScript.
- Do NOT inject into or hook game processes (anti-cheat risk).

## Performance requirements
- Frames stay on the GPU from capture through scaling and encoding. No raw-frame readback to system memory.
- Use hardware H.264 encoding: NVENC, AMF or Quick Sync. Detect which one works by running a short test encode, not just by listing encoders.
- 720p output must be downscaled on the GPU. Evaluate, in order: FFmpeg `gfxcapture` (Windows Graphics Capture, with built-in scaling), then `ddagrab` + `scale_d3d11`. Check the bundled build's filter help for exact options. Test on real hardware, since availability and driver behaviour vary.
- Never fall back to CPU scaling or software encoding silently. Show a warning and make software mode opt-in.
- When the window is closed to the tray, destroy the renderer window so only the main process, FFmpeg and any audio helper remain.

## Recording and saving
- Rolling buffer made of short segments (1 to 2 s, MPEG-TS) in a temp folder, with keyframes aligned to segment boundaries. Delete old segments as new ones arrive.
- On hotkey: save the last N seconds, including the moment the key was pressed, by joining segments with stream copy (no re-encode) into an MP4. Recording continues without a gap.
- Clip length may be off by up to one segment. If less than N seconds is buffered, save what exists.
- Write to a temporary file first, then rename, so a failed save never leaves a broken clip.
- Notify me with a short sound or notification that does not steal focus from the game.
- Clean up leftover segments on startup and exit.
- Restart capture automatically after FFmpeg crashes, display or resolution changes, sleep/wake, or a lost capture session. Limit retries and show the error.

## Audio
- Capture system audio, with an optional microphone, each with its own on/off setting.
- Mainline FFmpeg has no native WASAPI loopback input. Do not depend on "Stereo Mix" or a virtual audio device. Propose a solution (for example a small native WASAPI helper that pipes PCM to FFmpeg) and explain the tradeoffs before building it.
- Audio and video must stay in sync over a session of several hours, including during silence.
- Later, not in v1: capturing only the game's audio, and separate audio tracks.

## Settings (all configurable in the app, saved between launches)
| Setting | Default | Options |
|---|---|---|
| Resolution | 720p | 720p, 1080p, 1440p, native |
| Frame rate | 30 | 30, 60 |
| Clip length | 60 s | 15 s to 10 min |
| Video bitrate | 5 Mbps | adjustable; show estimated clip size |
| Encoder | Auto | Auto, NVENC, AMF, Quick Sync, Software |
| Monitor | Primary | any connected monitor |
| Clips folder | `Videos\Clips` | folder picker |
| Save-clip hotkey | Alt+F10 | rebindable; warn if registration fails |
| System audio | On | on, off |
| Microphone | Off | off, or choose a device |
| Start with Windows | Off | on, off |
| Start recording on launch | On | on, off |

Keep the source aspect ratio when scaling. Changing a capture setting restarts the recorder cleanly and tells me the buffer was reset.

## Clip library
- Grid of the clips in the chosen folder: thumbnail, name, date, duration, size. Newest first, with search by name.
- Play clips inside the app, with seeking.
- Rename inline. **Renaming in the app renames the actual file on disk.**
  - Reject characters and reserved names that Windows does not allow.
  - Never overwrite an existing file.
  - Keep the `.mp4` extension.
  - Release the video player's hold on the file before renaming.
  - Show a clear error if the file is locked.
- The folder is the source of truth: files added, renamed or deleted outside the app show up correctly.
- Delete (to the Recycle Bin, with confirmation) and "Show in Explorer".
- Generate thumbnails lazily, cache them outside the clips folder, and avoid heavy work while recording.
- Changing the clips folder does not move existing clips.
- Default file name: `Clip YYYY-MM-DD HH-mm-ss.mp4`.

## Architecture
- Keep the recorder, buffer, settings, library and UI in separate modules.
- Use `contextIsolation`, no Node integration in the renderer, and a narrow typed IPC interface. Validate file paths in the main process.
- Run only one instance of the app.
- Tray menu: start/stop recording, save clip, open app, quit. Show clearly whether it is recording.
- Write a log file that includes FFmpeg's errors.

## Milestones
Stop after each one, tell me how to test it, and wait for me.
1. **Capture spike (no UI):** a script that records 720p30 with hardware encoding and GPU scaling. Report the exact pipeline used and its CPU and GPU use. Do not continue until this works.
2. Rolling buffer and hotkey save, video only.
3. Audio.
4. Electron tray app and settings.
5. Clip library, playback and rename.
6. Packaging into a Windows installer, plus a README.

## Done means
- A saved clip plays in the app and in common Windows players, at the chosen resolution and frame rate, with synced audio.
- Settings survive a restart.
- Saving several clips in quick succession works.
- Automated tests cover segment selection, filename validation and rename collisions.
- A performance test procedure using PresentMon or CapFrameX compares average FPS and 1% lows with recording off and on. Target: under 5% average FPS loss. Report real measurements, and never claim a result you have not measured.

## How to work
Before writing code, read this whole document, then give me a short plan and any questions. If something here is technically wrong or won't work on my hardware, say so and propose an alternative instead of working around it quietly.