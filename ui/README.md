# ui

The page. Small files, one per view or piece; no file over about 400 lines.
Screens follow the design rules (the look carries over from the old app).
Views: Grid view, Chat view, Context logic view, Agent logic view.

- `main.ts`: frame, current environment, empty state or the Context logic view.
- `lib/`: talking to the app, making elements, the box menu.
- `environment-picker/`: the stand-in bar line and the empty state.
- `context-view/`: the Context logic view (static state).
- `style/`: `theme.css` (variables), `shell.css`, `common.css`, one file per view.
- `testing/`: headless-browser scripts for walking through the page (node, not page code).
