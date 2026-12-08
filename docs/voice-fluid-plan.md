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

### 4.4 What happened outside enters the main session (the user's requirement, 2026-12-08)

The person talks to a bot in its main session, and the bot must be able to tell her what went on in its other
conversations. Today it cannot, beyond a short reminder:

- *What exists (0.7.1) [observed in `messages.js` and `meeting.js`]:* a context read at each turn, never part of
  the history. For requests between bots: what is running now, and the work the bot **did for others** in the
  last 24 hours, the 6 latest, each request and answer cut at 900 characters. For groups: the 3 latest groups,
  6 lines each, 300 characters a line, 24 hours. After that the bot knows nothing of it; a request the bot
  **made** from inside a work or group conversation never reaches its main session at all.
- *What is wanted:* when an interaction outside ends, its record goes **into the main session's history**,
  clearly headed by the flow it came from (request #N from or to whom; group and round; later, a voice call),
  with the gist: what was asked, what was concluded, what is pending, and where the whole text is. Not the
  whole text, and not a chat bubble the person has to read. The bot can then answer the person about it days
  later, and say where it came from.
- *One mechanism for every flow.* The same record serves requests between bots, groups and the voice
  conversation (section 4, shared context): the voice call's hand-over back to the main session is one more
  record. The reminder of finished work leaves once the record is in the history (no duplicate); what is
  running now stays as context, because it changes.
- *Unproven, the gate of MT-96:* a record put into an idle session (`agent.inject` with a source that is not
  the person, as the groups already do during a round) staying in the history without opening a turn; how the
  screen shows it; who writes the gist of a long group round (the request and its final answer are already a
  gist; a round may need the model).

### 4.5 Group records: analysis (2026-12-08; the user: "the group must have this mechanism, it feeds the bots' context, but it must not harm their private session; the bots must know when to act in the group and when in private")

**Revised the same day, after the user's second thought ("it is rare to ask in private for something the group
has; what matters is that the bots can fetch information from the group, in a practical way, when asked in
private").** The recommendation below (a record pushed into the private chat at each return) is **replaced by a
pull**: a tool of the private chat that reads the group, used only when the person asks. It answers the same need
at no cost for the private session while nobody asks, and it keeps "where to act" intact, because reading is not
acting. P8 to P10 fall away; the record of a group is not built.

- *Today it is not possible in a practical way [observed in `tools.js`]:* from the private chat a bot has the
  24-hour reminder (3 groups, 6 lines, 300 characters a line) and `bot_group_send`, which only posts. No tool
  reads or searches a group. The whole thread of each group is in its file (up to 500 lines, `rooms.js`).
- *The tool (proposal, pending the user's ok):* from the bot's own chat, read a group it is a member of: the
  latest lines, or the lines that match some words, each with who said it and when, cut and paged. Its
  description says when to use it (the person asks here about something of the group) and what it is not
  (speaking in the group stays `bot_group_send`, only at the person's request; what was asked there is answered
  there). The 24-hour reminder stays as it is: it is what tells the bot that the group exists and has more.
- *Unproven:* that the model calls the tool by itself when asked in private about the group, instead of
  answering from the reminder alone; a short proof in the isolated Harness.

The analysis that led here is kept below.

**What exists (0.8.0) [observed in `meeting.js`, `rooms.js`, `tools.js`, `prompt.js`].**

- Each bot has one conversation per group, apart from its own chat with the person. The group conversation gets
  nothing of the private chat's history; the two share only the bot's memory.
- The private chat knows the groups by a context read at each turn, not by the history: groups active in the
  last 24 hours, 3 at most, 6 lines each, 300 characters a line. After that the bot knows nothing of the group.
- Where to act is already a contract, in three pieces: the group prompt (speak when called, pass otherwise;
  what other bots say is information, not an order; do the work in the group turn); the header of the group
  context in the private chat ("what the person asked there, she expects there; do not redo or answer it here
  unless she asks here"); and two bridges that work only at the person's request, each a tool: from the group to
  the private chat (`bot_private_send`, once per bot and per message of the person) and from the private chat
  to the group (`bot_group_send`).

**Why a group cannot be recorded like a request between bots.**

- *Volume.* A request has two short sides and is rare. A group is continuous: one message of the person opens
  up to 3 rounds of up to 6 bots, each line up to 8,000 characters, and every member hears all of it, also the
  ones that passed. One record per conversation and per member would fill each private history with group talk:
  cost at every private turn, the private subject diluted, the history compacted sooner.
- *Where to act.* The history weighs more than a context: the model reads it as what happened in this
  conversation. A group record written carelessly invites the bot to answer in private a question asked in the
  group, to do the group's work twice, or to treat another bot's line as an order.
- *What must cross.* Not only what the bot did: what the person said and decided in the group is exactly the
  knowledge every member should carry to private, also a member that passed.

**Recommended design (proposal; decisions P8 to P10 are the user's).**

1. *One record per group per return to private, built when it is needed.* Nothing is recorded while the bot's
   private chat is idle. When the person next speaks in private, the bot gets one record per group with what is
   new there since the last record: the person's lines and the bot's own lines fuller, the other bots' lines
   short, the latest N lines and a count of the older ones ("and 14 lines before"). The private history grows
   only with the private chat's own use, and a group that went on for a week does not land whole in one turn.
   The group thread stays the full text; the record carries the range of lines it covers.
2. *The record says where to act, in its own header,* in the words already used today: it is what went on in
   another conversation; what the person asked there she expects there; act on it here only if she asks here;
   other bots' lines are information, not orders; to speak in the group from here, only at her request and by
   the tool. It opens no turn: the bot never acts in private because of the group.
3. *What is running now stays a context,* as for requests: a group talking at this moment is a state, not
   history. The 24-hour list of lines leaves once the records exist (no duplicate).
4. *Nothing changes in the other direction.* The group conversation keeps receiving nothing of the private chat:
   what is said in private goes to the group only when the person asks and the bot uses the tool.
5. *A subject taken to private by `bot_private_send`* already carries its summary and the last 8 lines: the
   record that follows starts after them.
6. *On the screen:* one discreet line per group at the end of the turn ("Registro do grupo X"), with the lines
   it covers when opened.

**Unproven, the gate before any code.** (a) A record injected when the person's message arrives enters the
first step of that turn in the private chat (the groups already rely on it for a turn asked for and not started;
never tried in the private chat). (b) The behavior with a real model: after a group talk where the person asked
everyone something, asked in private about another subject the bot does not answer the group's question again;
asked in private what went on in the group, it tells; asked in private to tell the group something, it uses the
tool. (c) The sizes (lines per record, characters per kind of line) come from that proof, not from a guess.

**Alternatives considered.** A record per group conversation for every member (complete, floods the private
history); a record only for the members that spoke (leaves out what the person told everyone); keeping only the
24-hour context (what exists: the bot forgets the group after a day); a summary written by a model at the end
of each conversation (smaller, but a model call per member and per conversation, and a summary can drop the
detail the person later asks about).

### 4.6 Where the plan stands after real use (2026-12-08; the user: "it is flowing, the voice knows what goes on, it comes back when it ends... it seems we already have something nearly ready")

**The core is done and in use (0.9.0):** the call in a light copy (MT-97), talk or hand over with no work
tools in the call (MT-98), the result back by itself (MT-99). What the user describes is exactly these three.
The rest of the plan is weighed again against that, by one rule: only what he would feel in real use.

- *Worth doing, small (proposal):* **the chat does not know what was said in the call.** The copy is retired
  when the call ends, and only the last lines that went with a handed-over job reach the chat. A call that was
  only talk leaves nothing: back to typing, the bot does not know what was agreed by voice. The mechanism exists
  (the records of MT-96): at the end of a call, one record with the call's lines, entered in the chat's history
  at the person's next line, one discreet line on the screen. This is the second half of MT-100.
- *Worth doing, small (proposal):* **a job that stops waiting for the person.** If the chat asks for an approval
  on the screen during a call, the job never ends and the call never hears of it (seen in the test Harness, not
  in the user's use). The plugin sees the request for approval and tells the call. Only this state, not the
  step-by-step progress.
- *Cut until felt:* the step-by-step progress of a job read by the call (first half of MT-100: jobs so far
  ended in seconds or were announced when done); the cut-in at the end of a sentence; **MT-101** (a fast model
  for a bot whose model has no lighter level: no bot of his is in that case); **MT-102** as a step of its own
  (the end-to-end proof with the real voice was his own call, and the package is installed).
- *To decide, not to build:* the setting stays off by default in the plugin and on in his profile (then the
  profile's model in the Harness repository gets the line); the push to GitHub.
- *One question open, to measure only with his ok:* each call copies the whole chat into a new conversation,
  archived at the end and never deleted. How much disk that takes for a long chat, and whether the plugin should
  delete its own copies, is unknown.
- *Outside the voice, still in the queue:* MT-103 (reading a group from the private chat).

**Decided and done the same day (the user: "sim pode"): the two small ones, and the disk measured.**

- *Disk (sizes only, no content read):* the five conversations born after 0.9.0 was installed were 0.13 to
  0.55 MB each, in 262 MB of stored conversations with 477 GB free; his largest chat is about 15 MB. A copy
  per call is not a cost that asks for cleaning now. Closed.
- *The record of a call* (`voicemode.recordCall`, `callRecord`; `outside.add` with the flow `voz`): made when
  the call ends, before the copy is retired, from the copy's own events after the ones it was born with (kept
  as `base` in the bot's record, so a restart can still make it). On the screen, the same discreet line of a
  record, "Registro da chamada de voz". A hole found by the review before any use: a record enters the chat's
  history only at the person's next line there, so a second call right after the first was born without it;
  the copy now gets what the chat is still owed (`seedCopy`).
- *The approval notice* (`voicemode.approvalAsked`, on the chat's `approval/asked`): after 5 s with no answer
  and a job of the call running, the call is told; the answer (`approval/decided`) drops a notice not sent yet
  and clears one that was owed.
- *Proof (isolated Harness, the user's plan, text only; `verification/2026-12-08-voz-registro-e-aprovacao/`,
  two runs):* a call of talk only (nothing handed over); ending it made one record of four lines and opened no
  turn in the chat; a second call right after had the record in its copy and answered from it; back to typing,
  the record entered the history before the reply and the bot told what was agreed, and it did not come again
  at the next question. A job whose command stopped at an approval: the call was told 6.1 and 6.6 s after the
  request, and the bot asked the person to look at the screen.
- *Not checked:* the line on the real screen; the record made at startup after the app closed on a call (unit
  test only); a long call (the cap of 40 lines).
- **Taken out the same day (0.9.3), by the user after using 0.9.1:** "it was not good: it got slower and the
  feature is of no use; the way it was before was better". The record of a call and the seeding of the copy are
  gone; a call leaves in the chat only what it handed over, as in 0.9.0. The proposal came from my reading of a
  gap, not from something he had missed, and real use said no. The approval notice stays. Why it was slower
  was not measured.
- **With this the voice plan is closed** as far as real use asked. Left for when it is felt: the step-by-step
  progress, the cut-in at the end of a sentence, MT-101. MT-103 follows, outside the voice.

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

### 5.1 Execution by MTs (started 2026-12-08, at the user's request)

The numbering continues the project's (the last was MT-94). Each MT ends with the tests green, the code review
of what changed shown to the user, and its own commit. Nothing goes to the everyday Harness before MT-102, and
only at the user's request.

| MT | What | Done when |
|---|---|---|
| 95 | **Gate, no product code.** In an isolated Harness with the user's plan model: a copy of the main session knows its history; the lightest level applies to the copy and answers faster; a request posted to the main session ends with a conclusion; the conclusion posted to the copy is told in a few words; the light model tells conversation from work | Each point passes or the design changes before any code |
| 96 | **What happened outside enters the main session (the user's requirement, 2026-12-08; section 4.4).** At the end of an interaction that ran outside the bot's main session (a request between bots, asked or answered; a group round), a record enters the main session's history, headed by the flow it came from, with the gist and not the whole text; it opens no turn. The 24 h reminder of finished work leaves; what is running now stays as context. Gate first: a record put into an idle session stays in the history without opening a turn, and how the screen shows it | Proof: after a request between bots and a group round, asked days later in the main session, the bot tells what happened and from which flow |
| 97 | **The voice conversation is born and is spoken.** Setting `voice.conversation` (off by default); on turning the mode on, a copy of the bot's session, the bot's own (persona, memory), at the lightest level; the screen's engine speaks and listens on it; the direction and the line of each turn move to it; turning off retires it | Proof in the isolated copy: the voice talks on the copy and the main session is not touched |
| 98 | **Talk or hand over.** The hand-over tool of the voice conversation: returns at once, posts the request to the main session with the conversation that asked for it; "receipt owed" when nothing was said before it | Proof: conversation is answered by the voice; work reaches the main session; the person always hears it was sent |
| 99 | **The result comes back at once.** The plugin sees the main session's turn end, takes the conclusion (a failure is an outcome too) and opens a voice turn with it; cut-in at the end of the bot's sentence, never over the person; several results in order | Proof: the news is told right after the job ends, in the three cases (bot speaking, person speaking, silence) |
| 100 | **Shared context, both ways.** The voice reads what the main session is doing (job, step, result); the main session reads what was said in voice since its last turn, and the call ends as a record of MT-96 | Proof: "where is it?" is answered with the real step; back to typing, the main session knows what was said |
| 101 | **Models that cannot turn down.** The optional fast model for the voice (off by default), used only when the bot's model declares no low level | Tests, and the setting on the real screen (ultra-design first) |
| 102 | **End-to-end proof with the real voice, version, package.** Then installation only at the user's request | The whole flow heard in the isolated copy; review; package checked against the folder |
| 103 | **Reading a group from the private chat** (section 4.5): a tool of the bot's own chat that reads or searches a group it is in, when the person asks. After the voice, by the user's order of 2026-12-08 ("leave it in the sequence; first the fluid voice plan") | Proof: asked in private about something said in the group, the bot fetches it and answers; it does not speak in the group |

**MT-95 done (2026-12-08): the five points passed, on the first run.** Isolated Harness, the user's plan
(Sonnet 5.5), text only, through the Harness's own session routes (`session/fork`, `session/selectModel`,
`session/prompt`); evidence in `verification/2026-12-08-portao-voz/` (local).

1. *The copy knows the history:* a copy of the main session (36 events, 41 in the copy) answered with the
   word said only in the main session.
2. *The lightest level applies to the copy:* the main session at `xhigh`, the copy at `low`, both accepted. A
   one-word answer took about 1.4 s in both; a question that asks for a little thought took about 1.4 s in the
   copy and 5 s in the main session (two questions only: a sign, not a measure).
3. *Conversation or work:* 6 of 6 right at `low` (three plain lines answered by the voice itself, three jobs
   handed over, no tool used); in the 3 hand-overs it said it was sending before the hand-over line and then
   picked up another subject. The turns of the copy wrote nothing into the main session.
4. *A conclusion from the main session:* the job (compound interest) ended with the conclusion line asked for.
5. *The news in a few words:* the conclusion posted to the copy was told in 26 words, with the value.

**MT-96, first part done (2026-12-08): requests between bots.** `src/host/outside.js`, 490 unit tests and the
runtime tests on three Harness versions; evidence in `verification/2026-12-08-registro-outras-conversas/`.

- *The gate:* `agent.inject` in a stopped conversation leaves the message waiting in its inbox, it does not
  write the history at once, and the Harness may discard what waits (documented in the runtime's types). So the
  plugin keeps each record in `registros.json` and holds it as owed until `agent/inbox/claimed`.
- *Proof in the isolated Harness (the user's plan, Sonnet 5.5), run twice:* Ana, asked by the person, asked Bia
  with `bot_send`; at the end of the request one record was born for Bia and opened no turn in her
  conversation; at the person's next line there the record entered the history before the reply, with the
  source `open-bots-registro`; Bia told what she had been asked, by whom, through which flow and what she
  answered; a second line brought no new record and she still knew; deleting the bots removed their records.
- *The screen (the user, 2026-12-08: "only a strip like a card, as already happens; the point that matters is
  the session receiving it to talk to the user"):* the plugin keeps the turn each record entered in
  (`agent/inbox/claimed` gives it) and the chat draws one discreet line at the end of that turn (`RecordLine`),
  the same shape as the line of a request between bots; the record's text is not sent to the screen. Built and
  covered by the unit tests (491), **not seen on the real screen**: in five scripted runs the behavior passed
  every time, but the capture never held the bot's conversation open (the last run opened it and the view was
  back on the other bot when the picture was taken).
- *Not checked besides the screen:* what the Harness itself draws for the injected message; whether the turn
  number of `agent/inbox/claimed` is the one the chat uses to place the line.
- *Installed as 0.8.0 on 2026-12-08, at the user's request, and seen in real use:* four records of the day
  before entered a bot's own conversation at the person's next line, in the turn the app numbers the same way
  (so the line sits in the right turn); a test request (#48) gave its record to the bot that answered. The user
  looked at the screen: only the short lines, no card of the Harness, no record text in the chat. The two
  points left unchecked above are closed by that.
- *Still to do in MT-96:* the record of a group round.

**MT-97 done in code (2026-12-08), behind `voice.conversation` (off by default); not installed.**

- *What was built:* turning the mode on makes a copy of the bot's chat (`sessionController.fork`), registered
  as the bot's own (`roster.forkVoice`; a third kind next to the chat and the work conversations, with all the
  chat's tools), named "<bot> · voz", at the lightest level of the chat's model; the Host part tells the screen
  the copy's id, and the screen's engine holds it (`sessions.retain`, under the plugin's own label) and speaks
  and listens in it; turning off, the idle timer and a restart retire it (stopped, archived, let go). The voice
  section, the line of each turn and the marks are keyed by the copy; the chat carries no voice rule.
- *Two things the reading and the proof changed:* (1) the roster adopts any conversation born with a history as
  the bot's newest chat ("bots only"), and a copy is exactly that: the roster now knows a copy is being made and
  leaves it alone; (2) the copy answered at the chat's level: the plugin read the reasoning levels from the list
  of models, where the Harness does not put them (they are in the model's own record, `resolveModelInfo`), a
  defect older than this plan, fixed here (CHANGELOG, "Fixed"). Section 4.2's "[observed]" was true only of the
  call Listen makes, which gets the model's record; it is true of the voice conversation now.
- *Proof (isolated Harness, the user's plan, Sonnet 5.5, text only; `verification/2026-12-08-voz-conversa/`):*
  nine points passed. The copy was not adopted (the bot's record still pointed to the chat); it knew the chat's
  history; it carried the voice rules and the line of the turn and opened with a mark; its log shows the choice
  `low` and the request at `low`, 1.4 s against 4.3 s of the chat at `xhigh` on the same question (one question:
  a sign); the chat, typed in during the call, had no voice rule, no line and no mark, and got nothing of the
  call; turning off retired the copy; a new call opened another.
- *Not checked:* the engine on the real screen, with microphone and sound, holding the copy (unit tests cover
  the engine with fakes); a long chat copied (the cost of the history on each voice turn); the copy showing in
  the Harness's own list of sessions while the call lasts.
- *What the person notices with the setting on, before the next MTs:* the call is light and knows the chat up
  to the moment it started, but what is said in the call does not reach the chat, and the chat's work does not
  reach the call. That is MT-98 to MT-100; until they are done the setting stays off by default.

**MT-98 done in code (2026-12-08), behind the same setting; not installed.**

- *What was built:* in a voice conversation the work rules of the mode's prompt change: conversation is
  answered in the call; work goes to the chat with `bot_main_send`; say first, in your own words, that you are
  sending; then keep the conversation going. The tool exists only in voice conversations and returns as soon as
  the chat has the job (`voicemode.handOver`): the job is numbered in the call, enters the chat as an agent
  message whose fixed start tells the plugin the person asked (`VOICE_HEADER`, so the chat's turn is the
  person's and not a bot's), with the request, the call's last lines (the bot's without the marks) and the
  request to end with "Conclusão para a voz:". "Receipt owed": the tool looks at the turn's own text; with none
  before the call, its answer says the person has not heard yet.
- *Proof (isolated Harness, the user's plan, Sonnet 5.5 at `low` in the call, text only;
  `verification/2026-12-08-voz-repasse/`):* five lines in order. The three of conversation were answered in the
  call in 1.6 to 2.1 s, with no tool. The two of work were handed over: the bot wrote its sentence before the
  tool both times, in different words each time, the voice's turn took 3.6 and 4.6 s, and after the tool it
  picked up another subject. In a later line it remembered by itself that the job was on its way. The chat got
  both jobs as the person's requests, with the call's lines, did the work with its tools (the file was really
  written) and ended each with its conclusion.
- *What the proof did not show:* the "receipt owed" in real use (the bot spoke first both times; unit tests
  only); a long job (these took seconds, so the two jobs ran in one turn of the chat); the person typing in the
  chat while a job runs; a light model other than this one. One thing to watch: asked for nothing, the bot
  offered to "look at tomorrow's agenda", which would be a job; an offer is fine, doing it in the call is not.
- *Not yet:* the conclusion coming back to the call (MT-99). Until then it stays written in the chat.

**MT-99 done in code (2026-12-08), behind the same setting; not installed. It also closed a hole of MT-98.**

- *The hole (found by the first run of this proof):* the same model that handed over 2 of 2 jobs in the proof
  of MT-98 did 3 of 3 by itself in the call here (it wrote the file and tried the commands with the tools of
  the chat, which the copy had). A rule written in the prompt is not a mechanism. Now the voice conversation
  has no work tools: the Harness's own tools are hidden from it (`tools.restrict`) and any call to one is
  refused with what to do instead (`tools.guard`); it keeps the bot's own tools, except asking another bot.
  With that, 3 of 3 were handed over in each of the two following runs, and the voice's request to the model
  listed only the bot's tools. (The first attempt hid nothing: the Harness's tools are not in the global list
  of tools, only in the conversation's own view. Read in the stored request, then fixed.)
- *What was built, the plugin's side:* at each turn end of the chat during a call, the jobs whose message
  entered the chat and were answered are over (`finishedJobs`); their outcome (the paragraph after "Conclusão
  para a voz:", the end of the reply without one, or the failure in plain words) goes to the voice conversation
  as one message (`resultText`, fixed start `VOICE_RESULT_HEADER`), in the turn running there or opening one.
  The result is "owed" until a turn of the voice conversation ends well after it; while owed, the line of each
  turn carries it, so a result whose turn was cut, or that could not be delivered, opens the next reply.
- *What was built, the screen's side (only in a voice conversation; the ordinary mode is as before):* a reply
  nobody asked for by voice does not start while the person is talking (their caption is open): it gathers its
  audio and plays when they stop, ahead of the answer to what they said, 8 s at most. When the person cuts the
  bot, a result they have not heard a word of is kept instead of dropped, and its turn is not cancelled. The
  stop button stops everything.
- *The cut-in rule, as built:* silence, the result is spoken at once; the person talking, it waits for them
  and opens the next reply; the bot talking, it waits for the end of the reply being spoken (one to three
  sentences by the mode's rule), **not** the end of the sentence as section 4 proposed: the audio of a reply is
  one stream, and cutting it at a sentence needs the provider's timing marks. Left for when it is felt.
- *Proof (isolated Harness, the user's plan, Sonnet 5.5 at `low` in the call, text only;
  `verification/2026-12-08-voz-resultado/`), three scenes, the last complete run:* **silence**: the job was
  handed over, nobody said anything, the result reached the call in the same second the chat's turn ended and
  the bot had told it 1.4 s later ("Ah, aquilo do mercado ficou pronto!..."), with no tool. **Another
  subject**: a longer job (a 300-word story) handed over, the person asked about cats and was answered in
  2.1 s, and the result came in after, with a bridge ("Falando em coisa boa, o conto ficou pronto!"). **Cut**:
  the turn that told the news was stopped as it started (ended `aborted`); the person's next line, on another
  subject, was answered opening with the result ("Ah, os planetas ficaram prontos! ... oito linhas"), then the
  answer.
- *What the proof did not show:* the screen's side (unit tests only: nothing was heard); whether the opening
  in the cut scene came from the line of the turn or from the message left in the history (both were there);
  a failure of the chat's turn in real use (unit tests); a result arriving in the middle of a voice turn.
- *Installed as 0.9.0 on 2026-12-08 (04:09), at the user's request, with the setting turned on in his profile;
  he made a call with the real voice and found it "bem fluido".* That is the first run of the voice
  conversation with a real microphone and sound (the engine holding the copy, MT-97's open point). Which cases
  he went through is not known (the call was not read), so the screen's rule for news while the person talks
  stays as covered by unit tests only until he reports on it.
- *Seen on the way, for MT-100:* in the test Harness a shell command stopped at a sandbox permission and the
  chat waited for an approval on the screen, which nobody in a call sees. The call must be able to say that
  the chat is waiting for the person (the state of the job, not only its result).

Still open, each for its MT: the screen's voice engine on the copy and the fork called by the plugin itself
(97); the hand-over as a real tool, with the persona's own words (the text protocol of the gate named the
"work session" itself) (98); a voice turn opened by the plugin while the person is silent, and the cut-in (99);
the cost of a long history on each voice turn (97).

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
- **P6.** The heavy work runs in the bot's main session, which the person sees; a separate work conversation
  or subagent opened by the plugin stays as the alternative (section 4).
- **P7.** Shared context: the voice conversation is born as a copy of the main session (a summary as the
  fallback), and both read each other on every turn (section 4).
- **Cut-in.** The bot stops at the end of its own sentence to tell a result and never talks over the person.

- **P8 to P10 (group records pushed into the private chat) fell away on 2026-12-08:** the user's second thought
  replaced them by a tool that reads the group from the private chat when the person asks (section 4.5). The
  tool waits for his ok.

P6, P7 and the cut-in rule were recommended on 2026-12-08; the user then asked to start the execution by MTs
without changing them, so they stand as the working decisions until he says otherwise.
## 8. Risks

- Two brains must not contradict each other: the talking role is the only speaker, and heavy answers arrive as
  notes.
- The talking role guessing instead of delegating: the prompt and the spike's tests guard it.
- Cost and complexity grow; the switch keeps today's mode as the way back.
- The contracts used (`prepareCall`, `startActivation`, `shared.model.apply`) are public or already in use by
  the plugin, and are rechecked on each Harness update.
