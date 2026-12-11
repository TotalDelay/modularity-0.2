# Modularity 0.2 (early snapshot)

An agent app where everything an agent receives is wired in plain sight.

> **This is an early snapshot of work in progress** (November 2026). Development continues in a private
> repository; the current version is much further along and is not published here.

Most agent tools build the prompt somewhere you cannot see: a system prompt, some files, earlier messages, all joined
in an order you have to guess. In Modularity each piece of context is a box on a canvas, and a wire from a box to an
agent is the only way something reaches it. What the agent gets is exactly what is drawn, in the order drawn, and
every model call can be opened to see what was sent.

![Context logic view: a context module with two files, wired to an agent; one wire carries only lines 2-3](docs/screenshots/context-view.png)

## What this snapshot has
- **Environments** holding context modules and agents, laid out on a canvas (the *Context logic view*).
- **Context modules**: folders of text files edited in place. A wire delivers the whole module, one file, or an
  exact range of lines, and its label shows what it delivers and how big it is.
- **What it gets**: an agent's complete context, piece by piece and in order, with character and token estimates;
  groups can be reordered by dragging.
- **Cache pins**: mark where the provider may cache the request (for Claude), shown warm or cold as calls go out,
  with the reason when a pin is refused.
- **Chat view**: sessions with an agent, live streamed answers, queued messages, stop, pictures, renaming, a draft
  kept over reloads, several pages in sync. Under every answer, **What was sent**: the exact pieces of that call and
  the usage the provider reported.
- **Providers**: Claude and Gemini behind one interface, each with a sign-in setting (API key or a personal
  sign-in), plus a stand-in provider with scripted answers for tests and demos.

![What it gets: the agent's whole context in order](docs/screenshots/what-it-gets.png)

![What was sent: the exact pieces of one call and its usage](docs/screenshots/what-was-sent.png)

## How it is built
- Node.js and TypeScript **with no dependencies**: only Node built-ins, run directly with Node's type stripping.
  `deno check` does the type checking (`strict`, erasable syntax only).
- `core/` storage, context assembly, cache warmth and sessions (no HTTP); `providers/` one folder per provider;
  `server/` a thin HTTP and live-events layer; `ui/` the page, plain modules without a framework; `os/` one door per
  operating-system feature.
- Plain files for all data, each with a format number; run-time data lives outside the repository.
- Tests beside the code (`x.ts` + `x.test.ts`, 334 of them) driven by the stand-in provider, and browser walks
  (`ui/testing/walk-*.ts`) that click through the real page in headless Chromium and take screenshots; the pictures
  above come from them.

## Run it
Requires Node 22.6+ (type stripping) and, for the type check, Deno.

```
./start --data ~/modularity-data --port 4300   # then open http://localhost:4300
./start --data /tmp/demo --fake-provider       # with the stand-in provider, no keys needed
./check                                        # deno check . && node --test
node ui/testing/walk-context-view.ts           # a browser walk (needs Chromium)
```

API keys are set in the provider set-up on the page or come from the environment (`ANTHROPIC_API_KEY`, …).
The personal Google sign-in needs your own OAuth client: set `GEMINI_PERSONAL_CLIENT_ID` and
`GEMINI_PERSONAL_CLIENT_SECRET`.

## Documentation
- `docs/STRUCTURE.md`: how the code is laid out, one section per part.
- `docs/CARRY-OVER.md`: lessons from the first version, turned into rules for this rewrite.

## Author
Built by [David Grubešić](https://github.com/DavidGrubesic), directing AI coding agents through a pipeline of small
jobs, each merged only after the full test suite passes.

## Licence
MIT, see `LICENSE`. Fonts in `ui/fonts/`: Inter and IBM Plex Mono, SIL Open Font License (their licence files are
beside them).
