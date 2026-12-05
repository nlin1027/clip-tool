/**
 * The only bridge into the page. A sandboxed preload can load nothing but Electron, so this file
 * imports types only; the compiler still checks the channel names against the contract.
 */
import { contextBridge, ipcRenderer } from "electron";
import type { Channel, ClipApi } from "../ipc/contract";

const call = (channel: Channel, ...args: unknown[]): Promise<any> => ipcRenderer.invoke(channel, ...args);

const api: ClipApi = {
  getView: () => call("view:get"),
  onView: (listener) => {
    const channel: Channel = "view:changed";
    ipcRenderer.on(channel, (_event, view) => listener(view));
  },
  updateSettings: (patch) => call("settings:update", patch),
  setHotkey: (press) => call("hotkey:set", press),
  captureHotkey: (active) => call("hotkey:capture", active),
  startRecording: () => call("recording:start"),
  stopRecording: () => call("recording:stop"),
  saveClip: () => call("clip:save"),
  chooseFolder: () => call("folder:choose"),
  openFolder: () => call("folder:open"),
  openLog: () => call("log:open"),
  refreshDevices: () => call("devices:refresh"),
};

contextBridge.exposeInMainWorld("clipApi", api);
