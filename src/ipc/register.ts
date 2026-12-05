/** The main process's side of the window interface. Every request is checked for origin and shape. */
import { BrowserWindow, ipcMain, IpcMainInvokeEvent } from "electron";
import type { Controller } from "../app/controller";
import type { Library } from "../library/library";
import { Channel, CHANNELS, Result } from "./contract";
import {
  expectArguments, isAppPage, validateBoolean, validateClipId, validateClipIds, validateClipTitle, validateKeyPress,
  validatePatch, validateQuery,
} from "./validate";

export interface IpcActions {
  chooseFolder(window: BrowserWindow): Promise<Result>;
  openFolder(): Promise<Result>;
  openLog(): Promise<Result>;
}

export function registerIpc(
  controller: Controller, library: Library, window: () => BrowserWindow | null, page: string, actions: IpcActions,
): void {
  const trusted = (event: IpcMainInvokeEvent): BrowserWindow => {
    const w = window();
    const frame = event.senderFrame;
    if (!w || event.sender !== w.webContents || !frame || frame.parent !== null || !isAppPage(frame.url, page)) {
      throw new Error("request refused: unknown sender");
    }
    return w;
  };

  const handle = (channel: Channel, argumentCount: number, run: (args: unknown[], w: BrowserWindow) => unknown) => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      const w = trusted(event);
      try {
        expectArguments(args, argumentCount);
        return await run(args, w);
      } catch (e) {
        controller.hooks.log(`window request ${channel} failed: ${(e as Error).message}`);
        return { ok: false, error: (e as Error).message };
      }
    });
  };

  handle(CHANNELS.getView, 0, () => controller.view());
  handle(CHANNELS.updateSettings, 1, ([patch]) => controller.update(validatePatch(patch)));
  handle(CHANNELS.setHotkey, 1, ([press]) => controller.setHotkey(validateKeyPress(press)));
  handle(CHANNELS.captureHotkey, 1, ([active]) => controller.captureHotkey(validateBoolean(active)));
  handle(CHANNELS.startRecording, 0, () => controller.start());
  handle(CHANNELS.stopRecording, 0, () => controller.stop());
  handle(CHANNELS.saveClip, 0, () => controller.save("window"));
  handle(CHANNELS.chooseFolder, 0, (_, w) => actions.chooseFolder(w));
  handle(CHANNELS.openFolder, 0, () => actions.openFolder());
  handle(CHANNELS.openLog, 0, () => actions.openLog());
  handle(CHANNELS.refreshDevices, 0, () => controller.refreshDevices(true));
  handle(CHANNELS.listClips, 1, ([query]) => library.list(validateQuery(query)));
  handle(CHANNELS.wantThumbnails, 1, ([ids]) => library.want(validateClipIds(ids)));
  handle(CHANNELS.renameClip, 2, ([id, name]) => library.rename(validateClipId(id), validateClipTitle(name)));
  handle(CHANNELS.deleteClip, 1, ([id]) => library.remove(validateClipId(id)));
  handle(CHANNELS.revealClip, 1, ([id]) => library.reveal(validateClipId(id)));
}
