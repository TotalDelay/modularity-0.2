# Carry-over checklist: old fixes the rewrite must not lose

The old app (its repo, read only) holds a month of fixes learned the hard way. This file turns them
into rules for 0.2. Before you call a job done, read the entries for the area you touched.

- **must**: the new app breaks without it as soon as that area exists. Build it in the first slice of the area.
- **later**: belongs to a part that is not built yet. Build it when that part is built.
- **Old:** where the old app does it (file and function, in the old app's repo), so you can look it up.
  The old code is reference only: copy the idea, not the code. A lot of it swallows errors on purpose
  (`catch {}`); 0.2 never does (brief, code rule 3).
- **signin-personal** marks entries that belong only to the personal sign-in route. The clean build
  must work without them.

Left out on purpose, because 0.2 drops it: the builder, anything that worked like the old global block
storage, account masking, tunnels, device fingerprints, choosing between several accounts or providers
(the 80 % switch), add-ons (radio, phone apps, image generation, dictation, light phones, time clock),
importing old data, the map view, overseer edit limits and line kinds (0.2 replaces them with visible
modules), the thinking-only planner agent.

Old message shapes are Anthropic's (`tool_use`, `tool_result`). In 0.2 they are the neutral parts in
`providers/types.ts` (`toolCall`, `toolResult`, `thinking` with `signature`, pictures as files).

---

## Providers: Claude (`providers/claude/`)

- [ ] **PC1** · must · Pieces become Claude `system` text blocks in exactly their order. A piece's `cachePin`
  becomes `cache_control: { type: "ephemeral", ttl }` on that block. Nothing else goes into `system` (but see PC13).
  - Why: the old app glued everything into one system text with one cache mark, so the user could not see or control the cache order.
  - Old: `engine/claude.ts` `stream()` (the `system` array, `cache`).
- [ ] **PC2** · must · Claude takes at most 4 cache marks per request. Count the pins plus any moving mark on the
  last message. Refuse visibly, never drop one silently.
  - Why: this is Claude's own limit: a 5th mark is a 400. The old app used only 2, so it never hit it; 0.2's free pins will.
  - Old: `engine/claude.ts` `stream()` (one mark on system, one on the last message).
- [ ] **PC3** · must · Keep a cache mark on the last block of the last message, so each step of a turn reads the
  previous steps from the cache. Show it as a pin the user can see (core decides where it goes, not the provider).
  - Why: without it every tool step pays again for the whole conversation.
  - Old: `engine/claude.ts` `stream()` ("Cache breakpoint on the last message").
- [ ] **PC4** · must · Only report `supports.cachePins` for the TTLs you have seen work. The old app sent `ttl: "1h"`
  only on the subscription route (with beta `extended-cache-ttl-2025-04-11`). With an API key it sent a plain
  5-minute mark, so 1h on an API key has never been tried.
  - Why: a 1h pin that is quietly sent as 5m gives the user a false warmth badge.
  - Old: `engine/claude.ts` `OAUTH_BETAS`, `API_KEY_BETAS`, `stream()` (`cache`).
- [ ] **PC5** · must · Set the thinking mode from the model's listed capability. `adaptive` sends
  `thinking: { type: "adaptive", display: "summarized" }` (summary only: `"full"` is rejected). `enabled` sends
  `budget_tokens` by effort (low 2048, medium 8000, high 16000, xhigh 24000, max 32000), always under
  `max_tokens - 1024` and dropped below 1024. `none` sends no thinking field at all.
  - Why: older Claude models (4.x) reject adaptive thinking, and Claude refuses `display: "full"`.
  - Old: `engine/claude.ts` `listClaudeModels()` (`thinking`), `stream()` (`thinks`).
- [ ] **PC6** · must · Effort: send only levels the model lists (`capabilities.effort`). Use the level asked for,
  else the highest one below it, else the model's lowest. A model with no levels gets no `output_config`.
  - Why: Haiku 4.5 takes no effort setting at all, and other models take only some levels.
  - Old: `engine/claude.ts` `stream()` (`known`), `listClaudeModels()`.
- [ ] **PC7** · must · `models()` comes from `GET /v1/models` (pages of 100, `after_id`, until `has_more` is false),
  reading efforts and the thinking mode from `capabilities`. Never hard-code models. Keep the last list in the
  data folder so the menus work at start and offline.
  - Why: new models (Fable 5.2, Gemini 4 Hydrogen) must show up without a code change; hard-coded lists fell behind.
  - Old: `engine/claude.ts` `listClaudeModels()`; `engine/models.ts` `refreshModels()` (`models.json`).
- [ ] **PC8** · must · Message shape: send thinking blocks back with their `signature` exactly as received (collect
  `signature_delta`), drop thinking that has no signature, keep `redacted_thinking` as it is. Inside an assistant
  message the order is thinking, then text, then tool calls. Drop empty text blocks, and give an empty message a
  placeholder text. In a user message, tool results come first.
  - Why: unsigned thinking, empty text blocks, empty messages and misplaced tool results are each a Claude 400.
  - Old: `engine/claude.ts` `stream()` (`signature_delta`), `sanitizeMessagesForAnthropic()`.
- [ ] **PC9** · must · Tool input streams as `input_json_delta` pieces: join them and parse at `content_block_stop`.
  When the input was cut off and does not parse, say so (the tool answers with an error naming the problem).
  Never turn it into `{}` silently.
  - Why: the old code did `catch { b.input = {} }` and hoped the tool would notice missing fields.
  - Old: `engine/claude.ts` `stream()` (`content_block_stop`).
- [ ] **PC10** · must · SSE reading: split frames on a blank line and join their `data:` lines. Ignore `ping` and
  `message_stop`. An `error` frame in the middle of a stream, and any error reply, becomes an error event with the
  status, the start of the body and `retry-after` in seconds. The provider never retries by itself: the turn decides (T6, T7).
  - Why: an overloaded error mid-stream would otherwise look like a finished, empty answer, and the turn needs the status to tell a fault from a limit.
  - Old: `engine/claude.ts` `stream()` (frame loop, `case "error"`), `ClaudeError`.
- [ ] **PC11** · must · Usage: `message_start` gives input, `cache_read_input_tokens` and `cache_creation_input_tokens`.
  `message_delta` gives the final `output_tokens`, which includes thinking (`output_tokens_details.thinking_tokens`);
  visible output = output minus thinking. Send a usage event at both points; the later one replaces the earlier.
  - Why: output already includes thinking; adding thinking again counts it twice.
  - Old: `engine/claude.ts` `stream()`; `engine/session.ts` `loop()` (`INSERT INTO usage`).
- [ ] **PC12** · must · Map stop reasons: `end_turn` → end, `tool_use` → toolUse, `max_tokens` → maxTokens,
  `refusal` → refused (keep Claude's `stop_details`: category, explanation, raw JSON), `pause_turn` → the turn calls
  again with the same history. `DoneEvent` in `types.ts` has no room for the refusal details yet: add it.
  - Why: a refusal looked like a stuck session with an empty reply.
  - Old: `engine/claude.ts` `stream()` (`message_delta`, `stopDetails`); `engine/session.ts` `loop()`.
- [ ] **PC13** · must · signin-personal · The subscription route puts a billing text block first in `system`
  (`x-anthropic-billing-header: cc_version=...`) and reports a Claude Code version in the user agent. That block
  is text the model receives that is not a piece. Show it as a labelled piece from the sign-in, or get an
  explicit exception to the brief's rule.
  - Why: subscription calls fail without it, and the brief says nothing reaches the model unseen.
  - Old: `engine/claude.ts` `stream()` (`system.push` billing block).
- [ ] **PC14** · must · signin-personal · Some models need a minimum reported Claude Code version (opus-5.5 2.1.280+,
  fable-5.x 2.1.251+, fable-5.2 2.1.290+; sonnet-5.5 has none). Read `claude_code_version_too_old ... version X or
  newer` from a 400, remember X for that model, and retry once.
  - Why: each new model failed until the version table was changed by hand.
  - Old: `engine/claude.ts` `MIN_VERSION`, `versionFor()`, `learnedVersion`, `stream()`.
- [ ] **PC15** · must · signin-personal · The Claude Code CLI owns the login file and refreshes it. When the token has
  under 2 minutes left, run the CLI once (`claude -p . --model sonnet`, never haiku) without blocking, share that one
  refresh between all waiting calls, then read the file again.
  - Why: a blocking refresh froze the whole engine for seconds.
  - Old: `engine/claude.ts` `freshToken()`, `readCreds()`.
- [ ] **PC16** · must · signin-personal · The login file's location comes from the instance's settings. Never fall
  back to the home folder by default.
  - Why: test engines on fresh data still found the real login (the default profile meant the home folder) and got 401s.
  - Old: `engine/accounts.ts` `profileClaudeHome()` (`"default"` → `homedir()`).
- [ ] **PC17** · later · signin-personal · Usage reading: every reply has headers
  `anthropic-ratelimit-unified-5h-utilization`, `-5h-reset`, `-status`, `-7d-utilization`. The free
  `/api/oauth/usage` reading is whole percent, lags about a minute, is about 1 % off the headers, and refused every
  read for 5+ minutes after a few quick ones. A 429 with status `rejected` means the window limit.
  - Why: a usage meter built on the free reading locked itself out.
  - Old: `engine/claude.ts` `stream()` (headers), `readUsage()`.

## Providers: Gemini (`providers/gemini/`)

The old app reaches Gemini only through the personal route (`engine/antigravity.ts`). The message-shape
rules below hold for any Gemini route; check them against a recorded stream of the official one.

- [ ] **PG1** · must · Pieces go into `systemInstruction.parts` in their order. Messages become `contents` with the roles
  `user` / `model`, and two turns of the same role in a row merge into one. Tools go into one `functionDeclarations`
  list (name, description, `parameters` = the JSON schema).
  - Why: Gemini expects the roles to take turns.
  - Old: `engine/antigravity.ts` `streamAntigravity()`.
- [ ] **PG2** · must · Every Gemini tool call carries a `thoughtSignature`: keep it on the call (`signature`) and send it
  back on its `functionCall` part. A signature that arrives on a text part belongs to the next function call. Tool
  calls that have no signature, or that came from another provider, are sent as plain text
  (`[Called tool X with {...}]`), and their results as `[Tool X result]: ...`.
  - Why: Gemini rejects a function call that lacks its own signature.
  - Old: `engine/antigravity.ts` `streamAntigravity()` (`isNative`, `pendingSignature`, `convertedToolIds`).
- [ ] **PG3** · must · A `functionResponse` needs the tool's name: keep a map from call id to name built from the
  earlier calls.
  - Why: the result only carries the call id.
  - Old: `engine/antigravity.ts` `streamAntigravity()` (`toolCallNames`).
- [ ] **PG4** · must · In a user message, put all function responses first and together, then the pictures from those
  tool results, then everything else.
  - Why: a picture between two answers split them, and every later call was rejected ("tool_use ids were found without tool_result") after any step that read two pictures.
  - Old: `engine/antigravity.ts` `streamAntigravity()` (`toolPics`).
- [ ] **PG5** · must · SSE reading: turn CRLF into LF before splitting frames. An `error` object in a frame becomes an
  error event; a frame that does not parse is reported, not skipped. Parts with `thought: true` are thinking. A function
  call can come without an id: make one. The old route gave no stop reason (done = toolUse when any call came, else
  end); on a route that gives `finishReason`, map it.
  - Why: the old code skipped broken frames silently (`catch { continue }`); missing ids broke the matching of results.
  - Old: `engine/antigravity.ts` `streamAntigravity()` (frame loop, `callId`, `stopReason`).
- [ ] **PG6** · must · Usage from `usageMetadata`: input = `promptTokenCount`, output = `candidatesTokenCount` +
  `thoughtsTokenCount`. Read `cachedContentTokenCount` as cacheRead; the old code always sent 0.
  - Why: with cacheRead at 0, warmth badges would always say cold.
  - Old: `engine/antigravity.ts` `streamAntigravity()` (`start` and `end` events).
- [ ] **PG7** · must · signin-personal · On the personal route each effort level is its own model id
  (`<model>-low|medium|high|xhigh`), listed in `fetchAvailableModels` → `agentModelSorts`. Use the level asked for,
  else the highest below it, else the lowest. Never hard-code the list.
  - Why: a hard-coded list missed Gemini 4 Hydrogen's xhigh.
  - Old: `engine/antigravity.ts` `googleVariants()`, `resolveAntigravityModel()`; `engine/session.ts` `googleEffort()`.
- [ ] **PG8** · must · signin-personal · Refresh the Google token with its refresh token 60 s before it expires, as one
  refresh shared by all callers, and save it with file mode 600. Report a failed save.
  - Why: the old code swallowed a failed save (`catch {}`), against code rule 3.
  - Old: `engine/antigravity.ts` `token()`.
- [ ] **PG9** · later · signin-personal · A 403 with `VALIDATION_REQUIRED` means a one-time account check: show the user
  its link once and stop. Never retry in a loop. (Switching to another account on 403/429 is dropped.)
  - Why: the call can only succeed after the user finishes the check by hand.
  - Old: `engine/antigravity.ts` `streamAntigravity()` (403 branch).

## Providers: shared rules (`providers/`, picture handling in `core/`)

- [ ] **PA1** · must · Each stored tool call keeps which provider made it, along with its signature, so a session that
  changes model mid-way can replay its history: calls from another provider become text for the new one (PG2, and
  the same on the Claude side). `ToolCallPart` has no provider field yet.
  - Why: a provider rejects another provider's tool ids and signatures (the old routing had to convert them on every switch).
  - Old: `engine/antigravity.ts` `providerOfToolCall()`; `engine/claude.ts` `sanitizeMessagesForAnthropic()`.
- [ ] **PA2** · must · Before sending, strip every field that is ours (provider tag, signatures of other providers,
  screen-only data). Build provider bodies from known fields only, never by spreading stored objects.
  - Why: Claude rejects unknown fields in content blocks.
  - Old: `engine/claude.ts` `sanitizeMessagesForAnthropic()`.
- [ ] **PA3** · must · Every picture must fit before each call: no side over 2000 px (when a request holds many pictures),
  no file over 5 MB. Shrink it and save the smaller copy, so stuck old sessions heal on their next message. Side
  calls to a model (background jobs, small helpers) go through the same fitting and history repair as the turn.
  - Why: one picture over the limit stays in the history, and every later message of that session failed with a Claude 400. The old one-off calls skipped this.
  - Old: `engine/images.ts` `fitImage()`, `fitImages()`; `engine/session.ts` `fitPictures()`; `engine/helpers.ts` `llm()`.

## The turn and tools (`core/`: the turn, tool runners)

- [ ] **T1** · must · Before every call, repair the history: a tool call with no result in the next message gets an
  error result ("Interrupted: this call never finished. Check its effect before repeating it.").
  - Why: a turn cut off between a call and its result made every later message fail with a Claude 400.
  - Old: `engine/session.ts` `repairToolResults()` (called at the top of `loop()`).
- [ ] **T2** · must · Assemble the context again before each call of a turn, not once per turn, so a module edited while
  a session runs reaches it at the next step.
  - Why: the user expects an edit to apply right away; the old app rebuilt the setup on every step for this reason.
  - Old: `engine/session.ts` `loop()` (`agentSetup` "fresh each call").
- [ ] **T3** · must · A message typed while a turn runs is queued and goes in at the next step. After tool results it goes
  into the same user message as those results.
  - Why: two user messages in a row break the strict turn order Claude and Gemini expect.
  - Old: `engine/session.ts` `takeQueue()`, `send()`.
- [ ] **T4** · must · "Send now" cuts the reply: abort the stream, drop the partial answer, put the queued words in and call
  again. It also ends a wait before a retry.
  - Why: the user must be able to correct an agent mid-answer without stopping it.
  - Old: `engine/session.ts` `send()` (mode `"now"`), `loop()` (`abortReason "now"`, `retryWake`).
- [ ] **T5** · must · Stop aborts the stream and every running tool. The results of running tools become
  "Stopped by the user.", and the state goes to idle. Later, with helpers: stopping a session also stops its background
  helpers, marked "stopped with caller" so their last words never wake it.
  - Why: a stop that leaves calls unanswered breaks the session (T1); helpers left behind keep working for a caller that is gone.
  - Old: `engine/session.ts` `stop()`, `loop()`.
- [ ] **T6** · must · Temporary trouble never ends a turn: a lost connection (`ECONNRESET`, `UND_ERR*`, `ETIMEDOUT`,
  `ENOTFOUND`, `EAI_AGAIN`, "fetch failed", "terminated", "other side closed"), 408, 429 below the limit, 5xx, 529 and
  stream errors. Wait 2, 4, 8 … up to 30 s and try again until it works or the user stops. Show "Waiting: <reason>,
  trying again in N s".
  - Why: short network drops and busy servers must not end the user's work; the old loop retries until it works.
  - Old: `engine/session.ts` `temporaryTrouble()`, `loop()` (retry branch).
- [ ] **T7** · must · The usage-window limit is not retried: a 429 whose rate-limit status is `rejected`, or with "limit" in
  the body, or with `retry-after` over 120 s, puts the session in `waiting_reset` with a resume time (the reset
  header, else `retry-after`, else 1 h). It resumes 30 s after the reset only if the user wired that.
  - Why: retrying into a hard limit just burns calls.
  - Old: `engine/session.ts` `waitForReset()`, `scheduleResume()`.
- [ ] **T8** · must · A refusal ends the turn in state error with the provider's own reason shown as is. No retry.
  - Why: the refused message stays in the history, so every later message is refused too; the user has to change course.
  - Old: `engine/session.ts` `loop()` (`stop === "refusal"`).
- [ ] **T9** · must · Text the app writes itself (interrupted results, notices) and starter modules never say a model's
  thinking is "read", "captured" or "passed on". Call it notes or a plan.
  - Why: such wording made Claude refuse (seen twice).
  - Old: `engine/session.ts` `loop()` (the planner text says "Notes from the agent that thought it through first").
- [ ] **T10** · must · The tool calls of one step run side by side, and their results go back together in one user message,
  in call order. A thrown error becomes `ERROR: <message>` with isError set. A tool this agent was not given answers
  "tool X is not available here" and never runs.
  - Why: results must answer every call of the step in the next message; a model can call tools it was not offered (from older history).
  - Old: `engine/session.ts` `loop()` (`Promise.all(calls.map(...))`, the tool run).
- [ ] **T11** · must · Each tool call has its own cancel. A cancelled command returns its output so far plus
  "[command cancelled by the user after N s; carry on without it or try another way]".
  - Why: the agent must carry on instead of waiting or repeating the call.
  - Old: `engine/session.ts` `cancelTool()`; `engine/tools.ts` `runProcess()`.
- [ ] **T12** · must · The live token count while streaming is an estimate (characters / 4 of the streamed text, thinking and
  tool input), corrected to the exact count when each call ends; hidden thinking cannot be counted live. Record usage
  per call: time, environment, session, module, model, input, cacheRead, cacheWrite, output, thinking.
  - Why: the provider sends exact counts only at the end of a call, and every counter and cost view is built from these records.
  - Old: `engine/session.ts` `loop()` (`live()`, `INSERT INTO usage`).
- [ ] **T13** · must · Command tool: run it in its own process group and kill the whole group on timeout or cancel
  (SIGTERM, then SIGKILL after 2 s). Default timeout 300 s; an event after 120 s marks it as long; append
  `[exit code N]`; cut the output at 30,000 characters with `[... cut, N more characters]`.
  - Why: commands start child processes, which survive if only the shell is killed; uncut output floods the context.
  - Old: `engine/tools.ts` `runProcess()`, `clip()`.
- [ ] **T14** · must · Commands a session started in the background (dev servers) survive an engine restart on purpose. The
  agent is told its interrupted call was interrupted.
  - Why: a restart must not kill the user's running servers.
  - Old: `engine/tools.ts` `runProcess()` (`detached`); `scripts/modularity.service` (`KillMode=process`); `engine/session.ts` `recover()`.
- [ ] **T15** · must · Edit tool: the old text must match exactly once unless `replace_all` is set. No match: "not found,
  read the file again". Several: "found N times, add surrounding lines". Replace through a function
  (`s.replace(old, () => new)`), never with a plain string.
  - Why: with a plain string, `$&` and `$1` inside the new text are expanded and corrupt the file.
  - Old: `engine/tools.ts` `TOOLS.edit`.
- [ ] **T16** · must · Read tool: numbered lines, offset and limit (default 2000 lines), lines over 2000 characters cut,
  the total cut at 30,000 characters. A folder is an error pointing to glob. Pictures come back as pictures. Glob and
  grep use ripgrep (respects `.gitignore`); its exit code 1 means "no matches", not an error.
  - Why: one read must not fill the context, and "no matches" must not look like a failed tool.
  - Old: `engine/tools.ts` `TOOLS.read`, `TOOLS.glob`, `TOOLS.grep`.
- [ ] **T17** · must · Write and edit save the file's earlier content (or "did not exist") before the first change in a step,
  for undo, and create missing folders. Undo covers only write and edit; changes made by commands are covered only
  by the session's own copy.
  - Why: without the snapshot, undo cannot give a file back.
  - Old: `engine/tools.ts` write/edit (`ctx.snapshot`); `engine/session.ts` `loop()` (`snapshot`).
- [ ] **T18** · later · A step that ends with the report tool ends the turn (unless messages are queued). Report "finished"
  is refused while to-do items are open or background helpers still work.
  - Why: agents reported finished with work left undone.
  - Old: `engine/session.ts` `loop()` (`setReport`, `reported`).
- [ ] **T19** · later · Background helpers: the "answer still owed / delivered / stopped with its caller" flag is stored, so
  an answer still arrives after a restart. It arrives as an app message that keeps the caller's draft and redo
  steps. The answer is the helper's last text or its report summary.
  - Why: helpers often answer only with a report, and an answer must still arrive after a restart.
  - Old: `engine/helpers.ts` the `subscribe` on `session.state`, `answerOf()`, `lastText()`; `engine/session.ts` `send(..., engine)`.
- [ ] **T20** · later · Waiting for a helper ends as soon as any message reaches the caller. A new session is idle before its
  first turn, so "done" means idle after at least one assistant message.
  - Why: a session waiting on a 30-minute job ignored the user; an unstarted helper counted as done.
  - Old: `engine/helpers.ts` `untilDone()`.

## Sessions and storage (`core/`: sessions, storage)

- [ ] **S1** · must · The stored conversation is exactly what goes to the model. Anything only for screens (send times,
  token counts, labels) is stored beside it, keyed by message index.
  - Why: anything put into the messages went to Claude as is.
  - Old: the gotcha on message times (`Session.info()` `times`, `msgTime`/`fillTimes` in `ui/app.js`). That fix sits
    on the unmerged branch `session/ses_mwhp0tvooci6w` (commit `72bd778`), not in the old `stable`.
- [ ] **S2** · must · Pictures are stored once as files, and messages point to them (`ImagePart.path`).
  - Why: in the old database, 455 of 590 MB of message text were pictures stored inside messages.
  - Old: `engine/session.ts` `takeQueue()` (base64 into the message).
- [ ] **S3** · must · Session state is saved on every change (idle, running, waiting_reset with its resume time, error with
  its text, paused), so a restart can carry on.
  - Why: a restart must find each session where it was.
  - Old: `engine/session.ts` `setState()`.
- [ ] **S4** · must · On start, recover: a running session whose last message is a tool call gets "Interrupted: the app
  restarted while this ran. Check its effect before repeating it." and carries on; one whose last message is plain
  text goes idle; `waiting_reset` timers are set again.
  - Why: sessions cut off by a restart must carry on by themselves, and never with an unanswered call (T1).
  - Old: `engine/session.ts` `recover()`.
- [ ] **S5** · must · The title is the first message's first 70 characters (spaces collapsed), and only while the session
  still has the default name. The user's rename always wins (max 120 characters).
  - Why: the user's own name must never be overwritten.
  - Old: `engine/session.ts` `send()`, `rename()`.
- [ ] **S6** · must · The draft (half-typed text) is stored per session in the app's data. A message the user sends clears
  it and the redo steps; a message from the app (a helper's answer, a notice) clears neither.
  - Why: a helper's answer arriving must not wipe what the user is typing.
  - Old: `engine/session.ts` `send(input, mode, engine)`.
- [ ] **S7** · must · Version every format, and migrate on purpose and visibly.
  - Why: the old database added columns inside `try { ALTER TABLE } catch {}`, which hid every real error too.
  - Old: `engine/session.ts` (top of file, the column loop).
- [ ] **S8** · later · Undo cuts at one of the user's messages (its text goes back into the typing box), or after the whole
  turn an assistant message belongs to, never in the middle of a turn. It gives back files from the snapshots, one
  redo puts everything back, and sending clears the redo steps. A fork cuts the same way, carries the original's
  token total as its starting count, and takes the cut message's text as its draft.
  - Why: cutting mid-turn left calls without results (T1); a fork's counter started from zero.
  - Old: `engine/session.ts` `undo()`, `cutAt()`, `redo()`, `fork()`.
- [ ] **S9** · later · A long-lived agent's short history (the old app kept the last ~30 messages) starts at a real user
  message, never between a tool call and its result. In 0.2 it must be a visible module setting.
  - Why: a cut between a call and its result is a 400 (T1); the old cut was invisible.
  - Old: `engine/project.ts` `historyFor()`.
- [ ] **S10** · later · List status comes from state + report + seen/finished time: working, needs-you, error, done, idle,
  paused. Opening a session marks it seen.
  - Why: the lists must show what needs the user without opening every chat.
  - Old: `engine/desk.ts` `statusOf()`, `markSeen()`.

## Server and live events (`server/`)

- [ ] **E1** · must · Listen on 127.0.0.1 only.
  - Why: the app runs commands and holds sign-ins; nothing outside the PC may reach it.
  - Old: `engine/server.ts` `startServer()`.
- [ ] **E2** · must · One live stream (`/events`, server-sent events), with optional filters by session and by event types
  (a comma list).
  - Why: small windows and widgets need only part of the events.
  - Old: `engine/server.ts` (the `/events` branch).
- [ ] **E3** · must · Send a real `ping` event every 20 s. The page treats about 50 s without data as a dead stream and
  reconnects; after a reconnect every view gets "reconnected" and reloads, because events sent while it was down are lost.
  - Why: a dropped stream gives no error in the page; without pings the page silently shows old state.
  - Old: `engine/server.ts` (`ping`); `ui/app.js` `connect()`.
- [ ] **E4** · must · One broken listener never stops the others: each runs in its own try, and its error is logged.
  - Why: a page that went deaf kept showing a finished session as working.
  - Old: `ui/app.js` `tell()`.
- [ ] **E5** · must · Every event carries a time. Message events carry the message's index. A rewritten message sends
  `message.updated`, a cut sends `messages.truncated`.
  - Why: screens patch the chat from events alone and must know where each change goes.
  - Old: `engine/bus.ts` `emit()`; `engine/session.ts` `push()`, `rewriteLast()`, `truncate()`.
- [ ] **E6** · must · A failing handler answers 400 with `{ error: message }`, never a hang and never a quiet 200.
  - Why: screens must show the real error.
  - Old: `engine/server.ts` (the route loop).
- [ ] **E7** · must · Page files are served with `no-store` caching, and their paths are cleaned and checked to stay inside
  the page folder.
  - Why: a page change must show after a plain reload, and `..` paths must not read other files.
  - Old: `engine/server.ts` (static branch, `f.startsWith(UI_DIR)`).

## Page behaviour (`ui/`)

- [ ] **U1** · must · The chat follows new output only while the reader is at the bottom (within 4 px). Any scroll up by the
  user stops following at once, and nothing moves the view until they come back to the bottom or click "Back to bottom"
  (shown once 3 or more blocks lie below the view).
  - Why: following while the user reads drags them away from what they are reading.
  - Old: `ui/lib.js` `follower()`.
- [ ] **U2** · must · Every change to the chat's content goes through one "keep" step: the first block in view stays exactly
  where it was on the screen.
  - Why: content added above or inside the view moved what the reader was looking at.
  - Old: `ui/lib.js` `follower()` → `f.keep`.
- [ ] **U3** · must · When a reply ends, the finished message replaces the live text in one step, inside keep. Never clear
  the live text first.
  - Why: clearing first shrank the chat for a moment, the browser clamped the scroll, and a reader scrolled up was thrown to the bottom.
  - Old: `ui/app.js` `paintLive()` inside `draw()`; `ui/screen.js` `chatPart()` (`endLive`).
- [ ] **U4** · must · Redraw only the blocks whose HTML changed. Unchanged blocks keep their elements, so pictures and open
  sections are not rebuilt.
  - Why: rebuilding everything reloads pictures and closes sections the user opened.
  - Old: `ui/lib.js` `patchBlocks()`.
- [ ] **U5** · must · Only the newest refresh counts. Live events that arrive while a refresh is on its way are replayed on top
  of it, and a failed refresh must not hold them back.
  - Why: a refresh race left the screen behind when a session ended and started again at once.
  - Old: `ui/app.js` the session view's `reload()` (`seq`, `pending`).
- [ ] **U6** · must · Keep scroll places across the whole app: the app window's browser (WebKit) jumps scrolled boxes to the
  top when a part's HTML is rebuilt. Only scrolls the user made count; a box that scrolls itself is marked
  (`data-own-scroll`), and a box that starts showing something new is reset on purpose (`freshScroll`).
  - Why: lists jumped to the top on every live update. The headless test browser keeps the place, so its tests miss this (X6).
  - Old: `ui/lib.js` the scroll keeper (`scrollKey`, `scrollRestore`), `freshScroll()`.
- [ ] **U7** · must · When the chat box gets shorter or taller (the typing box grows, the window is resized), keep its bottom
  edge where it was.
  - Why: the growing typing box covered the last lines.
  - Old: `ui/lib.js` `follower()` (ResizeObserver).
- [ ] **U8** · must · The mouse wheel: one notch arrives as one big step (about 186 px). Turn it into a share of the box's
  height (8 %, never under 2 rows of text) with a smooth glide. Small steps (touchpads) keep their size.
  - Why: the user's mouse has no fine-step wheel, and small boxes jumped a whole screen per notch.
  - Old: `ui/lib.js` the wheel handler, `rowOf()`.
- [ ] **U9** · must · The typing box grows with its text, measured on a hidden twin box (never by shrinking the real one),
  takes at most half the space, and brings the cursor's line into view.
  - Why: measuring on the real box lagged, and a held key went on deleting after it was let go.
  - Old: `ui/app.js` `composer()` (`fit`).
- [ ] **U10** · must · The typing box keeps its own undo steps (Ctrl+Z, Ctrl+Shift+Z / Ctrl+Y). Text put in by code starts a
  fresh history.
  - Why: the browser's own undo lost its steps whenever code set the text, and one chat's text came back in another.
  - Old: `ui/app.js` `composer()` (undo / redo, `snap`, `restore`).
- [ ] **U11** · must · Save the draft to the app 300 ms after typing stops, also keep it in the window's local storage so a
  reload keeps it, and flush a pending save before a reload.
  - Why: text typed just before F5 was lost.
  - Old: `ui/app.js` `composer()` (`oninput`, `keepKey`, `harnessFlush`).
- [ ] **U12** · must · Enter sends; Shift+Enter and Ctrl+J make a new line; on a phone, Enter is a new line. A typed command
  (like `/undo`) runs in the page and is never sent to the agent. A pasted picture puts `[image #N]` at the cursor;
  removing picture N takes its tag out and renumbers the later tags.
  - Why: a command is for the page, not the agent; the text must say where each picture was meant to go.
  - Old: `ui/app.js` `composer()` (`onkeydown`, `doSend`, `addImage`, `dropImage`).
- [ ] **U13** · must · The live part of the chat shows thinking (the summary), the answer with a cursor, running commands
  with elapsed seconds and a Cancel button, the retry countdown, the waiting-for-reset time, and an error notice (a
  refusal's text exactly as given).
  - Why: without these notices a session that waits or retries looks stuck.
  - Old: `ui/app.js` `paintLive()`.
- [ ] **U14** · must · Late async work never draws after its view is gone: keep a disposed flag and check it.
  - Why: a view's delayed reload drew over the next view after the address changed.
  - Old: `ui/builder.js` `builderView` (`disposed`).
- [ ] **U15** · must · Style class names are global across all page files: give each view's classes its own prefix, or grep
  the styles before reusing a name.
  - Why: one view's `.bx` class broke the to-do checkbox elsewhere.
  - Old: `ui/style.css`.
- [ ] **U16** · later · Links to other addresses open in the system browser (in the app window through a message to the
  window, which runs the desktop's own "open in browser" command, `omarchy-launch-browser` here, so the browser comes
  to the front). Bare addresses in text drop a trailing full stop or comma.
  - Why: a trailing full stop once gave a not-found page; a plain launch opened the tab unseen on another workspace.
  - Old: `ui/lib.js` (page-wide click handler, `BLOCKED_PORTS`); `ui/md.js`; `shell/modularity` `open_url()`.
- [ ] **U17** · later · Drags on canvases and grids use plain pointer events, not the browser's drag-and-drop.
  - Why: the headless test browser cannot fire drag-and-drop events, so such drags could not be tested.
  - Old: the gotcha on Screen-tab drags in the builder (dropped) and the sessions row.
- [ ] **U18** · later · Drawing: batch canvas paths (WebKit draws paths slowly), cap idle animation frames, animate only
  `transform` (not `clip-path` or width). In SVG, animate opacity, not `transform` on a `<g>`.
  - Why: a globe took 6 CPU cores; meters repainted whole widgets; an SVG box jumped to the corner.
  - Old: the gotchas on meters and the map (`ui/map.js`).

## Git safety (later: the git part is not built yet)

- [ ] **G1** · later · Merge only into the branch the git settings name. Refuse, change nothing and say why when the main
  folder is on another branch or has uncommitted tracked changes.
  - Why: the folder can be on another branch; merging into whatever it is on puts work in the wrong place.
  - Old: `engine/project.ts` `merge()`; `engine/gitreview.ts` `mergeBranch()`.
- [ ] **G2** · later · A protected branch changes only through the user's Merge button. An agent's merge request waits as
  "ready for review".
  - Why: only the user decides what reaches a protected branch.
  - Old: `engine/project.ts` `merge(s, approved)`, `approveMerge()`.
- [ ] **G3** · later · Lock with a git hook: `reference-transaction` in the shared hooks folder (`git rev-parse
  --git-common-dir`) refuses any change to the protected ref unless an environment variable is set, and only the
  Merge path sets it. Install it at every start; never overwrite a hook that lacks our marker line.
  - Why: agents working in the folder by hand could move the branch by accident.
  - Old: `engine/project.ts` `lockHook()`, `ensureBranchLocks()`, `STABLE_OK`.
- [ ] **G4** · later · Test a merge first with `git merge-tree --write-tree <base> <branch>`. Merge with `--no-ff` and a
  message holding title, report and session id. On failure, list the clashing files (`diff --name-only
  --diff-filter=U`) and run `merge --abort`.
  - Why: a failed merge must leave the folder clean.
  - Old: `engine/gitreview.ts` `mergeBranch()`; `engine/project.ts` `merge()`.
- [ ] **G5** · later · A merge clash never wakes the agent that wrote the work. Show "Clash" with the files to the user.
  Refuse commits and merges that hold conflict markers (`<<<<<<<`), unbalanced CSS braces or syntax errors.
  - Why: a woken session committed a file still full of conflict markers.
  - Old: `engine/project.ts` `merge()` sends "[Engine] Your work conflicts…" (that is the behaviour to replace).
- [ ] **G6** · later · After a merge, remove the session's worktree and branch. A merged session that is talked to again gets
  a fresh copy of the current base.
  - Why: branches and copies pile up (the old repo once held 145 merged branches with their copies, 6.5 GB).
  - Old: `engine/project.ts` `cleanUpCopy()`, `restoreCopy()`.
- [ ] **G7** · later · "Working" is set only by the session itself (a tool), never by the app at the start of a turn. A held
  session never blocks another; held merges are tried again when a blocker's work goes off.
  - Why: a session stayed "working" forever, and two sessions ended up waiting for each other.
  - Old: `engine/project.ts` `setWork()`, `retryHeld()`, `merge()` (the hold).
- [ ] **G8** · later · Before each turn, bring the session's copy up to date: commit work in progress, merge the base when
  behind, and on a clash run `merge --abort` and leave a note (the clash is sorted out at merge time). After each turn,
  commit with the session's title and a `Session: <id>` line.
  - Why: a copy kept close to the base clashes early and small; every change must trace back to its session.
  - Old: `engine/project.ts` `beforeTurn()`, `afterTurn()`, `autoCommit()`.
- [ ] **G9** · later · Push only after `gitleaks git . --no-banner` passes, and only to a real remote (an address on a
  server, not a folder). Where a push publishes something live, wait for the user.
  - Why: secrets must never reach GitHub; some pushes deploy a live site.
  - Old: `engine/project.ts` `afterMerge()`, `hasRemote()`, `publish()`.
- [ ] **G10** · later · Git call hygiene: keep `rerere` off; run every git call with `GIT_TERMINAL_PROMPT=0`; trim git
  output only at the end.
  - Why: `rerere` reused an old resolution, so a test merge "passed" while the real one clashed; a git call asking for a password waits forever; short-status lines start with a meaningful space (` M file`).
  - Old: repo setting `rerere.enabled false`; `engine/project.ts` `gitWith()`, `gitSlow()`.
- [ ] **G11** · later · `git show --name-only` on a merge commit lists no files: diff against `<commit>^1` instead.
  - Why: a merge's changed files came back empty.
  - Old: the gotcha on self-made blocks (`engine/block-kit.mjs`).

## Start, stop, restart, single instance (`server/` start-up, `core/`)

- [ ] **R1** · must · One app per data folder: a pid file in the data folder. Another process counts as a running app only if
  `/proc/<pid>/cmdline` shows our server. Remove the pid file at exit only if it holds our own pid.
  - Why: after a reboot the old number belonged to another program, and the app refused to start (a 4.5 h outage).
  - Old: `engine/server.ts` `guardSingleInstance()`, `isEngine()`.
- [ ] **R2** · must · SIGTERM, SIGINT and SIGHUP lead to a normal exit, so every exit cleanup runs (pid file, previews,
  child programs).
  - Why: a stop from the service manager skipped the cleanup and left things behind.
  - Old: `engine/server.ts` (the `process.once(sig, ...)` loop).
- [ ] **R3** · must · Start-up tasks run only when the server file is the main script (compare the real path of `argv[1]` with
  the module file), so tests can import it without starting anything.
  - Why: tests and scripts must be able to import it without starting anything.
  - Old: `engine/server.ts` `checkIsMain()`.
- [ ] **R4** · must · To decide "am I the real service", ask the service manager for its main pid. Never trust environment
  variables.
  - Why: a test instance started from a session inherits the service's environment.
  - Old: `engine/restart.ts` `check()`; `engine/server.ts` `guardSingleInstance()`.
- [ ] **R5** · later · Restart when idle: a requested restart waits until no turn and no after-turn work (checks, merges) runs.
  Turns that start meanwhile are held (saved, marked running) and resume after the restart through recover (S4); a
  helper's turn is never held while its parent is mid-turn. Cancelling starts the held turns. Refuse a restart when no
  server file changed since start (page changes need only a reload). The service restarts on failure and stops only
  its main process (`KillMode=process`), so commands that sessions started survive (T14).
  - Why: restarting mid-turn cuts sessions off; holding a helper whose parent waits for it would wait forever; a restart with nothing new only interrupts.
  - Old: `engine/restart.ts` `requestRestart()`, `cancelRestart()`, `check()`, `work.holders`, `changedSinceStart()`; `engine/work.ts`; `scripts/modularity.service`.
- [ ] **R6** · later · A test instance exits with code 75 instead of restarting the service; tests wrap it in a loop that
  starts it again on 75.
  - Why: a test instance must not restart the real service.
  - Old: `engine/restart.ts` `EXIT_FOR_RESTART`.

## Operating-system doors (`os/`)

- [ ] **O1** · must · The app runs on one thread: no blocking child process (`spawnSync`, `execSync`) except quick local
  commands. Long ones (checks, builds, scans, pushes, token refresh) run without blocking.
  - Why: sent messages showed up seconds late during checks, the secret scan and pushes.
  - Old: `engine/project.ts` `run()`, `sh()`, `gitSlow()`; `engine/claude.ts` `freshToken()`.
- [ ] **O2** · must · Anything opened on the desktop (window, test screen, file tray, notices) gets the desktop's settings
  rebuilt: drop a `WAYLAND_DISPLAY` or `HYPRLAND_INSTANCE_SIGNATURE` whose socket is gone, fill gaps from
  `systemctl --user show-environment`, else use the newest live Hyprland instance. Then check the program really
  started: wait about 3 s for an early exit and read its output.
  - Why: the service starts before Hyprland exports its settings; the test screen failed with "HYPRLAND_INSTANCE_SIGNATURE not set"; GTK failing to start exits with 0 and a traceback, so the tool said "Sent" for a tray that never opened.
  - Old: `engine/desk.ts` `desktopEnv()`, `openWindow()`; `engine/tools.ts` `send_to_user`.
- [ ] **O3** · must · Picture shrinking uses ImageMagick (`magick`), a system program: put it behind a door, and when it is
  missing or fails, say so (the old code logged and went on).
  - Why: a picture that was never shrunk fails the session later (PA3).
  - Old: `engine/images.ts` `magick()`, `fitImage()`.
- [ ] **O4** · later · Clipboard: `wl-copy` leaves a child running that keeps serving the clipboard. Write to its input and
  close it; never wait on its pipes.
  - Why: waiting on its pipes hung forever.
  - Old: the gotcha on `wl-copy`.
- [ ] **O5** · later · App window on NVIDIA + Wayland: drawing on the graphics card needs `__NV_DISABLE_EXPLICIT_SYNC=1`; the
  software way copies every frame (about 3× the work, laggy on 4K). Call `terminate_web_process` before closing.
  A fallback that runs the window again as a new process escapes the test screen.
  - Why: without the setting Hyprland cut the window off (protocol error 71), and every close raised a crash notice.
  - Old: `shell/modularity` (`MODULARITY_DRAW`), `close_window()`.
- [ ] **O6** · later · A window is "seen" only if its workspace is active on a monitor (WebKit and `hyprctl` report hidden
  workspaces as visible). The page pauses its animations while unseen (an "unseen" class set from the window side);
  windows unseen for 15 s freeze to a snapshot and end their web process.
  - Why: unseen windows kept animating, and each held about 1 GB of graphics memory.
  - Old: `shell/modularity` `is_seen()`, `FREEZE_DELAY`; `ui/lib.js` `harnessSeen`.
- [ ] **O7** · later · The app window takes Ctrl+V when the clipboard holds a picture and hands it to the page. A view with its
  own paste cancels the hand-over event to get it instead.
  - Why: the page never sees that key press.
  - Old: `shell/modularity` `on_key()`; `ui/app.js` `harnessPasteImage`.

## Testing

- [ ] **X1** · must · Tests never touch real sign-ins: sign-in file locations come from the instance (PC16), and provider
  tests use `providers/fake` or recorded streams through a base address the test can set.
  - Why: test engines on fresh data used the real Claude login (401).
  - Old: `engine/accounts.ts` `profileClaudeHome()`; `engine/claude.ts` `stream()` (`MODULARITY_API_BASE`).
- [ ] **X2** · must · Before fixing a provider bug, record it as a stream test (for example: two picture tool results in one
  step, a tool call cut off mid-input, a refusal with `stop_details`).
  - Why: the old fixes were checked only by hand-written scripts that call the provider.
  - Old: the gotcha on Claude through Google ("a node script importing engine/antigravity.ts").
- [ ] **X3** · must · Simulate the usage limit inside the fake provider: the next call fails as a 429 limit with a reset 20 s
  ahead.
  - Why: the pause-and-resume path is otherwise only reachable by spending a real window.
  - Old: `engine/claude.ts` `stream()` (`MODULARITY_FAKE_LIMIT_FILE`).
- [ ] **X4** · must · A test instance started on a copy of real data resumes every running session and spends tokens: set
  them idle in the copy first, or never copy real data.
  - Why: recover (S4) does exactly what it should, on someone else's account.
  - Old: `engine/session.ts` `recover()`.
- [ ] **X5** · must · Each test instance gets its own port and data folder.
  - Why: two agents shared the old dev port and log and broke each other's tests.
  - Old: `scripts/dev-engine.sh` (port 4181).
- [ ] **X6** · must · Test scrolling in the real app window on the test screen (a temporary script can write its results into
  a fixed box on the page).
  - Why: headless Chromium keeps scroll places that WebKit loses (U6), so its tests pass on broken code.
  - Old: the gotcha on the scroll keeper.
- [ ] **X7** · must · Headless test browser quirks: it stops drawing frames after a while (take a screenshot after each step);
  its real wheel and touch calls can hang (dispatch events and set `scrollTop` inside the page); clicks do not reach
  into frames (click through `contentDocument`); timers are slowed (wait well past any hold time).
  - Why: tests looked broken while the page was fine.
  - Old: `scripts/cdp.mjs` and its gotchas.
- [ ] **X8** · must · Stop test instances by their pid (from `ss -ltnp`), never with `pkill -f <pattern>`. Keep big test
  data out of `/tmp` (use a folder under the user's cache).
  - Why: pkill matched the pattern in the test's own shell command line and killed the shell; `/tmp` has a disk quota here (error -122 even with free space).
  - Old: the gotchas on stopping test engines and on `/tmp`.
- [ ] **X9** · must · `node --check` on a `.ts` file without imports fails (it is read as CommonJS without type stripping):
  use `./check` (`deno check`), or load the module. A page module checked with `node --check` as `.js` is read as a
  plain script: check it as `.mjs`.
  - Why: both gave false results.
  - Old: the gotchas on `node --check`.
- [ ] **X10** · later · Test the work flow without tokens: import core, make a session, commit in its copy, store a finished
  report and call the after-turn step.
  - Why: the merge path could otherwise only be tested by running real agents.
  - Old: the gotcha on `hooks.afterTurn` (`engine/project.ts`).
- [ ] **X11** · later · Usage tests treat a window's reading as only growing (the readings are whole percent and about 1 %
  apart between sources). Cached reads are very cheap (about 7 million per 1 % on Sonnet 5.5), so sample about 2 million.
  - Why: a false "window reset" failed the first real run.
  - Old: `engine/meter.ts`; the gotcha on usage readings.
