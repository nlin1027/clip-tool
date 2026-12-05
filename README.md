# Clip Tool

A lightweight game clipping app for Windows. See docs/ for design notes and test results.

## Build the installer

    npm install
    npm run fetch-ffmpeg   # once
    npm run dist           # needs MinGW-w64 g++ for the audio helper

The installer is written to release\ClipTool-Setup-<version>.exe. It is not code-signed.
It bundles FFmpeg (GPLv3, see docs/ffmpeg-license.md); meet those terms before sharing it.
