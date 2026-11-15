// Linux door for "which process is this". Reads /proc; no commands are run.
import fs from "node:fs";

// A text that names one process for exactly as long as it lives: the boot it runs in plus the
// moment it started (clock ticks since boot, field 22 of /proc/<pid>/stat). Another process that
// later gets the same number, in this boot or after a reboot, gets a different text.
// Returns null when no process has this number.
export function processIdentity(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let stat: string;
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // The program name (field 2) is in brackets and may hold spaces: count fields after the last ")".
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const startTicks = fields[19]; // field 22 overall; fields[0] is field 3
  if (!startTicks || !/^\d+$/.test(startTicks)) throw new Error(`Unexpected /proc/${pid}/stat: ${stat.slice(0, 200)}`);
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return `${bootId}:${startTicks}`;
}
