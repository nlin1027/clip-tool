# Milestone 5: clip library, playback and rename

## Status: built and verified (2026-12-05)

Windows 10 19045, RTX 3060, Electron 45.4.1, bundled FFmpeg 8.1.2. `npm test`: 100 of 100.
`npm run verify-app`: all checks pass, including the library in a real window with 156 test clips,
playback and seeking, rename (success, collision, invalid names, case only, while playing, locked
file), external add/rename/delete, a removed and recreated folder, and no renderer or library jobs
after closing the window. Delete used a stub folder: **the real confirmation dialog, Recycle Bin and
"Show in Explorer" are not verified**, nor is playback in other Windows players or behaviour while a
game runs.

Playback of 1920x1080 H.264 at 60 fps for about 11 s, whole app while recording was off:

| | As shipped (hardware acceleration off) | Chromium defaults |
|---|---|---|
| Frames presented | 59.6/s, 0 dropped | 59.8/s, 0 dropped |
| CPU while playing, share of one core | 65% | 11% |
| Seek times | 31 to 139 ms | 5 to 233 ms |
| Private working set, idle window | 57 MB (3 processes) | 83 MB (4 processes) |
| Private working set, playing | 148 MB | 160 MB |

Decision: keep acceleration off. It drops no frames, and playback is something done while watching
clips, whereas the leaner process set matters while gaming. After a clip has been played, Chromium's
audio service process can remain after the window closes (total then about 111 MB private working
set across 7 processes while recording, against about 97 MB and 6 without playback).

## What it does

The window has two tabs, **Library** (shown first) and **Settings**.

- Grid of the `.mp4` files directly in the clips folder: thumbnail, name, date (last modified), duration,
  size; newest first; search by name (every word must occur).
- Click a thumbnail to play it above the grid, with the browser's own controls for seeking.
- Rename inline ("Rename" or double-click the name; Enter saves, Esc cancels). `.mp4` is kept.
- Delete (confirmation, then Recycle Bin) and "Show in Explorer".
- Changes made by other programs appear by themselves.

## Design

| Module (`src/library/`) | Job |
|---|---|
| `library.ts` | the library without Electron: ids, listing, rename, delete, open/close |
| `files.ts`, `names.ts` | what counts as a clip; validation of paths and typed names; cache keys |
| `rename.ts` | renaming without overwriting |
| `watcher.ts` | folder watching with debounce |
| `thumbnailer.ts`, `generate.ts`, `cache.ts` | thumbnails and durations |
| `media.ts`, `range.ts` | the `clip-media:` protocol with Range support |
| `query.ts` | order and search |

`src/ui/library.ts` is the window's side. No new dependencies.

### Access and security

The window gets a random id per clip and never sends a path. For every media request, rename, delete
and reveal, the main process maps the id to a name in the current clips folder and checks it again:
a regular file, directly inside the folder, no symbolic link or junction. (A hard link is an ordinary
file to Windows and is accepted.)

CSP additions: `img-src clip-media:; media-src clip-media:`. The request filter also lets `clip-media:`
through. The page still cannot fetch anything (`default-src 'none'`).

### Playback

`clip-media://clip/<id>` answers `Range` requests with 206 responses. The file is opened for one 512 KB
chunk at a time and closed again, so a paused player holds no file handle.

### Rename

Node's rename on Windows replaces an existing target, so the new name is first claimed by creating an
empty file with "must not exist" (atomic on NTFS, FAT and shares), then the clip is renamed over that
placeholder. If the clip is locked, the placeholder is removed. A crash in between would leave a 0-byte
file under the new name and the clip untouched. A change of case only is a direct rename. A hard
link plus delete was rejected: with the file open elsewhere the delete fails and both names remain.

Before renaming or deleting, the window empties the video element, and the main process ends the clip's
streams and kills any FFmpeg job reading it, waiting for the process to be gone. A busy file is retried
for under a second, then reported as in use.

Names are refused if they contain `< > : " / \ | ? *` or control characters, end in a space or dot,
are reserved by Windows (`CON`, `NUL`, `COM1`, ...), start with `.cliptool-`, or would make the full path
longer than 259 characters.

### Folder watching

`fs.watch` with a 400 ms debounce (at most 2 s during continuous writing), a rescan when the window gets
the focus, and a check every 3 s that the watched directory is still the one at that path (missing,
removed, renamed away, recreated). `.cliptool-*.partial` files are ignored. While the window is open,
Windows may refuse to rename a parent folder of the clips folder.

Ids follow file names. A clip renamed by another program gets a new id (a playing one is then closed or
reports an error).

### Thumbnails and durations

Only for clips that are visible. One job at a time: `ffprobe`, then one frame at 320x180 with FFmpeg,
software decoding, one thread, idle process priority. While recording there is a 2 s rest after each
job. It is throttled, not stopped: recording on launch is the default, so stopping would mean no
thumbnails at all. A file that cannot be read is shown as unreadable and tried again when asked for
after 30 s, or at once when it changes.

Cache: `%APPDATA%\clip-tool\thumbnails`, keyed by file identity, size and modification time (a rename
keeps the thumbnail; changed content makes a new one). At most 3000 entries or 150 MB, least recently
used removed, checked once per app run.

The grid builds 60 cards at a time as you scroll.

### Cost while the window is closed

Closing the window destroys the renderer, stops the watcher, kills a running thumbnail job and ends
media streams.

### Hardware acceleration

Unchanged from milestone 4: off, with the GPU code in the main process. In-window playback is therefore
expected to decode and compose on the CPU, in the main and renderer processes. This only costs anything
while a clip is playing; the player pauses when the window is hidden. A visible player next to a
running game (second monitor) would compete for CPU time.

`verify-app` measures this twice, with the app's switches and with Chromium's defaults
(`logs\verify-app\playback-app.txt` and `playback-default-chromium.txt`): presented and dropped frames,
CPU per process, seek times, with nothing recording. It does not measure GPU use. **Decide from those
numbers.** Suggested rule: keep acceleration off if 1080p60 drops under 1% of frames and the CPU cost is
acceptable to you; otherwise consider enabling it, which adds a GPU process while the window is open
(and, with `in-process-gpu` removed, changes what stays after closing, to be measured with
`scripts\app-processes.ps1`).

## Verified and not verified

Verified: nothing. Not run: build, unit tests (old 82 and the new `test/library.test.ts`),
`verify-app`, the app itself, FFmpeg argument strings.

Points that rest on assumptions and need the first run:

- Electron's `protocol.handle` with a streamed body and `<video>` seeking, with acceleration off.
- Windows error codes for a locked file (`EBUSY`/`EPERM`/`EACCES` are expected).
- `fs.watch` behaviour when the watched folder is removed.
- The thumbnail filter chain with FFmpeg 8.1.2.

Not covered by the automatic tests even when they pass: the real Recycle Bin (`shell.trashItem`) and the
real confirmation dialog (both replaced by stubs), "Show in Explorer", picking a folder in the dialog,
sound during playback, a network or FAT drive, and playback while a game runs.

## How to test (PowerShell, from the repository folder)

Quit the app and `npm run record` first. In a worktree without `vendor\ffmpeg`, set
`$env:FFMPEG_DIR` to the main checkout's `vendor\ffmpeg\bin`.

### 1. Automatic

```powershell
npm install
npm test
npm run build-helper
npm run verify-app      # several minutes; windows open on top of others
Invoke-Item logs\verify-app\library.png
Invoke-Item logs\verify-app\ui.png
Get-Content logs\verify-app\playback-app.txt
Get-Content logs\verify-app\playback-default-chromium.txt
```

Everything runs on temporary folders with synthetic test clips (plus one short recording of the screen
and system sound, as before). Don't cover the test windows during the playback measurement.

### 2. By hand (use a test folder or clips you do not mind renaming)

```powershell
npm start
```

- Library tab: thumbnails fill in; durations and sizes look right; search works.
- Save a clip with the hotkey: it appears at the top.
- Play it: sound and picture in sync; drag the seek bar.
- Rename it while it plays: playback continues; check the name in Explorer.
- Try `a:b`, `CON`, a name already in use, and a change of capitals only.
- Open a clip in another program that locks it (or run
  `$f=[IO.File]::Open("<path>",'Open','Read','Read')`, later `$f.Close()`), then rename: clear error.
- In Explorer add, rename and delete a file; copy a large video in and watch the grid during the copy.
- Delete in the app: confirm the dialog, find the file in the Recycle Bin. Cancel once too.
- "Show in Explorer".
- Change the clips folder (nothing moves), rename that folder away in Explorer after closing the
  window, reopen, restore it.
- Close the window, wait 15 s:
  `powershell -ExecutionPolicy Bypass -File scripts\app-processes.ps1` shows no renderer and no
  extra FFmpeg.
