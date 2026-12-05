/** `npm start`: the tray app. This file only connects Electron to the controller. */
import { app, BrowserWindow, dialog, globalShortcut, Menu, Notification, powerMonitor, protocol, screen, shell } from "electron";
import { mkdirSync, renameSync, statSync } from "node:fs";
import * as path from "node:path";
import { defaultBufferRoot } from "../buffer/sessionDir";
import { CHANNELS } from "../ipc/contract";
import { registerIpc } from "../ipc/register";
import { ffmpegGenerator } from "../library/generate";
import { Library } from "../library/library";
import { SCHEME } from "../library/media";
import { BoundedLog } from "../log";
import { locateTool } from "../recorder/ffmpeg";
import { RecorderService } from "../service/recorderService";
import { SettingsStore } from "../settings/store";
import { Controller, Host } from "./controller";
import { systemProbes } from "./devices";
import { HIDDEN_FLAG, loginItem } from "./loginItem";
import { runOrphanTarget, runSelfTest, SelfTestContext } from "./selfTest";
import { runPlaybackTarget } from "./selfTestLibrary";
import { playTone } from "./sound";
import { trayView } from "./status";
import { AppTray } from "./tray";
import { createWindow, lockDownWeb, PAGE } from "./window";

const APP_ID = "com.cliptool.app";
/** A pending save may take this long to finish before quitting stops waiting for it. */
const QUIT_LIMIT_MS = 150000;

/** Set by `npm run verify-app`: a temporary folder that replaces every real location. */
const testDir = process.argv.find((a) => a.startsWith("--self-test="))?.slice("--self-test=".length);
const orphanTarget = process.argv.includes("--self-test-orphan");
const playbackTarget = process.argv.includes("--self-test-playback");
const startHidden = process.argv.includes(HIDDEN_FLAG);

if (testDir) app.setPath("userData", path.join(testDir, "userData"));

// Must happen before the app is ready. `stream` is what lets a video element seek in it.
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, stream: true } }]);

// Fewer Chromium processes and no GPU use next to a game. The variable restores Chromium's defaults,
// so that the difference can be measured.
if (!process.env.CLIPTOOL_DEFAULT_CHROMIUM) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("in-process-gpu");
  app.commandLine.appendSwitch("disable-features", "SpareRendererForSitePerProcess");
}

async function start(openRequested: { handler: () => void }): Promise<void> {
  app.setAppUserModelId(APP_ID);
  Menu.setApplicationMenu(null);
  lockDownWeb();

  const userData = app.getPath("userData");
  const log = new BoundedLog(path.join(userData, "logs", "app.log"));
  const write = (m: string) => log.write(m);
  write(`start: Electron ${process.versions.electron}, pid ${process.pid}`);
  process.on("uncaughtException", (e) => {
    write(`FATAL: ${e.stack ?? e.message}`);
    app.exit(1); // Windows closes the job object, which ends FFmpeg; the helper sees stdin close.
  });
  process.on("unhandledRejection", (e) => write(`ERROR: unhandled: ${(e as Error)?.stack ?? String(e)}`));

  const loginCalls: boolean[] = [];
  let helperWarned = false;
  const host: Host = {
    log: write,
    logFile: log.file,
    defaultClipsFolder: testDir ? path.join(testDir, "default-clips") : path.join(app.getPath("videos"), "Clips"),
    probes: systemProbes,
    registrar: {
      register: (accelerator, pressed) => globalShortcut.register(accelerator, pressed),
      unregister: (accelerator) => globalShortcut.unregister(accelerator),
    },
    setStartWithWindows(on) {
      // The self-test must not touch the real startup entries.
      if (testDir) return void loginCalls.push(on);
      app.setLoginItemSettings(loginItem(on, app.isPackaged, process.execPath, app.getAppPath()));
      write(`start with Windows: ${on}`);
    },
    playSound(kind) {
      try {
        playTone(systemProbes.helper(), kind, write);
      } catch (e) {
        if (!helperWarned) write(`WARNING: no notification sound: ${(e as Error).message}`);
        helperWarned = true;
      }
    },
    notify(title, body) {
      if (!testDir && Notification.isSupported()) new Notification({ title, body, silent: true }).show();
    },
  };

  const controller = new Controller(new SettingsStore(path.join(userData, "settings.json")), host);
  const bufferRoot = testDir ? path.join(testDir, "buffer") : defaultBufferRoot();
  const service = await RecorderService.open(bufferRoot, controller.hooks);
  if (!service) {
    const message = "Another recorder is already running, probably \"npm run record\" in a console.\n\nQuit it, then start Clip Tool again.";
    write(`ERROR: ${message}`);
    if (!testDir) dialog.showErrorBox("Clip Tool cannot start", message);
    return app.exit(2);
  }

  let window: BrowserWindow | null = null;
  // The self-test answers the question itself and must not fill the real Recycle Bin.
  const dialogs = { confirmDelete: false, asked: 0 };
  const library = new Library({
    folder: () => controller.clipsFolder,
    recording: () => controller.recording,
    changed: () => window?.webContents.send(CHANNELS.library),
    clip: (item) => window?.webContents.send(CHANNELS.clip, item),
    async confirmDelete(title) {
      if (testDir) {
        dialogs.asked++;
        return dialogs.confirmDelete;
      }
      if (!window) return false;
      const answer = await dialog.showMessageBox(window, {
        type: "warning", noLink: true, buttons: ["Move to Recycle Bin", "Cancel"], defaultId: 1, cancelId: 1,
        message: `Delete "${title}"?`, detail: "The file is moved to the Recycle Bin.",
      });
      return answer.response === 0;
    },
    async trash(file) {
      if (!testDir) return shell.trashItem(file);
      const bin = path.join(testDir, "stub-recycle-bin");
      mkdirSync(bin, { recursive: true });
      renameSync(file, path.join(bin, path.basename(file)));
    },
    reveal: (file) => {
      if (!testDir) shell.showItemInFolder(file);
    },
    log: write,
  }, {
    cacheDir: path.join(userData, "thumbnails"),
    generate: ffmpegGenerator(() => ({ ffmpeg: locateTool("ffmpeg"), ffprobe: locateTool("ffprobe") })),
  });
  protocol.handle(SCHEME, (request) => library.media.handle(request));
  controller.onClipSaved(() => void library.refresh());
  const openWindow = (inactive = false): BrowserWindow => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      return window;
    }
    const created = createWindow(inactive);
    window = created;
    created.on("closed", () => {
      window = null;
      controller.captureHotkey(false);
      void library.close();
    });
    library.open();
    created.on("focus", () => void library.refresh());
    created.webContents.on("render-process-gone", (_event, details) => {
      write(`ERROR: the window's renderer ended: ${details.reason}`);
      created.destroy();
    });
    void controller.refreshDevices(false);
    return created;
  };

  let exitCode = 0;
  let quitting = false;
  let finished = false;
  const quit = async () => {
    if (quitting) return;
    quitting = true;
    write("quitting; finishing pending saves");
    window?.destroy();
    const limit = setTimeout(() => {
      write("ERROR: quitting took too long; leaving now");
      app.exit(1);
    }, QUIT_LIMIT_MS);
    try {
      await controller.shutdown("quit");
    } catch (e) {
      write(`ERROR: while quitting: ${(e as Error).stack}`);
      exitCode = 1;
    }
    clearTimeout(limit);
    finished = true;
    tray.destroy();
    write("stopped");
    app.exit(exitCode);
  };
  app.on("before-quit", (event) => {
    if (finished) return;
    event.preventDefault();
    void quit();
  });

  const tray = new AppTray({
    toggle: () => void controller.toggle(),
    save: () => void controller.save("tray"),
    open: () => void openWindow(),
    quit: () => app.quit(),
  });

  let pending = false;
  const publish = () => {
    if (pending || quitting) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      if (quitting) return;
      const view = controller.view();
      tray.update(trayView(view.status));
      library.sync();
      window?.webContents.send(CHANNELS.view, view);
    }, 100);
  };
  controller.onChange(publish);

  registerIpc(controller, library, () => window, PAGE, {
    async chooseFolder(parent) {
      const chosen = await dialog.showOpenDialog(parent, {
        title: "Choose the clips folder", defaultPath: controller.clipsFolder,
        properties: ["openDirectory", "createDirectory"],
      });
      if (chosen.canceled || !chosen.filePaths[0]) return { ok: true };
      return controller.setClipsFolder(chosen.filePaths[0]);
    },
    async openFolder() {
      const folder = controller.clipsFolder;
      mkdirSync(folder, { recursive: true });
      // openPath would run a program, so insist on a folder.
      if (!statSync(folder).isDirectory()) return { ok: false, error: `${folder} is not a folder` };
      const error = await shell.openPath(folder);
      return error ? { ok: false, error } : { ok: true };
    },
    async openLog() {
      if (await shell.openPath(log.file)) shell.showItemInFolder(log.file);
      return { ok: true };
    },
  });

  const ready = controller.init(service);
  publish();

  let refresh: NodeJS.Timeout | undefined;
  const displayChanged = () => {
    controller.desktop("display-change");
    clearTimeout(refresh);
    refresh = setTimeout(() => {
      if (window) void controller.refreshDevices(false);
    }, 3000);
  };
  screen.on("display-added", displayChanged);
  screen.on("display-removed", displayChanged);
  screen.on("display-metrics-changed", (_event, _display, changed) => {
    // Not the work area: the taskbar moving is no reason to restart capture.
    if (changed.some((c) => c === "bounds" || c === "scaleFactor" || c === "rotation")) displayChanged();
  });
  powerMonitor.on("suspend", () => controller.desktop("sleep"));
  powerMonitor.on("resume", () => controller.desktop("wake"));
  powerMonitor.on("lock-screen", () => controller.desktop("lock"));
  powerMonitor.on("unlock-screen", () => controller.desktop("unlock"));
  setInterval(() => controller.pollUser(powerMonitor.getSystemIdleTime()), 5000);

  openRequested.handler = () => void openWindow();

  if (testDir) {
    const context: SelfTestContext = {
      dir: testDir, controller, library, dialogs, ready, loginCalls,
      openWindow: () => openWindow(true),
      quit: (code) => {
        exitCode = code;
        app.quit();
      },
    };
    void (orphanTarget ? runOrphanTarget(context) : playbackTarget ? runPlaybackTarget(context) : runSelfTest(context));
  } else if (!startHidden) {
    openWindow();
  }
}

if (!app.requestSingleInstanceLock()) {
  // The running instance is told and opens its window.
  app.quit();
} else {
  const openRequested = { handler: () => {} };
  app.on("second-instance", (_event, argv) => {
    if (!argv.includes(HIDDEN_FLAG)) openRequested.handler();
  });
  // Closing the window must leave the app in the tray.
  app.on("window-all-closed", () => {});
  app.whenReady().then(() => start(openRequested)).catch((e: Error) => {
    if (!testDir) dialog.showErrorBox("Clip Tool cannot start", e.stack ?? e.message);
    app.exit(1);
  });
}
