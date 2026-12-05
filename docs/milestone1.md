# Milestone 1: capture spike

Measured 2026-12-05 on Windows 10 (19045), RTX 3060 (driver 621.47), Ryzen 5 3600, two 1080p
monitors, bundled FFmpeg 8.1.2 essentials.

## Pipeline

```
ffmpeg -hide_banner -loglevel info -nostats -n
  -filter_complex "gfxcapture=hmonitor=<primary>:max_framerate=30:width=1280:height=720:resize_mode=scale_aspect,
                   fps=30,setparams=range=tv:colorspace=smpte170m:color_primaries=bt709:color_trc=bt709[v]"
  -map "[v]" -c:v h264_nvenc -preset p4 -rc cbr -b:v 5000k -maxrate 5000k -bufsize 10000k
  -g 30 -bf 0 -forced-idr 1 -force_key_frames "expr:gte(t,n_forced*1)"
  -bsf:v h264_metadata=video_full_range_flag=0:colour_primaries=1:transfer_characteristics=1:matrix_coefficients=6
  -t 8 -movflags +faststart <out>.mp4
```

Windows Graphics Capture scales on the GPU and hands D3D11 BGRA frames to NVENC. The graph has no
`hwdownload` and no CPU scaler.

- **Monitor:** the primary is found with `EnumDisplayMonitors` and passed by `HMONITOR`.
- **Encoder:** chosen by test encode. NVENC works. AMF and QSV fail here (no such hardware), so AMF
  capture is **untested** and QSV capture is not implemented. There is no software fallback.
- **Color:** NVENC converts BGRA to BT.601 limited range. Without a fix the file was tagged `gbr`,
  full range. `setparams` plus `h264_metadata` makes container and stream tags agree.

## Results

| Check | 30 fps | 60 fps |
|---|---|---|
| Output | 1280x720 H.264 | 1280x720 H.264 |
| Unique frames with a 60 fps moving test window (8 s) | 240 of 240 | 475 of 480 (59.4/s) |
| Keyframe interval | 1.0 s | 1.0 s |
| FFmpeg CPU (share of one logical core / whole CPU) | 3.1% / 0.26% | 4.2% / 0.35% |
| GPU utilization, window only -> recording (mean) | 19.3% -> 33.6% | 20.4% -> 34.5% |
| NVENC utilization (mean) | 10.6% | 22.5% |
| GPU core clock, mean, window only -> recording | 366 -> 262 MHz | 428 -> 378 MHz |

Color check on known patches (30 fps): passed, largest channel error 3 of 255.

How to read the GPU figures: they cover the whole GPU, were taken with a light desktop load (a
1280x720 `ffplay` test pattern), 24 one-second samples per phase, and the card was at low idle-range
clocks, where percentages look large. **They say nothing about FPS loss in a game.** That needs the
PresentMon/CapFrameX test in a later milestone.

Not checked: playback in Windows players (please do), exclusive-fullscreen games, long sessions,
HDR, and recording while a game loads the GPU.

## Border

Windows 10 cannot turn the capture border off (`Disabling border drawing unavailable`), and Windows
Graphics Capture has no color or thickness option. The yellow border was seen and accepted by the
user, so `gfxcapture` is the pipeline.

FFmpeg also logs `Setting minimum update interval unavailable, framerate may be limited`; the 60 fps
result above shows no meaningful limit in that test.

## Borderless alternatives tried

| Attempt (to 720p) | Result |
|---|---|
| `ddagrab` + `scale_d3d11` (default, `bgra`, `nv12`, `p010`, explicit D3D11 device) | Fails to configure; mostly `Could not create the texture (80070057)` |
| `gfxcapture` + `scale_d3d11=format=nv12` | Same texture error |
| `ddagrab` -> CUDA (`scale_cuda`) | Cannot derive the device (-40) |
| `ddagrab` -> D3D12 (`scale_d3d12`) | `Function not implemented` (-40) |
| OpenCL and Vulkan devices | Device creation failed (-12) |

Native 1080p `ddagrab` without scaling does encode, with monotonic timestamps when written to MP4
(the earlier warnings came from runs into the null muxer). It has no scaled output here, so it is not
used. `--pipeline=ddagrab` remains in the script and fails on this machine.

## How to test (PowerShell, from the repository folder)

```powershell
npm install
npm test
npm run fetch-ffmpeg        # skip if vendorfmpeg already exists
npm run spike -- --seconds=15
```

Move windows or play something while it records. Open the newest file in `recordings\` in your usual
players and check picture, colors and smoothness. Then:

```powershell
$f = (Get-ChildItem recordings\*.mp4 | Sort-Object LastWriteTime | Select-Object -Last 1).FullName
npm run analyze -- $f
npm run spike -- --seconds=15 --fps=60
npm run measure -- --seconds=20 --fps=30     # keep screen activity the same throughout
```

Optional color check: run `powershell -ExecutionPolicy Bypass -File scripts	est-window.ps1` (it
covers the primary monitor, Esc closes it), record from the other monitor while it is up, then
`npm run analyze -- <file> --color`. That script draws too slowly to judge frame rate. For that use:

```powershell
vendorfmpeginfplay.exe -noborder -alwaysontop -autoexit -f lavfi testsrc2=size=1280x720:rate=60:duration=30
```

Recordings show your screen. They stay in the gitignored `recordings\` folder; delete them when done.
Logs, including FFmpeg's errors, are in `logs\`.
