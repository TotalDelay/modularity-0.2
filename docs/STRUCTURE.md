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
| `docs/`      | This file; `CARRY-OVER.md` (old fixes from the old app not to lose, one entry each, read before touching an area). |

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
  `fake.requests`, so tests can check the exact pieces and their order. `cacheRules` makes it take pins (without: none,
  like Gemini); a scripted usage step is sent as written (a test says "read" or "not read"); with `cache: createFakeCache(rules)`
  (`fake/cache.ts`, a pretend cache per model: pinned prefixes written, read back by a later request with the same start
  while their time lasts, nothing under the minimum) an answer without a usage step gets its usage from that cache.
- **Cache pins** (`types.ts`): a provider that takes pins has `cacheRules(model)` → `{ most, longerFirst, minimumTokens,
  minimumKnown }`; without it (Gemini) core sends no pins and says so. `cacheScope` is set by `server/provider-setup.ts`
  to the sign-in route ("official" / "personal"), so warmth is kept apart per route. Claude: `claude/cache-rules.ts`
  (4 pins, longer first, per-model minimums from Anthropic's documentation; 4096 as a marked guess for unlisted models).
- `providers/claude/claude.ts`: `createClaudeProvider({ signIn, fetch?, baseUrl?, modelListFile? })` with a sign-in piece from
  `signin-official/official.ts` (`createOfficialSignIn({ dataFolder, env })`: key in `<data>/secrets/claude-api-key.json`
  or `ANTHROPIC_API_KEY`) or `signin-personal/personal.ts` (`createPersonalSignIn({ loginFile })`: Claude Code's login).
  When its token has under 2 min left it runs `claude -p . --model sonnet` once (spawned, shared by all waiting calls) with
  HOME = the login file's grandparent (`claudeHomeFor`: the path must end in `.claude/.credentials.json`, else an error says so)
  and TERM=dumb, so Claude Code refreshes that very file; the sign-in never writes the file itself.
- `providers/gemini/gemini.ts`: `createGeminiProvider({ signIn })` with a route from `signin-official/official.ts` (`createOfficialSignIn({ dataFolder })`, key in `<data>/secrets/gemini-api-key.json` or `GEMINI_API_KEY`) or `signin-personal/personal.ts` (`createPersonalSignIn({ dataFolder })`, login via `login.ts` `startLogin`); `translate.ts` and `stream.ts` are shared by both routes, `route.ts` is what a route provides.

### What every provider shares (job types-gaps)

- **Usage** (`UsageEvent`), one meaning for all, so counts add up across providers: `input` = input tokens neither read
  from the cache nor written to it; `cacheRead` = read from the cache; `cacheWrite` = written to it (0 where the provider
  reports none); `input + cacheRead + cacheWrite` = the whole input; `output` = everything produced, thinking included.
  Claude reports it so as it comes; Gemini's `promptTokenCount` (+ `toolUsePromptTokenCount`) includes cached tokens,
  so `cachedContentTokenCount` is taken out of `input` and given as `cacheRead`; Google reports no writes (`cacheWrite` 0).
- **Route pieces.** Text a sign-in route itself puts before the pieces (Claude personal: the billing line) is reported
  by the provider as `{ type: "routePieces", pieces: [Piece] }` before the request goes out (source `signin-<route id>`,
  label "<route label> (required by this sign-in route)"); none for routes that add nothing. A second attempt reports again.
- **Parts another provider made** (a session whose agent changed provider; `provider` on thinking and tool calls says
  who made them, set by core). Thinking from another provider is **dropped** by both: Claude takes back only thinking
  it signed, Google never takes thinking text back, and passing one model's notes to another as text would be words
  nobody wrote into the conversation; the text stays in the session for the screen. Tool calls: **Gemini** keeps them
  as `functionCall` / `functionResponse` with Google's stand-in signature (`skip_thought_signature_validator`) and never
  the other signature (Google's own signatures carry the mark `google:`); **Claude** turns them and their results into
  plain text, `[Called tool X with {json}]` and `[Tool X result]: …` (`error` for a failed one; pictures of the result
  stay pictures), because Claude refuses a tool call in a thinking conversation unless its own signed thinking comes
  with it. A part without `provider` counts as Claude's own on the Claude side.
- **Usage-window limit** (T7): an error event with `usageLimit: { resetAt? }` (ms) and `retryable: false`. Claude: a 429
  whose `anthropic-ratelimit-unified-status` is `rejected`, or a `retry-after` over 120 s (`claude/limits.ts`); reset from
  `…-unified-reset`, else the rejected window's `…-5h-reset` / `…-7d-reset`, else `…-5h-reset`, else `retry-after`.
  Gemini: a 429 asking to wait over 120 s (`retry-after`, `retryDelay`, or "reset after 2h30m5s") or naming a daily quota;
  reset = now + that wait. Not used: the old app's "limit anywhere in the body", because Claude's short per-minute
  replies say "rate limit" too and must be retried.
- **Picture limits**: `imageLimits: { maxSide, maxBytes }` on the provider (file bytes). Claude 2000 px, 3.75 MB (5 MB
  as base64; Claude scales below 2000 px itself, and 2000 is its limit with many pictures). Gemini 3072 px (Google scales
  larger ones down itself), 3.75 MB a picture; Google's 20 MB per request is not checked. Without it core uses 2000 px, 3.75 MB.

### Adding a provider

1. Make `providers/<id>/` with a file that exports a function returning a `Provider`.
2. Translate `ProviderRequest` to the provider's own format and its stream back to `ProviderEvent`s;
   keep the rules in `types.ts`. Nothing provider-specific goes into `types.ts`.
3. Sign-in goes in `providers/<id>/signin-official/` and, if wanted, `providers/<id>/signin-personal/`.
   The provider must work with `signin-personal/` deleted, so nothing else imports from it directly.
4. Test it with recorded streams beside the code; never call the real service or read real sign-ins.
5. Build it from the settings in `server/provider-setup.ts` (where the app registers providers) and add a line here.

## Core storage (`core/storage/`)

- `openStore(dataDir)` in `store.ts` gives one instance's data folder: environments, modules (with their
  files) and wires. Plain files are the truth; the index (`id-index.ts`, id -> folder) is rebuilt from them
  at start and by `reindex()`, and a lookup that misses re-reads the folder once, so folders renamed by hand
  keep working. Changes run one at a time. Errors are `StorageError` (`errors.ts`) with a `code`
  (not-found, invalid, conflict, too-new, unreadable) and a plain message.
- On disk (`records.ts` has the names and format numbers; module.json and wires.json are written as format 2 only while
  they hold an agent's `conversationPin` or a wire's `pin`, else format 1, so older versions still read them):
  ```
  <data>/environments/<env-folder>/environment.json   { format, id "env_…", name, description }
                                   wires.json         { format, wires: [{ id "wire_…", from, to, delivers, position, pin? }] }
                                   modules/<module-folder>/module.json   { format, id "mod_…", kind, label, settings }
                                                           files/…       the module's content
  ```
  Folder names are made from the name or label (`folder-names.ts`) and follow renames; ids never change.
- Every JSON file starts with `"format"`; a newer number than the code knows is refused (`too-new`), never
  read. Writes go to a hidden file beside the target and are renamed into place (`format-file.ts`).
- Kinds: `agent` (settings are exactly provider, model, effort and, once set, `conversationPin` "off" | "5m" | "1h"; missing
  reads as "5m" (`conversationPinOf`), and settings sent without it keep the stored one; no files) and `context` (no settings; its
  files are its content). Paths inside `files/` are checked by `file-paths.ts` and may not escape, also not
  through links.
- A wire delivers `{ kind: "whole" }`, `{ kind: "files", files }` or `{ kind: "lines", file, from, to }`
  (1-based, both ends included); `position` is its place (0 = first) among the wires into the same target in
  that environment (`wire-order.ts`). Wires name modules by id only; for now both ends must be in the
  environment the wire is drawn in (one check in `addWire`, the file format does not need it).
- `layout.ts`: where modules sit on a view's canvas, `<env-folder>/layout-context.json` `{ format, positions: { <module id>:
  { x, y } } }` (a view's layout is not the module, so not in module.json). Reading ignores ids that are no longer
  modules and gives missing ones a free place (`placeModules`, not written until moved); writing merges and drops
  gone ids. Routes in `server/routes/layout.ts` (writes one at a time; a rename meanwhile is retried once).

## Server, page shell and os doors (job server-shell)

**Starting and stopping.** `./start [--data <folder>] [--port <n>] [--open] [--resume | --no-resume] [--fake-provider]` in the repo root
(defaults: port 4300, data folder `../data` beside the repo; `--port 0` picks a free port). It listens on
127.0.0.1 only and answers only requests whose Host is `127.0.0.1:<port>` or `localhost:<port>`.
SIGTERM, SIGINT or SIGHUP stop it cleanly: live streams end, connections close, the running record goes.
- `server/main.ts`: reads the arguments, calls `startApp`, prints `… is running at <url>`, handles the signals.
- `server/instance.ts`: one app per data folder. `<data>/running.json` (`format: 1`) holds the pid and
  `processIdentity(pid)` (os door: boot id + start time). A start refuses only when that pid still has
  that identity; a record of a gone process or a reused number (after a reboot) is replaced.
- `server/app.ts`: `startApp({ dataDir, port, resume?, fakeProvider?, env?, providerFetch?, geminiLoginPort?, retryDelay? })` →
  `{ url, port, dataDir, router, store, settings, providers, sessions, publish, stop() }` (see "Settings, providers and sessions").
  Order per request: Host check → `GET /events` → router → files from `ui/` → 404 JSON.
- `server/about.ts`: app name and version. `server/routes/health.ts`: `GET /health` → `{ app, version, dataFolder }`.

**Routes.** `server/router.ts`: `router.add(method, "/things/:id", handler)`; the handler gets
`{ params, query, body, request, response }` and returns any JSON value (200; `undefined` → `{ ok: true }`),
`withStatus(201, value)`, or `RESPONDED` after writing the answer itself. Throw `new HttpError(404, "plain
message")` for a known failure; the router's `statusOf` option gives the status of other errors (the app
maps storage errors, see below); anything else is a 500. Every error goes back as `{ error: "<message>" }`
and is logged. Bodies must be JSON (`content-type: application/json`), at most 10 MB. A path with a route
but another method gets 405. Put a group of routes in `server/routes/<name>.ts` as
`register<Name>Routes(router, deps)` and call it in `startApp`.

**Live events.** `server/events.ts`; the app's one instance is `app.publish({ type: "thing.changed", ... })`
(any JSON fields beside `type`; `at`, the time in ms, is added when missing). Pages read `GET /events`
(server-sent events; `?type=a,b` and `?session=<id>` filter); a `{"type":"ping"}` goes out every 20 s. Events while no page listens are not kept. In the page:
`ui/live.ts` → `onLiveEvent(fn)`, `onLiveState(fn)` ("connecting" | "live" | "lost"); it reopens a dropped
stream by itself and then tells listeners `{ type: "reconnected" }`: reload what you show.

**Page code convention (every ui job follows it).** Page code is TypeScript in `ui/*.ts`; the server
sends it as JavaScript with Node's own type stripping (`stripTypeScriptTypes` from `node:module`, strip
mode, so lines and columns stay the same), kept in memory per file until the file changes; the browser
asks again each load (`no-cache` + ETag). No build step, nothing installed.
- First line of every ui `.ts` file: `/// <reference lib="dom" />` (so `deno check` knows the page's types).
- Imports are relative with the `.ts` ending, types with `import type`; only erasable syntax (same rules as
  the rest of the repo). Timers: type them `ReturnType<typeof setInterval>` (node types are visible too).
- Files are served from `ui/` at `/` (so `ui/main.ts` is `/main.ts`); names starting with "." are never served.
- `ui/ui.test.ts` checks that every ui file strips and its imports exist; `server/static.ts` exports `stripTypes`.
- `ui/index.html` loads `style/theme.css` (shared style variables: colours, type, spacing, from the old
  app; views use the variables, never their own numbers), `style/shell.css` (frame), then `main.ts`.
- The frame (`ui/main.ts`): `header.bars` (bar lines: `.bar-line` with `.zone.left|centre|right`)
  above `main.main` (where a view is drawn; empty shows the grid). `ui/connection-sign.ts` is the small
  Live / Not connected sign in the bottom-right corner.
- A page folder must not share its first address part with a route (`/environments/...` is a route, so the
  environment picker lives in `ui/environment-picker/`).
- Style files: `style/theme.css` (variables only), `style/shell.css` (frame), `style/common.css` (shared `ui-`
  buttons, fields, error lines, the box menu `bm-`; `[hidden]` always hides), one file per view with its own prefix.

**The page (job context-view).**
- `ui/main.ts` keeps the list of environments and the current one (remembered in the window's local storage),
  shows the empty state (`environment-picker/env-empty.ts`) or the stand-in bar line (`environment-picker/env-bar.ts`,
  marked as a stand-in until bar lines are user-built) and one view of the environment: the Context logic view or the
  Chat view (switched in the bar line; remembered per window in session storage, the last one used also in local
  storage for a new window). Every view gives main `{ environmentId, kind, setEnvironment, confirmLeave, hasUnsaved,
  flush?, dispose }`. Switching asks the view first (`confirmLeave`, unsaved text is never dropped silently).
- `ui/lib/`: `api.ts` (`api(method, address, body)`, throws `ApiError` with the server's own words), `dom.ts`
  (`el`, `svg`, `setText`, `setClass`: no HTML strings), `box-menu.ts` (the design rules' box menu; no side lists yet; `code: true` shows a hint
  as written, in mono), `provider-lists.ts` (GET /providers and each provider's models as last read, shared by all views,
  failures kept with the server's words and status; read again after providers.changed, settings.changed, reconnection),
  `markdown.ts` (the Markdown agents write → elements, never HTML strings; parsing tested in node).
- `ui/context-view/` (classes `cx-`): `view.ts` holds the view of one environment: reads everything in one go
  (`data.ts`: modules, wires, layout, file lists, each agent's assembly), newest reading wins, every live event
  or `reconnected` reads again; drawing is kept per id (boxes, rows, wires, labels, groups) and only what differs
  changes; a dragged box keeps its place until its stored place comes back; `dispose()` stops all drawing.
  `module-box.ts` (frame, drag by the head, rename, menu, delete with one confirmation), `context-body.ts` (files,
  add, the whole-module port, file rows to drag), `file-editor.ts` (editor, Ctrl+S, unsaved guard, the selected-lines
  handle), `agent-body.ts` (provider, model, effort and the conversation pin, as menus from `agent-menus.ts`; a pick is saved at
  once and shown while saving, the conversation pin through `PUT /modules/:id/conversation-pin`, "5 m (default)" while the agent
  has none of its own; the rules in `agent-choices.ts`, tested in node: an off provider stays offered and links to the providers'
  set-up and is said once, under the provider (the model menu then only says "models show once the provider is set up"),
  a model or effort the lists do not offer stays the agent's value and is said, never changed on its own),
  `what-it-gets.ts` (the full assembled context; first what the sign-in route puts before the pieces, read per Claude agent
  in `data.ts` from GET /providers/claude/route-pieces, with its own totals line; its error small; reorder by
  dragging a group; a pin mark after the piece each pin sits on, the conversation pin last, pin problems: blocking ones in red),
  `wires.ts` + `wire-report.ts` (lines, labels that never cover each other), `wire-pin.ts` (the pin part of a label: box menu
  none / 5 m / 1 h, the pin mark, "warm 54m" for the newest warm model or "cold" with the reason on hover and in the menu,
  "not sent", the wire's pin problems), `wire-text.ts` (one wire's exact text, its pin mark, remove), `wire-drag.ts` (drawing a new wire), `adder.ts` (the +), `pieces.ts` (a piece under its
  thin source header), `logic.ts` (the plain rules, tested in node: label words, sizes, selection to lines, order).
  Cache pins: `pin-logic.ts` (tested in node: countdown words, warmth now (a warm pin whose time is up reads "cold: the time
  ran out" by itself), a label's pin words, which pin problems go where, the conversation pin menu) and `pin-marks.ts` (the
  pin marks, classes `pm-`, style `style/pins.css`, also used by the Chat view; model names from the provider lists).
  The view has one clock (`ctx.onTick`, every second while the view lives) for the countdowns; warmth is read again with
  the assembly after warmth.changed, wires.changed, module.changed and reconnection.
  `mountContextView(main, environment, { focusModule, openProviders })` points a module out once drawn (the Chat view's agent link);
  `openProviders` opens the providers' set-up (the agent's "Set up providers" link).
- `ui/testing/`: node scripts that drive a headless Chromium (not page code; `ui.test.ts` skips them).
  `browser.ts`: `launchBrowser({ folder })` → `newPage(url)` with real pointer and key events, `waitFor`, `rect`,
  `drag`, `shot`, and the page's console errors (`takeProblems`). Each action brings its page to the front first:
  headless Chromium otherwise stops drawing frames now and then (rAF stops, screenshots hang).
  `walk-context-view.ts` walks the whole first page on a `test-instance.ts` instance (temp data under `~/.cache`, free port,
  `--no-resume --fake-provider`; the route pieces through a stand-in for that one answer inside the page):
  `node ui/testing/walk-context-view.ts [--keep]` (about a minute; not part of `./check`).
  `walk-chat-view.ts` (+ `walk-provider-setup.ts`) walks the Chat view and the provider set-up the same way, on a
  `test-instance.ts` instance (`--no-resume --fake-provider`, clean environment, home folder inside the temp folder):
  `node ui/testing/walk-chat-view.ts [--keep]`. `browser.ts` also has `wheel(target, deltaY)` and `shot(file, clip?)` (a close-up).
  The context walk also sets pins from the labels and the agent, sends through the routes, and checks warmth live
  (written, read, the time running out on the page's own clock, the text changed), the refusals and "not sent".

**The Chat view and the provider set-up (job chat-page).**
- `ui/chat-view/` (classes `ch-`): `view.ts` (sessions of the environment on the left, newest change first, "New
  session" with the only agent or a box menu of agents; the open session per window and environment), `session-list.ts`
  (rows kept per session), `chat.ts` (one open session: title renamed by double-click, agent line, messages, live part,
  typing box; reading newest-wins, events during a reading replayed on top, stream chunks applied once), `logic.ts` (tested
  in node: how session events change the chat's model, the list of blocks and their keys, undo steps, picture tags,
  wheel step, words), `blocks.ts` (each block's content: message, call without an answer, live answer with working
  state and running tools with Cancel, waiting countdown with Try now, the usage-limit wait (reset time, Carry on now,
  the carry-on-by-itself switch), error in the given words, queued with Send now),
  `follower.ts` (U1, U2, U7, U8: follow only at the bottom, keep the first block in view, Back to bottom), `composer.ts`
  (U9–U12: twin-measured growth, own undo, draft to the app after 300 ms and to local storage at once, Enter / Shift+Enter
  / Ctrl+J, `/stop`, pictures by paste, drop or button as base64 with `[image #N]` tags), `what-was-sent.ts` (a call's
  `routePieces` first, labelled as added by the sign-in (none in older call files), then its pieces under the "What it gets" piece look
  with a pin mark after each piece the call sent with a cache pin, tools, messages sent (and the conversation pin on the last
  of them, from the call's `pins`), usage), `agent-line.ts` (agent, provider, model, effort named by the provider lists' labels, provider readiness; link to the Context logic view).
- The page counts a session as working from the moment a send leaves until its answer comes back (the app may say
  "idle" for a moment first); that state never shows "Idle" in between.
- `ui/provider-setup/` (classes `ps-`): `panel.ts`, the stand-in place opened by the bar line's "Providers" button,
  in place under it (no wall); per provider the sign-in choice (`PUT /settings`), the state from `GET /providers`, a
  write-only API key field, Claude's login file path (the usual place only as a placeholder), Gemini's "Sign in with
  Google" (`POST /providers/gemini/login`, a new tab, the result from `provider.login`). Follows `providers.changed`.

**os doors.** `os/<thing>.ts` picks the system's version in `os/<system>/<thing>.ts`; same exported
functions everywhere. Now: `openPage(url)` (`os/open-page.ts`, Linux: xdg-open with the desktop's
settings rebuilt by `os/linux/desktop-env.ts`, for anything opened on the screen) and
`processIdentity(pid)` (`os/process.ts`, Linux: /proc). Tests of a door use a stand-in command first in PATH.

**Storage routes (job app-wiring).** `startApp` opens the store on the data folder (`openStore`), logs each
problem the index found (`data folder problem: <path>: <message>`) and hands `{ store, publish }` to the route
groups in `server/routes/`: `data-folder.ts`, `environments.ts`, `modules.ts`, `module-files.ts`, `wires.ts`
(shared bits in `storage-routes.ts`). `app.store` is the open store. JSON in and out; ids are the storage ids.
A file path travels in the query, encoded (`?path=${encodeURIComponent("notes/plan.md")}`), so it may hold "/".

| Method | Address | Body | Answer |
|--------|---------|------|--------|
| GET    | `/problems` | | `{ problems: [{ path, message }] }` |
| POST   | `/reindex` | | `{ problems }` (reads the data folder again) |
| GET    | `/environments` | | `{ environments: [Environment] }` (by name) |
| POST   | `/environments` | `{ name, description? }` | 201 `{ environment }` |
| GET    | `/environments/:id` | | `{ environment, modules: [ModuleSummary], wires: [Wire] }` |
| PUT    | `/environments/:id/name` | `{ name }` | `{ environment }` |
| PUT    | `/environments/:id/description` | `{ description }` | `{ environment }` |
| DELETE | `/environments/:id` | | `{ ok: true }` (its modules, files and wires go too) |
| POST   | `/environments/:id/modules` | `{ kind: "agent", label, settings: { provider, model, effort } }` or `{ kind: "context", label }` | 201 `{ module }` |
| GET    | `/modules/:id` | | `{ module }` |
| PUT    | `/modules/:id/label` | `{ label }` | `{ module }` |
| PUT    | `/modules/:id/settings` | `{ settings }` | `{ module }` (an agent's `conversationPin` is kept when not named) |
| PUT    | `/modules/:id/conversation-pin` | `{ conversationPin: "off" \| "5m" \| "1h" }` | `{ module }` (agents only; module.changed) |
| DELETE | `/modules/:id` | | `{ ok: true }` (wires to and from it go too) |
| GET    | `/modules/:id/files` | | `{ files: [{ path, size }] }` (by path) |
| GET    | `/modules/:id/file?path=<p>` | | `{ path, text }` |
| PUT    | `/modules/:id/file?path=<p>` | `{ text }` | `{ ok: true }` (makes folders; replaces) |
| DELETE | `/modules/:id/file?path=<p>` | | `{ ok: true }` |
| GET    | `/environments/:id/wires` | | `{ wires: [Wire] }` (all of the environment) |
| POST   | `/environments/:id/wires` | `{ from, to, delivers, position? }` | 201 `{ wire }` (no position: last) |
| DELETE | `/environments/:id/wires/:wireId` | | `{ ok: true }` |
| PUT    | `/environments/:id/wires/:wireId/position` | `{ position }` | `{ wires }` (into its target, in order) |
| PUT    | `/environments/:id/wires/:wireId/pin` | `{ pin: "5m" \| "1h" \| null }` | `{ wire }` (null takes it off; wires.changed) |
| DELETE | `/environments/:id/wires/:wireId/pin` | | `{ wire }` (without pin; wires.changed) |
| GET    | `/environments/:id/wires-into/:moduleId` | | `{ wires }` (into that module, in order) |
| PUT    | `/environments/:id/wires-into/:moduleId` | `{ wires: [wireId, …] }` (every one, new order) | `{ wires }` |
| GET    | `/environments/:id/assembly/:agentId` | | `{ pieces, report }` of `agentAssembly` (core/cache/report.ts: pins checked for the agent's provider and model, warmth filled in; 404 when the agent is not in that environment) |
| POST   | `/cache-warmth/rebuild` | | `{ problems }`: the warmth file made again from the call files |
| GET    | `/environments/:id/layout/context` | | `{ positions: { <module id>: { x, y } } }` (every module; missing ones get a free place) |
| PUT    | `/environments/:id/layout/context` | `{ positions: { <module id>: { x, y } } }` (only those that moved) | `{ positions }` (complete) |

Shapes are those of `core/storage/types.ts`: Environment `{ id, name, description, folder }`, module
`{ id, environmentId, kind, label, settings, folder }`, ModuleSummary (same without settings), Wire
`{ id, from, to, delivers, position }` with delivers `{ kind: "whole" }`, `{ kind: "files", files }` or
`{ kind: "lines", file, from, to }`.

Errors answer `{ error: "<message>" }`; a storage error keeps its message unchanged (show it as is):
not-found 404, invalid 400, conflict 409 (say a duplicate wire), too-new and unreadable 422 (a stored file
the app will not read: the request was fine, the data is not). A body that is not a JSON object, a missing
`?path=` or a wrong `text`/`wires` field is 400; a wire id not in the environment of the address is 404.

Live events, one after each successful change (all carry `at`; then reload what you show from the routes):

| Type | Fields | Sent after |
|------|--------|------------|
| `environment.changed` | `environment`, `deleted?: true` | create, rename, description, delete |
| `module.changed` | `environment`, `module`, `deleted?: true`, `wires?` (ids removed with a deleted module) | create, label, settings, delete |
| `module.files.changed` | `environment`, `module`, `path`, `deleted?: true` | write, delete of a file |
| `wires.changed` | `environment`, `target` (the module the wires go into), `wires` (ids involved; after a reorder all of them in the new order), `deleted?: true` | add, remove, move, reorder, pin set or taken off |
| `layout.changed` | `environment`, `view` ("context"), `modules` (ids that moved) | `PUT …/layout/context` |
| `data.reindexed` | `problems` (how many) | `POST /reindex`: anything may have changed, reload all |

**Server tests** use temp data folders and port 0; `server/testing.ts` has `readEvents(url)`, `waitUntil`,
`startTestApp(t, options?)` (temp data folder, port 0, cleaned up; also `resume: false`, `env: {}` and a network that
refuses every request, so no test reads this machine's keys or reaches a real provider; other startApp options pass
through), `call(url, method, address, body?)`, `withoutTime(event)`, `noNetwork` and `makeChatSetup(url)` (an environment
with an agent on provider "fake" and a context module wired whole into it).

## Settings, providers and sessions over HTTP (job session-routes)

**Settings.** `server/settings.ts`: `<data>/settings.json`, read at start (written with the defaults when missing),
changed one at a time with atomic writes. Choices only, never a secret:
```
{ "format": 1,
  "providers": { "claude": { "signIn": "off", "loginFile": null }, "gemini": { "signIn": "off" } },
  "resumeOnStart": true }
```
`signIn` is `"official"`, `"personal"` or `"off"` (a fresh data folder: both off). `loginFile` is the full path of Claude
Code's login file for Claude's personal sign-in; the code has no default path (PC16; a suggestion for the page, not
served yet, is `claudeCodeLoginFile` in the personal piece, relative to the home folder). A newer format or a broken file stops the start.

**Providers.** `server/provider-setup.ts` builds the providers from the settings at start and after every settings
change (only those whose settings changed): official → `signin-official/`, personal → `signin-personal/`, off → none.
The sessions get one registry object whose contents are swapped (a running turn keeps its provider). The personal pieces
are loaded only there, by a dynamic import of their file path inside a try, and described by local types, so a build
without `signin-personal/` type checks, starts and serves; the provider's problem then says "this build has no personal
sign-in for Claude" (tested on a copy of the code without both folders in `server/start-sessions.test.ts`; the tests of
the personal pieces skip themselves when their folder is absent). Claude's saved model list: `<data>/providers/claude-models.json`.
State per provider: `off`, `ready` (official: a key in the data folder's secrets or the environment variable;
Claude personal: the login file exists; Gemini personal: a readable sign-in file) or `problem` with the plain reason.
API keys go through the providers' own `saveApiKey` into `<data>/secrets/`; no route ever answers with a key or token.
Gemini's personal sign-in takes the client secret only from `GEMINI_PERSONAL_CLIENT_SECRET` in the app's environment.

**The test-only fake provider.** `./start --fake-provider` (or `startApp({ fakeProvider: true })`) registers
`server/fake-provider.ts` as provider "fake" (model "fake-model"): every message gets the same short text in four chunks
250 ms apart; it takes cache pins (`FAKE_CACHE_RULES`: 4, longer first, from 10 tokens) and its usage comes from a pretend
cache kept for the life of the app (`providers/fake/cache.ts`), so warmth can be tried by hand. `fakeProvider: { answer: [...] }`
gives tests their own script (a usage step in it is sent as written). Never registered without it.
Test instance: `./start --data "$(mktemp -d)" --port 4391 --no-resume --fake-provider`, then make an agent with
`settings: { provider: "fake", model: "fake-model", effort: "low" }`.

**Sessions.** `startApp` opens `openSessions({ store, providers: registry, publish })` (no tools yet). Resume (S4/X4):
`recover()` runs after the server listens when started with `--resume` / `resume: true`, or with neither when the settings
say `resumeOnStart` (a fresh data folder: yes); `--no-resume` / `resume: false` leaves running sessions as they are (tests
and test instances always pass it). The log says `resume: N session(s) carry on (ids), M set idle (ids)` or `resume: off`.
`stop()` calls `sessions.close()` first (turns end, they carry on at the next resume), then closes the streams and the server.

| Method | Address | Body | Answer |
|--------|---------|------|--------|
| GET    | `/settings` | | `{ settings }` |
| PUT    | `/settings` | any part of the settings, say `{ providers: { claude: { signIn: "official" } } }` | `{ settings }` (the whole; 400 for unknown names or wrong values) |
| GET    | `/providers` | | `{ providers: [ProviderStatus] }` (claude, gemini, then fake when registered) |
| GET    | `/providers/:id` | | `{ provider: ProviderStatus }` |
| GET    | `/providers/:id/models` | | `{ models: [ModelInfo], problem }` (problem: Claude's note when the saved list was used); 409 off or unusable, 502 the provider failed |
| PUT    | `/providers/:id/api-key` | `{ apiKey }` | `{ apiKeySet }` (claude, gemini; never the key) |
| GET    | `/providers/claude/route-pieces?model=<id>` | | `{ signIn, pieces: [Piece] }`: what the sign-in route itself puts before the pieces (PC13) |
| POST   | `/providers/gemini/login` | | `{ url }`: open it in a browser; `provider.login` follows; 409 when the secret or the piece is missing |
| DELETE | `/providers/gemini/login` | | `{ cancelled }` |
| POST   | `/sessions` | `{ environmentId, agentModuleId, title?, carryOnAtReset? }` | 201 `{ session: SessionSummary }` |
| GET    | `/sessions?environment=<id>` | | `{ sessions, problems }` (newest change first; without `?environment` all) |
| GET    | `/sessions/:id` | | `{ session, messages, meta, draft }` |
| PUT    | `/sessions/:id/title` | `{ title }` | `{ session }` |
| GET    | `/sessions/:id/draft` | | `{ text }` |
| PUT    | `/sessions/:id/draft` | `{ text }` | `{ ok: true }` |
| POST   | `/sessions/:id/messages` | `{ text?, images?: [{ data: "<base64, no data: prefix>", mediaType: "image/png" }], now? }` | `{ queued, session }` |
| POST   | `/sessions/:id/send-now` | | `{ ok: true }` (cuts the answer or the wait; the queued words go in) |
| POST   | `/sessions/:id/stop` | | `{ session }` (once idle; also ends a usage-limit wait) |
| POST   | `/sessions/:id/carry-on` | | `{ session }`: ends the usage-limit wait now (409 when not waiting) |
| PUT    | `/sessions/:id/carry-on-at-reset` | `{ carryOnAtReset: true \| false }` | `{ session }`: the wish to carry on by itself after the reset |
| POST   | `/sessions/:id/tool-calls/:callId/cancel` | | `{ cancelled }` |
| GET    | `/sessions/:id/calls` | | `{ calls: [CallRecord] }` |
| GET    | `/sessions/:id/calls/:number` | | `{ call: CallRecord & { pieceTexts } }`: "what was sent" |
| GET    | `/sessions/:id/images/:name` | | the picture (messages name it `images/0001.png`) |

ProviderStatus: `{ id, label, signIn ("official" | "personal" | "off" | "built-in" for fake), state ("off" | "ready" |
"problem"), problem (plain text or null), apiKey ({ set, from: "data folder" | "environment" | null } or null),
loginFile? (claude), account? (gemini personal) }`. Session shapes are those of `core/session/types.ts`; storage errors keep
their statuses (a missing session 404, a wrong input 400). Pictures in a message body count against the 10 MB body limit.

**The page must show the route pieces.** `GET /providers/claude/route-pieces?model=` gives the blocks Claude's sign-in
route adds before the pieces (the personal route's billing block, labelled as required by that route; none for the
official route), for an agent's "What it gets". For a call's "what was sent" the call record itself keeps them as
`routePieces: [{ source, text, size }]` (size in characters; empty when the route adds nothing), next to the module
pieces, so nothing the model received is hidden and the provider need not be asked again.

Live events of this part (besides the session events below, which carry `session`, so `GET /events?session=<id>` follows one):

| Type | Fields | Sent after |
|------|--------|------------|
| `settings.changed` | `settings` (the whole) | `PUT /settings` |
| `providers.changed` | | a settings change, a saved API key, a finished Google sign-in: reload `GET /providers` |
| `provider.login` | `provider: "gemini"`, `ok`, `account` (ok) or `message` (failed) | Google's sign-in finished, failed or was cancelled |

## Context assembly (`core/assembly/`)

- `assembleContext(store, environmentId, agentModuleId)` in `assemble.ts` gives `{ pieces, report }`
  (`types.ts`): `pieces` is exactly what the model is sent, `report` is the same pieces for the screen, grouped
  by wire (wire id, position, source module id/label/kind, what it delivers; per piece its index in `pieces`,
  path, line range, characters, estimated tokens = characters / 4 rounded up, cache pin), with totals.
- Order: wires by position; whole module = its files sorted by path; named files = in the order named;
  lines = that range of the one file. A piece's text is the file's text exactly (or those lines, each with its
  own ending; `lines.ts` cuts them, "\n" ends a line, "\r\n" stays whole). The assembly adds no words.
- Problems (`report.problems`, also per wire) are plain sentences with a code: missing-module,
  unreadable-module, agent-source, missing-file, unreadable-file, lines-beyond-end (the existing lines are
  sent), empty-file (no piece: there is no text), no-files. Everything else is still assembled.
- Pure reading, files read fresh on every call. Throws only when the agent itself is missing or is not an agent.
- `assembleContext(store, env, agent, pinContext?)`: `pinFor()` in `assemble.ts` is the one place where pins are set on
  pieces: a wire's `pin` goes on the last piece that wire delivers; a pinned wire that delivers nothing gets the problem
  `pin-caches-nothing` ("this … pin caches nothing"). Nothing else ever adds a pin.
- `pins.ts`: `pinContextOf(settings, provider)` (provider, model, its `cacheRules`, the conversation pin) and `reportPins` →
  `report.pins` `{ provider, model, takesPins (null: provider not set up), rules, conversationPin { pin, fromDefault }, list,
  problems }`. `list`: wire pins in piece order, then the conversation pin; each `{ kind, wireId, pin, afterPiece, after
  (plain words), coversTokens (estimate of the pieces up to and including it; route text and tools not counted),
  plusConversation, sent, piecesFingerprint, warmth }`. Problems `{ code, wireId, message, blocksCall }`: too-many-pins
  (names those past the limit), pin-order (a 1 h pin after a 5 m one), pin-too-short (certain, or "probably" with the
  number used), pins-ignored ("Gemini does not take cache pins; pins are ignored for this agent."), pins-unchecked,
  pin-caches-nothing. pins-ignored only when the user placed a pin himself (a wire pin, or a conversation pin he set); a default
  conversation pin on a provider without pins is no problem (the page shows it greyed, "not sent"). `refusalOf(pins)`: the words of the blocking ones; the turn refuses the call with exactly them.
  `report.totals` also has `pins` and `pinProblems`.

## Cache warmth (`core/cache/`)

- `warmth.ts` `openWarmth(dataDir)` (one per sessions, `sessions.warmth`): per agent, provider, sign-in route
  (`cacheScope`), model and pin (the conversation pin also per session), `WarmthEntry` (`types.ts`) with the fingerprint
  of everything the provider saw up to the pin (`fingerprint.ts`: route text, tools, pieces, messages), the piece texts
  alone, the call, `at`, `warmUntil`, state. After every call with usage (`applyCall`): same prefix and still warm → read
  something: "confirmed" (renewed to the call's start + pin time), read nothing: "not-used"; otherwise wrote: "written",
  only read: "confirmed", neither: "not-used". The conversation pin counts as the same prefix when the call carries on
  from the call that set it (`SentPin.continues`). Shown (`reportEntry`, `addWarmth`) as `{ provider, scope, model, session,
  at, warmUntil, state, warm, words }`, also "expired" (time ran out) and "changed" (piece text before the pin changed);
  per pin newest first, one per model. Usage cannot tell which pin was read: any read counts for every unchanged pin.
- `<data>/cache-warmth.json` `{ format: 1, entries }`: only an index, rebuilt from the call files (each keeps `pins` and
  `cacheScope`) when missing or unreadable (the reason is logged at start) or by `POST /cache-warmth/rebuild`; entries cold
  for a day are dropped when written. A write that fails is told in the event, never silent.
- `report.ts` `agentAssembly({ store, providers, warmth }, env, agent)`: the assembly with pins checked and warmth filled in.

## Sessions and the turn (`core/session/`)

- `openSessions({ store, providers, publish, tools?, retryDelay?, toolGraceMs?, resetMarginMs? })` in `sessions.ts` gives
  `createSession`, `listSessions(environmentId?)` (→ `{ sessions, problems }`), `loadSession` (→ `{ session, messages,
  meta, draft }`), `renameSession`, `getDraft`/`setDraft`, `send(id, text, images?, { now?, from? })`, `sendNow`, `stop`,
  `carryOn`, `setCarryOnAtReset`, `cancelTool`, `listCalls`, `loadCall` (with the piece texts), `sessionFile`, `recover`
  (→ `{ resumed, settled, waiting, problems }`), `whenIdle`, `close`.
  One per instance; it keeps loaded sessions in memory (memory first, then the file writes in order, `live.ts`).
- A session belongs to one agent module of one environment. On disk (`files.ts`; format 1 everywhere, ids `ses_…`):
  ```
  <data>/sessions/<ses_id>/session.json    { format, id, environmentId, agentModuleId, title, titleFromUser, state, error, waiting, limit, carryOnAtReset, queue, createdAt, updatedAt, calls, images }
                           messages.jsonl  one message per line, exactly as sent (picture paths relative to this folder)
                           meta.jsonl      screen-only facts by message index { format, index, at, from, call? } / { format, index, at, change }
                           draft.json      { format, text }
                           calls/0001.json { format, number, provider, model, effort, pieces [{ sha256, source, cachePin? }], routePieces [{ source, text, size }], tools,
                                             messages { count, lastParts }, assembly (the full report), cacheScope, pins, outcome, usage, estimatedOutput, … }
                           pieces/<sha256>.txt   every distinct piece text, stored once
                           images/0001.png       the session's pictures (sent and from tools); messages point to them
  ```
  messages.jsonl is appended; it is rewritten whole (atomically) only when queued words join the last user message
  or a repair adds results. A call sent lines 1..count, the last only up to its first lastParts parts.
- The turn (`turn.ts`): before every call it reads the agent module, takes its provider from the registry, assembles the
  context, asks for the tools, puts queued words in, and repairs tool calls without a result (`history.ts`). Then it streams,
  publishes live, stores the answer (thinking and tool calls tagged with `provider`), runs the tool calls side by side
  (`tools.ts`) and sends their results back in one user message with any queued words. Temporary trouble (error event
  with `retryable`, or a thrown lost connection, `trouble.ts`) waits 2, 4, 8 … 30 s visibly and tries again; a refusal or
  another error ends in state `error` with the provider's words. Stop keeps what was streamed and answers running calls
  "Stopped by the user."; send now drops the partial answer and calls again. States: idle, running, error, waiting_reset.
  A send to an idle session publishes state running at once (no idle in between).
- Usage per call is what the provider reports, kept as is in the call file; it has the one meaning of `UsageEvent`
  (see Providers), so it adds up across providers.
- The usage-window limit (T7, `usageLimit` on the error): not retried. The turn ends in state `waiting_reset` with
  `limit: { reason, until, untilFrom: "provider" | "guess" (an hour when the provider named no time), carryOnAt }` and
  publishes `turn.limit`. Default it waits for the user (`carryOnAt` null); a session created with `carryOnAtReset: true`
  (or switched by `setCarryOnAtReset`) carries on by itself `resetMarginMs` (30 s) after the reset. While waiting, sent
  words are queued; `carryOn`, send-now or a send with `now` carry on at once (`turn.carryOn` why "user"), stop ends the
  wait (queued words go into the conversation, idle). After a restart, `recover()` leaves it waiting and arms the timer again.
- Pictures (PA3, `pictures.ts`, `png.ts`, Node's zlib only): before each call every picture of the conversation and the
  queue is checked against the provider's `imageLimits` (each file read once per set of limits). A PNG that is too big is
  shrunk by averaging (every PNG kind is read; written as 8-bit RGB or RGBA, smaller again until under the bytes) and
  saved beside the original as `images/0001-fit2000.png`; the message points to it from then on (rewritten, with the
  change "picture fitted for <provider>: …" in its facts). JPEG, GIF and WebP cannot be shrunk without an outside program:
  one that is too big is refused at send (400, the reason) and, when it came from a tool, ends the turn in error with the
  reason before the call ("Nothing was sent."), instead of sending what the provider would refuse.
- Events (`types.ts` `SessionEvent`; each has `session` and `at`): session.created, session.changed (summary: state, title,
  error, waiting, queued), session.draft, message.added / message.updated (index, message, meta), messages.truncated
  (length), text.chunk / thinking.chunk (index of the answer, call, text, estimatedOutput), tool.called (in the stream),
  tool.started, tool.finished (index of the assistant message, callId, isError, preview), call.started (index, call,
  provider, model, assembly totals and problems), call.ended (outcome, usage), turn.waiting (reason, attempt, inMs, text),
  turn.error (message), turn.limit (reason, until, untilFrom, carryOnAt, text), turn.carryOn (why: "reset" | "user"), warmth.changed (environment, agent, entries, problem).
  SessionSummary also has `limit` and `carryOnAtReset`.
- Cache pins in the turn: wire pins come with the pieces, the agent's conversation pin goes on the last message of every
  call (only in the request and the call file; messages.jsonl stays as typed), both only when the provider has `cacheRules`
  (else stripped). A blocking pin problem ends the turn in error with the report's words before anything is sent. The call
  file keeps `cacheScope` and `pins` (`SentPin`: kind, id, pin, fingerprints, messageCount, continues); then the warmth is
  updated and `warmth.changed` published (`environment`, `agent`, `entries`, `problem`; reload the assembly report).
- Not yet: shrinking JPEG, GIF and WebP pictures (needs a decoder or an outside program), undo/redo, built-in tools.
