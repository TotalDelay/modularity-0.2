// Door for "which process is this". Same exported function on every system.
import * as linux from "./linux/process.ts";

export function processIdentity(pid: number): string | null {
  if (process.platform === "linux") return linux.processIdentity(pid);
  throw new Error(`Telling processes apart is not written for ${process.platform} yet`);
}
