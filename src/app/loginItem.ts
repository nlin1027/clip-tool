/** The "start with Windows" entry, for `app.setLoginItemSettings`. Pure. */
export const HIDDEN_FLAG = "--hidden";

export interface LoginItem {
  openAtLogin: boolean;
  path: string;
  args: string[];
}

export function loginItem(openAtLogin: boolean, packaged: boolean, execPath: string, appPath: string): LoginItem {
  // Unpackaged, the executable is electron.exe and has to be told where the app is. Electron joins
  // the arguments as they are, so a path with spaces needs its own quotes.
  const args = packaged ? [HIDDEN_FLAG] : [`"${appPath}"`, HIDDEN_FLAG];
  return { openAtLogin, path: execPath, args };
}
