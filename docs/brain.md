# The brain

Each bot has two layers. The **conversation** is the bot itself: persona, memory, the only one
that talks to the person. The **brain** is a second look behind the scenes, with no persona: in
each pause of the conversation it reviews the last exchange and keeps the memory and the rules up
to date, turns the bot's mistakes into lessons, corrects what it can prove, and runs the tasks the
conversation hands it. It feeds only the conversation, through the memory and notes on a
**board**, and never talks to the person. By default both layers use the bot's model. This
document describes the design as of plugin version 0.1.0 on DeepSeek Harness 0.2.1-rc.3, with the
[direction of 2026-11-11](#direction-2026-11-11) (unreleased) checked by unit tests against
DeepSeek Harness 0.2.2-rc.1 and by the trial run; the code is in `src/host/brain.js`,
`src/host/board.js` and `src/host/memory.js`.

**Contents:** [the idea](#the-idea) · [direction](#direction-2026-11-11) ·
[design decisions](#design-decisions) · [how an exchange flows](#how-an-exchange-flows) ·
[the review](#the-review) · [the board](#the-board) ·
[tasks on request](#tasks-on-request) · [guiding roles](#guiding-roles) · [tools](#tools) ·
[budgets](#budgets) · [model and fallback](#model-and-fallback) · [known limits](#known-limits) ·
[planned](#planned)

## The idea

The research name for this design is *Talker-Reasoner* ([Google DeepMind,
2024-10-10](https://arxiv.org/abs/2410.08328)): a reasoner runs alongside each turn and updates a
sheet that the talker reads. The gain is in waiting, not in intelligence: the conversation is
never held while the work runs. With the same model in both layers, the first word does not come
sooner; that only changes with a faster model in the conversation.

The brain is a separate agent, not the conversation thinking harder: a Harness conversation has a
single driver at a time, and work done inside it would hold the person while it runs and fill the
history with the steps of the search.

## Direction (2026-11-11)

The maintainer set the brain's role after a review of nine days of logs, in which the brain wrote
437 notes with only 39 searches: mostly the same model giving an opinion on the same conversation.
What holds now (unreleased):

- **A second look, not a second answer.** The brain looks at what the conversation is not looking
  at, and only that: the memory's hygiene (what the bot left out, facts that changed), rules from
  how the person wants to be treated, lessons from the bot's mistakes, the person's way of deciding,
  corrections it can prove with what it received (the memory, the board, what the person said, a sum
  redone) and, for guiding roles, a conduct technique. Most exchanges need nothing.
- **Two rhythms.** In each pause of the conversation, [the review](#the-review): one model call, with
  no child and no tools, applied by the plugin. On request, [tasks](#tasks-on-request): a child that
  searches and works, with the result delivered as a message. The brain has no search of its own: a
  claim only a search settles, or a gap in a plan, stays with the bot, which searches with its own
  tools or hands long work to a task.
- **It improves the bot and never limits it.** The bot keeps and uses its own tools; a task child
  keeps every tool, with no search or page budget.
- **One brain per conversation.** With "bots only" ([bots-only.md](bots-only.md)), a bot keeps several
  live conversations, one per folder: the bot is the identity and the conversation the unit of work.
  Each conversation the roster still gives the bot (`roster.bySession`) has its own exchanges, review
  and board, and a task result goes back to the conversation that asked. The health (two failures in
  a row rest the brain for 10 minutes) is per bot, since the model is the same. Not changed: the
  bot's model and permission apply to its current conversation only (`model.js`, `permission.js`).
- **Channels.** Brain → bot is the board, which reaches the bot in the dynamic context of its next
  request, without waking it and without touching the cache; a `send_message` from the brain would
  wake the conversation, and the spliced inbox message (`agent/inbox/spliced`) was the second cause of
  cache loss in the bots' conversations in the measurement of 2026-11-02 to 11 (48 cases;
  deepseek-harness, `arquitetura-interna.md`). Bot → brain is a task (`cerebro_tarefa`).
- **Model and reasoning of the brain**, changed in the bot's settings or by the bot when the person
  asks (`bot_model` with `camada: "cerebro"` and `esforco`), applying to the brain's next piece of
  work (decision 10). In the settings, the reasoning level sits next to the conversation's model, and
  a "Cérebro" row picks the brain's model ("O mesmo da conversa" by default) with its own level; each
  list is the one the catalog gives for that model, it is not shown while the choice is a default
  (choosing a level there would pin the model without saying so), and a level the model does not
  offer never blocks: the roster saves only an offered level (`checkModel`), and the model applies
  with its own default. `/api/open-bots/action` takes `setBrainModel`.
- **A brain icon while it really works:** a 14 px line icon, in the secondary text colour, breathing
  slowly (still under reduced motion), read as "Cérebro trabalhando", while a review or a task runs in
  any of the bot's conversations. It shows in the header of the bot's conversation, after the photo
  and title, and at the start of the bot's status line in the "Bots" panel. The brain module says it
  per bot (`working`), `/api/open-bots/bots` carries `brainWorking`, and each change bumps the same
  `shared.pulse` the list already waits on. Checked at 375 px with the panel's real CSS, in light and
  dark (static sample; not yet seen in the app). Designed through `ultra-design`.

### What the brain is worth, measured

The same six scripted conversations, three runs each, fast model for every role
(`ensaio-cerebro.mjs`; result files in `verification/`, local):

| Measure | Bot alone | Brain before (triage and resident) | Brain now (review) |
| --- | --- | --- | --- |
| Memory right at the end (facts, rules, stale facts gone) | 76% (73–82%) | 97% (91–100%) | 97% (91–100%) |
| The bot's replies pass the checks | 96% | 95% | 98% |
| Cost per conversation | US$ 0.00085 | US$ 0.00184 | US$ 0.00188 |

- **The gain is the memory's hygiene, not writing facts.** The bot writes the plain facts and the
  rules the person asks for by itself. What only the brain did: turn a repeated error into a lesson
  in the rules (3/3 with, 0/3 without), mark a fact that changed as superseded (3/3 with, 0/3
  without; alone, the bot even said its memory was out of date) and note how the person decides
  (2/3 with, 1/3 without).
- **In the moment, the gain is small.** Planted errors with proof at hand (a time in the memory, a
  sum) were corrected a little more often; a wrong technical claim that contradicts nothing in the
  conversation was missed in most runs. A reviewer on the same model shares the blind spots of
  whoever erred (third-session review, 2026-11-11), so a correction needs proof.
- **Given up with the search:** the risk the bot did not see in a task (in a trial, the old resident
  searched and noted the lock of a `NOT NULL` column on a large table). The review does not search;
  the bot can, and long work goes to a task.

### History of the direction

Kept short; the details are in the [CHANGELOG](../CHANGELOG.md) and in the trial results.

1. **Slice 1, role and freedom:** a new prompt and triage with the jobs above; no tool lock and no
   search or page budget (a hidden list flipped the brain's tools on every step and cost the
   provider cache); tools to correct and supersede a memory fact, the rules layer, and the correction
   block on the board; the persona no longer sends all research to the brain.
2. **Fork of the conversation, measured and not adopted:** a brain born with the whole conversation
   (`provider: 'fork'`) did as well as the one born with the exchange, took no one's place, and cost
   the same; with other tools and prompt than the bot's, a fork reads the conversation as new input,
   so it brings no saving. It comes back only if the brain one day runs with the bot's own tools and
   prompt.
3. **Two rhythms:** the triage (a one-word call) and the resident brain (a child that followed the
   conversation, waiting inside `aguardar_troca`) gave way to the review, after the bot-alone
   measurement; quality and cost stayed the same, with about 200 lines less in `brain.js`.
4. **The check, tried and left:** a short child with search for claims the review could not prove
   ran on 24 of 93 exchanges, corrected one claim and was never sent the planted one; it cost about
   a tenth of the brain.

## Design decisions

1. **The brain is active.** It reviews every exchange in the pause after it and feeds the
   conversation through the memory and the board, without waiting to be asked. Tasks on request
   remain for what the person asks explicitly.
2. **The task starts through the official path:** `ctx.subagents.startActivation` with
   `provider: 'spawn'`, a child id reserved by the plugin, the model in `agentOptions` and
   `delivery: 'caller'`. With `'parent'`, the Harness's settlement notice is lost if the bot's
   conversation is reopened in the middle (`notifySettlement` in `dsh-subagent` 0.2.1-rc.3); with
   `'caller'`, the plugin delivers.
3. **A child gets its own prompt and tools** when it is created (`agent/created`): a complete
   system prompt section in place of the inherited coding-agent prompt, and the board and memory
   tools, on top of the global and mode tools it inherits (see [tools](#tools)). Nothing appears in
   the Harness's mode selector.
4. **It shares the bot's memory.** It receives the memory the conversation receives, may save
   facts to it with its own origin (`cerebro`), checking for a similar fact first, and may remove a
   fact that changed or was wrong. Rules and lessons go to the `regras` topic, which reaches the
   bot in every context.
5. **The board is short and replaced, not accumulated.** One note per subject; a note whose
   subject left the conversation is erased. The bot uses the board as things it knows, never
   naming the brain or the board, and brings a note up only when the subject calls for it.
6. **Without a request, nothing with an effect outside the bot** (files, messages, credits,
   accounts): its prompt says that this needs a task and the person's "yes". Since slice 1, this is
   a rein in the prompt, not a lock: what the brain may run follows the permission mode it inherits
   from the bot's conversation (in the default mode, the Harness refuses what would need approval
   in a child; in Auto and Full access, it runs).
7. **Reins that inform.** The model gets the state, a format that only fits its role, and clear
   criteria, and decides. The only hard stop left is time per piece of work, against endless loops
   (see [budgets](#budgets)). The design is mature when different models pass the same scripts; if
   only one passes, the defect is still in the design. Reins are there to make the design effective
   with models that differ, never to limit or stiffen it (maintainer, 2026-11-11). In practice:
   - **Guidance where the decision happens.** In a child, what a model must do next goes in the
     answer of the tool it just called (the correction asks for the lesson; a rule that matches a
     fact under another topic says how to move it; a rule like one already in the rules gets the
     similar-fact notice once), not in more prompt text, which models follow unevenly. The review
     has no second turn to answer a notice, so the plugin decides the same cases itself
     (`applyReview`).
   - **State, not orders.** The brain sees the memory and the board, and decides.
   - **Closed loops.** When the effect can be checked, the plugin checks it and informs again: a
     correction the bot did not take up comes back once, marked (`board.js`, `answered`); a
     correction of something not found in the bot's last replies asks once to look again, and is
     written when asked again.
   - **Formats that fit the role:** required fields where a missing one is a defect (the source of a
     correction).
   - **What is measured is what runs:** the trial run uses the plugin's own prompts, review
     functions and tool specs (`reviewRules`, `reviewInput`, `applyReview`, `brainToolSpecs`), not
     copies.
8. **Nothing to configure.** A new bot gets a brain on its own model.
9. **The brain is a gain, not a dependency.** If it fails, the bot carries on alone, doing tasks
   with its own tools, and the plugin retries later (see [model and fallback](#model-and-fallback)).
10. **Model changes never happen mid-conversation.** A model chosen for the brain applies to its
    next piece of work; nothing changes a model or its reasoning in the middle of a conversation.

## How an exchange flows

1. **Listen.** The plugin follows each of the bot's conversations through `session/event` and
   keeps the person's last message and the bot's answer. Harness blocks that arrive as user
   messages (runtime and time context), the brain's own results and messages from other bots are
   not the person.
2. **Close the exchange.** When the conversation goes idle (`agent/status`), the exchange
   (`Pessoa: … / Bot: …`, each side clipped to 1,500 characters) joins the last 10 kept, and the
   conversation's exchange counter goes up.
3. **Review it** in that pause (see [the review](#the-review)). With a review still running, the
   exchange goes in the next one, right after. The exchange in which the bot handed a task to the
   brain is not reviewed by itself: the task covers the subject, and the next review sees it among
   the recent exchanges.
4. **Deliver.** The board's notes reach the conversation as dynamic context
   (`ctx.systemPrompt.context`, re-read before each model step), never as a chat message, so the
   conversation is not woken up. Memory writes reach it through the memory's own context.

## The review

One call to the model (`ctx.llm.prepareCall`), with no session and no child, at the brain's model
and reasoning level. The system is `reviewRules()`; the input (`reviewInput`) has the bot's role and
method, the memory with the id of each fact, the board with the age of each technique, the last
three exchanges and the new one. The answer is one JSON object:

| List | Item | What the plugin does (`applyReview`) |
|---|---|---|
| `superar` | a fact id | marks the fact as superseded (first, so the right one is not taken for a repeat) |
| `gravar` | text, topic, subject | saves with the brain's origin; a fact like one already kept is not saved again, but one on the same subject with other content is a change and replaces it; a rule like a fact outside the rules takes its place; a user fact, read by every bot, is never superseded by one bot's review |
| `corrigir` | what was wrong, what is right, the proof | writes a correction only with the proof and only about something found in the bot's last replies |
| `conduzir` | technique, when, how | writes a conduct note, with the board's rules (no ready-made line) |

- **The jobs** are the ones the measurement showed the bot does not do alone: the memory's hygiene
  (what the bot left out, facts that changed), rules from how the person wants to be treated,
  lessons from the bot's mistakes, the person's way of deciding, corrections with proof in what the
  review received (the memory, the board, what the person said, a sum redone) and, for guiding
  roles, a technique. Most exchanges have none. The rules carry criteria, never an example taken
  from a trial.
- **Reasoning:** the level chosen for the brain; with none, the model's lowest, since a model at its
  default (often high) spent the whole budget thinking in the triage's measurements of 2026-11-03.
- **Limits:** 60 seconds and 8,000 tokens, at most 5 items of each kind; the JSON object is read
  even with reasoning or text around it. An answer with no JSON
  object counts as a failure (two in a row rest the brain), and so does a failed call; a review with
  no model known at all (no brain model, no request seen, no user default) does not run and is not
  a failure.
- **Per conversation:** each conversation the roster still gives the bot has its own exchanges and
  review; the health (the rest after two failures) is per bot.

## The board

Notes have fields, not free text: in early trials, free text let the brain write conversation
orders ("we have asked for the story 5 times"); in the format, only the role of each note fits.

| Kind | Tool | Fields | The bot |
|---|---|---|---|
| Fact | `nota_escrever` | subject, fact (exact names, numbers, dates), source | may tell it, as something it went to check |
| Conduct | `conducao_escrever` | technique, when to use it, how to apply it, source | applies it in its own words; never tells it or says where it came from |
| Correction | `correcao_escrever` | subject, what was wrong, what is right, source | fixes it on its next line, in its own words; the block comes first in the context and leaves once that exchange closes |

- **Limits:** the fact and conduct blocks up to about 1,500 characters each; each note up to 600
  (a correction too, counting what was wrong and what is right). Corrections have no block limit:
  only the current line's stay. A full fact block
  refuses the note and lists what is there, with the size of each note.
- **Techniques in rotation:** the conduct block keeps the 3 most recent; a new or rewritten one
  goes to the end and the oldest leaves, with a message to the brain stating the limit.
- **Age:** the review sees "escrita há N falas" (written N exchanges ago) on each technique; the
  bot does not.
- **No ready-made lines:** a conduct note with "Ex.:", "exemplo de fala" or a quoted line of four
  words or more is refused with the reason. Quoting the person's own words is allowed. In a test
  session, a sample line in a note was repeated word for word and the session turned into a
  script.
- **One subject, other words:** "weather in Curitiba" and "Saturday weather in Curitiba" fall on
  the same note, to write and to erase (`nota_apagar` erases the fact and the technique, never a
  pending correction).
- **One line for a correction:** it counts from the first time the bot sees the board after it was
  written, stays while the bot answers that line and leaves the board once that exchange closes.
  Counting from the writing lost a correction written while the bot was already answering.
- **Per conversation:** the board belongs to the conversation it was written in; a new conversation
  starts empty, and a child of a conversation that is no longer the bot's cannot touch it.

The conversation's context block also lists the tasks still running ("the result arrives by
itself; do not ask again") and, when the brain is down, says so and tells the bot to do the tasks
with its own tools.

## Tasks on request

When something needs current data, the bot calls `cerebro_tarefa` with the task and its
destination:
- **`contar`** (to tell): the person asked for this data;
- **`usar`** (to use): material for the bot's own guiding, never told to the person.

The tool returns a receipt at once, and the bot says it will look (or, for `usar`, carries on
without announcing anything). The task runs in its own child with the output schema
`{ resumo, fatos, estado }`, `estado` being `pronto`, `parcial`, `falhou` or `precisa_autorizacao`.
The result enters the conversation that asked for it, while it is still the bot's (if not, the
bot's current one), as a message with its own source (`open-bots-cerebro`), with the next step for
each state, and says when the task was asked in an earlier conversation. A failed task never tells the bot to do it alone. `cerebro_cancelar` stops a
task of the same bot. Each bot runs at most 3 tasks at a time.

## Guiding roles

When a bot plays a guiding role (therapist, teacher, coach, mentor), by its registration or because
the person asked in the conversation, the review also leaves conduct notes: the approach for what
the person brought, the right exercise for their level, care with a sign that showed up. The
technique follows the bot's own approach (its `metodo` field). A technique on the board holds until
the conversation turns; rhythm is technique too (if the bot has only been asking, the technique of
the moment is to give back, explain or propose); a complaint about the bot's way asks for an
adjustment, not an interpretation. Voice adjustments (volume, speed) are not technique.

The bot's persona carries the shared layer of anyone who guides a person: alternate asking and
giving, adjust when the person complains instead of defending the method, give each meeting a
beginning, a middle and an end, and never mention the brain unless asked.

## Tools

The review has no tools: it answers with a JSON object, and the plugin applies it. The children
inherit the global and mode tools (the ones a subagent gets from the conversation's mode), not the
tools the plugin puts on the bot's conversation (`bot_*`, `cerebro_*`), and get their own on top:

| Child | Its own tools |
|---|---|
| Task | `nota_escrever`, `conducao_escrever`, `nota_apagar`, `memoria_gravar`, `correcao_escrever`, `memoria_esquecer`, plus `structured_output` (from the Harness's task schema) |

What is its work is in its prompt. Nothing is refused at execution.

- **Asking the person:** the Harness refuses a live child that calls `ask_user_question`
  (`DELEGATED_CALLER`, `dsh-tool-ask-user`).
- **Messages to the bot:** `send_message` from a child to the bot's conversation is allowed by the
  Harness (`dsh-subagent`, `sendToParent`) and wakes the conversation; the prompt keeps the brain
  from it, and the board is the channel from the brain to the bot (see [direction](#direction-2026-11-11)).
- **Subagents:** `subagent.maxDepth` defaults to 1, so a child cannot open one.

**Why nothing is hidden (2026-11-11, unreleased, read in `dsh-tools` 0.2.2-rc.1).** Up to 0.1.0,
every other tool was hidden by name with `tools.restrict({ deny })`, recomputed before each step,
with a lock at execution. In the Harness, `tools.schemas(scope)` already leaves the hidden tools
out, so the next recomputation found nothing to hide, lifted the restriction and put it back on the
step after. The brain's tool list flipped between 7 and 71 tools on every exchange, and each flip
is a new start of the prompt for the provider: in nine days of logs, 603 flips, the main cause of
cache misses on the bots (on one Anthropic route, about two thirds of all cache writes). The user
decided that the brain does not limit tools. With a stable list, the start of a child's prompt
stays the same from step to step.

## Budgets

| | Review | Task |
|---|---|---|
| Time | 60 seconds | 5 minutes |

There is no search or page budget since slice 1 (user, 2026-11-11). Up to 0.1.0, the brain had 3
and 8 searches and 4 and 15 pages per piece of work, and 15 searches per conversation with a
ceiling of 25.

## Model and fallback

- **Which model:** the brain model in the bot's registration (changed by asking the bot), else the
  `cerebro` setting, else the bot's own model.
- **A reasoning level the model does not offer** is dropped before the call (`model.js`,
  `withSupportedEffort`): the brain keeps the chosen model with its own default level. Without this,
  the Harness refuses the call (`UNSUPPORTED_REASONING_EFFORT`), the brain fell back to the bot's model
  with a false "did not answer" note, and two refusals would rest it for 10 minutes.
- **A model that does not answer** (`resolveCallConfig` fails) falls back to the bot's model, with
  one note to the bot per reason.
- **Two failures in a row** (an error, a timeout, a review with no JSON object) rest the brain for 10 minutes,
  in all the bot's conversations;
  the bot's context says the brain is down, and the bot does everything itself. A successful piece
  of work clears the count.

## Known limits

- **No lock on what a child runs** (since slice 1, accepted by the maintainer). In the Auto and
  Full access permission modes, a task has the shell, scheduling and paid tools within
  reach, with no page budget; only its prompt keeps it to its work. A page it reads could carry
  instructions.
- **`superar` and `memoria_esquecer` mark a fact as superseded**, also a user fact that every bot
  reads; they never delete, and writing "ativo" in the file brings the fact back.
- **A correction arrives after the person read the error:** it is the bot's next line.
- **Voice:** in a live voice conversation, a note can arrive after the person already asked.

## Planned

- **A meeting record** written by the brain at the end of a guided session, and memory kept apart
  from session notes, so "can we continue the session?" has something to continue from.
- **Tools per bot:** a short list for end-user bots, without developer tools.
