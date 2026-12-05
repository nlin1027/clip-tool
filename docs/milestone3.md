# Milestone 3: audio

## Status: built and verified (2026-12-05)

Windows 10 19045, RTX 3060, MinGW g++ 13.2.0, bundled FFmpeg 8.1.2, default Realtek-class output.

| Check | Result |
|---|---|
| Unit tests; helper build | 58 of 58 pass; compiles without warnings |
| Helper self-test (simulated hour at +/-200 ppm drift) | passes; error stays near 20 samples (0.4 ms) |
| 15 s clip on a silent system | AAC 48 kHz stereo, digital silence, audio within 3 ms of video length, continuous 30 fps |
| 440 Hz tone across segment boundaries | no dropouts, no jumps |
| Helper killed while recording | capture and helper restart; next clip has audio, lengths within 13 ms |
| Parent killed | FFmpeg and the helper end with it |
| `--system-audio=off` | no audio track, no helper process |
| A/V offset, 3 measurements over 70 s | medians 11.4, 19.8, 15.4 ms (sound late); test signal accuracy about +/-20 ms |
| Cost over 45 s of 720p30 | helper 0.00% of a core (below timer resolution), 10 MB; FFmpeg 5.1% of a core, 85 MB |

**Not verified:** the microphone (never recorded in testing), long-run drift (the 70 s span is far too
short to judge it; run the two-hour check below), default-device switching, device unplugging,
Bluetooth devices, a running game, and playback in Windows players.

An early run failed the tone check and showed sound in the "silent" clip because a video was playing
on the PC; with it paused, both passed.

## Use

```powershell
npm run build-helper                      # needs MinGW-w64 g++; set $env:CXX to override
npm run record                            # system audio on, microphone off
npm run record -- --mic=default
npm run record -- --list-devices          # capture devices and their ids
npm run record -- "--mic={0.0.1.00000000}.{...}" --system-audio=off
```

| Flag | Default | Values |
|---|---|---|
| `--system-audio` | on | on, off |
| `--mic` | off | off, default, a device id (quote it in PowerShell) |
| `--av-offset-ms` | 0 | -2000 to 2000; positive delays the sound |
| `--list-devices` | | lists capture devices and exits |

With both sources off, no helper is started and recording and saving work as in milestone 2. If audio
is on and the helper is not built, the recorder refuses to start and says so.

## Why a native helper

Mainline FFmpeg has no WASAPI loopback input. The alternatives were "Stereo Mix" or a virtual device
(rejected by the spec) or a third-party FFmpeg build. The cost of the helper: a C++ compiler is needed
to build it, and it is one more process to supervise.

## Design

| File | Job |
|---|---|
| `native/audio-helper.cpp` | capture, device handling, pacing, named pipe |
| `native/timeline.h` | placement of samples, drift correction, mixing (no Windows calls; self-test) |
| `native/stimulus.cpp` | quiet test signal: flash plus beep, or a steady tone |
| `src/audio/` | helper process, message parsing, health, analysis maths |

Output is one stereo 48 kHz s16le stream, encoded by FFmpeg as AAC at 160 kbit/s. The helper writes
it into a named pipe that FFmpeg opens as an input. No audio passes through JavaScript.

### Capture and continuity

- Sample `n` of the stream belongs to time `T0 + n/48000` on the performance counter. The helper
  emits up to "now minus 70 ms" every 10 to 16 ms; positions no device filled are zeros, so silence
  and missing devices need no special case.
- Windows converts each device to 48 kHz stereo float (`AUTOCONVERTPCM`), which covers other rates,
  channel counts and formats.
- Each packet's WASAPI timestamp says where it belongs. Small errors (device clock drift) are removed
  by cubic resampling of at most 0.2%; errors over 40 ms (silence, glitches) cause a jump.
- Sources are summed in float and clipped.
- Once a second the helper checks for a changed default device and reopens a missing one. A lost
  device gives one warning and silence until it returns. This is polling, not
  `IMMNotificationClient`: simpler, at the cost of up to about 1 s of silence on a switch.
- The mixing thread and pipe writer ask for MMCSS "Audio" priority. Waits block; there is no spin.

### Synchronisation

FFmpeg is not assumed to line the two inputs up.

- Audio: the recorder picks a wall-clock time `T0` and passes it to the helper, which converts it to
  the performance counter. Raw PCM timestamps in FFmpeg are then exactly seconds since `T0`.
- Video: `setpts` after `gfxcapture` shifts every frame by one constant, chosen as the smallest
  `wall clock - T0 - timestamp` over the first 30 frames. Capture spacing is kept, and it does not
  matter what time origin `gfxcapture` uses (not checked: the source could not be fetched).
- `-use_wallclock_as_timestamps` was rejected: it stamps audio when FFmpeg reads it, so buffering and
  scheduling jitter would become sync error.

Limits of this:

- The measured offset (about 15 ms) is inside the test's accuracy. `--av-offset-ms` can adjust it.
- The `fps` filter rounds to the frame grid: up to half a frame (17 ms at 30 fps), varying per run.
- Over hours, sync relies on `gfxcapture` timestamps advancing at the rate of the performance
  counter. This is not yet tested; the drift check exists for it.

### Segments and saving

AAC frames (21.3 ms) do not end on the 1 s segment boundaries, and giving each file its own
`duration` in the concat demuxer places a file by its earliest timestamp, which need not be its video
keyframe. Therefore, for clips with audio:

- Segments that follow each other within one run are read with the **concat protocol**: the bytes of
  one MPEG-TS stream, original timestamps, stream copy. Nothing can accumulate.
- A clip spanning a restart: each contiguous group is first copied into one temporary `.ts` in the
  session folder, then the groups are joined with the concat demuxer using their video span as
  duration. This costs a temporary copy, only for such clips.
- The first segment of every run is dropped, because it starts with audio from before the first
  video frame. A clip right after a start or restart is therefore about 1 s shorter.

Video-only clips are joined as before. Segments with and without audio are never joined.

### Supervision

The helper and FFmpeg form one run. The run is ended and handled by the existing restart policy if
FFmpeg exits, the helper exits, the helper is silent for 7 s, the pipe takes no data for 7 s, or no
segment finishes (stall). The helper itself exits if the pipe is not read for 10 s or breaks. It ends
with its parent three ways: Node's job object, a wait on the parent process, and stdin closing.
Device warnings are shown; helper errors go to `logs\recorder.log`.

A helper that keeps failing stops recording altogether after the usual retries. It does not fall back
to silent video.

## Licensing of the helper

It is linked statically with the MinGW-w64 runtime (permissive licences), winpthreads (MIT and
BSD-style) and, as far as used, libgcc and libstdc++ (GPLv3 with the GCC Runtime Library Exception,
which permits distributing the program under any licence). A distributed installer should include
those notices. This is not legal advice. Binaries go to `build\`, which is not committed.

## Known limits

- One mixed track. No game-only capture, separate tracks, volume controls or level meters.
- The helper follows the default output device (console role) only.
- Loopback includes every system sound, including the recorder's own notification sound.
- Exclusive-mode audio output bypasses loopback; such audio is recorded as silence.
- Bluetooth and other high-latency devices may need their own `--av-offset-ms`.
- Not checked: protected content, sample rate changes while running, hours-long sessions.

## How to test (PowerShell, from the repository folder)

Recordings contain your screen and system sound. Close anything private, keep the PC otherwise silent
during checks, and delete test clips. Output volume must not be muted for sessions where you want to
hear the test signal; no Windows setting is changed by these steps.

### 1. Build, unit tests, self-test

```powershell
npm install
npm test                       # works without the helper
npm run build-helper
.\build\audio-helper.exe --self-test
npm run record -- --list-devices
```

### 2. Automatic checks

```powershell
npm run verify                 # everything; the black-screen part must not be touched
npm run verify -- --audio      # audio only, about 90 s, plays a quiet tone once
npm run verify -- --audio --with-mic    # records the default microphone; only if you want that
```

The audio part checks: an AAC track on a silent system, matching audio and video lengths, continuous
video frames, a tone with no gaps or jumps across segment boundaries, recovery after the helper is
killed, and no leftover processes.

### 3. A/V offset

```powershell
npm run avsync                              # 3 measurements, about 1.5 minutes
```

The primary monitor turns black and flashes with a beep, five times per measurement (flashing light:
look away if sensitive; Esc stops it). Expect medians within about +-50 ms and similar to each other.
If they share a clear bias, rerun with the suggested `--av-offset-ms` and confirm it moves to near 0.
The test signal itself is only good to about +-20 ms. Run it a few times: each recorder start gets a
new time origin.

### 4. Long-run drift

```powershell
npm run avsync -- --minutes=120 --interval=600
```

Between measurements you may use the PC, but do not touch it while the screen flashes. Expect the
offset to stay within a few tens of ms with no steady trend. For a silence test, leave the PC quiet.

### 5. By hand

- Play music or a video, record, save, and play the clip: lips and sound match, no ticks each second.
- Record 30 s of silence, then play something and save: the sound starts at the right moment.
- With `--mic=default`, speak while system sound plays: both are audible.
- Switch the default output device while recording, then save: sound from both devices, a short gap,
  an info line in the log.
- Unplug the microphone (warning, silence), plug it back in (recovered).
- `Get-Process audio-helper` in a second window; `Stop-Process` it: the recorder restarts both.
- Quit: `Get-Process ffmpeg, audio-helper -ErrorAction SilentlyContinue` shows nothing.
- Compare Task Manager CPU for `audio-helper.exe` (expected: close to zero).
- Open a clip in Windows Media Player or Films & TV and seek around.
- `--system-audio=off`: the clip has no audio track and no `audio-helper.exe` runs.

### Clean up

Delete test clips from your clips folder. `verify` and `avsync` delete their own.
