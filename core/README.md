# core

The heart of the app: plain-file storage (every format carries `"format": <number>`), ids,
environments, modules, pointers, context assembly, sessions and the turn.

No HTTP and no screen code here. Core talks to models only through `providers/types.ts`
and to the operating system only through `os/`.
