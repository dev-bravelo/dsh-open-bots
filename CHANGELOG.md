# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.9.12] - 2026-12-11

Raises inter-bot communication ceilings across 1:1 requests/notices and bot groups so technical plans, diffs and multi-step team reviews flow without artificial truncation or premature round cutoffs, while preserving high circuit-breakers against infinite loops.
- **Tests:** unit tests (543/543) and `check-secrets` passing.

### Changed

- **Inter-bot text and round ceilings (`messages.js`, `rooms.js`, `meeting.js`, `outside.js`).** Raised 1:1 request (`MESSAGE_LIMIT`), 1:1 notice (`NOTICE_LIMIT`) and group message (`TEXT_LIMIT`) ceilings to `64 000` characters; raised stored request/answer previews (`ANSWER_PREVIEW`), cross-conversation records (`PART_LIMIT`) and `bot_groups` per-message read windows (`GROUP_READ_CHARS`) to `16 000` characters; raised autonomous group bot-to-bot follow-up rounds (`BOT_ROUNDS`) from `2` to `15` (`CONVERSATION_GUARD_MS` from `20 min` to `60 min`) and 1:1 chain/unattended request caps (`MAX_HOPS`, `MAX_UNATTENDED`) from `6` to `20`.

### Fixed

- **Additional `stream-errors.js` edge cases from independent `/code-review`.** Matched `snake_case` quota metrics (`input_tokens_per_minute`, `generate_requests_per_day`), plural/underscore balance wording (`Insufficient credits`, `insufficient_balance`), double-escaped `"\"retryDelay\":\"Xs\""` payloads, and hints in `(119 s, 120 s]` clamped to the `120 s` ceiling.

## [0.9.11] - 2026-12-11

Reclassifies temporary HTTP 429 per-minute quota errors (such as Gemini API Tier 1's 2M TPM cap, which pi-ai marks as terminal `QUOTA`) to `RATE_LIMIT` with a bounded `providerRetryAfterMs`, so `dsh-llm-retry` waits out the rolling minute window instead of failing turns immediately.
- **Tests:** unit tests (`test/unit/stream-errors.test.mjs`, 22/22) and runtime integration test (`test/runtime/stream-errors.test.mjs`, against real `@deepseek-ai/dsh-llm` and `@deepseek-ai/dsh-llm-retry` on Harness `0.2.2-rc.1` and `0.2.1-rc.3`, 23/23) passing; `check-secrets --staged` clean.
- **Review:** independent clean-context `/code-review` (5 findings, all fixed and re-verified): clamped attached `providerRetryAfterMs` to the provider's resolved `ctx.llm.providerRetryPolicy(provider).maxDelayMs` (default 10 000 ms) so `dsh-llm-retry` in `normal` mode never aborts with 0 retries on hints larger than `maxDelayMs`; ordered `retryAfterMs` extractors by precision (`Xs` → `Xms` → JSON `retryDelay`) so sub-second `ms` hints beat truncated `"0s"`; handled escaped/numeric `quotaValue` zero variants with separate test cases; checked `failure.status` and HTTP prefix before body `429` matching; aligned README and comment wording.

### Fixed

- **HTTP 429 per-minute quota errors ending turns with zero retries (`stream-errors.js`).** `reclassifiedCode` now turns a `QUOTA` failure carrying HTTP 429 (via `failure.status` or message) and a per-minute limit (prose `per minute` or CamelCase `PerMinute` in `quotaId`, normalizing escaped `\n`/`\r`/`\t` first) into `RATE_LIMIT`, while keeping daily/monthly/yearly quotas, `limit: 0`, zero `quotaValue`, non-429s and real balance/billing failures as `QUOTA`. `reclassifyChunk` extracts provider retry hints (`Please retry in Xs` / `Xms` / `"retryDelay":"Xs"`, +1 s safety margin, ignoring hints > 120 s) when `providerRetryAfterMs` is absent and clamps the attached delay to the provider's resolved retry policy `maxDelayMs` (falling back to 10 000 ms).

## [0.9.10] - 2026-12-11

Two reliability improvements for everyday use: new bot conversations keep the model and reasoning effort of the bot's previous conversation, and concurrent group replies no longer fail with `atomic-write: timed out waiting for the writer lock`.
- **Tests:** unit tests (539) and `check-secrets` clean (114 files); runtime tests (9/9) passing against Harness `0.2.1-rc.3`, `0.2.2-rc.1` and `0.2.3-alpha.3`. Not exercised in an isolated live GUI window (by user rule, no test Harness is spun up unless requested).
- **Review:** two independent clean-context `/code-review` passes (1 subagent per slice):
  - Model inheritance (5 findings, all fixed): fallback to `bot.model` on transient catalog/apply errors for another route, single user warning when `bot.model` shares the same `provider/model` with a different effort, skipping disk log I/O in `adopt` when the adopted session already carries a model choice, `Promise.resolve().then(...)` guard in `selection.js`, `docs/architecture.md` alignment, and stronger assertions including non-draft adoption and `onPinned`.
  - Group room lock (4 findings, all fixed): guaranteed `lidoAte` floor in `rooms.post`/`markPassed`/empty turns after a transient `markRead` failure so answered or passed messages are never re-delivered, sanitized `FILE_LOCK_TIMEOUT` across `say`/`postAsBot`/`setMembers`/`remove` too, deterministic external `.lock` test timing, and concurrent queue-recovery test.

### Changed

- **New conversations inherit the previous conversation's model and effort (`roster.js`, `selection.js`).** Opening a new conversation reads the bot's previous chat selection freshly (`botSelection(..., { fresh: true })`) from memory or the stored session log before creating the new session or archiving an untouched `startIn` conversation, applies it through `shared.model.apply` (preserving the profile's global default and dropping unsupported reasoning levels), and resets `modelPinned` to `Boolean(bot.model)` across `openConversation`, `adopt` and `promoteOnFirstMessage` so `followDefault` never overwrites an inherited choice. Adopted conversations that already carry their own model selection keep it untouched. If the previous model left the catalog or its provider fails, the bot warns and falls back to its saved `bot.model` (when on another route) or the user's default.

### Fixed

- **Group room writer lock timeouts under parallel replies (`files.js`, `rooms.js`, `meeting.js`).** `createFiles` now serializes same-process writes per normalized path in a FIFO queue before acquiring the cross-process `dsh-atomic-write` lock (with a 15 s wait budget instead of the 2 s minimum) and invalidates the read cache inside the lock before reading and after writing (preventing stale same-size reads on Windows). `rooms.post` accepts `markReadIfNext` to advance `lidoAte` in the same atomic write when nobody else spoke, cutting group writes in half. In `meeting.js`, `activeOf` cleanup now wraps `agent.followup` and `markRead` (preventing leaks and abandoned turns on transient `markRead` errors), and an external `FILE_LOCK_TIMEOUT` logs the technical path via `shared.warn` while showing a clear Portuguese notice in the group.

## [0.9.9] - 2026-12-10

Own-folder boundary rule and dedicated `trabalho/tmp/` scratch subfolder for every bot, keeping a bot's private
desk (`trabalho/`) strictly for assets belonging to that bot and throwaway scratch files while steering shared
project, store and operational documentation to its own project directories.
- **Tests:** unit tests (531) and `check-secrets` clean.
- **Review:** independent clean-context `/code-review`; fixed relative `./tmp/` vs `<own>/tmp/` wording in `RULES`,
  preserved new `RULES` lines in `personaUpdateFor` across profile edits on pre-0.9.9 pinned conversations without
  touching node 0, isolated `mkdirSync(paths.tmp)` failures (`EEXIST` on pre-existing regular file `tmp`), and
  guarded `meeting.js` against deleted-bot directory recreation.

### Added

- **`bots/<id>/trabalho/tmp/` scratch folder (`paths.js`, `roster.js`, `meeting.js`).** Exposed as `botPaths().tmp`
  and prepared automatically on startup, bot creation, conversation adoption and group conversation open without
  touching existing files in `trabalho/` or blocking conversation creation if a regular file named `tmp` exists.
- **Own-folder boundary rule (`persona.js`, `prompt.js`).** Instructs every bot to keep `trabalho/` only for its
  own identity/craft notes and `./tmp/` for temporary payloads, saving project/store documentation and reusable
  scripts in their project folder (or asking when unknown); `personaUpdateFor` delivers the full updated section
  whenever `RULES` changed relative to an older conversation's pin, even after profile edits.

## [0.9.8] - 2026-12-10

On-demand group inspection for bots, asked for by the user so a bot no longer depends only on the short 24-hour
context snippet (`groupContextFor`) to know which groups it belongs to, who is in them and what was said.
- **Tests:** unit tests (527) and `check-secrets` clean (114 files).
- **Review:** structured `/code-review` on the diff (`1f22830`); four edge cases caught and fixed before commit
  (cross-group search cap listing remaining matching groups, combining-mark-only filters, bare `\r` indentation,
  and `mensagem`/`busca` feedback on empty groups).

### Added

- **`bot_groups` tool (`meeting.js`, `tools.js`).** Available in a bot's main chat, voice call, work conversation
  and group conversation, restricted strictly to groups the calling bot is a member of. Lists all of the bot's
  groups (including idle or empty ones), opens a group's full card (participants with leader/self tags, role,
  method and description, thread range, read cursor, live activity and other groups), reads recent messages with
  backward pagination (`antes_de`, `ultimas`), reads any single message in full by `#seq` (`mensagem`), and
  searches accent-insensitively across one or all of the bot's groups (`busca`), indenting embedded line breaks so
  no quoted line can masquerade as `[#seq] Usuário:`.

## [0.9.7] - 2026-12-09

A fix to the pin of 0.9.4, written in the group on the user's order after a bot's conversation in an old group
answered HTTP 400 (reviewed the same day in another conversation, which did not write it).
- **Tests:** unit tests (526) and runtime tests on Harness 0.2.2-rc.1 (535 with the unit ones, on the Harness
  bundled Node 24), run on a clean copy of the commit of the fix. Not run in an isolated Harness, and not seen in
  real use: no old group was left on the machine to prove it on. `recoverPersona` gives back, character by
  character, each of the 7 pinned texts then in the everyday `prompt-base.json`; in the review it also cut the
  persona out of the first `system/message` of three real conversations (two in a group, one chat): from the
  identity line to the last rule, with the Harness's own sections on both sides.
- **Review:** no finding that changes the code. One limit stays: an identity whose description has a paragraph
  that begins with "Você é " is cut from that paragraph (the nearest one that opens a section), so node 0 would
  be rewritten for that conversation, as in 0.9.4.

### Fixed

- **A conversation older than the pins keeps the persona it began with (`prompt.js`, `persona.js`).** 0.9.4
  pinned the persona of a conversation at its first render. A conversation that began before 0.9.4 (a bot's
  conversation in an old group, most of all) had no pin, so its first turn afterwards pinned the persona of
  that day: when the bot's identity or profile, or the rules of the plugin, had changed since the conversation
  began, node 0 was rewritten and the same HTTP 400 came back. Such a conversation now takes its pin from its
  own surviving `system/message` (`recoverPersona`), and what changed arrives through
  `open-bots:persona-atualizada`, as in any pinned conversation. When the persona cannot be told apart in the
  message (no rule of this version left in it), nothing changes from 0.9.4.
- **The pin of a conversation in a group is not evicted while the group has it (`prompt.js`).** The limit of
  100 pins protected a bot's chat and voice conversation, not its conversations in groups, which are not in
  the bot's record.


### Not covered

- A conversation whose node 0 was already rewritten before 0.9.4 and has answered 400 since: its surviving
  `system/message` is the new one, so there is nothing to take the first persona from. Not looked into.

## [0.9.6] - 2026-12-09

One fix, asked for by the user after a long turn of a bot ended on a slip of the model.
- **Tests:** unit tests (523) and runtime tests on Harness 0.2.2-rc.1 (532 with the unit ones, on the Harness
  bundled Node 24), run on a clean copy of the commit of the fix. **Not seen retried in real use yet**: that needs
  the model to slip again.

### Fixed

- **A tool call with broken arguments is asked again instead of ending the turn (`stream-errors.js`).** Real case
  (2026-12-09, Claude on the pi-ai adapter, Harness 0.2.2-rc.1): in the third of three parallel reads the model
  wrote one stray comma (`"offset": 1,, "limit": 38`), the adapter raised `MALFORMED_RESPONSE`, which the default
  retry policy does not repeat, and a long turn ended with "Este turno falhou". pi-ai's `MALFORMED_RESPONSE` that
  begins `Tool call "<name>":` now becomes `SERVER`, so the Harness's own retry policy repeats the request (up to
  5 times per step). Every other `MALFORMED_RESPONSE` (a provider's broken stream or response shape) stays, and
  the message is never changed.

## [0.9.5] - 2026-12-09

Three fixes to the group screens, asked for by the user after using them: the message box looked faint next to the
ones of the normal sessions, the group open in the column was not marked, and deleting a group was hard to find
and to understand.
- **Tests:** unit tests (520) and runtime tests on Harness 0.2.1-rc.3, 0.2.2-rc.1 and 0.2.3-alpha.3 (529 in each, on
  the Harness bundled Node 24), run on a clean copy of this commit. **Not seen on the real screen yet**: the styles
  use the tokens of the official message box, read in the installed app (`--dsw-specific-input-major`,
  `--dsw-alias-border-l2`, `--dsw-elevation-soft`, `--dsw-alias-button-primary-fill`), and spacing and colors need a
  look after the install.
- **Back to 0.9.4:** install `.artifacts/dsh-open-bots-0.9.4.tgz`.
- **Installed in the everyday Harness on 2026-12-09, by a live `install_bundle` with no restart, at the user's request, and confirmed in real use ("deu bom").** The installed files are the 46 of commit `00fd02d`.

### Fixed

- **The message box of a group follows the one of the normal sessions (`client.js`).** It had a half-pixel stroke
  on the page color, so it nearly vanished. Now it has the official surface, a 1 px stroke, the soft elevation, the
  business color on focus, a hint line ("@ para chamar um bot · Shift+Enter quebra linha") and the send button in
  the primary fill with an arrow. The styles of the group page named `--dsw-alias-bg-primary` and
  `--dsw-alias-state-danger-primary`, which the Harness does not define (no use in the app): they now use the
  tokens it does define (`--dsw-alias-bg-base`, `--dsw-alias-state-error-primary`).
- **The group that is open is marked in the column (`client.js`).** Its row takes the same look as the open
  conversation of a bot and `aria-current`. While a group page (or any other panel) is open, no bot stays marked,
  as in the Harness's own list. It reads the panel the Harness is showing (`usePanelInfo`); with a screen that does
  not lend it, nothing is marked and nothing breaks.
- **Deleting a group is easy to find and hard to do by mistake (`client.js`).** Each group row has a gear (seen on
  hover, on focus, while the group is open, and always on touch) that opens the form of the group. In the form,
  "Apagar grupo" left the row of Cancelar and Salvar for its own quiet red line at the foot, with a trash icon; a
  click opens a red question ("Apagar o grupo X?") that says what goes away and what stays, with "Manter grupo"
  (focused) and "Apagar de vez". The header of the group page has a trash button that opens the form straight on
  that question, and Esc backs out. Deleting the group that is open leaves its page.

### Not covered

- The narrow (collapsed) column shows bots only, as before: groups are not in it.

## [0.9.4] - 2026-12-09

Fixes HTTP 400 (`Invalid signature in thinking block ... The system prompt differs from the one this block was created with`) when a bot edits its identity/persona or toggles voice mode mid-conversation on routes without `thinking.block_binding` (such as custom-configured `anthropic/claude-fable-5-2` and `claude-subscription`).
- **Tests:** unit tests (517) and runtime tests on Harness 0.2.1-rc.3, 0.2.2-rc.1 and 0.2.3-alpha.3 (526 in each, run on the Harness bundled Node 24).
- **Stored data:** adds `prompt-base.json` in the plugin data root (bounded to the 100 newest sessions, always protecting active bot conversations) so pinned initial prompts survive app restarts. Safe to delete if needed.
- **Back to 0.9.3:** install `.artifacts/dsh-open-bots-0.9.3.tgz`.
- **Installed in the everyday Harness on 2026-12-09 (21:27) via live `install_bundle` (no restart), at the user's request.** Mid-conversation persona edit on `anthropic/claude-fable-5-2` passed in real use ("teste passou ok!"). A live voice call check remains pending.

### Fixed

- **Initial system prompt stays pinned for the whole conversation (`prompt.js`).** `deployment:persona-prefix` is now captured once per conversation (and persisted in `prompt-base.json`, with automatic inheritance on forked sessions whose `system/message` already carries the parent pin) so mid-conversation edits (`bot_identity_update`, `bot_profile_update`, `bot_undo`, or hand edits to `persona.md` / `usuario/persona.md`) never trigger a `surfaceOp: replace` on node 0. Any change during the conversation is delivered through the new dynamic context `open-bots:persona-atualizada` (order `290`, right before memory facts), and a new conversation starts fresh with the updated persona in slot 0.
- **Voice mode instructions moved to dynamic context (`voicemode.js`).** `open-bots:modo-voz` moved from `systemPrompt.section` (`10300`) to `systemPrompt.context` (`325`, right before `open-bots:modo-voz-turno` at `330`), preventing voice mode toggles (in the chat or in a forked voice conversation) from rewriting the initial `system/message`. Turning voice mode off in the same conversation delivers a short notice (`VOICE_OFF_NOTICE`) so the bot returns to normal text replies.

## [0.9.3] - 2026-12-08

The record of a call is taken out, at the user's request after using 0.9.1 ("it was not good: it got slower
and the feature is of no use; the way it was before was better"). With the fix of 0.9.2, which was never
installed by itself.
- **Tests:** unit tests (514) and runtime tests on 0.2.1-rc.3, 0.2.2-rc.1 and 0.2.3-alpha.3. Not proven again
  in an isolated Harness: what is left was proven before (the call as in 0.9.0, the approval notice of 0.9.1,
  the new conversation of 0.9.2), and `client.js` and `storage.js` are byte for byte the ones of 0.9.0.
- **Stored data:** the records of calls that 0.9.1 left in `registros.json` stay in the file and are ignored:
  not delivered to any conversation, not shown. What a conversation already received stays in its history.
- **Back to 0.9.1:** install `.artifacts/dsh-open-bots-0.9.1.tgz`.
- **Installed in the everyday Harness on 2026-12-08 (11:07), at the user's request.** He decided that a new
  conversation gets nothing from before, also what was never delivered ("of course not: a new conversation, it
  makes no sense to pass it on"). A few minutes later a request between bots (#49) gave its record to the bot
  that answered, in its own conversation, and he reported "deu bom".

### Removed

- **The record of a call in the chat** (0.9.1): when a call ended, its lines became a record for the bot's own
  chat, and a new call's copy got the records the chat had not read. Both are gone: a call leaves in the chat
  only what it handed over, as in 0.9.0. Why it was slower was not measured; everything 0.9.1 added to the path
  of a call is out. Kept from 0.9.1: the call hears when the chat stops for an approval on the screen (it does
  nothing until that happens).

## [0.9.2] - 2026-12-08

One fix, reported by the user with a screenshot minutes after 0.9.1: a new conversation of a bot opened with
old records.
- **Tests:** unit tests (515) and runtime tests on 0.2.1-rc.3, 0.2.2-rc.1 and 0.2.3-alpha.3 (524 in each). Proven in an
  isolated Harness with the user's Claude plan, text only.
- **Back to 0.9.1:** install `.artifacts/dsh-open-bots-0.9.1.tgz`.

### Fixed

- **A new conversation of a bot starts clean.** Since 0.8.0 a new conversation got, once more, the records of
  the last 24 hours (requests between bots, and since 0.9.1 the last call), as the reminder of each turn used
  to: so every "new conversation" opened with old records in its history and their lines on the screen. That
  was a decision of the design, and it was wrong: the person opens a new conversation to start over. Now a
  record belongs to one conversation, the bot's own at the time: a conversation gets only what was born since
  its first turn and no other conversation received. What a new conversation already got before this fix stays
  in its history (it cannot be taken back), but the screen shows each record only in the conversation that
  received it first, so the repeated lines are gone.

## [0.9.1] - 2026-12-08

What real use of 0.9.0 asked for, and nothing else of the voice plan: the chat knows what was said in a call,
and a call hears when the chat stops for an approval. Only with `voice.conversation` on.
- **Tests:** unit tests (514) and runtime tests on 0.2.1-rc.3, 0.2.2-rc.1 and 0.2.3-alpha.3 (523 in each).
  Proven in an isolated Harness with the user's Claude plan, text only, two runs.
- **Stored data:** a bot's record may keep `voiceMode.base` while a call is on; `registros.json` gets records
  with the flow `voz`. Both are ignored by 0.9.0.
- **Back to 0.9.0:** install `.artifacts/dsh-open-bots-0.9.0.tgz`.

### Added

- **The chat knows what was said in the call** (voice conversation; the second half of MT-100). When a call
  ends (the person turns it off, it turns itself off, or the app restarts), what was said in it becomes one
  record for the bot's own chat, through the records of 0.8.0: the latest lines of the call (40 at most, the
  bot's without the voice marks), the jobs handed over and how they stood, and nothing of the history the copy
  was born with. It enters the chat's history at the person's next line there, opens no turn, and shows as one
  discreet line ("Registro da chamada de voz", with the number of lines). A call where the person said nothing
  leaves no record. Before this, a call that was only talk left nothing in the chat. A call made right after
  another, with nothing typed in between, gets the records the chat has not read yet, so it knows the call
  before it.
- **The call hears when the chat stops for an approval.** If the chat asks the person for an approval on the
  screen while a job of the call runs, nobody in a call sees it and the job would never end. After 5 seconds
  with no answer the plugin tells the call (once per request), the bot asks the person to look at the screen,
  and the notice stays owed, like a result, until it is told or the person answers.

## [0.9.0] - 2026-12-08

The first three steps of the fluid voice plan (MT-97 to MT-99), behind `voice.conversation` (off by default):
the call runs in a light copy of the bot's chat, the bot talks there and hands the work over to its chat, and
the result comes back to the call by itself. And one fix that changes how things run with the setting off: the
reasoning levels are read from where the Harness keeps them.
- **Tests:** unit tests (510) and runtime tests on 0.2.1-rc.3, 0.2.2-rc.1 and 0.2.3-alpha.3 (519 in each).
  Each step was proven in an isolated Harness with the user's Claude plan, text only; the screen's voice engine
  with a real microphone and sound was not.
- **Installed in the everyday Harness at the user's request, with the setting turned on in his profile**, for
  him to hear it: the part of the screen is his to judge.
- **What changes with the setting off:** a level the plugin applies by itself is no longer dropped, so a
  group conversation now thinks at the level of the bot's chat (slower and dearer than the model's default it
  was running at), and a bot's own model keeps its level.
- **Back to 0.8.0:** install `.artifacts/dsh-open-bots-0.8.0.tgz` and delete the line `conversation: true`
  of the plugin's `voice:` block in the profile.
- **In real use, right after the install (2026-12-08, 04:15):** the user made a call with the real voice and
  found it "bem fluido". The first time the voice conversation ran with a real microphone and sound. Which
  of the cases he went through (a job handed over, the result told, talking while it came) is not recorded:
  the call was not read.

### Added

- **The voice conversation** (`voice.conversation: true`, off by default; MT-97 of the fluid voice plan). With
  it, a call does not run in the bot's chat: when the mode turns on, the plugin makes a copy of the chat (the
  Harness's session fork), which is the bot's own (persona, memory, tools) and knows the chat's history, puts
  it at the lightest reasoning level the chat's model offers, and the screen speaks and listens in it; when the
  mode turns off, the copy is retired. The chat keeps its model and level, carries no voice rule and receives
  nothing of the call. The voice rules, the line of each turn and the marks are the copy's. If the copy cannot
  be made, the call runs in the chat as before, with a warning. Proven in an isolated Harness with the user's
  Claude plan (text only, the mode turned on through the plugin's route): the copy was not adopted as the bot's
  chat, answered from the chat's history, recorded the change to `low` and answered a question in 1.4 s against
  4.3 s of the chat at `xhigh`; the chat, typed in during the call, had no voice rule, no line and no mark;
  turning off retired the copy and a new call opened another. **Not checked:** the screen's engine holding the
  copy on the real screen with microphone and sound (unit tests only), and what the person sees of the call in
  the chat (nothing yet: sharing the two is a later step of the plan).

- **In the voice conversation, the bot talks and hands the work over** (`bot_main_send`, a tool of the voice
  conversation only; MT-98). What is conversation it answers in the call; what is work (a file, research, a
  long sum, several steps) it sends to its chat with the person, saying first, in its own words, that it is
  sending. The tool returns at once: the job enters the chat as the person's request (a turn opens there, or it
  joins the one running), with the request written in full and the call's last lines, and the chat is asked to
  end with a paragraph that starts with "Conclusão para a voz:". The bot then keeps the conversation going. No
  list of what is work and no fixed phrase: the rules say how to tell, and if the bot hands over without a word
  the tool's answer tells it the person has not heard yet. Proven in an isolated Harness with the user's Claude
  plan (text only): five lines, three of conversation answered in the call (1.6 to 2.1 s) and two of work
  handed over (3.6 and 4.6 s for the voice's turn, both announced before the tool, both followed by another
  subject); the chat got the two jobs, did the work with its tools (a file written) and ended each with its
  conclusion.
- **The voice conversation has no work tools** (found by the proof of MT-99). With the rule only written in the
  prompt, the same model that handed over 2 of 2 jobs in one run did 3 of 3 by itself in the call in the next
  (it wrote the file and tried the commands). Now it cannot: the Harness's own tools (files, commands, search,
  subagents, skills, MCP) are hidden from a voice conversation (`tools.restrict`, one name at a time) and any
  call to one is refused with what to do instead (`tools.guard`); it keeps the bot's own tools, except asking
  another bot, which waits for an answer and is work for the chat. The first attempt hid nothing, because the
  Harness's tools are not in the global list of tools; the conversation's own view is what lists them.
- **The result comes back to the call at once** (MT-99). The plugin watches the chat: when the turn that
  answered a handed-over job ends, it takes the paragraph after "Conclusão para a voz:" (the end of the reply
  when there is none; the failure, in plain words, when the turn failed or was stopped) and opens a turn with
  it in the voice conversation, which the screen speaks. Several jobs answered in one turn come back together,
  in order. Until a turn of the voice conversation ends well after it, the result is owed: the line of each
  turn carries it ("abra esta fala com ele"), so a result whose turn the person cut, or that could not be
  delivered, is told in the next reply. On the screen, in a voice conversation only: a reply nobody asked for
  by voice waits while the person is talking (8 s at most) and plays when they stop, ahead of the answer to
  what they said; when the person cuts the bot, a result they have not heard a word of is kept for after
  their line instead of being dropped, and its turn is not cancelled; the stop button still stops everything.
  The ordinary voice mode (no voice conversation) behaves as before. **Limits:** with the bot speaking, the
  result waits for the end of the reply being spoken, not the end of the sentence (replies in a call are one
  to three sentences); the screen part is covered by unit tests only, not heard yet.

### Fixed

- **The reasoning levels of a model are read from its own record.** The plugin read them from the Harness's
  list of models, which carries none in any supported Harness (0.2.1 to 0.2.3): the levels are in the exact
  route (`llm.resolveModelInfo`). So, until now: every level the plugin applied by itself was dropped as "not
  offered" (a bot's model set with a level; a group conversation taking the level of the bot's chat, which then
  ran at the model's default), and the voice conversation could not find the lightest level. Found by the proof
  of the voice conversation, whose copy answered at the chat's level. Still open: `bot_models` and the model
  list of the screen do not show the levels (they read the same list; resolving every model of every provider
  at each listing needs a cheaper way).

## [0.8.0] - 2026-12-08

What a bot did in a request between bots enters the history of its own conversation with the person, and shows
there as one discreet line. Installed in the everyday Harness at the user's request, before the line was seen
on the real screen (his decision, against the recommendation to see it first).
- **Tests:** unit tests (491) and runtime tests on 0.2.1-rc.3, 0.2.2-rc.1 and 0.2.3-alpha.3 (500 in each). The
  behavior was proven five times in an isolated Harness with the user's Claude plan (Sonnet 5.5).
- **Stored data:** `registros.json` is new. At the first start, the requests between bots ended in the last
  24 hours become records, so a bot that worked for another one lately gets them at its next turn.
- **Back to 0.7.1:** install `.artifacts/dsh-open-bots-0.7.1.tgz`; `registros.json` is then ignored.
- **In real use, right after the install (2026-12-08):** four records of the day before entered a bot's own
  conversation with the person's next line, in the turn the app numbers the same way; a request made as a
  test (#48) gave its record to the bot that answered. The user saw the screen: only the short lines, no card
  of the Harness and no text of the record in the chat.

### Added

- **What a bot did in a request between bots enters its own conversation's history** (`outside.js`,
  `registros.json`; MT-96 of the fluid voice plan, the user's requirement of 2026-12-08). When a request ends,
  the bot that worked gets a record in its own conversation with the person, and so does the bot that asked
  when it asked from inside a work or group conversation: a text headed by the flow it came from (the request's
  number, from whom to whom, when, how it ended), with the request and the answer cut at 1,500 characters each.
  It opens no turn: it is read with the person's next line and stays in the history. Before, the bot had only
  a reminder at each turn, cut at 900 characters and gone after 24 hours. A record is kept until the Harness
  takes it into a turn, at most 8 per turn; a new chat of the bot gets the recent ones once; the work ended in
  the last day becomes records at start. Proven in an isolated Harness (the user's Claude plan): the record was
  born at the end of the request, opened no turn, entered the history before the reply to the person's next
  line, and the bot told what it had done and for whom, also at a second line with no new record. Groups and
  the voice call do not make records yet.
- **On the screen, the record is one discreet line at the end of the turn it entered in** (`RecordLine`, slot
  `conversation.chat.turnTail`), the same shape as the line of a request: the other bot's photo, "Registro do
  pedido de Ana", the number, and the request and the answer when opened. The record's own text is for the bot
  and is not sent to the screen. **Not seen on the real screen yet:** five scripted captures in the isolated
  Harness did not hold the bot's conversation open at the moment of the capture; to be seen before any install,
  together with what the Harness itself draws for the injected message.

### Changed

- The context `open-bots:trabalho` keeps only the requests running now; the ended work it listed is the record
  above (the old list stays as the fallback while the records module is not up).

## [0.7.1] - 2026-12-07

Live voice mode: a short delivery direction from the ElevenLabs v4 guide, and a line on every voice turn so the
bot does not forget the marks. Only the live mode changes; "Listen" and typed conversations do not. Not
installed in the everyday Harness yet.
- **Tests:** unit tests (475) and runtime tests on 0.2.1-rc.3, 0.2.2-rc.1 and 0.2.3-alpha.3 (484 in each).
  Proven in an isolated Harness with the user's Claude plan (Sonnet 5.5): ten turns of a real conversation with
  the voice mode on; no speech was generated.

### Changed

- **The delivery direction is seven lines, from the ElevenLabs documentation read on 2026-12-07** (the "Prompting
  Eleven v4" section; `eleven_v4_turbo` takes the same marks). It replaced 25 lines and a list of examples by
  family: marks in English in brackets, before the passage or after it for a reaction; each speech opens with
  the delivery it starts in, and the mark holds until the next; the mark is the model's reading of intent and
  state, described clearly (a vague mark can become a sound effect); only what is voice; vary with the moment;
  punctuation directs too; match the voice. Dropped: the "about 5 words per mark", no longer in the
  documentation, which pushed the model to mark too often; the rule naming `[softly]`, `[whispers]` and `[low]`;
  the permission to go without a mark. `intensity` adds a line only when it is `sparse` or `rich`. The second
  pass of "Listen" (off by default) uses the same lines.

### Added

- **The line of each voice turn** (`open-bots:modo-voz-turno`, a dynamic context, order 330). While the mode is
  on and the voice takes marks, every turn carries, right after the person's words, "Modo voz, fala N: esta
  resposta será falada. Abra com a entrega que ela pede." and the marks the bot really used in its last 3
  spoken replies (or that they had none), read from the conversation's events. The Harness sends dynamic contexts
  again only when they change, so a fixed line would go once and be buried (how a context rule lost force in
  0.0.10); the reply number makes it new on every turn. It names no mark to use. Cost: the whole block of
  dynamic contexts goes again on each voice turn (about 1,100 characters for a bot with no memory, plus the
  memory when it goes whole, up to 6,000); a bot with a large memory already sends it on almost every turn.
  In the proof: the line after the person's words in 10 of 10 turns, 10 of 10 replies opening with a mark, 34
  different marks, the quiet voice only where the conversation asked for it.

## [0.7.0] - 2026-12-07

Audio of "Listen" and of live speech without raw emojis, and an optional second pass that gives a reply
the delivery marks the bot did not write. Not installed in the everyday Harness yet.
- **Tests:** unit tests (471) and runtime tests on 0.2.1-rc.3, 0.2.2-rc.1 and 0.2.3-alpha.3 (480 in each). Tried
  end to end in an isolated Harness, with a real model and the real voice provider.

### Fixed

- **Emojis no longer reach the speech model.** In "Listen" and in live speech alike, an emoji was read aloud
  or made a noise. `speakable` (Host) and `spokenText` (interface) now drop an emoji with what is glued to it
  (variation selector, skin tone, keycap, joined sequences, flags) and collapse the space around it; `©`, `®`
  and `™` stay. Only the audio loses them: the written reply keeps them. The bot's name in the voice sample is
  cleaned the same way. A test keeps the two copies of the rule equal.

### Added

- **`voice.delivery.listen` (off by default): a second pass for "Listen".** The cleaned text of a bot's reply
  that has no delivery marks goes once to the model the bot thinks with, which only inserts marks
  (`ctx.llm.prepareCall` and the prepared call's `stream`, no tools, no conversation, no memory, lightest
  reasoning, 25 s limit). A lock in code accepts the result only if, with its marks taken out, it equals the
  original character by character (only white space may differ), with every mark between spaces; a density
  ceiling follows `voice.delivery.intensity`. Any failure, or a model that changed a word, speaks the plain
  text, records the reason once in the notice list and is remembered for 2 minutes; the 25 s limit also wins
  over an adapter that ignores cancellation. The output cap is the model's own (8,192 when it announces none,
  at most 16,384), because a reasoning model that cannot be turned down spends its thoughts against it (a first
  cap of about 1,600 tokens left a model with nothing to say); a call that ends without finishing says why.
  Tried end to end in an isolated Harness with a real model and ElevenLabs `eleven_v4_turbo`: the voice received
  the written reply plus marks, word for word, with the emojis out; the wait depends on the model (12 to 25 s on
  the free NVIDIA route, whose models cannot be turned down). Cached by conversation, message
  and voice model; two clicks at once share one call. It does not apply to a voice with no marks, to an
  ordinary conversation, or to a reply that already has marks. The prompt is assembled from `deliveryLines`
  and carries no vocabulary of its own. `speech.js` now declares `llm` and `agents`.

### Changed

- **The delivery direction no longer presents its examples as a vocabulary** (`delivery.js`, a directive of the
  same day: the marks are the model's reading of intent, state and turns, never a closed list or a table of
  rules). For a voice that takes an invented mark, the prompt says there is no list to choose from and that
  no word, punctuation or symbol of the writing points by itself to a mark, and the examples are "only to show
  the format"; a voice that takes none keeps its examples as what it understands. It reaches the live voice
  mode and the second pass of "Listen" alike.
- **The line under the voice picker** in the bot settings says what each place does: in a live conversation
  the bot writes already meant to be spoken; in "Listen" the voice reads the words as they are written,
  without emojis. Before, it said only that the voice "vale" in both, which did not tell them apart.

## [0.6.0] - 2026-12-02

Requests between bots: every one gets its outcome, also across a restart. Installed at the person's request.
- **Tests:** unit tests (454) and runtime tests on 0.2.1-rc.3 and 0.2.3-alpha.3.
- **Not yet tried in a real Harness before this install.** Stored data: `pedidos.v2.json` is new, and a copy
  of `pedidos.json` is kept on the first run.

### Changed

- **`bot_send`: a request always gets its answer; a notice is only information.** Before, not waiting
  (`esperar: false`) meant a one-way notice that entered the other bot's conversation with the person
  and opened a turn there. Requests sent that way were worked on in that conversation and their answers
  never went back to whoever asked.
  - **Request (the default):** always a work conversation, a number and one outcome back.
    `esperar: false` now only means "do not wait in my turn": a receipt at once, the answer later.
  - **Notice (`tipo: "aviso"`):** recorded with a number and read by the other bot in its context the
    next time it takes a step. It opens no work and no turn, so a notice never makes a bot act. Its
    receipt tells the sender that nothing will be answered or done.
  - **The request carries its number** in what the asked bot reads, the same number the asking bot got.
- **The limit of talk between bots is counted, not guessed.** Before, a late answer counted as a hop and
  a quick one did not, within a 10-minute window, so an ordinary review cycle could reach the limit.
  - **Depth:** six, for a request made from inside a work conversation, as before.
  - **With nobody watching:** six requests in turns the person did not ask for; then the bot is told to
    stop and tell the person. The person speaking starts the count over.
  - **The app's own limit of work conversations** ends the request as failed with a clear message.
- **A bot sees what is running between bots.** Its own conversations now list, one line each, what it is
  doing for other bots and what it asked and still waits for; before, asked about a request in progress,
  it could not see it. In the bots list, a running request shows since when it runs.
- **A late answer goes where the bot is.** When the conversation that asked is an earlier one of the bot
  and is stopped, the answer enters the bot's current conversation; before, it woke the earlier one and
  opened a turn there, where the person might not be looking.
- **Requests between bots live in a ledger** (`pedidos.v2.json`), one record per request, changed under
  the file's lock. Before, one process rewrote the whole file from its memory, so two processes on the
  same data folder could overwrite each other and announce as lost a request that was running.
  - **Recorded before it starts:** the number comes from the ledger, and "started" is written before the
    work conversation is asked for. A request that cannot be recorded is not made.
  - **After a restart, never run again by itself.** A request that had started and whose work
    conversation is gone tells the asking bot that part of the work may be done, and to check before
    asking again; one that never started says so. A work conversation still there answers with how its
    last turn ended: a failed turn is a failure and a turn cut by the restart is an interruption, not
    an answer.
  - **One outcome, never two:** only the instance that ended a request tells whoever asked, also when
    the plugin reloads in the middle of opening one.
  - **Going back to 0.5.9 is safe for the numbering:** `pedidos.json` keeps following the last number,
    and a copy of it is kept on the first run (`pedidos.json.antes-da-v2`). A request running at the
    moment of going back gets its outcome only on the way forward.

### Fixed

- **Only one bot takes a request to the private chat.** In real use, a request named one bot and two
  took it to their private chats.
  - **The rule, now in code:** a message that names bots lets only them take it. A name counts with or
    without "@", whole or by a word of it (short names included), and addresses or links never count as
    names. `@todos` names everyone.
  - **Nobody named:** one bot takes it, the first to do so. Another bot waits for that delivery and takes
    the request if the delivery fails; otherwise it is told to pass.
  - **Mentions:** a "@" inside a word or an e-mail address is no longer a mention.

## [0.5.9] - 2026-12-02

Fixes from Dra. Helena's reviews of what 0.5.8 added, installed at the person's request.
- **Tests:** unit tests (416, three times in a row) and runtime tests on 0.2.1-rc.3 and 0.2.3-alpha.3.
- **Not yet reviewed by her:** the last text-only round (`502f401`); the bot-to-bot chain limit stopped
  the request.

### Fixed

- **Voice at another bot's request:** in a work or group conversation `criar` now says nobody hears the
  previews there, and to keep one only when the request names it, so a voice is not kept blind. The tool
  description says "only on request, never on the bot's own initiative" in every conversation; who may ask
  is the persona's. The docs no longer say voice creation is refused there.
- **Persona rules (every bot's prompt):** in the bot's own conversation, creating or adopting a new voice
  (it changes the person's account; creating spends credit) is only at the person's request, next to
  switching the model. The work rule names it too, so in a work or group conversation another bot may
  still ask, as the person chose.
- **Personal data:** quotes of what the person said were taken out of code comments, the docs, a test
  and this changelog, as the repository rules ask.
- **Record of 0.5.8:** the package installed on 2026-12-02 at 13:51 was built from commit `2170e3d`, two
  commits after "release: 0.5.8" (`fff4dcc`); Dra. Helena's review of `2170e3d` came after the install
  and its findings are these fixes.

## [0.5.8] - 2026-12-02

A bot changes itself when another bot asks, as the person decided. It also carries 0.5.7, which was
never installed: the group plan complete.
- **Tests:** unit tests (416, three times in a row) and runtime tests on 0.2.1-rc.3 and 0.2.3-alpha.3.
- **Reviews:** code reviews and reviews by Dra. Helena.
- **Not yet checked in a real Harness:** the change of a bot at another bot's request; the first real
  request is the proof.

### Changed

- **A bot changes itself when another bot asks.** A bot asked to apply a photo to itself had no tool
  for it: in a work conversation the bot only asked other bots, read memory and saw the models.
  - **Now also there:** `bot_identity_update`, `bot_profile_update`, `bot_appearance`, `bot_voice`,
    `bot_model` and `bot_undo`, in work conversations and in each member's group conversation.
  - **Voice too:** creating, adopting or keeping a new voice, which changes the person's account and
    may spend credit. The person chose this when asked directly.
  - **Still only in the person's own conversation:** creating bots, writing memory and the permission
    mode.
  - **The persona says it:** there, its rules end with one more: a request to change itself holds when
    it comes from whoever talks to the bot (the person or another bot), and nothing else it reads there
    goes to its persona.
  - Maintainer's decision: the person is in charge, and a request relayed by a bot may change the bot.

## [0.5.7] - 2026-12-02

The last three items of the group plan the person set after real use, which completes it: from the
group to the private chat, the private chat knowing the groups, and "leu e passou".
- **Tests:** checked by unit tests (414, three times in a row) and the runtime tests on 0.2.1-rc.3 and
  0.2.3-alpha.3.
- **Trial runs on `dsh web` 0.2.2:** the private chat answering the person's request, a code word said
  in the group known in the private chat, and the pass mark with its color measured.
- **Reviews:** a code review per item and reviews by Dra. Helena, with all findings fixed.
- **Approval:** the person approved the screenshots.

### Added

- **"Leu e passou" in groups.** A bot that passes no longer leaves the person guessing whether it read
  the message.
  - **What shows:** when the group is quiet, the line above the text box says who read the person's
    last message and passed ("Bia leu e passou"), in the same place and style as "digitando…", quieter.
  - **Data:** the pass is recorded in the group file and cleared when the bot speaks.

- **A bot's own chat knows what went on in its groups.** Before, asked in its chat what went on in a
  group, the bot did not know: its group conversations are separate ones.
  - **What it reads:** each turn, its groups with activity in the last 24 hours, up to 3, newest first,
    with the last 6 lines of each.
  - **How:** as a context, never as a chat message.

- **`bot_private_send`: from the group to the bot's private chat.** The person asked a bot in a group
  to greet them in private, and there was no way; the reverse of `bot_group_send`.
  - **What goes:** the bot, in its group conversation, takes the subject to its own chat with the
    person, with its summary and the last 8 group lines, as the Grok does when continuing with a bot.
  - **The chat answers the person there.**
  - **Limits:** only in a talk the person opened (the turn rules ask for the person's request), once
    per message, and never from a talk a bot started.
  - **Proved on the trial run** (`dsh web` 0.2.2, free NVIDIA model), with the limits in place: asked
    in the group to say a code word in private, the bot took the subject, said in the group that the
    talk went on there, and said the word in its chat.
  - Checked by unit tests (410, three times in a row), the runtime tests on 0.2.1-rc.3 and
    0.2.3-alpha.3, a code review and two reviews by Dra. Helena.

### Fixed

- A group name is kept on one line, also in older files: a line break in it could pass, in a bot's
  prompt, for a line of the group.
- A pass mark moves only with a real message number.
- A test that waited a fixed 40 ms for a tool to show now waits until it shows (it failed under load).

## [0.5.6] - 2026-12-02

From the person's real use of groups: the answers were confusing and unformatted. The bots
reviewed the proposal in the group itself and then Dra. Helena reviewed the code, four times.
Checked by unit tests (409, three times in a row), by the runtime tests on DeepSeek Harness 0.2.1-rc.3
and 0.2.3-alpha.3, and on `dsh web` 0.2.2: screenshots of formatted bubbles, and a comparison of the
two modes with free NVIDIA models and fresh bots.
- On the single-answer question, 3 messages became 1, and then 1 plus a sourced correction, in the two
  runs.
- On the open question, the choppy style went away, each bot keeping its angle; no saving was proven,
  since one run had 2 messages and the other 5.

### Changed

- **Group bubbles show the bots' Markdown** (bold, lists, tables, links, code), through the chat's
  own renderer, which the screen lends to plugins; the plain text when it is missing or fails. The
  person's own messages stay as typed.
- **Each bot answers from its role.** On an open question to everyone it gives its angle; on a question
  with a single answer, the first of the order answers in full and the others only check. A message
  that arrives mid-work no longer makes answers choppy: keep the answer whole, cut only repetition.

### Fixed

- "[passo] Não — tenho algo novo…" posted the pass mark; it is now the message. Other "[passo] …"
  notes stay passes and go to the log.
- A silent opener on a single-answer question leaves a notice instead of a silent group.
- The opener of a single-answer question is chosen when each turn starts, and a bot that asks from
  its chat during a talk is marked right away: it never opens its own question.

## [0.5.5] - 2026-12-01

The person: while bots work in a group, their own windows show nothing; in the Grok they show as
working. Approved by the person on screenshots. Checked by unit tests (406, three times in a row), by
the runtime tests on DeepSeek Harness 0.2.1-rc.3 and 0.2.3-alpha.3, and on `dsh web` 0.2.2: with a
bot in a turn in a group, the column read "Trabalhando no grupo Pesquisa…", the bot's chat header
showed the mark, and a click opened that group.

### Added

- **A bot working in a group shows as working.** In the bots column its line reads "Trabalhando no
  grupo X…". In the header of its own chat, a mark with the same words opens the group with a click.
  Its group conversation is a separate one, so its own chat stays idle in the Harness.

### Fixed

- Two group tests assumed which bot finishes first; under load the order changed. They now check what
  matters: a message reaches the bot in this pass or stays new for the next one, never neither.

## [0.5.4] - 2026-12-01

The person, after a research request on the Desktop: one bot worked for 85 seconds while the other
three waited for their turn. Asked for: everyone working, and a message that comes out first
entering the others' turn for them to take into account. Checked by unit tests (405, twice), by the
runtime tests on DeepSeek Harness 0.2.1-rc.3 and 0.2.3-alpha.3, and on `dsh web` 0.2.2 with a real
model and three bots:
- all three worked at once;
- Cris answered first at 7 s;
- the Assistant, still working, received her message and commented on it at 15 s;
- Bia commented on both at 20 s.

### Changed

- **In a group everyone works at once.** The message of whoever finishes first reaches the ones still
  working inside their turn (the Harness's `inject`), and they continue their analysis knowing it,
  without starting over. It replaces the one-at-a-time queue of 0.5.1. A member whose turn just
  ended hears a later message in the next pass, never losing it.

## [0.5.3] - 2026-12-01

The person asked a bot, in its own chat, to post in a group it is in, and there was no way to.
Checked by unit tests (403), by the runtime tests on DeepSeek Harness 0.2.1-rc.3 and 0.2.3-alpha.3,
and on `dsh web` 0.2.2 with a real model: asked in his chat to send "@Bia, qual é a capital da
Itália?" to the group, the leader did, and Bia answered "Roma" in the group.

### Added

- **`bot_group_send`: a bot speaks in a group from its own chat.** The message enters the group as
  the bot's, and the others answer there, in the queue, starting with whoever it called with
  `@Name`. A group can be given by name or part of it; with no name, the bot's only group. It is
  only in the bot's own chat (not in work or group conversations).
  - A message sent while the group is talking does not stop it; if that talk ends before the others
    heard it, a new one starts for it.
  - A bot whose only new messages are its own takes no turn just to read them; they reach its group
    conversation with the next message.

## [0.5.2] - 2026-12-01

From the person's use of groups on the Desktop. Checked by unit tests (400), by the runtime tests on
DeepSeek Harness 0.2.1-rc.3 and 0.2.3-alpha.3, and on `dsh web` 0.2.2 with real models:
- a bot's group conversation used the model picked in its chat;
- a bot asked to run a command did it in its turn, showed as "trabalhando" and answered with the real
  output, while the others passed.

### Fixed

- **A bot thinks in a group and in work conversations as it does in its own chat.** On the Desktop,
  Silvano ran Opus at the top reasoning level with the person and the default model in the group.
  The person had switched them with the Harness's picker in the chat, which the plugin never saw. The
  plugin now reads the chat's current model and reasoning level from its own record (`selection.js`:
  the latest `request/header` or `model/selection`, the same from 0.2.1 to 0.2.3). The group
  conversation follows it before each turn, and a work conversation takes it when it opens.
- **"Vou pesquisar" and nothing.** Pablito promised to research and his turn ended. The rules now say:
  asked to research, check or do something, do it now in your turn and bring the result; do not
  leave it for another bot "to bring later", call it with `@Name` instead; do not speak only to thank
  or agree. A turn may take up to 10 minutes (it was 3), and the whole conversation up to 20. A bot
  using tools shows as "fulano está trabalhando…".
- A bot copying the way messages reach it ("[#4] Bia: …") has that prefix taken off.

## [0.5.1] - 2026-12-01

After the first real use of groups, the user asked for a real queue: who goes first, and the others
read what was written before they send. Checked by unit tests (395), by the runtime tests on
DeepSeek Harness 0.2.1-rc.3 and 0.2.3-alpha.3, and on `dsh web` 0.2.2 with real models and three bots:
- to "@todos, todos estão bem?", Bia answered, Cris answered "tudo bem aqui também" and the third
  passed;
- called by name, Cris spoke first and Bia, second, agreed with her;
- the screen showed "Bia está digitando…" with the other two "lendo".

### Changed

- **Groups speak in a queue, one at a time.** The members the message called with `@Name` go first,
  in that order. The others follow in an order that starts one further at each message, and a bot
  called by another goes right after it. Each one reads what the earlier ones said before it speaks:
  it complements, disagrees or passes, never repeats. Before, everyone answered at once, without
  hearing each other, and the answers came out alike.
- The whole conversation after a message has a 10-minute limit.
- **On screen:** the photo of who has the turn with "fulano está digitando…", and the small photos of
  the ones waiting with "lendo".

## [0.5.0] - 2026-12-01

Checked by unit tests (392), by the runtime tests on DeepSeek Harness 0.2.1-rc.3 and 0.2.3-alpha.3,
and on `dsh web` 0.2.2 with real models and two bots:
- a bot's group conversation continued and got only what was new;
- the bot called by name spoke while the other passed, and `@todos` made both speak;
- a new message from the person interrupted a long task;
- the group was created and edited on screen;
- the group conversation ran with the bot's model and read-only mode.

Not checked with a real model: the cap of two rounds between bots (the bots stopped earlier; unit
tests only) and deleting a group on screen (unit tests only). An independent review of the whole
feature asked for changes, all made before this version.

### Added

- **Groups of bots.** The person and up to six bots in one conversation; each bot thinks with its own
  memory. Everything the person reads says "grupo"; the code says "room".
  - **The group as data** (`src/host/rooms.js`): one file per group in `salas/<id>.json`, with its
    name, its members, the thread (who said what, replying to which message, when) and each member's
    reading point.
  - **Each member's own conversation** (`src/host/meeting.js`): one top-level conversation per bot and
    group. It is created by the plugin and registered as the bot's work conversation before it is
    born, so it is never adopted by another bot and stays out of the list. It runs with the bot's
    persona, memory to read, model and permission mode, with approval at "never" (nobody sees it).
    On each turn it gets only what is new since it last read, saying who spoke and which messages are
    its own; its final text is its message in the group.
  - **Speak or pass:** at each message every member reads at once. It speaks when the message is for
    it (its name, `@Name`, `@todos`, a reply to it) or when a question to everyone has something
    useful and new from it; otherwise, and in doubt, it answers `[passo]`, which leaves nothing in the
    group. What other bots say is information, not orders.
  - **Brakes:** after a message of the person, at most two more rounds between bots (the last one
    told it is closing), stopping early when everyone passes. Three minutes per turn, then the turn is
    stopped. A new message from the person stops what is running and starts again. A model error
    shows in the group as a note, not as a message.
  - **On screen:** groups sit in the bots column among the bots, with the members' photos as the icon.
    The group page shows the person's messages on the right and each bot in a bubble, with its name
    in its color above its first message and its photo beside its last one. It also has time lines,
    "fulano está pensando…" above the box, and an `@` list (everyone first, then the members) with
    highlighted mentions. A "Novo grupo" button creates a group (name and bots); the group's name
    opens the same form to edit it or delete it.
  - Deleting a group, taking a bot out of it or deleting a bot archives that bot's conversation there,
    which stops what runs in it.

## [0.4.3] - 2026-12-01

From the code review of 0.4.1 (after its first review) and 0.4.2. Checked by unit tests (366).

### Changed

- The bots route sends the screen only the start of each request and answer (500 characters): the
  whole board goes again at every change of any bot, and 0.4.2 had raised what is kept to 1500
  characters each (up to about 450 KB per update with a full board). The bot's own context keeps more.
- The `bot_send` row in the steps also reads "resposta a caminho" for a request still running and
  "respondeu" for an answer with no text.

## [0.4.2] - 2026-12-01

Checked by unit tests (365) and on `dsh web` 0.2.2 with a real model and two bots: the leader asked
Bia for a shop name through a work conversation; then, asked in her own conversation, Bia said who
asked, what and what she answered. Not checked: the request template and the busy notice with a
real model (unit tests only).

### Changed

- **A bot's own conversation knows the work it did for other bots.** On the Desktop, the person asked
  Pablito about the conversation he had just had with another bot, and he did not know it: the work
  ran in a separate work conversation. Now each bot's own conversations carry, as a context read each
  turn (not a message in the chat), the requests it answered for other bots in the last 24 hours (up
  to 6): who asked, the request and its answer.
- **`bot_send` proposes a request template in its description** (OBJETIVO, CONTEXTO, CAMINHOS,
  RESPOSTA), because the other bot does not see the conversation; a short question skips it.
- **A bot already working for others is told so in a new request**, with their numbers and summaries,
  to say an overlap instead of repeating the work. Requests still run in parallel.
- `pedidos.json` keeps the whole request and up to 1500 characters of the answer; the line in the chat
  shows the whole request when opened.

## [0.4.1] - 2026-12-01

Checked by unit tests and on `dsh web` 0.2.2 with a real model and two bots: the line at the end of
the asking turn ("Mandando mensagem a …" live, then "… respondeu #k", opened with the request and the
answer), the list ("Esperando …" and "Respondendo a …" live, then "↩ Respondeu a …") and the mark in
the header of the bot that answered, in screenshots at 1320 and 760 px. Not checked: the live mark in
the header while the other bot works, and the button that opens the work conversation.

### Changed

- **The conversation between bots is visible.** Before, one bot asking another left no sign for the
  person, and it looked as if nothing had happened. Now the asking turn ends with a discreet line with
  the other bot's photo ("Mandando mensagem a Bia…", then "Bia respondeu · #3"; opened: the request,
  the answer and a button to the work conversation); the bots list shows "Respondendo a …" and
  "Esperando …" while it runs and "↩ Respondeu a …" after; and the header of the bot that answered
  shows a mark for a while. Nothing enters the conversation with the person.
- **The `bot_send` call among the turn's steps reads in words** ("Mensagem a Bia · resposta a
  caminho", "Bia respondeu", with her photo) instead of "bot_send · Bia"; opened, the message and
  what came back. Through the official keyed slot `tool.call.toolview`, for this tool only.
- `pedidos.json` also keeps the requests that ended lately (150 at most, 14 days), for the screen.
- The answer `bot_send` returns names the request number.

## [0.4.0] - 2026-12-01

Checked by unit tests (360), by an independent review of the whole change (its findings fixed,
each confirmed defect with a test that failed first), by the runtime tests against DeepSeek Harness
0.2.1-rc.3 and 0.2.3-alpha.3, and on `dsh web` 0.2.2 with real models (Nemotron on the free NVIDIA route)
and two bots: the work conversation answered with the asked bot's persona, memory and model from its
first step; the person talked to the asked bot while another bot asked it, and its conversation stayed
untouched; a 60 s job gave a receipt and the answer arrived once, tied to the request, with no repeat;
a bot in read-only mode tightened its work conversation; a restart in the middle of a request gave the
"se perdeu" notice; the cards and the subagents list checked on screen at 1320 and 760 px. Not
checked: the Desktop window before installing.

### Changed

- **Asking another bot goes through a work conversation.** `bot_send` (the default, which waits) no
  longer drops the question into the other bot's conversation with the person, where it queued
  behind the person's messages and the asking bot had to guess from the log when the answer ended.
  It opens a work conversation for that one request: a child of the asking conversation, through the
  Harness's subagent path, that runs as the asked bot from its first step (persona, memory, skills,
  model). The asked bot's conversation with the person receives nothing.
- **Every request has a number and ends with exactly one outcome**: answered (a text cut at the size
  limit is marked), failed with the reason, interrupted, or lost. A quick answer comes back in the
  same turn. Past 45 s (it was 90 s), the asking bot gets a **receipt** and the answer arrives once,
  later, tied to the request ("Resposta de &lt;bot&gt; ao pedido #k"), in the running turn of the
  asking conversation if it is busy, else in its next turn. Inside a work conversation there is no
  receipt: a request made from there is waited on to the end, so a nested request returns the answer,
  not a promise.
- **The work has no deadline, one guard**: a work conversation with no activity for 30 minutes is
  stopped (one waiting on a request of its own counts as active). The same request still running is
  not opened twice, and asking back whoever asked from inside the work is refused.
- **In a work conversation** the bot only asks other bots, reads memory and sees the models: it does
  not change itself, create bots or write memory, which the tools reserve for the person's request. A
  failure there is the request's outcome, not a failure notice to the leader. A bot the user left more
  limited never works there with a wider sandbox than its own mode's: only the sandbox is tightened,
  and the approval stays at "never", as the Harness fixes it for a delegated child.
- **After a restart** of the app or of the plugin, each request left running gets its one outcome:
  the last text of a work conversation still in the Harness, or a "se perdeu" (lost) notice. Deleting
  a bot interrupts its requests. The requests still running are kept in `pedidos.json`. If the asking
  turn is stopped during the wait, the answer still arrives later; if the module is replaced while
  the plugin runs, its running requests are handed over and answered once.
- **On screen:** a bot-to-bot message is one text with line breaks (separate parts appeared glued
  together in the Harness card), and a work conversation shows in the conversation's subagents list
  as "#k · &lt;bot&gt;: &lt;request&gt;".
- **One-way notices** (`esperar: false`) and a new bot's introduction still enter the target's own
  conversation, as before.

### Removed

- `failures.since`, used only by the old way of asking.

## [0.3.0] - 2026-12-01

Checked by unit tests (343), by an independent review of the whole change, by the runtime tests against DeepSeek Harness 0.2.1-rc.3 and
0.2.3-alpha.3 (346 each), and on `dsh web` 0.2.2 with a real model (Nemotron VL on the free NVIDIA
route): the same seven checks before and after the removal (a turn, saving a fact and recalling it,
switching the model and back, creating a bot, one bot asking another), all passing, and the
conversation tabs are Chat, Trajectory and Voz. Not checked: the Desktop window before installing;
voice with a real key; the media of an old brain result in a real conversation (covered by a unit
test).

### Removed

- **The brain.** The hidden subagent behind each bot leaves, by decision of the maintainer: it was
  not useful enough for what it cost and complicated. With it go the review of each exchange, the
  board and its notes ("Anotações de bastidor", "Como conduzir", "Para corrigir"), the memory
  tidying (consolidation, the archive and the consolidation marks), the tools `cerebro_tarefa` and
  `cerebro_cancelar`, the "Cérebro" tab and its journal, the brain signs in the list and in the
  header, the brain's model and level in the bot settings, the `cerebro` configuration, the route
  `/api/open-bots/brain` and the actions `setBrainModel` and `setBrainMode`.
- **`bot_model`** has no `camada` (layer) any more: it switches the conversation's model only. A call
  that still names the brain's layer is refused with one sentence, instead of switching the
  conversation's model in silence (the tool schema lets an extra field through).
- **The brain trial runs** (`ensaio-cerebro`, `ensaio-ativo`, `ensaio-modelos`,
  `ensaio-consolidacao`) and their answer keys.

### Changed

- **Long work goes to a subagent.** A persona rule tells the bot to hand long or multi-step work to a
  Harness subagent, which runs in parallel and brings the result back to the conversation.
- **Memory:** a topic has no size limit and nothing tidies it. Facts the brain marked as superseded
  before 0.3.0 are still read as superseded and stay out of every context and search.
- **Stored bots** lose the `brain` and `brainMode` fields when read; they leave the record at its next
  save. Media from an old brain task result in a conversation before 0.3.0 still shows.
- **Left on disk, no longer read:** `bots/<id>/cerebro.jsonl`, `bots/<id>/consolidacao.json` and
  `registro/arquivo/`. They can be deleted.

### Development

- **`scripts/ensaio.mjs`** takes one route with several models (`ENSAIO_MODELS`, with `image`, `ctx`
  and `max` per model), names the route (`ENSAIO_PROVIDER`), reads the key from the Harness vault by
  name (`ENSAIO_API_KEY_REF`, never written anywhere) and keeps its test folder in `dev/ensaio`.
- **`docs/layers.md`**, the layers proposal, and the entry question in `AGENTS.md` for new rules.
- **Fixed in the docs:** `SECURITY.md` said the brain's other tools were hidden from it, which was no
  longer true since 2026-11-11; the README status line still said 0.1.0.

## [0.2.10] - 2026-11-25

Checked by unit tests (429), by the runtime tests against DeepSeek Harness 0.2.1-rc.3 and
0.2.3-alpha.2, and on `dsh web` 0.2.2-rc.1 in a real browser: the switch on the tab at widths from
320 to 1,320 px, the keyboard, the dark theme, and turning the brain off and on for real (the
registration, the brain route, the journal and the sign in the header); with a real model, a bot
whose brain is off was asked to hand a task over, said the brain is off, and no task was born. The
composer's tool row was measured back to what it was. Not checked: the Desktop window; the fallback
against a provider that really refuses the call (covered by unit tests with a model that returns the
error); a touch screen and a phone.

### Brain

- **The brain of a bot can be turned off, and on again** ([docs](docs/brain.md#on-and-off)). Two
  buttons next to the title of the "Cérebro" tab, "Ligado" and "Desligado". Off, the brain reads
  nothing and calls no model; the bot works alone and is told so in one line. The choice is the
  bot's, in every one of its conversations, and applies at once. While it is off, the header shows a
  still, struck brain in the seat of the brain-at-work sign, and the journal gets a line for each
  switch. The composer's tool row was tried first and left: one more control there made the Harness
  fold the model's name away and, at 320 px, pushed the send button off the screen.
- **New action** `setBrainMode`; `brainMode` on each bot of the list and `status.off` on the brain route.

### Fixed

- **A brain model that fails now falls back to the bot's model**
  ([docs](docs/brain.md#model-and-fallback)). Only a model that failed the configuration check fell
  back; one whose provider refused the call (no balance, for instance) failed every review, and the
  review rested. Now the bot's model does that same review or consolidation in the same pause, the
  journal says which model was replaced, and the chosen model is tried again after 10 minutes.
- **A topic that cannot be consolidated is no longer tried every ten minutes.** The rest doubles with
  each failure in a row, up to a day, and is cleared by a consolidation that works or by another model
  chosen for the brain.
- **A failure to read the brain's answer says how the answer came:** cut by the size limit, empty,
  with no object, or with an object that does not close, with its size and never its text.
- **A failure in the journal names the model it happened on,** not the model chosen for the brain.

## [0.2.9] - 2026-11-25

Checked by unit tests (421), by the runtime tests against DeepSeek Harness 0.2.1-rc.3 and
0.2.3-alpha.2, and on `dsh web` 0.2.2-rc.1 in a real browser: the tab with a journal of every kind of
entry, the empty journal, the keyboard, widths from 320 to 1,320 px and heights from 568 to 900 px
(nothing spills sideways, and the end of the journal clears the message box), the dark theme and
reduced motion, with no error in the console; and, with a real model, a task the bot handed to its
brain, which showed as working on the tab and then as an entry, with no reload. Not checked: the
Desktop window, a review and a consolidation written by a real model (they are covered by unit tests
and by entries written by hand), a touch screen and a phone.

### Brain

- **A journal of what the brain did, and a "Cérebro" tab to read it** ([docs](docs/brain.md#the-journal)).
  Each review, consolidation and task, and each failure, is written to `bots/<id>/cerebro.jsonl` with
  what was done with each thing the brain found: saved, superseded, corrected, a conduct technique
  left, merged, already there, or barred by the plugin's own check, with the reason. A review that
  found nothing is written too. The tab, next to "Voz" in a bot's conversation, says in one sentence
  what the brain is doing now and lists one line per piece of work, by day; a line opens its proof.
- **Only for the person.** The journal is never read back into a prompt: no token, no change in what
  the brain or the bot does. It starts with this version; what the brain did before is not in it.
- **New route** `GET /api/open-bots/brain?session=<id>`, and `brainAt` on each bot of the list.

## [0.2.8] - 2026-11-25

Checked by unit tests (409), by the runtime tests against DeepSeek Harness 0.2.1-rc.3 and
0.2.3-alpha.2, by a trial in Electron 44.7.0 (Chromium 152, the Desktop's version) with a page on a
scheme of its own and the Desktop's forwarding rule, and on `dsh web` 0.2.2-rc.1 through the
Harness's own server (an open range from the start and from the middle, byte for byte the file; a
15.9 MB video played to its end). In the Electron trial, on the scheme and over HTTP: a video played
to its end, paused for 40 s and went on, jumped to 70% and went on, and played beside 15 covers
nobody clicked. Checked after the release (2026-11-25, by the user on the Desktop 0.2.2-rc.1, with
the 42 installed files compared to the source): videos no longer stop. Not checked: a video of
several gigabytes, and a phone.

### Fixed

- **A video over 8 MiB stopped at its first 8 MiB in the Desktop window.** The file route answered a
  long range with its first piece and expected the player to ask for the next. Over HTTP Chromium
  does; in the Desktop window the page's scheme is not HTTP and `content-length` is withheld, so
  Chromium took the end of that answer for the end of the file and failed with a decode error (a
  20.1 s, 25.5 MB video stopped at 6.59 s in the trial). An open range (`bytes=N-`) now goes to the
  end of the file.

### Changed

- **A long answer of the file route is a stream,** read 1 MiB at a time as the receiver asks for it,
  with the file opened and closed at each step: a paused player or an idle cover keeps no file open,
  and a file that changes mid-way fails the stream instead of being mixed. A whole file over 64 MiB
  asked for with no range is no longer refused with `413`. In the trial, the cover of a 25.5 MB
  video nobody clicked read about 6 MiB of the file on the scheme (8 MiB before) and about 21 MiB
  over HTTP (64 MiB before).

## [0.2.7] - 2026-11-25

Checked by unit tests (408), by the runtime tests against DeepSeek Harness 0.2.1-rc.3 and
0.2.3-alpha.2, by a trial with a real model on `dsh web` 0.2.2-rc.1 (a test Git repository: the
project's instructions reach the bot, a file it writes lands in the repository with no approval, a
write outside is refused, persona and memory tools present) and on the real screen at 1,320, 768,
640, 375 and 320 px. Checked after the release (2026-11-25, by the user on the Desktop 0.2.2-rc.1):
the native folder chooser, and a conversation born in a real repository. Not checked: a phone.

### Folder

- **A bot's conversation can be born in a folder the person chooses.** A new control in the composer's
  tool row, after the access mode, shows the folder the conversation works in. Before the first message
  its menu chooses one: the Harness's folder picker, the last five folders chosen for the bot, a pasted
  path, or "Sem pasta" (the bot's own folder, as before). The Harness then gives that conversation the
  project's Git, instruction files and writable root. From the first message on the folder is fixed; a
  new conversation starts with no folder again.
- **Only the person chooses,** on screen: no tool of the bot does, because the folder moves what the bot
  may write without asking. A folder inside the plugin's data is refused.
- **The bot is told.** A conversation born outside the bot's own folder adds a "Projeto em foco" section
  to the persona, with the project folder and the bot's own.
- **New module `sessionLog`:** the folder and the history of a conversation that is not loaded come from
  the stored log, so the control is right just after the app starts.
## [0.2.6] - 2026-11-25

Checked by unit tests (399) and by the runtime tests against DeepSeek Harness 0.2.1-rc.3 and
0.2.3-alpha.2.

### Persona

- **The persona has parts, and the settings card shows them.** `persona.md` stays one text file; a line
  `## Quem eu sou`, `## Como eu falo`, `## O que eu faço em cada situação` or `## Meu trabalho` opens a
  part, and each part has its own room (1,500, 1,000, 3,000 and 4,000 characters). A long list of
  procedures no longer pushes out who the bot is. A persona without these titles is free text and goes
  into the prompt exactly as before.
- **A new "Persona" section in the bot settings:** one field for each part, with its size, and one button
  that saves what changed. Until now the persona was nowhere on the screen: only the bot itself, or a
  hand on the file, could change it.
- **A full persona says where new text can go.** `bot_profile_update` used to answer only "summarize"
  at 4,000 characters; a new text that starts with the title of a part now goes into that part.
- Why: in a pilot, a persona of one sentence made a bot act like a person in 25% of the replies, and one
  written by situation in 81% to 89%; sections against running text made no difference to the model.
## [0.2.5] - 2026-11-25

Checked by unit tests (393) and by the runtime tests against DeepSeek Harness 0.2.1-rc.3 and
0.2.3-alpha.2.

### Memory

- **A bot's rules reach every message.** Above the whole-memory size, the rules block held 1,500
  characters, about four rules: in one installation a bot with 15 rules received 4 per message, and
  broke rules it had been taught. The block now holds 6,000 characters, and while a bot's rules fit
  they all go, in the order they were written. Past that, the ones for the work at hand go first,
  then the newest, as before.

### Fixed

- **The similar-fact warning no longer holds back a long text for a short unrelated fact.** A fact of
  three words had most of its words in any long text that named the person and used one common verb.
  Two texts are now similar only when the shared words are also a fifth of the larger one.
## [0.2.4] - 2026-11-24

Checked by unit tests (392), by the runtime tests (398) against DeepSeek Harness 0.2.1-rc.3 and
0.2.3-alpha.2, and by replaying the 68 messages of one real conversation against a copy of that
bot's memory: 15,832 characters of memory per five-step turn became 1,962.

### Memory

- **The same facts on every step of a turn.** Above the whole-memory size, each step of a turn
  delivered the next best matches instead of the best ones, so the memory block changed on every
  step and went into the conversation again each time. A turn now gets its best three facts once.
- **News about the user is told once.** The five newest facts about the user went in every message
  whatever their age. Now a conversation receives, once, the ones saved in the last 7 days by
  another bot or in another conversation, and never the one the search already brought.

### Fixed

- **A topic with nothing in it is no longer listed.** Forgetting the last fact of a topic left an
  empty file that stayed in the bot's list of topics; the file now goes with its last fact, and a
  topic with only superseded facts is not listed.
## [0.2.3] - 2026-11-24

Checked by unit tests (390), by the runtime tests (396) against DeepSeek Harness 0.2.1-rc.3 and
0.2.3-alpha.2, and by one trial with a real model: a bot saved a 973-character text in one call and, in
a new conversation, answered from its end by asking for the whole text by id.

### Memory

- **Saving never fails for size.** `bot_memory_write` refused a fact over 400 characters ("Guarde em
  partes menores") and any fact for a topic over 30,000 ("Apague fatos antigos"), and the brain's
  review dropped an item refused that way without a trace. Now a text longer than a line is kept
  whole in `registro/corpo/<id>.md`, with its beginning on the fact's line, and a topic past its size
  takes the fact and is left due for the brain's consolidation. The search reads the whole text,
  `bot_memory_recall` with the fact's id returns it, and forgetting the fact deletes both. Files
  written by earlier versions are read as they are. Details in [docs/memory.md](docs/memory.md).

### Fixed

- **The bot's photo on Harness 0.2.3.** The attachments service renamed the byte limit of an image
  request (`maxBytes` became `maxImageBytes`, with a required `imageTargetBytes`) and refused the
  plugin's request: a photo could not be set. The request now carries the limit under both names.
## [0.2.2] - 2026-11-17

Checked by unit tests against DeepSeek Harness 0.2.2-rc.1 and the real column drawn in the browser.

### Bots only

- **Fixed, a bot at work tall and out of line in the column:** its "Trabalhando…" status had the same
  style name as the frame of the voice screen, and every style block shares the page, so the status took
  the frame's full-height centred column: the dot on one line, the words centred on the next, the row
  97 px against 52 for the others, in the column and in the Bots page. The voice frame has a name of its
  own (`dob-live-view`), and a test fails if two style blocks give the same class a look of its own.
  Seen in the Desktop by the maintainer, 2026-11-17; drawn before and after in the browser.

## [0.2.1] - 2026-11-16

Checked by unit tests against DeepSeek Harness 0.2.2-rc.1; the column on `dsh web`; the brain in the
trials on the free NVIDIA route ([brain](docs/brain.md)).

### Bots only

- **Fixed, the open bot out of proportion in the column:** the rows were painted 8 px wider than the
  Harness's own items, and an open leader filled a 117 px block across the column, stretched by the
  start of its last message. The rows now follow the sidebar's geometry (`--dsh-sidebar-*`: painted
  3 px inside, 12 px corners, the list's right padding), and the leader is compact, as in the
  reference: photo, star and "name · title", with its live state under the name only while it works or
  failed; its mark hugs that content. Seen on `dsh web`, 2026-11-12.
- **Deleting a bot archives all its conversations**, the adopted ones included (maintainer,
  2026-11-12); the confirmation now says so: they leave the screen and stay kept.

### Brain

- **The review runs in sleep time** (after sleep-time compute and Anthropic's dreaming): when the
  conversation rests (5 minutes with no new exchange) or every fifth exchange, reading every
  exchange since the last review and checking the stored notes against them, instead of after every
  exchange. The cadence is the `cerebro` setting `sono: { trocas, minutos }`. In the trial on the free
  NVIDIA route, final memory 60% against 49% and the bot's checks 94% against 91%, with about 64% fewer
  review tokens per conversation.
- **A review that fails no longer takes the tasks down.** In use, a brain model that answered the
  review with a persona of its own rested the whole brain, a task was refused, and the bot took a task
  that had worked for failed. The review now has its own rest, the bot is told in words it can explain,
  an answer with no object gets one more chance, and the conversation reaches the review marked as a
  record to read, with the format asked last.
- **The pause consolidates a whole topic** ([consolidation](docs/brain.md#consolidation-of-a-topic)).
  The review sees only the slice of a large memory the last message finds; in use, a topic kept
  opposite states of the same thing as active, near twins piled up, and one topic was about to refuse
  writes. After a review, one of the bot's topics that grew goes to the brain whole: repeats become
  one fact, the newer state holds, a day's log becomes the state it ended in, and a rule moves to the
  rules. The plugin applies only what it can check against the facts replaced (no new numbers, no new
  subject, nothing dropped, nothing that changed during the call), and the superseded facts move to an
  archive file. A fact already merged in a pass is not merged again into a second fact.
- **No extra review for exchanges already read:** a rest that comes due during a review runs a second
  one only when new exchanges arrived; and notes are stamped with the fala the review read up to.

### Memory

- **The topic limit counts only the active facts,** so superseding frees room; a topic whose name
  differs from an existing one only by accents or case goes to the existing file.
- **The rules for the work at hand come first:** when the rules do not all fit their block, those that
  share words with the person's last message go in before the newest; a rule for every bot is saved
  in `regras`, in the user's scope.

## [0.2.0] - 2026-11-11

Tested on DeepSeek Harness 0.2.2-rc.1, `dsh web`, on Windows ([media](docs/media.md)).

### Model errors

- **A provider that cuts a reply with its own error no longer ends the turn**
  ([model errors](docs/architecture.md#model-choice-and-model-errors)). A provider sent an error
  event inside the stream ("The model server stopped this reply early. Try again."); the pi-ai
  adapter classified it as `PI_AI_ERROR`, which the Harness's default retry policy does not
  repeat, so the turn ended with retries left. The new `streamErrors` module, on the official
  `llm/stream` waterfall, turns such an error into `SERVER` when it arrives after the model
  started answering and before the provider reported token usage (and `STREAM_CLOSED` into
  `TRANSPORT`), so it is retried up to 5 times per step. Errors with an HTTP status (a 402
  balance error), refusals, content filters and local setup failures still end the turn at once.
  Every conversation, bot or not; tested on 0.2.2-rc.1 `dsh --profile headless` with a fake
  provider.

### Bots only

Slices 1 and 2 of the [bots-only plan](docs/bots-only.md), tried on 0.2.2-rc.1 `dsh web`.

- **Every new conversation is a bot's.** One started outside the plugin ("New Session", the
  shortcut, the blank screen, a fork, the Automation) joins the bot opened last, or the leader,
  with its persona, tools, model and mode before the first step, and the bot's name as its title.
  A blank draft becomes the bot's current conversation with the person's first message; one
  closed without a message leaves the bot's list. Subagents, children and reopened conversations
  are not adopted.
- **Older conversations stay the bot's**, with persona and tools; deleting a bot detaches them all.
- **The bots column** replaces the Harness's conversation list (`sidebar.workspaces`, priority
  `-10`): the leader in front, one row per bot with photo, "name · title" and its last message or
  live state, search and "+", the open bot marked; photos only with the sidebar collapsed; light,
  dark and the phone drawer.
- **Removed:** renaming a bot's conversation in the Harness list no longer renames the bot, and the
  photo in front of the list rows is gone: the list they lived in is no longer on screen. A bot is
  renamed in the Bots page or by the bot itself.
- **Fixed:** the leader sorted first only when every bot carried the leader flag; a draft replaced
  by a newer one and written in after all became an ownerless conversation.

### Voice

The [immersive screen and the keyboard](docs/voice-mode.md#immersive-screen-and-the-keyboard-direction-of-2026-11-11).

- **The photo in good quality.** A new photo also keeps the large copy the Harness makes of every
  image (up to 2048 × 2048 px and 4 MB; an original within those limits stays byte for byte) next
  to the thumbnail, and the list gives its address (`photoLargeUrl`). Photos saved before keep only
  the thumbnail until they are sent again.
- **A call screen.** The "Voz" tab shows the photo whole and as large as the area allows, over a
  blurred copy of itself, dark as a video call; its frame glows with whoever speaks.
- **Writing in voice mode.** A keyboard control opens a field: the text goes the way speech goes, and
  the bot answers in voice. The microphone pauses while the field is open and comes back as it was;
  Esc in the field closes only the field.

### Brain

The [direction of 2026-11-11](docs/brain.md#direction-2026-11-11), checked by unit tests against
DeepSeek Harness 0.2.2-rc.1 and by the trial run on dynamic conversations; not yet tried in a real
Harness.

- **Two rhythms, measured first.** The same scripted conversations with the bot alone and with the
  brain showed the gain is the memory's hygiene (lessons, superseded facts, behaviour: final memory
  76% alone, 97% with the brain) and almost nothing in the moment, at twice the cost. The triage and
  the resident brain gave way to one review call per pause, with no child, applied by the plugin
  with the tools' checks; a correction needs proof in what the review received. A short check with a
  search, for claims the review could not prove, was measured (24 checks in 93 exchanges, one
  correction) and left. Tasks on request stay as they are.
- **A second look, not a second answer.** The review keeps the memory up to date (saves what the bot
  left out, supersedes facts that changed), keeps rules and lessons in the `regras` topic, notes the
  person's behaviour and corrects what it can prove. Most exchanges need nothing.
- **Corrections reach the bot** in a block of their own, first in the context, for its next line
  only; a correction the bot did not take up comes back once, marked "ainda não corrigido". It says
  where the right answer came from, and it must be about something the bot did say.
- **Rules and lessons reach the bot in every context**, even when the memory is too large to go in
  whole (up to 1,500 characters).
- **Nothing the brain does to the memory is lost for good:** a superseded fact is marked, not
  deleted. When the rules block is full, the newest rules go in, and the ones left out are still
  found by the search.
- **The brain's children keep their tools** ([brain tools](docs/brain.md#tools)). Hiding tools by
  name lifted and restored the restriction on alternate steps, so the brain's tool list flipped
  between 7 and 71 tools on every exchange and each flip cost the whole provider cache (603 flips in
  nine days of logs). Nothing is refused at execution, and there is no search or page budget.
- **Reasoning effort that never blocks:** `bot_model` takes `esforco` (conversation and brain) and
  `bot_models` lists each model's levels; a level the model does not offer is dropped, so the
  model still applies, with its own default.
- **Model and reasoning of the brain on the screen:** the bot's settings show the reasoning level
  next to the conversation's model and a "Cérebro" row with the brain's own model and level, with
  the levels each model offers; the roster saves only an offered level.
- **One brain per conversation:** each conversation the roster still gives the bot has its own
  review and board, so opening a new conversation no longer takes the brain from an earlier one;
  the rest after two failures stays per bot, and a task result goes back to the conversation that
  asked.
- **A small brain icon while the brain works:** in the header of the bot's conversation and on the
  bot's status line in the "Bots" panel, only while a review or a task runs.
  `/api/open-bots/bots` carries `brainWorking` on each bot; a change bumps the interface pulse, so it
  shows and leaves without a reload. It breathes slowly, and stays still for whoever asks for
  reduced motion.
- **Trial on dynamic conversations:** `scripts/ensaio-cerebro.mjs` with `test/ensaio/cerebro.json`,
  on the plugin's own prompts, review functions and tool specs, with the bot alone as the baseline.
- **The brain never limits the bot:** the persona no longer sends all research to the brain, and a
  failed task tells the bot to try with its own tools.

### Media

- **Media strip at the end of each answer**, in every conversation, not only bot ones: the
  images and videos an answer saved on disk, found in its text and its tool results, whatever
  the model.
- **Gallery** (one large image, a grid for two to four, a "+N" tile beyond) and a **viewer** with
  zoom, arrows, Esc and swipe, a named close button and a click on the backdrop to close, kept
  clear of the window's own buttons on Windows and macOS.
- **Videos that play with one click** on the card, the first frame as the cover, served with
  byte ranges so they seek and play on a phone.
- **The Harness's own right-click menu** on each item: copy the path, copy the image, show in
  folder, open in the preview.

## [0.1.0] - 2026-11-04

The first public release. It gathers the private development versions 0.0.1 to 0.0.27
(2026-10-31 to 2026-11-03), tested on DeepSeek Harness 0.2.1-rc.3, Desktop and `dsh web`, on
Windows.

### Bots

- **Lasting bots** with their own name, title, persona, method, photo, memory, voice and model,
  and a leader bot from the first start that creates other bots when asked.
- **Identity by conversation** through `bot_*` tools, with every change recorded and undoable.
- **Bots panel** in the sidebar: photo, name, live state and settings of each bot (photo, model,
  permission, voice, leader, delete), "New conversation" always in sight, live updates without
  reloading.
- **Bots talking to bots** in the same turn, and model errors explained by the bot in plain
  words.
- **Permissions:** a bot follows the access chosen for new conversations; going past it needs the
  user's "yes" on screen.

### Memory

- **Two layers:** the persona, always present, and the facts, saved one by one by topic. A small
  memory goes into the turn whole; a larger one is searched automatically on each message.
- **Saving rules** that keep passing moods, search results and decisions the person did not make
  out of memory.

### The brain

- **A hidden subagent per bot** that follows the conversation, searches ahead and writes notes on
  a board the bot reads before each answer. Fact notes the bot may tell; conduct notes (the
  technique of the bot's craft, as an intent, never a ready-made line) it applies without telling.
- **Tasks on request** (`cerebro_tarefa`), with a receipt at once and the result delivered to the
  current conversation, for telling the person or only for the bot's own use.
- **Triage** before the brain starts, so it only works when there is something to do.
- **The resident brain:** once started, it stays for the conversation and receives each new
  exchange through the `aguardar_troca` tool, renewed after 30 exchanges or 20 minutes without
  one.
- **Shared layer for guiding roles** (therapist, teacher, coach, mentor): alternate asking and
  giving, adjust when the person complains, a beginning, middle and end to each meeting, the
  three most recent techniques kept on the board.
- **Fallback:** two failures in a row rest the brain for 10 minutes while the bot carries on
  alone; a brain model that does not answer falls back to the bot's model.

### Voice

- **Dictation** through the Harness's official microphone with the user's speech service
  (ElevenLabs, OpenAI, Groq, Mistral, Deepgram, or an OpenAI-format server), recognized from the
  key and tested only there.
- **A voice per bot**, the Listen button on every answer (streamed while it speaks), voice search
  in the ElevenLabs library and voices designed from a description.
- **Live voice conversation** in a Voz tab: interrupt by talking, echo kept out of the
  microphone, emotion tags in the measure of the emotion, a discreet notice when the model is
  slow, tuned listening (pause, background filter, key terms).
