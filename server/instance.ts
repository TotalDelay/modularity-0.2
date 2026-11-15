// One running app per data folder. A running app keeps a record in <data>/running.json; a second
// start on the same folder refuses while that record names a process that is still this app.
// A record left behind (a crash, a reboot) names a process that is gone or is some other program
// that got the same number: it is replaced, so it never blocks a start.
import fs from "node:fs";
import path from "node:path";
import { processIdentity } from "../os/process.ts";

export const RECORD_FILE = "running.json";

export type RunningRecord = {
  format: 1;
  app: "modularity";
  pid: number;
  // processIdentity(pid) when the record was written: tells this process apart from a later one with the same number.
  process: string;
  port: number | null;
  startedAt: string;
};

export class AlreadyRunningError extends Error {
  record: RunningRecord;
  constructor(dataDir: string, record: RunningRecord) {
    super(`The app is already running on the data folder ${dataDir} (process ${record.pid}${record.port ? `, port ${record.port}` : ""})`);
    this.record = record;
  }
}

export type DataFolderClaim = {
  record: RunningRecord;
  setPort(port: number): void;
  // Removes the record, but only while it is still ours.
  release(): void;
};

export type ClaimOptions = {
  pid?: number;
  identify?: (pid: number) => string | null;
  log?: (line: string) => void;
};

function readRecord(file: string): RunningRecord | string {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "it is gone";
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return `it is not valid JSON (${(error as Error).message})`;
  }
  const record = value as Partial<RunningRecord> | null;
  if (!record || record.format !== 1 || record.app !== "modularity" || typeof record.pid !== "number" || typeof record.process !== "string") {
    return "it is not a record this app knows";
  }
  return record as RunningRecord;
}

function writeAtomically(file: string, record: RunningRecord): void {
  const temporary = `${file}.${record.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n");
  fs.renameSync(temporary, file);
}

// Claims the data folder for this process, or throws AlreadyRunningError.
export function claimDataFolder(dataDir: string, options: ClaimOptions = {}): DataFolderClaim {
  const pid = options.pid ?? process.pid;
  const identify = options.identify ?? processIdentity;
  const log = options.log ?? ((line: string) => console.error(line));
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, RECORD_FILE);
  const identity = identify(pid);
  if (!identity) throw new Error(`Cannot tell which process this is (process ${pid})`);
  const record: RunningRecord = { format: 1, app: "modularity", pid, process: identity, port: null, startedAt: new Date().toISOString() };

  for (let attempt = 0; attempt < 5; attempt++) {
    // The record is written whole to a side file and then linked into place: the link fails when a
    // record already exists, so two starts at the same moment cannot both win.
    const temporary = `${file}.${pid}.new`;
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n");
    try {
      fs.linkSync(temporary, file);
      fs.unlinkSync(temporary);
      return makeClaim(file, record, log);
    } catch (error) {
      fs.unlinkSync(temporary);
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const existing = readRecord(file);
    if (typeof existing === "string") {
      if (existing === "it is gone") continue;
      log(`Replacing ${file}: ${existing}`);
    } else if (identify(existing.pid) === existing.process) {
      throw new AlreadyRunningError(dataDir, existing);
    } else {
      log(`Replacing a record left behind in ${file}: process ${existing.pid} is no longer this app`);
    }
    fs.rmSync(file, { force: true });
  }
  throw new Error(`Could not claim the data folder ${dataDir}: its record kept changing`);
}

function makeClaim(file: string, record: RunningRecord, log: (line: string) => void): DataFolderClaim {
  let released = false;
  return {
    record,
    setPort(port: number) {
      record.port = port;
      writeAtomically(file, record);
    },
    release() {
      if (released) return;
      released = true;
      const current = readRecord(file);
      if (typeof current === "string") {
        log(`Not removing ${file}: ${current}`);
        return;
      }
      if (current.pid !== record.pid || current.process !== record.process) {
        log(`Not removing ${file}: it names another process (${current.pid})`);
        return;
      }
      fs.rmSync(file, { force: true });
    },
  };
}
