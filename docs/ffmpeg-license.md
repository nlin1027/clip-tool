# Bundled FFmpeg: source, version, license

| | |
|---|---|
| Version | 8.1.2, "essentials" build by gyan.dev, Windows x64 |
| URL | `https://github.com/GyanD/codexffmpeg/releases/download/8.1.2/ffmpeg-8.1.2-essentials_build.zip` |
| SHA-256 | pinned in `ffmpeg.pin.json` (the asset digest published by the GitHub releases API) |
| License | GPLv3 |

`npm run fetch-ffmpeg` downloads into a new directory under `vendor/`, checks the hash before
extracting, and confirms `gfxcapture`, `ddagrab`, `scale_d3d11` and `h264_nvenc` are present. The
"essentials" build is used because it has what the app needs and is much smaller than "full".

## GPLv3 obligations

The binary is not committed. If the app is ever distributed with it, the distribution must include
the GPLv3 text and notices, and provide (or validly offer) the corresponding source for that exact
build, including its GPL libraries. The app runs FFmpeg as a separate process. This is not legal
advice.
