# The brain

Each bot has two layers. The **conversation** is the bot itself: persona, memory, the only one
that talks to the person. The **brain** is a hidden subagent with no persona that follows the
conversation, works ahead (searching, reading) and runs the tasks the conversation hands it. It
feeds only the conversation, through notes on a **board**, and never talks to the person. By
default both layers use the bot's model. This document describes the design as of plugin version
0.1.0 on DeepSeek Harness 0.2.1-rc.3; the code is in `src/host/brain.js` and `src/host/board.js`.

**Contents:** [the idea](#the-idea) · [design decisions](#design-decisions) ·
[how an exchange flows](#how-an-exchange-flows) · [triage](#triage) ·
[the resident brain](#the-resident-brain) · [the board](#the-board) ·
[tasks on request](#tasks-on-request) · [guiding roles](#guiding-roles) ·
[tools and containment](#tools-and-containment) · [budgets](#budgets) ·
[model and fallback](#model-and-fallback) · [known limits](#known-limits) · [planned](#planned)

## The idea

The research name for this design is *Talker-Reasoner* ([Google DeepMind,
2024-10-10](https://arxiv.org/abs/2410.08328)): a reasoner runs alongside each turn and updates a
sheet that the talker reads. The gain is in waiting, not in intelligence: the conversation is
never held while the work runs. With the same model in both layers, the first word does not come
sooner; that only changes with a faster model in the conversation.

The brain is a separate agent, not the conversation thinking harder: a Harness conversation has a
single driver at a time, and work done inside it would hold the person while it runs and fill the
history with the steps of the search.

## Design decisions

1. **The brain is active.** It follows every exchange and feeds the conversation through the
   board, without waiting to be asked. Tasks on request remain for what the person asks
   explicitly.
2. **It starts through the official path:** `ctx.subagents.startActivation` with
   `provider: 'spawn'`, a child id reserved by the plugin, the model in `agentOptions` and
   `delivery: 'caller'`. With `'parent'`, the Harness's settlement notice is lost if the bot's
   conversation is reopened in the middle (`notifySettlement` in `dsh-subagent` 0.2.1-rc.3); with
   `'caller'`, the plugin delivers.
3. **It gets its own prompt and tools** when the child is created (`agent/created`): a complete
   system prompt section in place of the inherited coding-agent prompt, and only the tools of its
   job (see [tools and containment](#tools-and-containment)). Nothing appears in the Harness's
   mode selector.
4. **It shares the bot's memory.** It receives the memory the conversation receives and may save
   facts to it, with its own origin (`cerebro`), checking for a similar fact first.
5. **The board is short and replaced, not accumulated.** One note per subject; a note whose
   subject left the conversation is erased. The bot uses the board as things it knows, never
   naming the brain or the board, and brings a note up only when the subject calls for it.
6. **Without a request, the brain only reads, searches, writes notes and saves memory.** Anything
   with an effect outside the bot (files, messages, credits, accounts) needs a task and the
   person's "yes".
7. **Reins that inform.** The model gets the state, a format that only fits its role, and clear
   criteria, and decides. Hard stops only where an error is costly (money, effects outside the
   bot, endless loops). The design is mature when different models pass the same scripts; if only
   one passes, the defect is still in the design.
8. **Nothing to configure.** A new bot gets a brain on its own model.
9. **The brain is a gain, not a dependency.** If it fails, the bot carries on alone, doing tasks
   with its own tools, and the plugin retries later (see [model and fallback](#model-and-fallback)).
10. **Model changes never happen mid-conversation.** A model chosen for the brain applies to its
    next piece of work; nothing changes a model or its reasoning in the middle of a conversation.

## How an exchange flows

1. **Listen.** The plugin follows the bot's conversation through `session/event` and keeps the
   person's last message and the bot's answer. Harness blocks that arrive as user messages
   (runtime and time context), the brain's own results and messages from other bots are not the
   person.
2. **Close the exchange.** When the conversation goes idle (`agent/status`), the exchange
   (`Pessoa: … / Bot: …`, each side clipped to 1,500 characters) joins the last 10 kept, and the
   conversation's exchange counter goes up.
3. **Route it.**
   - With a resident brain alive (or being born), the exchange goes to it (see
     [the resident brain](#the-resident-brain)).
   - With a triage running, it waits and goes with the next one.
   - Otherwise, a [triage](#triage) decides whether a brain should start.
   - The exchange in which the bot handed a task to the brain does not open a brain by itself: the
     task already covers the subject.
4. **Deliver.** The board's notes reach the conversation as dynamic context
   (`ctx.systemPrompt.context`, re-read before each model step), never as a chat message, so the
   conversation is not woken up.

## Triage

A short call to the model, with no session and no child, at the lowest reasoning effort the model
offers (`ctx.llm.prepareCall`): does this exchange need any work? It receives the same input as
the brain (the bot's role and method, memory, board with the age of each technique, searches done,
recent exchanges and the new one) and answers "sim" or "não". It uses the brain's chosen model, or
the model the conversation used in its last request.

- **Criteria:** research what serves the subject at hand and is not yet on the board (a plan with
  a date, a trip, a purchase being decided, a question that needs current data); save a lasting
  fact not yet in memory; for guiding roles, something new to work with that no technique on the
  board serves.
- **Unclear answer:** the brain starts and decides itself.
- **Limits:** 20 seconds and 2,000 tokens; a failed triage counts as a brain failure, a full
  subagent pool does not.

Measured with the 23 exchanges of a therapy test session: the triage started a brain in 9 of them
without the age of each technique on the board, and in 6 with it.

## The resident brain

Once the triage says yes, one brain starts for the conversation and stays. When it finishes what
fits an exchange, it calls the `aguardar_troca` tool ("wait for the exchange") with the number of
the last exchange it received; the tool returns the next exchange when it arrives, as short text:
the new exchange or exchanges, the board with the age of each technique, the searches left, and
the memory only when it changed. Exchanges that arrive while it works go together in the next
delivery.

**Why the wait is inside a tool.** Read in the code of `dsh-subagent` 0.2.1-rc.3:
- a child that stops working, with nothing queued, is closed by the Harness on its own
  (`watchLocalSettlement`);
- a closed child can only come back through `sendMessage`, which resumes it from disk
  (`coldResume`) with delivery `'parent'`; when it finishes, the Harness sends a "finished" notice
  to the bot's conversation (`notifySettlement`) and wakes it. The bot would answer an internal
  notice.

Waiting inside `aguardar_troca`, the child never stops, the delivery stays the plugin's
(`'caller'`), and nothing reaches the bot's conversation. A tool without `timeoutMs` has no
deadline in the Harness (`dsh-tool-call-timeout-policy`).

**Why the exchange number.** The Harness's `dsh-repeat-tool-reminder` warns a model on the 3rd,
5th and 8th consecutive call with identical arguments ("try a different approach"). Without an
argument that changes, a waiting brain was nudged into redoing a search a task was already doing.

**Renewal.** The resident leaves:
- after 30 exchanges (so its context does not grow without end), or 20 minutes without one: the
  wait returns "encerre agora" (stop now), and it has 2 minutes to finish before being stopped;
- at once, when the bot's conversation changes, the plugin unloads, or the brain is down;
- when it answers without calling `aguardar_troca`.

The next one starts through the triage, with the board and memory that remain. Tasks on request
always run in a child of their own.

Measured in a test session: one brain in 10 exchanges, where one brain per exchange used to start
in 15 of 17.

## The board

Notes have fields, not free text: in early trials, free text let the brain write conversation
orders ("we have asked for the story 5 times"); in the format, only the role of each note fits.

| Kind | Tool | Fields | The bot |
|---|---|---|---|
| Fact | `nota_escrever` | subject, fact (exact names, numbers, dates), source | may tell it, as something it went to check |
| Conduct | `conducao_escrever` | technique, when to use it, how to apply it, source | applies it in its own words; never tells it or says where it came from |

- **Limits:** each block up to about 1,500 characters; each note up to 600. A full fact block
  refuses the note and lists what is there, with the size of each note.
- **Techniques in rotation:** the conduct block keeps the 3 most recent; a new or rewritten one
  goes to the end and the oldest leaves, with a message to the brain stating the limit.
- **Age:** the brain and the triage see "escrita há N falas" (written N exchanges ago) on each
  technique; the bot does not.
- **No ready-made lines:** a conduct note with "Ex.:", "exemplo de fala" or a quoted line of four
  words or more is refused with the reason. Quoting the person's own words is allowed. In a test
  session, a sample line in a note was repeated word for word and the session turned into a
  script.
- **One subject, other words:** "weather in Curitiba" and "Saturday weather in Curitiba" fall on
  the same note, to write and to erase (`nota_apagar` erases both kinds).
- **Per conversation:** the board belongs to the conversation it was written in; a new conversation
  starts empty, and a brain from an earlier conversation cannot touch it.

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
The result enters the bot's current conversation as a message with its own source
(`open-bots-cerebro`), with the next step for each state, and says when the task was asked in an
earlier conversation. A failed task never tells the bot to do it alone. `cerebro_cancelar` stops a
task of the same bot. Each bot runs at most 3 tasks at a time.

## Guiding roles

When a bot plays a guiding role (therapist, teacher, coach, mentor), by its registration or because
the person asked in the conversation, the brain also leaves conduct notes: the approach for what
the person brought, the right exercise for their level, care with a sign that showed up. The
technique follows the bot's own approach (its `metodo` field). A technique on the board holds until
the conversation turns; rhythm is technique too (if the bot has only been asking, the technique of
the moment is to give back, explain or propose); a complaint about the bot's way asks for an
adjustment, not an interpretation. Voice adjustments (volume, speed) are not technique.

The bot's persona carries the shared layer of anyone who guides a person: alternate asking and
giving, adjust when the person complains instead of defending the method, give each meeting a
beginning, a middle and an end, and never mention the brain unless asked.

## Tools and containment

| Brain | Tools |
|---|---|
| Active (resident) | `web_search`, `web_fetch`, the board and memory tools, `aguardar_troca` |
| Task | the above without `aguardar_troca`, plus `read`, `glob`, `grep`, `read_image`, `structured_output` |

Both may also use `run_code`, the transport of the Harness's programmatic tool-calling mode.

Every other tool is hidden by name with `tools.restrict({ deny })`, recomputed before each step
(`agent/pre-step`) and when tools change (`tools/change`), because the agent's mode mounts some
tools after the child is born. A name the Harness does not accept is dropped and the restriction
retried once. A guard at execution refuses anything outside the list, as a second net.

## Budgets

| | Active brain | Task |
|---|---|---|
| Searches per piece of work | 3 | 8 |
| Pages read per piece of work | 4 | 15 |
| Time per piece of work | 2 minutes | 5 minutes |

For the resident, a piece of work is one exchange; waiting does not count. The conversation has a
search budget of 15 that the brain sees ("Restam N de 15"), and a hard ceiling of 25 that only
stops a loop. A search call with several queries counts once for the piece of work and once per
query for the conversation.

## Model and fallback

- **Which model:** the brain model in the bot's registration (changed by asking the bot), else the
  `cerebro` setting, else the bot's own model.
- **A model that does not answer** (`resolveCallConfig` fails) falls back to the bot's model, with
  one note to the bot per reason.
- **Two failures in a row** (an error, a timeout, a failed triage) rest the brain for 10 minutes;
  the bot's context says the brain is down, and the bot does everything itself. A successful piece
  of work clears the count.

## Known limits

- **Hosts that wait for subagents.** Headless runs (`dsh-headless`), goals
  (`dsh-goal-round-driver`), the SDK's `wait` (`dsh-sdk-jsonrpc-server`) and ACP (`dsh-acp`) call
  `waitForChildren` and would wait for a resident brain until it leaves (up to 20 minutes). Bot
  conversations are meant for the Desktop and `dsh web`.
- **The brain's card stays open** in the conversation's subagent list while it waits
  ("1 subagent running").
- **Voice:** in a live voice conversation, a note can arrive after the person already asked.

## Planned

- **A meeting record** written by the brain at the end of a guided session, and memory kept apart
  from session notes, so "can we continue the session?" has something to continue from.
- **Tools per bot:** a short list for end-user bots, without developer tools.
