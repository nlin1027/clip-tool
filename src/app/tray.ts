/** The tray icon and its menu. */
import { Menu, nativeImage, NativeImage, Tray } from "electron";
import { ICON_SIZE, iconPixels } from "./icons";
import { IconKind, TrayView } from "./status";

export interface TrayActions {
  toggle(): void;
  save(): void;
  open(): void;
  quit(): void;
}

const images = new Map<IconKind, NativeImage>();

function image(kind: IconKind): NativeImage {
  let made = images.get(kind);
  if (!made) {
    made = nativeImage.createFromBitmap(iconPixels(kind), { width: ICON_SIZE, height: ICON_SIZE, scaleFactor: 2 });
    images.set(kind, made);
  }
  return made;
}

export class AppTray {
  private readonly tray = new Tray(image("busy"));
  private shown = "";

  constructor(private readonly actions: TrayActions) {
    this.tray.setToolTip("Clip Tool");
    this.tray.on("click", () => actions.open());
  }

  update(view: TrayView): void {
    const key = JSON.stringify(view);
    if (key === this.shown) return;
    this.shown = key;
    this.tray.setImage(image(view.icon));
    this.tray.setToolTip(view.tooltip);
    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: view.headline, enabled: false },
      { type: "separator" },
      { label: view.toggleLabel, click: () => this.actions.toggle() },
      { label: "Save clip", enabled: view.canSave, click: () => this.actions.save() },
      { label: "Open Clip Tool", click: () => this.actions.open() },
      { type: "separator" },
      { label: "Quit", click: () => this.actions.quit() },
    ]));
  }

  destroy(): void {
    this.tray.destroy();
  }
}
