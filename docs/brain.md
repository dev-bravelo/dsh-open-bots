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
[the review](#the-review) · [consolidation of a topic](#consolidation-of-a-topic) · [the board](#the-board) ·
[tasks on request](#tasks-on-request) · [the journal](#the-journal) · [on and off](#on-and-off) · [guiding roles](#guiding-roles) · [tools](#tools) ·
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

- **First premise: never an echo** (maintainer, 2026-11-12). Every job of the brain needs a source
  the bot does not have: time (the pause, a later moment), the view over time and across
  conversations, proof from outside the model's opinion (what the person said, the memory, a sum, a
  search), or a different model. A job that rests only on the model's own opinion of the
  conversation is an echo when the brain runs on the bot's model, and has no place in it. Any new job
  is checked against this first, and proven against the bot alone in the trial.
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
- **The review moves to sleep time** (maintainer, 2026-11-12; done, unreleased). Following
  [sleep-time compute](https://arxiv.org/abs/2504.13171) and Anthropic's dreaming (see
  [the research](#what-the-research-says-about-an-echo-2026-11-12)), the review stops running after
  every exchange and runs when the conversation rests: after a few minutes with no new message, or
  every few exchanges in a long stretch (the cadence is a setting). It then reads every exchange since
  the last time, not only the last one, and reorganizes the memory against them: a note the
  exchanges contradict is superseded and rewritten, two notes that say the same become one, and the
  lessons, rules and the person's way of deciding come from the whole stretch. Why: the gain the
  trial measured is the memory's hygiene, which needs no hurry, and one review per stretch costs a
  fraction of one per exchange; writing memory in the moment is what the research says to move to
  the background. What is given up: a correction no longer reaches the bot's very next line; it
  reaches the next line after the review (the correction block waits on the board until the bot sees
  it), and the lesson keeps the mistake from coming back. Measured against the review per exchange
  in the trial before it stays (final memory, the bot's checks, cost): on 2026-11-12, on the free
  NVIDIA route (bot and person on Nemotron 3.5 Super VL, brain on Nemotron 3 Ultra), seven scripts
  (four of development), the review per exchange (14 conversations) against the review in sleep time
  (8; six were lost to the route's rate limit, so one run per script but two of `viagem`): final
  memory checks 49% against 60%, the bot's checks 91% against 94%, and 6.4 review calls and about
  23,600 tokens per conversation against 2 calls and about 8,500 (about 64% fewer). It stays: no loss,
  at a third of the review's cost; with one run per script, the gain in memory is not yet firm. Later, the same pause can
  write the state of the conversation (what was decided, what is pending, dates) for the next
  conversation and for following up on a dated commitment.
- **The same pause consolidates a whole topic** (maintainer delegated the choice,
  2026-11-12; done, unreleased; [how](#consolidation-of-a-topic)). The review of the memory on this machine
  ([memory.md](memory.md#review-against-real-use-and-the-research-2026-11-12)) found that the
  review sees only a slice of a large memory: contradictory states stay active, near twins pile
  up, and a topic was about to refuse writes. After the review of the exchanges, the pause takes
  one of the bot's own topics that grew since its last consolidation and hands it to the brain
  whole: facts that say the same, or the same thing in pieces, become one; when two disagree, the
  newer holds; a day's log of steps becomes the state it ended in and what was learned; a rule or
  a lesson moves to the rules topic. The plugin checks what comes back before applying it: every
  fact written names the facts it replaces, all of them from that topic, and most of its words
  come from them, so a consolidation rewrites and never adds; what it supersedes stays in the file.
  One topic per pause, and only a topic with enough facts that grew since the last time, so the
  cost stays bounded. The user's layer stays out (every bot reads it; one bot's brain does not
  rewrite it). Measured in a trial with a synthetic topic before it stays: see the last item of
  [consolidation of a topic](#consolidation-of-a-topic).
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

### What the research says about an echo (2026-11-12)

Read on 2026-11-12, at the maintainer's request, to ground the first premise. Each line says what the
source found and what it means for the brain.

**A model re-judging its own answer is an echo.**
- Without outside feedback, models do not correct their own reasoning and sometimes get worse;
  instances of the same model critiquing each other did not help much either ([Huang et al., ICLR
  2024](https://arxiv.org/abs/2310.01798)). The authors ask that any second pass be compared with a
  baseline that spends the same compute.
- A survey of self-correction found no general task where feedback written by a prompted model
  worked; it works where the feedback is reliable and external, and the feedback step is the
  bottleneck ([Kamoi et al., 2024](https://arxiv.org/abs/2406.01297)).
- A model that judges recognizes and favours its own text, and the stronger the recognition, the
  stronger the bias ([Panickssery et al., NeurIPS 2024](https://arxiv.org/abs/2404.13076)).
- Debate between agents does not reliably beat a single agent with chain of thought or voting, even
  with more compute ([Zhang et al., 2025](https://arxiv.org/abs/2502.08788)).

**What breaks the echo, by source:**
- **A check outside the model.** Revising with tools (search, code) works, and the gain disappears
  when the tools are removed ([CRITIC, ICLR 2024](https://arxiv.org/abs/2305.11738)).
  Self-improvement is governed by how much easier it is to verify than to generate ([Song et al.,
  ICLR 2025](https://arxiv.org/abs/2412.02674)): a sum redone or a contradiction with the record are
  easy to verify; an opinion about the same answer is not.
- **A different model.** A panel of small models from different families judged closer to humans
  than one large judge, with less bias toward its own family, at a seventh of the cost ([Verga et al.,
  2024](https://arxiv.org/abs/2404.18796)); in a round table of models, the diversity between models
  was critical ([ReConcile](https://arxiv.org/abs/2309.13007)). But capable models make more and more
  of the same mistakes, which weakens one model overseeing another ([Goel et al., ICML
  2025](https://arxiv.org/abs/2502.04313)): a different model helps, and a check outside the model
  helps more.
- **Time, against the record.** Using idle time between interactions to reorganize context cut the
  compute needed at answer time by about 5 times, most when what comes next is predictable from what
  is known ([sleep-time compute, Letta and UC Berkeley,
  2025](https://arxiv.org/abs/2504.13171)). Anthropic's "dreaming" ([The components of agent memory,
  2026-11-06](https://www.anthropic.com/research/components-of-agent-memory)) checks memory notes
  against the session transcripts, which give it ground truth, and fixes wrong notes, builds
  representations that link what several sessions hold, and keeps the layer loaded into every session
  small. Writing memory in the moment pulls the agent away from its task; in the background, it does
  not. Checking every note costs too much: focus on what is likely to change, and tune the cadence.
  Telling the model what memory is for worked better than rules on how to write it, which weakened
  the stronger models.
- **Insight over time, with its evidence.** Reflections that turn many memories into a higher-level
  inference, citing the memories behind it, guided later behaviour ([Generative Agents, UIST
  2023](https://arxiv.org/abs/2304.03442)).
- **Initiative, well timed.** An agent can infer a task from what it observes and offer help
  ([Proactive Agent, ICLR 2025](https://arxiv.org/abs/2410.12361)), but initiative without restraint
  is felt as intrusive ([Deng et al., IJCAI 2023](https://arxiv.org/abs/2305.02750)), and timing
  decides much of whether help is accepted.

**What this means for the brain:**
- What it does now has an outside source: the memory's hygiene and the lessons come from what the
  person said; a correction needs proof in the memory, the person's words or a sum. That matches the
  measured gain (final memory 97% against 76%).
- A conduct technique the brain takes from what its own model knows, on the bot's model, is an echo
  by every source above; it needs a different model or a search.
- The review is closer to dreaming than to a second answer, and dreaming runs in the background on a
  tuned cadence, against the record. That supports reviewing in batches, and checking old notes
  against the conversations (not only adding from the last exchange), focused on facts likely to
  change.
- A second opinion on a high-stakes answer needs a different family and, better, a check with a tool.
- Following up on a dated commitment uses time, but must be rare, well timed and easy to decline.
- The trial compares the brain with the bot alone; the fair baseline also includes the bot alone
  with the same extra budget (for example, at a higher reasoning level).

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
8. **Nothing to configure.** A new bot gets a brain on its own model. The person may turn a bot's
   brain off, and on again ([on and off](#on-and-off)).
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
3. **Wait for the rest.** The exchange waits for [the review](#the-review), which runs when the
   conversation rests: 5 minutes with no new exchange, or at once on the fifth exchange waiting (sleep
   time; both tunable in the `cerebro` setting, `sono: { trocas, minutos }`). With a review still
   running, the one that comes due runs right after it. The exchange in which the bot handed a task to
   the brain does not bring the review forward: the task covers the subject, and the review reads it
   with the others.
4. **Deliver.** The board's notes reach the conversation as dynamic context
   (`ctx.systemPrompt.context`, re-read before each model step), never as a chat message, so the
   conversation is not woken up. Memory writes reach it through the memory's own context.

## The review

One call to the model (`ctx.llm.prepareCall`), with no session and no child, at the brain's model
and reasoning level. The system is `reviewRules()`; the input (`reviewInput`) has the bot's role and
method, the memory with the id of each fact, the board with the age of each technique, up to three
exchanges before, and every exchange since the last review. A review that fails keeps its exchanges
waiting for the next one. The answer is one JSON object:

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
  even with reasoning or text around it.
- **The record is a record** (2026-11-12, after a real conversation): the exchanges come after a line
  that says they are a record to read, not a conversation to answer, and the input ends asking for
  the object only. Some models answered the conversation as if they were the bot.
- **A second chance:** an answer with no object is sent back once, with its first words and what was
  missing (`retryNote`); only then does it count as a failure.
- **The review rests alone:** two failed reviews in a row rest the review for 10 minutes in all the
  bot's conversations, and the bot's context says so in words it can explain if asked (and suggests
  another model for the brain); the tasks go on. Before, the same failures rested the whole brain:
  a requested task was refused and the bot, told its brain was out, took a task that had worked for
  failed. An answer with no JSON
  object after the second chance counts as a failure (two in a row rest the review), and so does a
  failed call; a review with
  no model known at all (no brain model, no request seen, no user default) does not run and is not
  a failure.
- **Per conversation:** each conversation the roster still gives the bot has its own exchanges and
  review; the health (the rest after two failures) is per bot.

## Consolidation of a topic

After a review that worked, the same pause may consolidate one of the bot's own topics, whole
(2026-11-12; [why](#direction-2026-11-11)). The review sees only the slice of a large memory that
the last message finds; the consolidation sees one topic entire.

- **Which topic:** one with at least 8 active facts (`CONSOLIDATE_MIN`) that never had a
  consolidation, or that grew since the last one by 4 facts or a tenth of its size, whichever is
  more, or that the model left unfinished; the one that grew most. One topic per pause, one
  consolidation at a time per bot. The user's layer stays out: every bot reads it.
- **The call:** the system is `consolidationRules()`; the input (`consolidationInput`) is who the bot
  is and the topic's active facts, oldest first, with date, id and subject. The model returns
  `juntar` (a fact as it is now, with the ids it replaces in `de`, and the topic or `regras`) and
  `superar` (an older fact that a newer one contradicts). 5 minutes and 16,000 tokens; at most 20
  facts written per pass, and a full answer leaves the topic due for the next pause.
- **What the plugin checks before applying** (`applyConsolidation`): every fact written names the
  facts it replaces, all from this topic and still active when the answer arrives (a fact forgotten
  or superseded during the call is not brought back); at least half of its subject words and every
  number in it (amounts, dates, times; the facts' dates count) come from them; and it keeps at least
  one subject word of each. A fact superseded alone needs a newer fact about the same thing (two
  subject words in common) that stays, and at most half of the topic goes that way in one pass. A
  rule or a lesson goes to `regras`. What does not pass is refused, and its facts stay as they were.
- **Order and undo:** the replaced facts are superseded first, so the room is freed and the new one
  is not taken for a repeat; a write that fails brings them back. Then the superseded facts of the
  topic move to `registro/arquivo/<topic>.md` ([memory.md](memory.md#the-fact)), and
  `bots/<id>/consolidacao.json` (`versao: 1`) notes when the topic was consolidated and how many
  active facts it kept.
- **Failure:** an answer with no object gets the second chance; if it still fails, or the call fails,
  on the model chosen for the brain, the bot's own model does the consolidation
  ([model and fallback](#model-and-fallback)). When that fails too, the topic rests with a warning
  on the panel, and the review goes on. The rest is 10 minutes and doubles with each failure in a
  row, up to a day (`CONSOLIDATE_REST_MAX`); a consolidation that works clears the count. The rest
  is for the model the brain is set to use: choosing another one tries the topic again at once.
  In use (2026-11-25), a rules topic of 78 facts and 25,000 characters failed every ten minutes for
  as long as the conversation went on. The reason written says how the answer came (cut by the size
  limit, empty, with no object, with an object that does not close) and its size, never its text.
- **Measured** (`scripts/ensaio-consolidacao.mjs`, 2026-11-12, free NVIDIA route, three runs per
  model, with every check above): a made-up topic of 30 facts (11 that must stay, two groups of
  repeats, three changed states, a five-step repair log and three rules elsewhere) became 20 in every
  run, with nothing that had to stay lost, the repeats one, the newer states kept, and the log one
  fact. Nemotron 3 Ultra: 33/33, 6/6, 9/9, 3/3 and the rules 9/9, 26 to 54 seconds and about 2,000
  input and 2,000 to 3,500 output tokens. Nemotron 3.5 Super VL: the same, except one rule left in
  its topic (8/9), 115 to 148 seconds and about 8,000 output tokens. No item refused in either.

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

## The journal

Since 0.2.9 (2026-11-25), what each piece of the brain's work did is written down for the person to
read. Until then the result of a review lived only while it was applied. In the maintainer's
installation that day, 240 of the 430 facts the bots kept had been written by the brain and 166 had
been marked superseded, and none of it could be seen happening.

**The file.** `bots/<id>/cerebro.jsonl`, one JSON object per line (`src/host/journal.js`), written
under the same lock and atomic swap as the other files. The last 400 entries stay; each text is kept
up to 600 characters. A line broken by hand is skipped. Every entry has `v`, an `id`, the moment
(`at`) and its `kind`:

| Kind | Written when | What it carries |
|---|---|---|
| `review` | a review was applied, also when it found nothing to do | the conversation, the model, the time it took, how many exchanges it read (`read`) and each item; `insteadOf`, the model chosen for the brain, when it failed and the bot's own did the work |
| `consolidation` | a topic was consolidated | the topic, its size `before` and `after`, the model, the time and each item; `insteadOf`, as in a review |
| `task` | a requested task ended or was canceled | what was asked, whether to `tell` the person or for the bot to `use`, how it ended (`ready`, `partial`, `failed`, `timeout`, `canceled`, `needs-authorization`), the summary or the reason, the time |
| `failure` | a review or a consolidation failed | which part (`what`), the reason, the model it failed on, and until when that part rests (`restUntil`) when the failure made it rest |
| `switch` | the person turned the brain on or off | `to`: `on` or `off` |

An item is one thing the work tried: `save`, `supersede`, `correct`, `guide` or `merge`, with how it
ended. `done`; `kept`, when the memory already had it; or `refused`, with the reason the plugin's own
check gave (`why`). The outcome is read from the result `applyReview` and `applyConsolidation` already
return for each item (`outcomeOf`). A superseded fact is named by what it said, read from the memory
just before the review is applied; a merge names the facts it replaced.

**For the person only.** The journal is never read back into a prompt: it costs no token and changes
nothing the brain or the bot does. Writing it happens aside: a journal that cannot be written is a
notice, and the work goes on. It holds what the memory holds (what the person said, what the bot got
wrong), in the same folder and with the same file mode.

**The route.** `GET /api/open-bots/brain?session=<id>` answers only for a conversation that is a
bot's: the bot, what its brain is doing now (`status`: working, reviewing, how many of that
conversation's exchanges wait, the tasks running, the review's cadence, and the rest of each part)
and a page of the journal, newest first, with `more` and the moment it begins (`since`).
`before=<entry id>` gives the page before that entry; `limit` up to 100. The list of bots carries
`brainAt`, the moment each bot's journal last grew, so the screen reads again without asking on a
timer for that.

**The screen.** A "Cérebro" tab in the bot's conversation, after "Voz" (`conversation.view`, the
slot the Harness's own "Trajectory" uses). The header was measured too full for a panel (2026-11-25,
at 1,320 and 375 px), and the Harness hands `openView` only to a view, not to a header action. The
tab is a log, not a dashboard: one sentence about now, then one line per piece of work, grouped by
day, in words ("Revisou 3 falas: guardou 1 fato, corrigiu 1 resposta e teve 1 sugestão barrada.");
a line that changed nothing is quieter, one that went wrong carries the warning colour and says so
in words. A line opens its proof under it: each item with its label, its text and what surrounds it
(topic, what was wrong and what is right, the proof, the reason a suggestion was barred), then the
model and the time. The brain icon in the header and in the column stays what it was, the sign that
the brain works now.

**In a conversation that is not a bot's** the tab is there too, as "Voz" is (a view is registered for
every conversation), and says the conversation has no brain.

**The model that did the work in place of the chosen one** shows under the line ("feito com o modelo
do bot, porque … falhou"), and a switch by the person is a line of its own.

**What it does not show.** What the brain did before 0.2.9 (the memory still marks those facts with
the brain's origin); the steps inside a task (the Harness already shows a task as a subagent of the
conversation, in the header and in the chat); and the board as it stands now.

## On and off

Since 0.2.10 (2026-11-25), the person turns a bot's brain off and on. Until then every bot had a
brain, always. The request came with the direction of the same day (a brain that follows the bot's
work more closely, and costs more): sometimes the person wants to work with the bot alone.

- **What off means.** The brain reads nothing and calls no model: the exchanges are not kept, no
  review and no consolidation run, and `cerebro_tarefa` is refused with a sentence that sends the bot
  to its own tools. What waited for a review is let go. A review or a task already running ends by
  itself, and a task still delivers its result. The board is not sent, since nobody keeps it up to
  date; the bot's context says in one line that the brain is off by the person's choice, so the bot
  does not hand tasks over and can explain if asked.
- **It is the bot's,** in every one of its conversations, kept in the registration as
  `brainMode` (`'off'`, or `null` for on). A word and not a flag: the levels of presence the
  direction plans go in the same field. It applies at once, with no new conversation.
- **On again:** only what is said from then on is reviewed.
- **The control** is on the "Cérebro" tab, next to its title: two buttons, "Ligado" and "Desligado",
  with the chosen one pressed. Under them, the sentence about now says the brain is off, the review's
  cadence is left out, and one line gives the scope ("Vale para este bot, em todas as conversas
  dele"). Where the person reads about the brain is where they turn it off, and the tab has room for
  the levels of presence the direction plans. The journal gets a line each time the person switches.
- **In the header,** the seat of the brain-at-work sign shows a still, struck brain while the brain
  is off, saying where to turn it on. It takes the room the working sign already takes, never both.
- **Why not the composer's tool row.** It was built there first and measured on `dsh web`
  (2026-11-25, 320 to 1,320 px): a control of one icon, 28 px, made the Harness fold the model's name
  into an icon in a row of 712 px, and at 320 px pushed the model selector and the send button off
  the screen. The row looked free (37 to 231 px between the folder and the model), but the Harness
  folds the model's name before that room runs out. The header was already measured too full
  ([the journal](#the-journal)).
- **The route:** the action `setBrainMode` with `id` and `mode` (`on` or `off`); `brainMode` on each
  bot of the list and `status.off` on the brain route.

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

| | Review | Consolidation | Task |
|---|---|---|---|
| Time | 60 seconds | 5 minutes | 5 minutes |
| Tokens | 8,000 | 16,000 | the model's |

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
- **A model that fails the work** falls back too (since 0.2.10; maintainer, 2026-11-25: "an error in
  the brain because of its model: use the bot's"). The configuration check above passes for a model
  whose provider then refuses the call. In use that day, a brain model with no balance at its
  provider (`402`) failed every review and nothing fell back, and the review rested. Now, when the
  model chosen for the brain fails a review or a consolidation (the call, or the format after the
  second chance), the bot's own model does that same work in the same pause, and the journal entry
  says so (`insteadOf`). The chosen model then rests for 10 minutes, in which the bot's model is
  asked directly, and is tried again afterwards. A task that ends in error on the chosen model sends
  the next piece of work to the bot's model the same way; the task itself is not run again. The bot
  is told once per reason, as before, and the note leaves when the chosen model does a piece of work
  again. With the brain on the bot's own model there is nothing to fall
  back to.
- **Two failures in a row** rest that part for 10 minutes, in all the bot's conversations, with two
  separate counts. Two failed tasks (an error, a timeout) rest the tasks: the bot's context says the
  brain is down, and the bot does everything itself. Two failed reviews (an error, or no JSON object
  even after the second chance) rest the review only: the bot's context says so, and the tasks go on.
  A successful piece of work clears its count.

## Known limits

- **No lock on what a child runs** (since slice 1, accepted by the maintainer). In the Auto and
  Full access permission modes, a task has the shell, scheduling and paid tools within
  reach, with no page budget; only its prompt keeps it to its work. A page it reads could carry
  instructions.
- **`superar` and `memoria_esquecer` mark a fact as superseded**, also a user fact that every bot
  reads; they never delete, and writing "ativo" in the file brings the fact back.
- **A correction arrives after the person read the error:** it is the bot's next line.
- **The consolidation reads the facts, not the conversations:** when two facts disagree, the newer
  holds, and what the person said in a conversation that never became a fact does not count. A fact
  the bot writes during the call is not part of it and stays as written.
- **Models that do not follow the review's format:** on Router Hub (2026-11-12), Qwen 3.8 Max
  Uncensored and GLM 5.3 Flash Uncensored answer with a persona the provider injects ("[KANHA]"),
  ignoring the system prompt, and DeepSeek V4 Pro Uncensored answered as the bot. With one of them
  chosen for the brain, the bot's own model does the work ([model and fallback](#model-and-fallback));
  with one of them as the bot's model too, the review rests and the bot is told. Kimi K3.1 Pro Uncensored and the abliterated
  DeepSeek V4.1 Flash 1017 and GLM 5.3 Flash returned the object.
- **Voice:** in a live voice conversation, a note can arrive after the person already asked.

## Planned

- **A meeting record** written by the brain at the end of a guided session, and memory kept apart
  from session notes, so "can we continue the session?" has something to continue from.
- **Tools per bot:** a short list for end-user bots, without developer tools.
