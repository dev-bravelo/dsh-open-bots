# Fluid live voice: plan (2026-12-07; slice 0, the marks, built)

Status: the user approved the plan on 2026-12-07 (section 7). Slice 0 (marks the bot does not forget) is built and proven in an isolated copy, not installed; the voice conversation (slice 1 on) is not built. Each
fact says how it is known: **[observed]** read in code or documents, **[inferred]** reasoned from what was
read, **[unproven]** needs a test. Delivery marks (tags) have their own design in
[`voice-mode.md`](voice-mode.md#emotion-tags-and-voicedelivery) ("Guaranteed marking in the live mode");
this plan places it inside the whole.

## 1. What is wanted

1. In the live voice mode the person never waits in silence. A conversational model answers at once, using
   the session's model at the lightest reasoning it offers (or none), while the heavy work runs through an
   official path and comes back as news.
2. Delivery marks are guaranteed in this mode only. The "Listen" button is untouched.
3. Then the other points already agreed: end of speech, what was heard after an interruption, the long-work
   flows, and measuring.

## 2. What the investigation found

### 2.1 How the reference app does it (a bot app, version 1.3.0; the client side and the protocol, not the server)

- **[observed]** A call opens its own voice session in the service (`VoiceCallHarnessSession`: agent id and
  name, user name, description up to 20,000 characters, spoken language, speed setting, surface, bots, and a
  `handoff` with who hands over and a summary up to 1,000 characters). The answer carries `instructions`,
  `tools`, a `greeting` (with a variant for work that landed while the person was away), a `receipt` and
  `userFirstGraceMs`.
- **[observed]** The voice model's tools are served by the harness (`VoiceCallHarnessTool`). The main one
  "hands a request to a teammate who works behind the scenes", who reaches files, mail, calendar, accounts and
  the web. Others: `stay_silent`, `end_voice_session`, `read_meeting_transcript`.
- **[observed]** A small state machine decides whether the voice may stay silent, from four facts:
  `theyJustTalked`, `newsOwed`, `receiptOwed`, `alreadySpokeThisTurn`. If the person just spoke, it must
  answer. If news is owed, it must say the gist (about 30 words: verdict first, one key fact, an offer to go
  deeper). If a receipt is owed, it must acknowledge. Otherwise silence is allowed.
- **[observed]** After an interruption the model is told `Interrupted mid-reply after ...` and given the
  `Unheard remainder`; it may continue at once or after a side question, without repeating. A request waiting
  behind other work is told to the person in one short line. A status question is answered by restating the
  concrete step in the first person, or "no change yet".
- **[inferred]** The conversational model is a separate, fast voice model and the heavy path is the main bot.
  Which model and effort it uses is not visible in the app.

### 2.2 What the Harness and the plugin already give (Desktop 0.2.2-rc.1, dsh-open-bots 0.7.0)

- **[observed]** `ctx.llm.prepareCall(config, signal, configure)` is a stateless call. `GenerateOptions` take
  `reasoningEffort`, `tools`, `toolHistory`, `stop`, `maxTokens`. The runtime's own README shows the
  "least effort" choice (`model.reasoning.efforts[0]`), the pattern `listen.js` already uses.
- **[observed]** `selection.js` reads the model and level the bot's own chat uses now, and
  `shared.model.apply(sessionId, selection)` applies a model and level to a conversation (used for group
  conversations).
- **[observed]** `meeting.js` already runs, per bot, a conversation of its own: top level (not a child),
  continuing between turns, born with persona, memory and the bot's model, kept out of the bot's list. A voice
  conversation has the same shape.
- **[observed]** `messages.js` opens work conversations with explicit `agentOptions` (provider, model,
  reasoning level) through `ctx.subagents.startActivation`, with a ledger, recovery after a restart and a cap
  of 8 live children per tree. The answer returns once.
- **[observed]** The Harness `subagent` tool takes `provider`, `model` and `reasoning_effort`; an omitted
  effort falls back to the parent's when the route is the same. A voice conversation at the lightest level
  must therefore name the level of heavy work explicitly.
- **[observed]** Background work wakes the conversation that started it (`tool-jobs` wakeup,
  `subagent-settled`), and the voice already speaks a turn opened that way (`voice-mode.md`, "Work in the
  background").
- **[observed]** The rule of 0.0.8: the plugin does not change the configuration of the person's chat in the
  middle of it (one open-weight model wrote tool calls as text, one session, 2026-11-01; the cause was never
  proven). A conversation the plugin creates for voice is born with its configuration, which is not that case.

### 2.3 What the plugin does not have today

- Nothing tells the model how much of a reply was heard when the person interrupts (only "drop what you were
  saying and answer").
- Nothing counts marks, first-sound time or interruptions, and nothing verifies marks in the live mode
  (`hasTags` is used only by Listen).
- The speech engine speaks whatever the attached conversation streams, so a voice conversation reuses it
  unchanged.
- Measured on 2026-11-01 (test Harness): about 2.4 s between the end of speech and the sending of the message
  (1.2 s pause plus 1.2 s wait); with reasoning on, one model took 38 s on a "why" question, and another took
  97 s to tell a whole story at about 6 tokens per second (the provider's slowness, not the plugin's).

## 3. The paths compared

| Path | Fluency | Cost of change | Verdict |
|---|---|---|---|
| **A. Same chat, as today** | Depends on the session's model and effort | None | The baseline |
| **B. Same chat, effort per message** | Only models with the official per-message effort | Changes the person's chat | Discarded: breaks the 0.0.8 rule and covers few models |
| **C. Separate voice conversation, born light** | First word no longer waits on the main model's reasoning | Medium: reuses the engine, the rooms' mechanism and the work path | **Recommended** |
| **D. Plain call, no conversation** | Same as C | High: needs a host-to-screen stream, its own tool loop, no Harness tools, wake-up or cache | Fallback if C fails the spike |

## 4. The recommended design (C)

A voice conversation per bot, driven by the plugin, like a room's: born when the mode turns on, with the
bot's persona, memory and model (read by `selection.js`), and the lightest reasoning level that model offers
(applied at birth). Its role is to talk, in short spoken sentences, as the bot itself and with the bot's own
persona, and to leave heavy work to the working role. The two roles are concepts, not characters: they belong
to one bot, each bot keeps its own persona, voice and specialties, and what counts as heavy comes from them
(see 4.1).

- **Heavy work, official path.** The talking role hands the job over and keeps talking. Recommended on
  2026-12-08 (decision P6, pending): the job goes to the bot's **main session**, the chat the person sees, which
  works as it does today: the session's model at the session's level (`xhigh` in the example of 4.2), with the
  bot's persona, memory and tools, and it may start a subagent itself for long work. The answer comes back to the
  voice conversation as news. Why the main session and not a hidden work conversation: the person sees the work
  written in the chat he knows (the screen shows no older conversations and has no archive), the bot keeps one
  thread of what it did, and nothing new is invented for the job. The voice section moves to the voice
  conversation; the main session carries no voice rules. Kept as the alternative: a work conversation or a
  subagent opened by the plugin (the main session takes one turn at a time, so two heavy jobs at once would
  queue). *[unproven]*: posting the request into the main session while the voice conversation is on, and the
  person typing in the chat at the same moment.
- **Talk or hand over, and always free (the user's requirement, 2026-12-08).** No fixed phrase, no list:
  - *Conversation or work:* plain conversation is answered by the voice itself. A request that needs tools,
    files, research, long thought or what the main session is doing goes to the main session. The model reads
    it against the bot's own persona, specialties and tools (4.1); nothing names what is heavy.
  - *"I'm sending it" / "sent", always, in the persona's way:* the mode's rule "speak first, say in a short
    sentence what you are going to do, before any tool" is already in the prompt, and the engine already speaks
    that sentence at once, before the tool, even without punctuation *[observed]*. The hand-over is a tool of the
    voice conversation, so the plugin knows it happened; if the model handed over without a word before it, the
    tool's answer says the person has not heard about it yet, and the voice says so now (the reference app's
    "receipt owed"). The words are the persona's; the plugin only checks that there were some.
  - *Free at once:* the hand-over tool returns immediately, without waiting for the main session; the result
    comes back by the mechanism below. The voice then keeps the conversation going: it picks up another subject
    from the conversation or from what it knows of the person, in its own way, or gives the floor back; if the
    person is already talking, it follows her.
  - *Unproven:* that a model at its lightest level tells conversation from work reliably and hands over instead
    of guessing (section 6, item 3).
- **The result comes back at once (the user's requirement, 2026-12-08).** The voice asks, keeps the normal
  conversation going, and knows exactly when the main session delivered; the main session always answers the
  voice with its conclusion. Both by mechanism, never left to the model:
  - *Knowing when:* the plugin watches the main session's own events; the end of the turn that took the job is
    the signal, the way the request path already reads the last reply of a work conversation *[observed]*.
  - *Always a conclusion:* the request carries "end with the conclusion for the voice", and the plugin takes the
    main session's last reply of that turn as the conclusion. A turn that fails still returns an outcome (the
    failure, said plainly), the rule of 0.6.0 that every request gets its outcome *[observed in messages.js]*.
  - *Telling it at once:* the plugin opens a turn in the voice conversation with the conclusion, the way the
    engine already speaks a turn the Harness opens *[observed]*; the voice says the gist in a few words (verdict
    first, one key fact, an offer to go deeper) and the whole result stays written in the main session.
  - *When to cut in (proposal, to confirm):* if the bot is speaking about something else, it stops at the end of
    the current sentence and tells the news; if the person is speaking, it waits for her to finish and opens the
    next reply with the news. It never talks over the person. Several results arrive one at a time, in order.
  - *Unproven:* stopping the bot's own speech at the end of a sentence (today an interruption cuts at once and a
    new turn waits behind the one playing), and a voice turn opened by the plugin while the person is silent
    (one of the three long-work flows marked unproven since 2026-11-01).
  A question about progress is answered with the concrete step the voice reads from the main session.
- **Interruption.** The plugin knows which pieces were spoken (the engine keeps them). The next turn carries
  what was heard and what was not.
- **Marks.** One speaker with a short, dedicated prompt makes marking far more reliable than a long general
  prompt; the per-piece director of `voice-mode.md` comes only if real use still shows a gap.
- **Shared context, both ways (proposal of 2026-12-08, decision P7 pending).** The two sessions are one bot and
  must not drift apart.
  - *At birth:* the voice conversation starts as a copy of the main session (`Session.fork` is in the runtime's
    session type in 0.2.2-rc.1 *[observed]*; whether a plugin can fork and attach the screen's engine to the copy
    is *[unproven]*), so it knows everything said and done until then. A long chat makes each voice turn read
    more; the cost depends on the provider reusing the cached history, likely since the start is identical
    *[unproven]*. Fallback: a short summary of the chat (the reference app caps its own at 1,000 characters).
  - *During the call, both ways, on every turn:* the mechanism the plugin already uses to bring what happened
    elsewhere into a bot's conversation (the group and work contexts, read at each turn *[observed]*). The voice
    conversation reads what the main session is doing now: the job in progress, its current step, a result that
    arrived. The main session reads what was said in voice since its own last turn: requests, decisions and
    corrections, in a few lines. A heavy job thus reaches the main session with the conversation that asked for
    it, not as a cold request.
  - *At the end:* the main session has already read what was said, so no separate note is needed; what was
    decided stays in its history and in memory, as today.
- **Switch.** A setting (off by default) turns the voice conversation on, so today's mode stays available.

### 4.1 What stays conceptual (no hardcoding)

The design is an architecture, not a cast of characters (directive of 2026-12-07):

- **No fixed persona.** The talking role is the bot's own persona plus the voice rules, assembled the way the
  `open-bots:modo-voz` section is today. The plugin carries no generic "receptionist" or "specialist" text.
- **No fixed list of what is heavy.** Whether to hand a request over is the model's reading of it against the
  bot's own persona, specialties and tools. A bot whose craft is conversation will rarely hand anything over;
  one that builds or researches will hand over more. An optional per-bot setting may refine it; none is needed
  to start.
- **No model names in code.** The lightest level is read from the bot's own model (`efforts[0]`, the runtime's
  documented pattern); the model is the one `selection.js` reads from the bot's chat.
- **The reference app is a reference of intent.** Its observed behaviors (news owed, what was heard after an
  interruption, one short line when work is queued) are taken as ideas; no text is copied and no wording is
  fixed in the plugin.

### 4.2 How the light level is chosen for any model (question of 2026-12-08)

No catalogue of models: the plugin reads what each model already declares about itself.

**The default rule (the user's decision, 2026-12-08):** the voice uses the model selected in the session, at
the lightest level that model declares. Example: Sonnet 5.5 selected in the session at `xhigh`; in voice, it is
Sonnet 5.5 at `low`. The session itself keeps `xhigh` (the plugin never changes the chat's model or level in
the middle of a conversation, a rule since 0.0.8), and the heavy work handed over runs on the bot's normal
path, at the session's level.

- **Where the levels come from.** Every model in the Harness arrives with the list of reasoning levels it
  accepts, declared by whoever registers it (a route in the profile, or a plugin such as the subscription one,
  which declares `reasoningEfforts` per model). The runtime exposes it as `model.reasoning.efforts`, in order,
  the lightest first *[observed]*. The voice conversation takes `efforts[0]`, the runtime's documented "least
  effort" pattern, already used by the second pass of "Listen" (`listen.js`, `reasoningEffort:
  model.reasoning.efforts[0].id`) *[observed]*. No model name is written in the plugin.
- **The three cases.**
  1. *The model declares a low level* (for example, levels from `low` to `max`): the voice uses the lowest, by
     itself.
  2. *The model declares only high levels* (for example, only `xhigh` and `max`): the voice uses the lowest of
     them, and stays heavy.
  3. *The model declares no level* (some open models): nothing to lower; it runs at its own pace.
- **For cases 2 and 3: an optional fast model for the voice** (decision P4), off by default and never picked
  for the person. Chosen once in the settings (for example, a small fast model of the person's plan), it is used
  for the voice conversation only when the bot's model cannot turn down; the heavy work stays on the bot's own
  model.
- **A new model** that arrives with its levels declared works with no change in the plugin.
- **Unproven.** Whether the lightest level really shortens the first word on the person's models is measured in
  slice 1, before anything is installed.

### 4.3 Scope, and long conversations (question of 2026-12-07)

- **Scope: the live voice mode only.** A typed session, "Listen" and everything outside the mode keep today's
  flow unchanged: same model, same level, same history. The voice conversation exists only while the mode is
  on, behind a setting that is off by default, and no typed session reads anything of it.
- **The plan lowers depth per turn, not the length of the conversation.** In voice, each turn is light (the
  lightest level, short spoken sentences); how long the person talks is not capped by the design. What limits
  length today is separate: the mode turns itself off after 3 minutes with no signal from the screen (which
  renews it every minute); a provider token lasts 15 minutes and works once, but it only opens a connection and
  the screen asks for a new one when it reconnects *[observed]*; the provider's capacity per plan *[documented,
  may change]*; and the model's context window, with the Harness's compaction when the profile has it on
  *[not checked in the user's profile]*.
- **When a long, deep conversation is wanted:** (a) the talking role hands the question to the working role and
  speaks the answer in parts, asking whether to continue (the prompt already says so); (b) a setting for the
  voice conversation's level, `lightest` (the default) or `same as the chat` (no lowering, the model's own
  pace), decision P5; (c) turning the mode off and typing, which is the normal flow.

## 5. Slices (each one ships in an isolated copy before the next)

0. **Marks that the bot does not forget (built 2026-12-07, first by the user's priority; not installed).** The
   direction was rewritten short from the ElevenLabs v4 documentation (seven lines instead of 25), and each
   voice turn carries a line after the person's words with the marks the bot used in its last replies, numbered
   so the Harness sends it on every turn. Proof in an isolated Harness with the user's Claude plan: 10 of 10
   replies opened with a mark, 34 different marks, the line after the person's words in 10 of 10 turns. Details
   in [`voice-mode.md`](voice-mode.md#emotion-tags-and-voicedelivery) ("The line of each turn").
1. **The voice conversation (design C), proven in an isolated copy.** Setting `voice.conversation`; birth with
   the bot's persona, memory and model at the lightest level; the screen's engine speaks it; hand-over of the
   bot's chat in, a short note out; the talking role hands heavy work to the bot's normal path and the answer
   comes back as news. The unknowns of section 6 that block it (1, 3 and 4) are closed while building it, with
   the user's plan models, text first and then the real voice.
2. **Marks inside the voice conversation.** The voice conversation reuses the direction and the line of each
   turn of slice 0; the per-piece director of `voice-mode.md` is built only if real use still shows replies
   without marks or the same marks over and over.
3. **What was heard after an interruption,** and the "news owed" rule for a job that finishes while the person
   talks about something else.
4. **End of speech by meaning** (a closed sentence goes out sooner, a hanging one waits) and an audible
   "thinking" cue after a few seconds.
5. **Prove the three long-work flows** still *[unproven]* since 2026-11-01 (speak before a tool; a finished
   job wakes the voice; speaking while a tool runs steers without killing it), and decide the one-word stop.

**What was tried on 2026-12-07 and undone.** A first slice of counters (marks per reply, first-sound time,
interruptions, written to a file) was built and then removed the same night: it measured, but changed nothing
for the person, and the agreed goal is the experience. Two text tests made with it are kept as a finding: 15
situations, alone and then as one conversation, Sonnet 5.5 at the lowest level, the prompt in use against a
variant without the examples. Both marked 14 to 15 replies of 15; neither showed a clear tic; in the emotional
stretch both fell into the same mould (`[softly, warm] ... [pause]`), which the context also justifies. The
prompt was left as it is, and so was the rule that let a reply go without a mark.
## 6. Unknowns the spike must close

1. **[unproven]** A plugin-created conversation can be born with a model and level, continue between turns and
   be attached by the screen's engine (the rooms do it, but without a chosen level).
2. **[unproven]** A model that cannot be turned down (reasoning models with no lower level) needs a fallback:
   an optional separate fast-model setting, never picked for the user.
3. **[unproven]** The lightest level really shortens the first word on the user's models, and the talking role
   delegates reliably (the reference app's texts forbid invented facts and say to hand the job over).
4. **[unproven]** Heavy answers can return to the voice conversation without being spoken verbatim by the
   engine (they must reach it as notes, not as a second speaker).
5. **[unproven]** The provider keeps a mark across the pieces of one reply (decides whether every piece is
   marked).
6. **[unproven]** The provider returns per-piece timing on the multi-context connection (the engine does not
   ask for it today). With it, the note after an interruption can say what was really heard.
7. **[unproven]** How long one live call can run with the connection kept (the provider's own limits).

## 7. Decisions

On 2026-12-07 the user said to implement the plan. The recommendations stand as the decisions, until he says
otherwise:

- **P1.** The spike happens inside slice 1, in an isolated copy, with the user's plan models.
- **P2.** The heavy result lives in the voice conversation, and a short note goes to the bot's chat at the end
  of the call.
- **P3.** The talking role talks and hands over; it gets no tools of its own beyond the hand-over.
- **P4.** A model that cannot be turned down gets an optional fast-model setting, off by default.
- **P5.** The voice conversation's level is `lightest` by default, with `same as the chat` as an option.
  Confirmed by the user on 2026-12-08: the session's model, at its lightest level (section 4.2).
- **P6 (pending, 2026-12-08).** Where the heavy work runs: in the bot's main session, which the person sees
  (recommended), or in a separate work conversation or subagent opened by the plugin (section 4).
- **P7 (pending, 2026-12-08).** Shared context: the voice conversation born as a copy of the main session
  (recommended; a summary as the fallback), and both reading each other on every turn (section 4).
## 8. Risks

- Two brains must not contradict each other: the talking role is the only speaker, and heavy answers arrive as
  notes.
- The talking role guessing instead of delegating: the prompt and the spike's tests guard it.
- Cost and complexity grow; the switch keeps today's mode as the way back.
- The contracts used (`prepareCall`, `startActivation`, `shared.model.apply`) are public or already in use by
  the plugin, and are rechecked on each Harness update.
