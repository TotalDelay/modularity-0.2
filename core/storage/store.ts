// One instance's data folder: environments, their modules (with files) and their wires.
// The files are the truth; the index only says where each id lives. When the index is out of date
// (say a folder was renamed by hand), a lookup reads the data folder again once before giving up.
// Changes run one at a time, so two requests never edit the same file at once.

import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { StorageError } from "./errors.ts";
import { isId, newId } from "./ids.ts";
import type { IdKind } from "./ids.ts";
import { folderNameFrom, uniqueFolderName } from "./folder-names.ts";
import { buildIndex } from "./id-index.ts";
import type { EnvironmentEntry, ModuleEntry, StoreIndex } from "./id-index.ts";
import { deleteFile, fileExists, listFiles, readTextFile, writeTextFile } from "./module-files.ts";
import {
  ENVIRONMENTS_FOLDER, FILES_FOLDER, MODULES_FOLDER,
  checkDescription, checkKind, checkName, checkPin, checkSettings, checkDelivery,
  readEnvironmentJson, readModuleJson, readWiresJson, writeEnvironmentJson, writeModuleJson, writeWiresJson,
} from "./records.ts";
import type { ModuleJson } from "./records.ts";
import type { CachePin } from "../../providers/types.ts";
import { insertWire, moveWireInList, normalizePositions, removeWireFromList, reorderList, wiresTo } from "./wire-order.ts";
import type {
  AgentModuleSettings, ContextSettings, EnvironmentRecord, IndexProblem, ModuleFile, ModuleRecord, ModuleSummary,
  NewModule, NewWire, Wire,
} from "./types.ts";

export type Store = {
  /** The data folder, as an absolute path. */
  dataDir: string;
  /** What the last reading of the data folder found wrong. */
  problems(): IndexProblem[];
  /** Reads the whole data folder again (after changes by hand) and returns what it found wrong. */
  reindex(): Promise<IndexProblem[]>;

  createEnvironment(input: { name: string; description?: string }): Promise<EnvironmentRecord>;
  listEnvironments(): Promise<EnvironmentRecord[]>;
  loadEnvironment(id: string): Promise<EnvironmentRecord>;
  renameEnvironment(id: string, name: string): Promise<EnvironmentRecord>;
  setEnvironmentDescription(id: string, description: string): Promise<EnvironmentRecord>;
  deleteEnvironment(id: string): Promise<void>;

  createModule(environmentId: string, input: NewModule): Promise<ModuleRecord>;
  listModules(environmentId: string): Promise<ModuleSummary[]>;
  loadModule(id: string): Promise<ModuleRecord>;
  renameModule(id: string, label: string): Promise<ModuleRecord>;
  setModuleSettings(id: string, settings: AgentModuleSettings | ContextSettings): Promise<ModuleRecord>;
  deleteModule(id: string): Promise<void>;

  listModuleFiles(moduleId: string): Promise<ModuleFile[]>;
  readModuleFile(moduleId: string, path: string): Promise<string>;
  writeModuleFile(moduleId: string, path: string, text: string): Promise<void>;
  deleteModuleFile(moduleId: string, path: string): Promise<void>;

  addWire(environmentId: string, input: NewWire): Promise<Wire>;
  removeWire(wireId: string): Promise<void>;
  moveWire(wireId: string, position: number): Promise<Wire[]>;
  /** Puts a cache pin on a wire ("5m" or "1h"), or takes it off (null). */
  setWirePin(wireId: string, pin: CachePin | null): Promise<Wire>;
  reorderWires(environmentId: string, targetId: string, wireIds: string[]): Promise<Wire[]>;
  listWires(environmentId: string): Promise<Wire[]>;
  listWiresTo(environmentId: string, targetId: string): Promise<Wire[]>;
};

type FoundEnvironment = { entry: EnvironmentEntry; path: string };
type FoundModule = { entry: ModuleEntry; path: string; file: ModuleJson; environment: EnvironmentEntry };

/** Opens (and if needed starts) the data folder and reads it into the index. */
export async function openStore(dataDir: string): Promise<Store> {
  const root = resolve(dataDir);
  const environmentsRoot = join(root, ENVIRONMENTS_FOLDER);
  await mkdir(environmentsRoot, { recursive: true });
  let index: StoreIndex = await buildIndex(root);
  let queue: Promise<unknown> = Promise.resolve();

  function serial<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work);
    // The queue only keeps changes in line; each caller gets its own result or error through `result`.
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async function reindexNow(): Promise<IndexProblem[]> {
    index = await buildIndex(root);
    return index.problems;
  }

  function environmentPath(entry: EnvironmentEntry): string {
    return join(environmentsRoot, entry.folder);
  }

  function freshId(kind: IdKind): string {
    for (;;) {
      const id = newId(kind);
      if (!index.environments.has(id) && !index.modules.has(id) && !index.wires.has(id)) return id;
    }
  }

  async function findEnvironment(id: string): Promise<FoundEnvironment> {
    checkIdArgument(id, "environment");
    for (const firstTry of [true, false]) {
      const entry = index.environments.get(id);
      if (entry) {
        const path = environmentPath(entry);
        const file = await unlessMissing(() => readEnvironmentJson(path));
        if (file?.id === id) {
          const fresh = { ...file, folder: entry.folder };
          index.environments.set(id, fresh);
          return { entry: fresh, path };
        }
      }
      if (firstTry) await reindexNow();
    }
    throw new StorageError("not-found", `There is no environment with id ${id}.`);
  }

  async function findModule(id: string): Promise<FoundModule> {
    checkIdArgument(id, "module");
    for (const firstTry of [true, false]) {
      const entry = index.modules.get(id);
      const environment = entry && index.environments.get(entry.environmentId);
      if (entry && environment) {
        const path = join(environmentPath(environment), MODULES_FOLDER, entry.folder);
        const file = await unlessMissing(() => readModuleJson(path));
        if (file?.id === id) {
          const fresh = { ...entry, kind: file.kind, label: file.label };
          index.modules.set(id, fresh);
          return { entry: fresh, path, file, environment };
        }
      }
      if (firstTry) await reindexNow();
    }
    throw new StorageError("not-found", `There is no module with id ${id}.`);
  }

  async function findWire(wireId: string): Promise<{ environment: FoundEnvironment; wires: Wire[] }> {
    checkIdArgument(wireId, "wire");
    for (const firstTry of [true, false]) {
      const entry = index.wires.get(wireId);
      const environmentEntry = entry && index.environments.get(entry.environmentId);
      if (environmentEntry) {
        const environment = await findEnvironment(environmentEntry.id);
        const wires = normalizePositions(await readWiresJson(environment.path));
        if (wires.some((wire) => wire.id === wireId)) return { environment, wires };
      }
      if (firstTry) await reindexNow();
    }
    throw new StorageError("not-found", `There is no wire with id ${wireId}.`);
  }

  /** Renames the folder to follow the label when the name made from it differs; returns the folder name. */
  async function folderFollows(parent: string, current: string, label: string, fallback: string): Promise<string> {
    const taken = await namesIn(parent);
    taken.delete(current.toLowerCase());
    const folder = uniqueFolderName(folderNameFrom(label, fallback), taken);
    if (folder !== current) await rename(join(parent, current), join(parent, folder));
    return folder;
  }

  /** Removes every wire, in every environment, that starts or ends at one of these modules. */
  async function removeWiresTouching(moduleIds: ReadonlySet<string>): Promise<void> {
    await reindexNow();
    for (const environment of [...index.environments.values()]) {
      const path = environmentPath(environment);
      const wires = await readWiresJson(path);
      const kept = wires.filter((wire) => !moduleIds.has(wire.from) && !moduleIds.has(wire.to));
      if (kept.length === wires.length) continue;
      await writeWiresJson(path, normalizePositions(kept));
      for (const wire of wires) if (!kept.includes(wire)) index.wires.delete(wire.id);
    }
  }

  async function filesOf(moduleId: string): Promise<{ module: FoundModule; root: string }> {
    const module = await findModule(moduleId);
    return { module, root: join(module.path, FILES_FOLDER) };
  }

  function refuseAgentFiles(module: FoundModule): void {
    if (module.file.kind === "agent") {
      throw new StorageError("invalid", "An agent module holds no files; text for an agent belongs in a context module wired to it.");
    }
  }

  return {
    dataDir: root,
    problems: () => [...index.problems],
    reindex: () => serial(reindexNow),

    // ---- environments ----

    createEnvironment: (input) => serial(async () => {
      const name = checkName(input.name, "An environment name");
      const description = checkDescription(input.description ?? "");
      const id = freshId("environment");
      const folder = uniqueFolderName(folderNameFrom(name, "environment"), await namesIn(environmentsRoot));
      const path = join(environmentsRoot, folder);
      await mkdir(path);
      try {
        await mkdir(join(path, MODULES_FOLDER));
        await writeWiresJson(path, []);
        await writeEnvironmentJson(path, { id, name, description });
      } catch (error) {
        await rm(path, { recursive: true, force: true });
        throw error;
      }
      const entry = { id, name, description, folder };
      index.environments.set(id, entry);
      return { ...entry };
    }),

    listEnvironments: async () =>
      [...index.environments.values()].map((entry) => ({ ...entry })).sort((a, b) => a.name.localeCompare(b.name)),

    loadEnvironment: async (id) => ({ ...(await findEnvironment(id)).entry }),

    renameEnvironment: (id, name) => serial(async () => {
      const checked = checkName(name, "An environment name");
      const { entry, path } = await findEnvironment(id);
      await writeEnvironmentJson(path, { id, name: checked, description: entry.description });
      const folder = await folderFollows(environmentsRoot, entry.folder, checked, "environment");
      const fresh = { ...entry, name: checked, folder };
      index.environments.set(id, fresh);
      return { ...fresh };
    }),

    setEnvironmentDescription: (id, description) => serial(async () => {
      const checked = checkDescription(description);
      const { entry, path } = await findEnvironment(id);
      await writeEnvironmentJson(path, { id, name: entry.name, description: checked });
      const fresh = { ...entry, description: checked };
      index.environments.set(id, fresh);
      return { ...fresh };
    }),

    deleteEnvironment: (id) => serial(async () => {
      await findEnvironment(id);
      await reindexNow();
      const { path } = await findEnvironment(id);
      const moduleIds = new Set([...index.modules.values()].filter((m) => m.environmentId === id).map((m) => m.id));
      await removeWiresTouching(moduleIds);
      await rm(path, { recursive: true });
      await reindexNow();
    }),

    // ---- modules ----

    createModule: (environmentId, input) => serial(async () => {
      const environment = await findEnvironment(environmentId);
      const kind = checkKind(input.kind);
      const label = checkName(input.label, "A module label");
      const id = freshId("module");
      const file: ModuleJson = kind === "agent"
        ? { id, kind, label, settings: checkSettings("agent", input.settings) }
        : { id, kind, label, settings: checkSettings("context", input.settings ?? {}) };
      const modulesRoot = join(environment.path, MODULES_FOLDER);
      await mkdir(modulesRoot, { recursive: true });
      const folder = uniqueFolderName(folderNameFrom(label, "module"), await namesIn(modulesRoot));
      const path = join(modulesRoot, folder);
      await mkdir(path);
      try {
        await mkdir(join(path, FILES_FOLDER));
        await writeModuleJson(path, file);
      } catch (error) {
        await rm(path, { recursive: true, force: true });
        throw error;
      }
      index.modules.set(id, { id, environmentId, folder, kind, label });
      return moduleRecord(file, environmentId, folder);
    }),

    listModules: async (environmentId) => {
      await findEnvironment(environmentId);
      return [...index.modules.values()]
        .filter((entry) => entry.environmentId === environmentId)
        .map((entry) => ({ ...entry }))
        .sort((a, b) => a.label.localeCompare(b.label));
    },

    loadModule: async (id) => {
      const { file, entry } = await findModule(id);
      return moduleRecord(file, entry.environmentId, entry.folder);
    },

    renameModule: (id, label) => serial(async () => {
      const checked = checkName(label, "A module label");
      const { file, entry, path, environment } = await findModule(id);
      const renamed: ModuleJson = { ...file, label: checked };
      await writeModuleJson(path, renamed);
      const modulesRoot = join(environmentPath(environment), MODULES_FOLDER);
      const folder = await folderFollows(modulesRoot, entry.folder, checked, "module");
      index.modules.set(id, { ...entry, label: checked, folder });
      return moduleRecord(renamed, entry.environmentId, folder);
    }),

    setModuleSettings: (id, settings) => serial(async () => {
      const { file, entry, path } = await findModule(id);
      let changed: ModuleJson;
      if (file.kind === "agent") {
        const checked = checkSettings("agent", settings);
        // Settings sent without the conversation pin keep the one the agent has, so a page that only knows
        // provider, model and effort never drops it.
        const kept = file.settings.conversationPin;
        if (checked.conversationPin === undefined && kept !== undefined) checked.conversationPin = kept;
        changed = { ...file, settings: checked };
      } else {
        changed = { ...file, settings: checkSettings("context", settings) };
      }
      await writeModuleJson(path, changed);
      return moduleRecord(changed, entry.environmentId, entry.folder);
    }),

    deleteModule: (id) => serial(async () => {
      await findModule(id);
      await removeWiresTouching(new Set([id]));
      // Look it up again: removeWiresTouching re-read the data folder.
      const { path } = await findModule(id);
      await rm(path, { recursive: true });
      index.modules.delete(id);
    }),

    // ---- files inside a module ----

    listModuleFiles: async (moduleId) => listFiles((await filesOf(moduleId)).root),

    readModuleFile: async (moduleId, path) => readTextFile((await filesOf(moduleId)).root, path),

    writeModuleFile: (moduleId, path, text) => serial(async () => {
      const { module, root: filesRoot } = await filesOf(moduleId);
      refuseAgentFiles(module);
      await mkdir(filesRoot, { recursive: true });
      await writeTextFile(filesRoot, path, text);
    }),

    deleteModuleFile: (moduleId, path) => serial(async () => {
      const { module, root: filesRoot } = await filesOf(moduleId);
      refuseAgentFiles(module);
      await deleteFile(filesRoot, path);
    }),

    // ---- wires ----

    addWire: (environmentId, input) => serial(async () => {
      const environment = await findEnvironment(environmentId);
      checkIdArgument(input.from, "module");
      checkIdArgument(input.to, "module");
      if (input.from === input.to) throw new StorageError("invalid", "A wire cannot lead from a module to itself.");
      const source = await findModule(input.from);
      const target = await findModule(input.to);
      // The stored wire can name any module id; joining environments waits for pointers.
      if (source.entry.environmentId !== environmentId || target.entry.environmentId !== environmentId) {
        throw new StorageError("invalid", "For now a wire joins two modules of the environment it is drawn in.");
      }
      const delivers = checkDelivery(input.delivers);
      const named = delivers.kind === "files" ? delivers.files : delivers.kind === "lines" ? [delivers.file] : [];
      for (const file of named) {
        if (!(await fileExists(join(source.path, FILES_FOLDER), file))) {
          throw new StorageError("invalid", `The module "${source.file.label}" has no file "${file}".`);
        }
      }
      const wires = normalizePositions(await readWiresJson(environment.path));
      const twin = wires.find((wire) => wire.from === input.from && wire.to === input.to &&
        JSON.stringify(wire.delivers) === JSON.stringify(delivers));
      if (twin) throw new StorageError("conflict", "The same wire already exists.");
      const id = freshId("wire");
      const fresh: Omit<Wire, "position"> = { id, from: input.from, to: input.to, delivers };
      if (input.pin !== undefined) fresh.pin = checkPin(input.pin);
      const updated = insertWire(wires, fresh, input.position);
      await writeWiresJson(environment.path, updated);
      index.wires.set(id, { id, environmentId });
      const added = updated.find((wire) => wire.id === id);
      if (!added) throw new Error("addWire: the new wire went missing from the list.");
      return added;
    }),

    removeWire: (wireId) => serial(async () => {
      const { environment, wires } = await findWire(wireId);
      await writeWiresJson(environment.path, removeWireFromList(wires, wireId));
      index.wires.delete(wireId);
    }),

    moveWire: (wireId, position) => serial(async () => {
      const { environment, wires } = await findWire(wireId);
      const updated = moveWireInList(wires, wireId, position);
      await writeWiresJson(environment.path, updated);
      const target = updated.find((wire) => wire.id === wireId)?.to ?? "";
      return wiresTo(updated, target);
    }),

    setWirePin: (wireId, pin) => serial(async () => {
      const { environment, wires } = await findWire(wireId);
      const checked = pin === null ? null : checkPin(pin);
      const updated = wires.map((wire) => {
        if (wire.id !== wireId) return wire;
        const { pin: _old, ...rest } = wire;
        return checked === null ? rest : { ...rest, pin: checked };
      });
      await writeWiresJson(environment.path, updated);
      const changed = updated.find((wire) => wire.id === wireId);
      if (!changed) throw new Error("setWirePin: the wire went missing from the list.");
      return changed;
    }),

    reorderWires: (environmentId, targetId, wireIds) => serial(async () => {
      checkIdArgument(targetId, "module");
      const environment = await findEnvironment(environmentId);
      const updated = reorderList(normalizePositions(await readWiresJson(environment.path)), targetId, wireIds);
      await writeWiresJson(environment.path, updated);
      return wiresTo(updated, targetId);
    }),

    listWires: async (environmentId) => normalizePositions(await readWiresJson((await findEnvironment(environmentId)).path)),

    listWiresTo: async (environmentId, targetId) => {
      checkIdArgument(targetId, "module");
      const environment = await findEnvironment(environmentId);
      return wiresTo(normalizePositions(await readWiresJson(environment.path)), targetId);
    },
  };
}

function moduleRecord(file: ModuleJson, environmentId: string, folder: string): ModuleRecord {
  if (file.kind === "agent") return { ...file, settings: { ...file.settings }, environmentId, folder };
  return { ...file, settings: {}, environmentId, folder };
}

function checkIdArgument(value: unknown, kind: IdKind): void {
  if (!isId(value, kind)) throw new StorageError("invalid", `${JSON.stringify(value)} is not a valid ${kind} id.`);
}

/** Lower-case names of everything in a folder. */
async function namesIn(folder: string): Promise<Set<string>> {
  return new Set((await readdir(folder)).map((name) => name.toLowerCase()));
}

/** Runs a read; "not found" gives undefined, any other error is passed on. */
async function unlessMissing<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof StorageError && error.code === "not-found") return undefined;
    throw error;
  }
}
