# How Modularity 0.2 is put together

Kept true by every job: when you add something, add or fix its lines here.

## Layout

| Folder       | What lives there |
|--------------|------------------|
| `core/`      | Plain-file storage (a format number on every file), ids, environments, modules, pointers, context assembly, sessions, the turn. No HTTP, no screen code. |
| `providers/` | `types.ts` (the one provider interface), `registry.ts` (providers by id), one folder per provider: `claude/`, `gemini/`, `fake/`. |
| `os/`        | One door per operating-system thing (window, command, notify, clipboard). Linux first, Windows next. |
| `server/`    | HTTP and live events; thin, calls `core/`. |
| `ui/`        | The page; one small file per view or piece, none over ~400 lines. |
| `docs/`      | This file; `CARRY-OVER.md` (old fixes not to lose) comes with a later job. |

Tests sit beside the code they test: `x.ts` and `x.test.ts`.
Run-time data lives outside the repo (`--data <folder> --port <n>`); tests use temp folders.

## Import convention (both node and deno check accept it)

- Relative imports name the file with its `.ts` ending: `import { createFakeProvider } from "./fake/fake.ts";`
- Node built-ins always carry the `node:` prefix: `import { test } from "node:test";`, `import fs from "node:fs/promises";`
- Types are imported with `import type { Piece } from "../providers/types.ts";` (a plain import of a
  type fails in node at run time; `deno check` catches it through `verbatimModuleSyntax`).
- Only syntax that can be erased: no `enum`, no `namespace`, no constructor parameter properties
  (`constructor(private x)`); use union types and plain objects instead. `deno check` refuses the rest
  through `erasableSyntaxOnly`.
- No packages, no URL or `npm:` imports, no import maps. Only Node built-ins and our own files.

The compiler settings are in `deno.json` (`strict`, `noUncheckedIndexedAccess`, no lock file).

## Checking

`./check` in the repo root runs `deno check .` (every `.ts` file) and then `node --test` (every
`*.test.ts`). Both always run; the exit code is non-zero if either fails. A job is done only when it passes.

## Providers

- A provider is an object of type `Provider` from `providers/types.ts`: `id`, `label`, `models()`,
  `send(request, signal)` returning an async stream of `ProviderEvent`s.
- The rules every provider keeps are written at the top of `providers/types.ts` (pieces in exactly the
  given order, nothing added, errors as an error event, one done or error at the end, abort ends with
  done "stopped").
- `providers/registry.ts`: `createProviderRegistry()` gives `register`, `list`, `get(id)`; a second
  provider with the same id is refused.
- `providers/fake/fake.ts`: `createFakeProvider({ answers })` for tests. Each `send()` plays the next
  scripted answer (events plus `{ type: "wait", ms }` pauses) and records a copy of the request in
  `fake.requests`, so tests can check the exact pieces and their order.
- `providers/claude/claude.ts`: `createClaudeProvider({ signIn, fetch?, baseUrl?, modelListFile? })` with a sign-in piece from
  `signin-official/official.ts` (`createOfficialSignIn({ dataFolder, env })`: key in `<data>/secrets/claude-api-key.json`
  or `ANTHROPIC_API_KEY`) or `signin-personal/personal.ts` (`createPersonalSignIn({ loginFile })`: Claude Code's login).

### Adding a provider

1. Make `providers/<id>/` with a file that exports a function returning a `Provider`.
2. Translate `ProviderRequest` to the provider's own format and its stream back to `ProviderEvent`s;
   keep the rules in `types.ts`. Nothing provider-specific goes into `types.ts`.
3. Sign-in goes in `providers/<id>/signin-official/` and, if wanted, `providers/<id>/signin-personal/`.
   The provider must work with `signin-personal/` deleted, so nothing else imports from it directly.
4. Test it with recorded streams beside the code; never call the real service or read real sign-ins.
5. Register it where the app starts (with `registry.register(...)`) and add a line here.

## Core storage (`core/storage/`)

- `openStore(dataDir)` in `store.ts` gives one instance's data folder: environments, modules (with their
  files) and wires. Plain files are the truth; the index (`id-index.ts`, id -> folder) is rebuilt from them
  at start and by `reindex()`, and a lookup that misses re-reads the folder once, so folders renamed by hand
  keep working. Changes run one at a time. Errors are `StorageError` (`errors.ts`) with a `code`
  (not-found, invalid, conflict, too-new, unreadable) and a plain message.
- On disk (`records.ts` has the names and format numbers, all format 1 for now):
  ```
  <data>/environments/<env-folder>/environment.json   { format, id "env_…", name, description }
                                   wires.json         { format, wires: [{ id "wire_…", from, to, delivers, position }] }
                                   modules/<module-folder>/module.json   { format, id "mod_…", kind, label, settings }
                                                           files/…       the module's content
  ```
  Folder names are made from the name or label (`folder-names.ts`) and follow renames; ids never change.
- Every JSON file starts with `"format"`; a newer number than the code knows is refused (`too-new`), never
  read. Writes go to a hidden file beside the target and are renamed into place (`format-file.ts`).
- Kinds: `agent` (settings are exactly provider, model, effort; no files) and `context` (no settings; its
  files are its content). Paths inside `files/` are checked by `file-paths.ts` and may not escape, also not
  through links.
- A wire delivers `{ kind: "whole" }`, `{ kind: "files", files }` or `{ kind: "lines", file, from, to }`
  (1-based, both ends included); `position` is its place (0 = first) among the wires into the same target in
  that environment (`wire-order.ts`). Wires name modules by id only; for now both ends must be in the
  environment the wire is drawn in (one check in `addWire`, the file format does not need it).
