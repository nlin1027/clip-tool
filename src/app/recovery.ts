/**
 * Electron reports no "display off" event. A powered-off display can therefore use up the capture
 * retries; this notices the user coming back after an absence, which earns one more round. Pure.
 */
export class ReturnDetector {
  private away = false;

  constructor(private readonly awaySeconds = 60, private readonly backSeconds = 10) {}

  /** Feed the system idle time; true once for each absence that ends. */
  update(idleSeconds: number): boolean {
    if (idleSeconds >= this.awaySeconds) this.away = true;
    else if (this.away && idleSeconds < this.backSeconds) {
      this.away = false;
      return true;
    }
    return false;
  }

  reset(): void {
    this.away = false;
  }
}
