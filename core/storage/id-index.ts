// The index: which folder holds each id. Built by reading every file in the data folder; it is only a
// quick way to find things and never the source of truth. What cannot be read becomes a problem in
// the list instead of stopping the rest from loading.

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isMissing } from "./errors.ts";
import { messageOf } from "./format-file.ts";
import {
  ENVIRONMENTS_FOLDER, ENVIRONMENT_FILE, MODULES_FOLDER, MODULE_FILE,
  readEnvironmentJson, readModuleJson, readWiresJson,
} from "./records.ts";
import type { IndexProblem, ModuleKind } from "./types.ts";

export type EnvironmentEntry = { id: string; folder: string; name: string; description: string };
export type ModuleEntry = { id: string; environmentId: string; folder: string; kind: ModuleKind; label: string };
export type WireEntry = { id: string; environmentId: string };

export type StoreIndex = {
  environments: Map<string, EnvironmentEntry>;
  modules: Map<string, ModuleEntry>;
  wires: Map<string, WireEntry>;
  problems: IndexProblem[];
};

/** Reads the whole data folder and returns a fresh index. */
export async function buildIndex(dataDir: string): Promise<StoreIndex> {
  const index: StoreIndex = { environments: new Map(), modules: new Map(), wires: new Map(), problems: [] };
  const environmentsRoot = join(dataDir, ENVIRONMENTS_FOLDER);
  const wireEnds: { wireId: string; moduleId: string; path: string }[] = [];

  for (const folder of await subfolders(environmentsRoot, index)) {
    const environmentPath = join(environmentsRoot, folder);
    let environmentId: string;
    try {
      const file = await readEnvironmentJson(environmentPath);
      const twin = index.environments.get(file.id);
      if (twin) {
        index.problems.push({
          path: join(environmentPath, ENVIRONMENT_FILE),
          message: `It has the same id as environments/${twin.folder} (${file.id}); this copy is left out.`,
        });
        continue;
      }
      index.environments.set(file.id, { ...file, folder });
      environmentId = file.id;
    } catch (error) {
      index.problems.push({ path: join(environmentPath, ENVIRONMENT_FILE), message: messageOf(error) });
      continue;
    }

    const modulesRoot = join(environmentPath, MODULES_FOLDER);
    for (const moduleFolder of await subfolders(modulesRoot, index)) {
      const modulePath = join(modulesRoot, moduleFolder);
      try {
        const file = await readModuleJson(modulePath);
        const twin = index.modules.get(file.id);
        if (twin) {
          index.problems.push({
            path: join(modulePath, MODULE_FILE),
            message: `It has the same id as another module (${file.id}, folder ${twin.folder}); this copy is left out.`,
          });
          continue;
        }
        index.modules.set(file.id, { id: file.id, environmentId, folder: moduleFolder, kind: file.kind, label: file.label });
      } catch (error) {
        index.problems.push({ path: join(modulePath, MODULE_FILE), message: messageOf(error) });
      }
    }

    try {
      for (const wire of await readWiresJson(environmentPath)) {
        if (index.wires.has(wire.id)) {
          index.problems.push({ path: environmentPath, message: `The wire id ${wire.id} is used in two environments.` });
          continue;
        }
        index.wires.set(wire.id, { id: wire.id, environmentId });
        wireEnds.push({ wireId: wire.id, moduleId: wire.from, path: environmentPath });
        wireEnds.push({ wireId: wire.id, moduleId: wire.to, path: environmentPath });
      }
    } catch (error) {
      index.problems.push({ path: environmentPath, message: messageOf(error) });
    }
  }

  for (const end of wireEnds) {
    if (!index.modules.has(end.moduleId)) {
      index.problems.push({ path: end.path, message: `The wire ${end.wireId} names the module ${end.moduleId}, which was not found.` });
    }
  }
  return index;
}

/** Names of the visible subfolders, sorted; a missing folder has none. */
async function subfolders(path: string, index: StoreIndex): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
  } catch (error) {
    if (isMissing(error)) return [];
    index.problems.push({ path, message: `The folder could not be read: ${messageOf(error)}` });
    return [];
  }
}
