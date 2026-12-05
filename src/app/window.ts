/** The settings window, and the restrictions on everything Chromium may do. */
import { app, BrowserWindow, session } from "electron";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { SCHEME } from "../library/media";
import { ROOT } from "../recorder/ffmpeg";

const UI = path.join(ROOT, "dist", "src", "ui");
export const PAGE = path.join(UI, "index.html");

const ALLOWED = new RegExp(`^(file|devtools|${SCHEME}):`, "i");

/** Local files and the library's own media only: no network, permissions, navigation, new windows or webviews. */
export function lockDownWeb(): void {
  const web = session.defaultSession;
  web.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  web.setPermissionCheckHandler(() => false);
  web.webRequest.onBeforeRequest({ urls: ["<all_urls>"] }, (details, callback) =>
    callback({ cancel: !ALLOWED.test(details.url) }));
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
  });
}

/** Closing it destroys it, and with it the renderer process. `inactive` shows it without taking focus. */
export function createWindow(inactive = false): BrowserWindow {
  const window = new BrowserWindow({
    width: 960,
    height: 900,
    minWidth: 620,
    minHeight: 500,
    title: "Clip Tool",
    show: false,
    backgroundColor: "#17181b",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(UI, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  window.once("ready-to-show", () => (inactive ? window.showInactive() : window.show()));
  void window.loadURL(pathToFileURL(PAGE).href);
  return window;
}
