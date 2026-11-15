# providers

`types.ts` is the one interface every provider implements. `registry.ts` keeps the
known providers by id. One folder per provider (`claude/`, `gemini/`, `fake/`).
Sign-in routes are separate, removable pieces inside each provider folder:
`signin-official` and `signin-personal`. The app must build and run with every
`signin-personal` folder deleted. See docs/STRUCTURE.md for how to add a provider.
