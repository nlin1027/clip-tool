/** The one global save hotkey. A new binding that cannot be registered leaves the old one in place. */
import { toAccelerator } from "./accelerator";

/** Electron's globalShortcut, narrowed to what is used. */
export interface Registrar {
  register(accelerator: string, pressed: () => void): boolean;
  unregister(accelerator: string): void;
}

const refusal = (hotkey: string) =>
  `could not register ${hotkey}: another program probably holds it (the NVIDIA overlay uses Alt+F10 by default)`;

export class HotkeyBinding {
  /** The binding in effect, even while suspended. */
  current: string | null = null;
  /** Why the wanted hotkey does not work, or null. */
  problem: string | null = null;
  private suspended = false;

  constructor(private readonly registrar: Registrar, private readonly pressed: () => void) {}

  /** Returns null on success, otherwise why the new binding was refused. */
  set(hotkey: string): string | null {
    this.resume();
    if (hotkey === this.current && !this.problem) return null;
    const problem = this.register(hotkey);
    if (problem) {
      if (!this.current) this.problem = problem;
      return problem;
    }
    if (this.current && this.current !== hotkey) this.registrar.unregister(toAccelerator(this.current));
    this.current = hotkey;
    this.problem = null;
    return null;
  }

  /** Releases the key while the user is choosing a new one, so that the window receives it. */
  suspend(): void {
    if (this.suspended || !this.current) return;
    if (!this.problem) this.registrar.unregister(toAccelerator(this.current));
    this.suspended = true;
  }

  resume(): void {
    if (!this.suspended || !this.current) return;
    this.suspended = false;
    this.problem = this.register(this.current);
  }

  dispose(): void {
    if (this.current && !this.suspended && !this.problem) this.registrar.unregister(toAccelerator(this.current));
    this.current = null;
  }

  private register(hotkey: string): string | null {
    try {
      return this.registrar.register(toAccelerator(hotkey), this.pressed) ? null : refusal(hotkey);
    } catch (e) {
      return `could not register ${hotkey}: ${(e as Error).message}`;
    }
  }
}
