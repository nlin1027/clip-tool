/** A named pipe as a lock: Windows frees it when the process dies, however it dies. */
import { createHash } from "node:crypto";
import { createServer } from "node:net";

export function lockName(scope: string): string {
  return `\\\\.\\pipe\\clip-tool-${createHash("sha256").update(scope.toLowerCase()).digest("hex").slice(0, 24)}`;
}

/** Resolves with a release function, or null if another instance holds the lock. */
export function acquireLock(name: string): Promise<(() => void) | null> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (e: NodeJS.ErrnoException) => (e.code === "EADDRINUSE" ? resolve(null) : reject(e)));
    server.listen(name, () => {
      server.unref();
      resolve(() => {
        server.close();
      });
    });
  });
}
