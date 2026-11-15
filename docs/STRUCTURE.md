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
- `providers/gemini/gemini.ts`: `createGeminiProvider({ signIn })` with a route from `signin-official/official.ts` (`createOfficialSignIn({ dataFolder })`, key in `<data>/signin/gemini-api-key.json` or `GEMINI_API_KEY`) or `signin-personal/personal.ts` (`createPersonalSignIn({ dataFolder })`, login via `login.ts` `startLogin`); `translate.ts` and `stream.ts` are shared by both routes, `route.ts` is what a route provides.

### Adding a provider

1. Make `providers/<id>/` with a file that exports a function returning a `Provider`.
2. Translate `ProviderRequest` to the provider's own format and its stream back to `ProviderEvent`s;
   keep the rules in `types.ts`. Nothing provider-specific goes into `types.ts`.
3. Sign-in goes in `providers/<id>/signin-official/` and, if wanted, `providers/<id>/signin-personal/`.
   The provider must work with `signin-personal/` deleted, so nothing else imports from it directly.
4. Test it with recorded streams beside the code; never call the real service or read real sign-ins.
5. Register it where the app starts (with `registry.register(...)`) and add a line here.
