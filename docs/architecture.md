# Architecture of dsh-open-bots

`dsh-open-bots` is a plugin for DeepSeek Harness that creates lasting bots. A bot is a record (name, title, role, method, appearance, voice, model, permission mode) plus a real Harness conversation, and it keeps its persona and memory in Markdown files that the user can read and correct. A leader bot exists from the first start, and any bot can create another when the user asks. A bot maintains itself through `bot_*` tools that exist only in its own conversation: it changes its name, photo, persona and memory when the user asks, and the change shows in the interface at once. The package has two parts: the Host part (roster, memory, tools, model, permission, bot-to-bot messages, voice, the interface routes) and the Client part (the "Bots" panel, the bot's photo in the conversation, the "Listen" button and the live voice tab). It uses only official Harness extension points, with no patch to the core, the search, the compaction or the interface classes, and it is built so that a Harness update disables at most one module instead of breaking the plugin or the bots' data.

**Contents:** [1. Overview](#1-overview) · [2. Modules](#2-modules) · [3. Data and folders](#3-data-and-folders) · [4. Flows](#4-flows) · [5. Interface and live updates](#5-interface-and-live-updates) · [6. Prompt and cache](#6-prompt-and-cache) · [7. Bot tools](#7-bot-tools) · [8. Security rules](#8-security-rules) · [9. Harness update rules](#9-harness-update-rules) · [10. Package, systems and tests](#10-package-systems-and-tests) · [11. Planned work and open points](#11-planned-work-and-open-points)

> **Scope and conventions.**
> - This document describes the plugin as built in versions 0.0.1 to 0.0.27 (released together as 0.1.0), checked against the code on 2026-11-03. Anything not built is marked **Planned**.
> - Harness facts come from reading the code of DeepSeek Harness 0.2.1-rc.3 on 2026-10-30, plus a throwaway prototype run on `dsh web` on 2026-10-31 to prove with the app running what the reading did not settle. A fact with another version or date says so on its line. DS Bot (Apache-2.0) was read at 0.2.4 as a reference for building lasting bots on the Harness.
> - **Language of the runtime.** The interface labels, the persona rules, the tool descriptions and the tool messages are in Brazilian Portuguese for now. This document quotes them in backticks in Portuguese, with a short English gloss. Names of files, folders, tool parameters and stored markers are also Portuguese; the first mention carries a gloss.
> - Per-file responsibilities are in [src/host/README.md](../src/host/README.md). The design of memory and of live voice are in [memory.md](memory.md) and [voice-mode.md](voice-mode.md). The brain, a hidden subagent behind each bot, left in 0.3.0 (2026-12-01); its design is in the Git history (`docs/brain.md`).

## 1. Overview

```text
 Interface (Client part)                      Harness (Host process)
 ┌────────────────────────┐                   ┌──────────────────────────────────────┐
 │ "Bots" panel           │ openSession(id)   │ bot conversation (agent)             │
 │ (sidebar.panellist)    │──────────────────▶│  + the bot's persona in the prompt   │
 │ "Voz" tab, "Ouvir"     │                   │  + bot_* tools, only in this scope   │
 │ button (conversation)  │                   └──────────────────┬───────────────────┘
 └───────────┬────────────┘                                      │ uses
             │ plugin routes on the official /api                ▼
             ▼                                   ┌──────────────────────────────────────┐
 ┌──────────────────────────────────────────┐    │ official Harness services             │
 │ Host part of dsh-open-bots               │───▶│ sessionController · systemPrompt      │
 │ roster · memory · tools · model ·        │    │ tools · storageDomain · agents ·      │
 │ messages · voice · media · api           │    │ subagents · llm · credentials · ...   │
 └──────────────────┬───────────────────────┘    └──────────────────────────────────────┘
                    │ reads and writes
                    ▼
        <DSH_HOME>/open-bots/   persona and record in Markdown, history, work folder
```

- **A bot is a record plus a conversation.** The record says who the bot is and which conversation is current. The conversation is an ordinary Harness conversation, created by the plugin. Starting a new conversation does not change the bot.
- **The plugin recognizes a bot's conversation** when it is born or reopened (event `agent/created`): the conversation id is in the roster. The roster then hands the agent to a scope registry (`shared.scopes`), and every other module installs its own pieces in that conversation's scope: the persona, the dynamic contexts, the `bot_*` tools, the skills and the failure listener. Each install returns how to undo it; the registry undoes it when the conversation closes (`agent/disposed`), when the bot is deleted or when the module is unmounted. An install that fails does not stop the others.
- **Ordinary conversations do not change.** No tool, prompt section or context is registered globally. The one exception is the planned media strip ([media.md](media.md)): interface only, in every conversation, at the maintainer's request (2026-11-09).
- **Official APIs only.** No change to the Harness application, and nothing imported from the internals of the Client packages.
- **The Host part runs inside the Harness process.** All bots share it, so delivery between bots is a direct call (see [Bot talks to bot](#bot-talks-to-bot)).

## 2. Modules

Everything is one npm package ([package](#package)) with two entry points: the Host part (`index.js`) and the Client part (`client.js`). Inside the Host part, each module is its own sub-plugin with its own `inject`, mounted by [index.js](../index.js) in the order below. If a Harness service is missing or changes in an update, only the modules that need it wait, and the status says which service is missing ([Harness update rules](#9-harness-update-rules)). The Client part is a single script. For the user it is all one plugin; the division is internal.

Module states are `esperando` ("waiting": a service is missing), `ativo` ("active") and `inativo` ("inactive": unmounted).

| Module | Responsibility | `inject` |
|---|---|---|
| `roster` | Leader bot on the first open; create, list, switch the leader, new conversation, delete; keep the conversation title equal to the bot's name; recognize bot conversations | `agents`, `sessionController`, `storageDomain` |
| `archive` | Archive the conversations of a deleted bot, and the untouched conversation a chosen folder replaces, through the official route. A separate module so the roster does not depend on the workspace registry | `workspaceRegistry` |
| `sessionLog` | Read the stored log of a conversation that is not loaded (its folder and its history), for the roster. A separate module so the roster does not depend on the session query service | `sessionQuery` |
| `model` | Apply a bot's model and effort, give the user's default back to the profile after each switch, follow the default for bots that went back to it, check on open that each bot's model is still in the catalog | `sessionController`, `agentDefaultModel`, `llm` |
| `prompt` | The persona in the `deployment:persona-prefix` slot and the memory context, only in the bot's conversation, with no interpolation | `agents`, `systemPrompt` |
| `memory` | Two-layer memory (persona and record), the per-turn memory context, saving with secret filtering, search, migration of the pre-0.0.20 profile, hand-edit rereads, and registering the bot's skill files in its scope | none |
| `tools` | The `bot_*` tools, in the scope of the bot's conversation | `agents`, `tools` |
| `messages` | Bot-to-bot: asking through a work conversation of the asked bot, notices, the two limits of talk between bots, introductions | `agents`, `sessionController`, `subagents` |
| `meeting` | Groups of bots ("rooms" in the code): each member's own conversation per group, turns (speak or pass), brakes, interruption, and deleting a group or a member ([Groups](#groups)). The data lives in `rooms.js` | `agents`, `sessionController` |
| `failures` | Model errors reported to the bots; plugin notices for the leader | `agents`, `systemPrompt` |
| `streamErrors` | A provider that cuts a reply with its own error (after output, before token usage, no HTTP status), and a tool call the model wrote with arguments that are not valid JSON, get a retryable code, so the Harness retries instead of ending the turn; every conversation | `llm` |
| `permission` | Permission mode per bot and the "yes" on the official approval screen | `agents`, `sessionController`, `permissionPresets`, `approval` |
| `appearance` | The bot's photo: from a file, a data URL or an image sent in the conversation, shrunk by the Harness | `attachments` |
| `preview` | The beginning of each bot's last message, for the panel list | `agents` |
| `voice` | Dictation through the user's own speech provider; the "Voice input" recognizers; key pasting and testing | `speechToText`, `credentials` |
| `speech` | Each bot's voice, the cast, the audio of each reply for "Listen", voice search and creation | `credentials`, `sessionQuery` |
| `voiceMode` | The live voice conversation: switch the mode on and off, single-use tokens, the mode's instructions | `credentials` |
| `media` | A turn's local images and videos, read from the log, and their bytes with byte ranges, in every conversation ([design](media.md)) | `sessionQuery` |
| `api` | The plugin's routes on the official `/api` | `connection` |

Supporting files (not mounted as modules): `storage.js` (storage adapter), `scopes.js` (scope registry), `status.js` (module state), `files.js` (atomic file access), `persona.js` (persona text), `facts.js` (fact format and rules), `said.js` (what the person said, from the log), `identity.js` (identity changes and history), `live.js` (reopening a stopped conversation), `pulse.js` (the change signal for the interface), `delivery.js` (voice delivery direction as data) and `voice-providers.js` (the provider list as data).

The Client part (`client.js`, `inject`: `slots`, `sessions`, `uiWorkspace`) draws the "Bots" panel, the bot's photo in the conversation list and header, the "New conversation" button, the "Listen" button, the "Voz" ("Voice") tab and the voice section of the plugin settings. See [Interface and live updates](#5-interface-and-live-updates).

Not built (**Planned**): routines, recipes, a "Bot" tab, an appearance selector in the conversation, the usage skill, per-bot filtering of MCP tools. See [Planned work and open points](#11-planned-work-and-open-points).

## 3. Data and folders

### Where each piece lives

| Data | Where | Why |
|---|---|---|
| Bot records: id, name, title, description, role, method (`metodo`), leader flag, model, `modelPinned`, appearance (shape, color, emoji, photo file name), voice, voice-mode mark, permission mode, last-message preview, current conversation and earlier ones | `ctx.storageDomain`, domain `open_bots` (the storage accepts only lowercase letters, digits and `_` in the name), table `bots`, plus the general state `{ leaderCreated }`. Format version 1. Own validators in place of `zod`: the domain only calls `parse` and `safeParse` (checked in 0.2.1-rc.3 and 0.2.2-alpha.2) | Validated and durable, outside the conversation history |
| The bot's persona (identity rules and fixed conduct) | `bots/<id>/persona.md` | Text the user can read and correct |
| The persona of the user side, shared by all bots | `usuario/persona.md` ("user"), edited by hand (the 0.0.20 migration also writes to it) | Same |
| The record: facts with date, origin, subject and status | `registro/<topic>.md` ("record"), under `bots/<id>/` for the bot's scope and under `usuario/` for the shared scope | Read by topic and searched by words |
| The bot's skills | `bots/<id>/skills/<name>.md` | Same format as ordinary skills (optional frontmatter with `description`). When the conversation opens, the plugin registers them in its scope |
| Approval policy and sandbox mode of the bot | In the bot's conversation, kept by the Harness. The roster keeps only the mode name | The Harness already keeps it per conversation and restores it on restart |
| The bot's photo | `bots/<id>/fotos/foto-<version>.<ext>` ("photos"); the roster keeps only the file name | Thumbnail of at most 256 px and 120 KB made by the Harness attachment service, plus the large version `foto-<version>-grande.<ext>` (the Harness's own normalized copy, up to 2048 × 2048 px and 4 MB) for the voice screen; the earlier ones stay, so undo only points back at them |
| History of the changes a bot made to itself | `bots/<id>/historico.jsonl` ("history") | Lets the user undo them |
| What happened outside each bot's own conversation | `registros.json` (`outside.js`, 2026-12-08): one record per interaction that ended elsewhere and per side (`pedido:<number>:para` for the bot that worked, `pedido:<number>:de` for the bot that asked from inside a work or group conversation), with its flow, its text (a header saying it is a record and asks for nothing, the flow, the request and the answer cut at 1,500 characters each) and the conversations it was delivered to; 60 per bot, 14 days | Before, a bot's own conversation knew of its work for other bots only through a context read at each turn, cut at 900 characters and gone after 24 hours, and never of a request it made from inside another conversation; asked by the person, it could not tell. The record enters the history of the bot's own current conversation with `agent.inject` (source `open-bots-registro`, which is neither the person nor a bot's question: who asked for the turn and the memory search do not change), so it opens no turn and is read with the person's next line. `inject` leaves a message waiting in the inbox of a stopped conversation and the Harness may discard what waits there, so a record stays owed until `agent/inbox/claimed` says it entered a turn, and is offered again when the conversation reopens, after `agent/inbox/discarded` (three times in a row at most) and at each turn end; at most 8 wait at once, oldest first. A new chat of the same bot gets the records of the last 24 hours (6 at most) once. The context `open-bots:trabalho` keeps only what is running now. Proof and limits: [`voice-fluid-plan.md`](voice-fluid-plan.md), MT-96 |
| Requests between bots, running and lately ended | `pedidos.v2.json` (the requests ledger, `ledger.js`): for each request its number, work conversation, who asked, from which conversation and turn, to whom, the request summarized and its start, when, its state and, while it runs, its owner (the instance of the module and its process); for an ended one, the outcome and the start of the answer; and the last number used. `pedidos.json`, the format up to 0.5.9, only follows the last number | So every request ends once, also across a restart or two processes on the same folder, and the screen and each bot see them ([Bot talks to bot](#bot-talks-to-bot)) |
| Working files | `bots/<id>/trabalho/` ("work", with `bots/<id>/trabalho/tmp/` prepared for scratch files), the `cwd` of the bot's conversation unless the person chose a folder for it ([bots-only.md, Folder](bots-only.md#folder)) | Separates what belongs to the bot itself and its throwaway scratch files (`tmp/`) from shared project folders |
| Marker that dictation chose its recognizer once | `ditado.json` ("dictation"), in the data root | See [Voice](#voice) |

Planned, same domain: routines (the `schedule` service has no pause, so the definition has to live in the plugin), rooms (members and conversation) and per-bot "always allow" rules.

### Folders

The Harness has no official data folder for plugins. The root is `DSH_HOME`, or `~/.dsh` when the variable is not set, built with `os.homedir` and `path` (as DS Bot does), so it holds on Windows and macOS. The `home` setting overrides the data folder.

```text
<DSH_HOME>/open-bots/
  ditado.json
  usuario/                          shared by all bots
    persona.md
    perfil.md                       legacy profile, emptied by the 0.0.20 migration
    registro/<topic>.md
  bots/<id>/                        id is "b" followed by 12 hex characters
    persona.md
    perfil.md                       legacy profile (with a .bak copy after the migration)
    registro/<topic>.md             also registro/perfil.md, the facts of the "perfil" layer
    registro/corpo/<fact id>.md     the whole text of a fact longer than a line
    skills/<name>.md
    historico.jsonl
    fotos/foto-<version>.<ext>
    trabalho/
      tmp/                            scratch payloads and throwaway files
  salas/<id>.json                   a group: name, members, thread, reading points, each member's conversation
```

### Writing, photos and hand edits

- **Every write** of persona, record, skill, photo and history goes through the Harness `dsh-atomic-write`.
  - The file is swapped whole at once, never half written. Files are created with mode `0600`.
  - The lock creates a `.lock` file next to the target and, unlike the atomic write, does not create the folder (seen on 2026-10-31), so the plugin creates the folder first.
  - A lock keeps two simultaneous writes, such as two bots writing to the user's shared memory, from erasing each other, even across processes.
  - Read-modify-write (`files.update`) happens under the same lock.
- **File names that come from a bot**, such as record topics, are normalized to be valid on Windows and macOS: no `<>:"/\|?*` or control characters, no reserved Windows names (`CON`, `NUL`...), at most 60 characters, no trailing dot, space or hyphen. An empty topic becomes `geral` ("general").
- **The photo**, from any source (a local file, a data URL or an image sent in the conversation), goes through the Harness attachment service.
  - `saveImage` stores and normalizes it. `readImageRequest` makes the thumbnail (longest edge 256 px, at most 120 KB) with the Harness's own encoder, so the plugin has no image library (seen on 2026-10-31). Asked at the normalized size, it returns the normalized copy as it is (quality 85), which the plugin keeps as the large photo (2026-11-11).
  - Accepted: PNG, JPEG, WebP, GIF, detected from the first bytes, source file up to 20 MiB. A link or a network path is refused; so is a relative path.
  - The extension follows the media type the Harness returns. The file name carries a version, so a new photo changes the address.
- **The photo reaches the interface** through the official `/api/file?path=` route, which already serves local files (`private, no-store`). The bot list carries the address ready.
- **The parts of the persona.** <a id="the-parts-of-the-persona"></a>`persona.md` stays one text file. A line `## <title>` with one of four titles opens a part, and each part has its own room (0.2.6):

  | Part | Title in the file | Room | What goes in it |
  |---|---|---|---|
  | `quem` | `## Quem eu sou` | 1,500 | Who the bot is: age, temperament, values, opinion |
  | `fala` | `## Como eu falo` | 1,000 | The way of speaking, and what it never says |
  | `situacoes` | `## O que eu faço em cada situação` | 3,000 | One line for each situation of a conversation |
  | `trabalho` | `## Meu trabalho` | 4,000 | The procedures of the bot's job |
  | `livre` | (text before the first known title) | 4,000 | The whole persona of a bot written before the parts existed |

  - Titles are matched without accents or case. Any other `##` title is text of the part it is in. The same title twice joins.
  - The prompt carries the free text first and then the parts in the order above, whatever the order in the file. A part over its room is cut on its own, with a note naming it, so a long list of procedures never pushes out who the bot is. A persona with no known title goes into the prompt exactly as before.
  - The settings card shows one field for each part (and the free text, only for a bot that has it), with the size and one button that saves what changed (`persona` and `setPersonaPart` actions; a saved part goes into the history and `bot_undo` undoes it). Until 0.2.6 the persona was nowhere on the screen.
  - `bot_profile_update` keeps working by passage; a new text that starts with a title of a part goes into that part, and a full free text says so instead of only asking for a summary.
  - **Why (pilot of 2026-11-25, `verification/2026-11-25-persona-pilot.md`):** a persona of one sentence made a bot act like a person in 25% of the replies; written by situation, in 81% to 89%. Sections against running text made no measurable difference to the model. The parts exist for whoever writes and maintains the persona, and so that the important text is never the one cut.
  - **Known limit:** if the bot changes its persona while the card is open, the card shows the earlier text until it is opened again.
- **Hand edits.** The user can correct `persona.md` and `registro/` by hand. On each step the plugin checks only the modification date and size of these files, which is cheap, and rereads what changed.

### The fact

One line per fact, with a short id, a date and the fields judgment needs, so that `bot_memory_forget` finds it and the user can read it:

```markdown
- [2026-10-31] Prefers short answers. (f-3k9q2a1b; origem c-1a2b3c4d; assunto estilo; ativo)
```

| Marker | Meaning |
|---|---|
| `f-` + 8 characters | The fact id |
| `origem` ("origin") | The conversation that saved it (`c-` and the first 8 characters of the conversation id); `migrado` ("migrated") for a line from before 0.0.20 |
| `assunto` ("subject") | The axis of the fact, one or two words, used to compare similar facts |
| `ativo` or `superado` | Active or superseded; superseded facts are neither delivered nor searched |

- **Sizes:** a fact's line up to 400 characters, and a topic has no size; neither refuses a save: a longer text is kept whole in `registro/corpo/<id>.md` with its beginning on the line, and nothing tidies a topic that grows ([memory.md](memory.md)). Left by versions before 0.3.0 and no longer read: `registro/arquivo/`, `consolidacao.json` and `cerebro.jsonl`. **Limits:** the bot's persona up to 4,000 and the user's up to 2,000 (they go on every step). A persona above its limit is clipped in the prompt with a note, and `bot_profile_update` refuses to grow past 4,000.
- **Identity field limits:** name 60, title 80, description 500, role 80, method 300.
- **Repeats.** A fact with exactly the same text as an active one in the same file is never saved twice; the tool returns the existing id. A *similar* fact (the same subject, or at least two meaningful words in common and 60% of the smaller fact's words) is returned as a warning instead of being saved, and calling again with the same text skips the warning and saves it. The rule is to inform, not to lock.
- **Secret filter.** The text is refused if it has a known key format (`sk-`, `nvapi-`, `hf_`, `gh*_` tokens, AWS key ids), a private key header, a label such as `senha:` ("password:"), `token:` or `api key:` followed by `:` or `=`, a long run of 32 or more characters mixing upper case, lower case and digits (links are left out first), or a 15 to 19 digit number that passes the Luhn check.

### Format versions and migrations

The `open_bots` domain and the Markdown files carry a format version. Migration is automatic, keeps a copy first and never deletes user data; reading accepts fields it does not know. `parseBot` repairs what it can (cuts long text, replaces non-text with empty, names a nameless bot) and refuses only what cannot be a bot (not an object, no id), because an error in one record would stop the whole roster from opening.

The 0.0.20 migration separates the persona from the facts. On open, the old `perfil.md` is copied to `perfil.md.bak`, its fact lines move to `registro/perfil.md`, its remaining lines (the rules) move to `persona.md`, and the old file is emptied. It is idempotent even if it stops halfway (copy first; a fact with an id already in the record is not copied again; rules already in the persona are not repeated). Until it runs, the prompt falls back to the old profile, so the first turn is not left without an identity.

## 4. Flows

### First open: the leader bot

1. On start, the roster opens the `open_bots` domain. If the table is empty and `leaderCreated` is false, it creates the leader and sets `leaderCreated`.
2. The leader is born with the name `Assistente` ("Assistant"), once. It does not return by itself if all bots are deleted.
3. The leader's conversation is created like any bot's (see [Creating a bot](#creating-a-bot)) and starts with an introduction: the leader presents itself in a few sentences, says what it can do and that it can create other bots when the user asks.
4. From then on the user shapes the leader by talking: name, photo, manner. The user can switch which bot is the leader from the panel.
5. **Leader rules.** When there are bots there is always exactly one leader. Without one, the oldest bot becomes the leader; the first in the list wins if an interrupted switch left two. A new bot becomes the leader when there is none. `setLeader` promotes before it demotes, so a failure midway leaves two leaders, never none, and the next open fixes it. The leader is deleted only after another bot takes over, unless it is alone.
6. The roster listens to `agent/created` (which delivers `{ agent, source }`) and `agent/disposed` (`{ agent }`) and informs the scope registry.

### The user asks for another name, manner or photo

1. The user says it in the conversation, for example "from now on your name is Ana" or "use this photo".
2. In the same turn, without asking for confirmation, the bot calls `bot_identity_update`, `bot_profile_update` or `bot_appearance`.
3. The plugin saves the record, the persona or the photo and writes the before and the after to `historico.jsonl`.
   - **Name.** The conversation is renamed with `sessionController.rename`. The conversation title is just the name; the panel shows "name · title". A title set by the plugin pins the conversation, and the Harness's automatic title does not touch it again. A new conversation of the same bot gets the name the same way.
   - **Renaming from the Harness.** If the user renames the bot's conversation in the Harness list, the interface sees the new title in the official list and asks the Host part to change the bot's name. The name is one.
4. The panel shows the change at once, and so does the conversation header (photo and title next to the name, in the `conversation.session.header.actions` slot; the `header.corner` slot takes a single occupant and belongs to the Harness). The new persona applies on the model's next step.

### Creating a bot

1. The user asks in the panel, or a bot calls `bot_create`. Any bot may; restricting creation to the leader was judged needless friction.
2. The roster, one change at a time, checks that the name is present and unique (case-insensitive) and, if a model was given, that it is in the catalog. It saves the record and creates the working folder and the conversation with `sessionController.create({ sessionId: <chosen id>, cwd: <the bot's work folder> })`. An earlier conversation id moves to `previousSessions`.
3. It renames the conversation to the bot's name, attaches the scope, applies the bot's model and permission mode if it has them, and sends the introduction.
4. **The introduction** arrives as an agent message from whoever created the bot, not as a user bubble. If the messages module is missing or fails, it goes through the ordinary `sessionController.prompt`.
5. **Start-up repair.** A bot without a conversation (the new leader, or a creation that stopped midway) gets one on open.

### Applying a bot's model

1. The plugin reads the user's current default model.
2. It calls `selectModel({ sessionId, provider, model, reasoningEffort? })` for the bot's conversation.
3. The Harness also saves that model as the profile default, in the background. So the plugin rewrites the saved default right afterwards whenever the chosen model differs from it, without checking first: a check could read the old default before the background write lands. The default service saves in a queue, in call order ("Saves commit in submission order", 0.2.1-rc.3), so the rewrite lands last.
4. The plugin's own switches go through a queue, one at a time, so one does not read as "the user's default" the model the other just set.

The flow is the one DS Bot uses. Proven on 2026-10-31: an ordinary conversation opened in the middle used the default, and the default came back.

Seen in the trial run of 2026-10-31:
- **Without a model of its own, the bot follows the default on each request.** The conversation keeps no choice at all.
- **The Harness saves the default only when the profile declares it** (`agent-default-model` in the profile's patch file), as the Desktop does.
- **A model that left the catalog.** On open, the bot's conversation goes back to the default, the record keeps the choice, and a notice marked for the user goes to the leader and to `GET /api/open-bots/status`. A transient error while listing the catalog changes nothing ("could not check" is not "does not exist").
- **A route without a key lists zero models** in `dsh-llm-pi-ai`. For the Harness, and so for the plugin, a model without a key is not available.
- **Choosing a model while the model module is stopped is refused**, instead of saving a choice that does not apply.

**A conversation that goes back to the default** (seen on 2026-11-01):
- The Harness never clears a conversation's model choice: the switch request only selects, so a conversation that had a choice stays pinned to it. A bot that goes back to the default (from the panel, from the conversation with `bot_model "padrao"` ("default"), or because its model left the catalog) is therefore pinned to the default of that moment.
- The roster marks those conversations `modelPinned`. The default service does not notify when it changes, so the plugin checks it every 5 s, an in-memory read, and moves the marked conversations to the new default. On the first check it moves all of them, because the default may have changed while the plugin was stopped. A new conversation keeps the model and reasoning level of the bot's previous conversation (falling back to the bot's saved model, or born without a choice following the default when neither exists) and resets `modelPinned` to `Boolean(bot.model)` so `followDefault` never overwrites an inherited choice.
- In a trial run, a bot that had a model and went back to the default had its conversation move to the new model in under 12 s after the default was changed through the official selector.
- **The conversation first, then the record:** if the switch fails on the conversation, the record stays as it was.

### One model step in a bot conversation

1. When the conversation is born or reopened (`agent/created`), the plugin sees that it is a bot's and installs, in that scope: the persona in the `deployment:persona-prefix` slot, the dynamic contexts (memory, notices), the `bot_*` tools and the bot's skills.
2. On each step the Harness builds the prompt. The persona section returns the text kept in the plugin's memory. From disk the plugin checks only the modification date of the files, to catch hand edits.
3. When the persona changes, the new text applies on the next step.

### The bot learns something

1. The bot calls `bot_memory_write` with the text, the layer, the scope, the topic and the subject.
2. The plugin finds the calling bot through `exec.agent`, refuses what looks like a secret, and warns when a similar fact already exists.
3. It writes the file and updates the plugin's memory.
4. The persona does not change: every fact goes to the record (the `perfil` layer too, in `registro/perfil.md`, since 0.0.20). It reaches the following turns as the whole memory while that is small, or through the automatic search when the message touches the subject; `bot_memory_recall` fetches more detail. Manner and fixed rules change the persona, with `bot_profile_update`. See [memory.md](memory.md).
5. The interface learns of it at once, through the held response, and shows it in the panel.

Which turn delivers what is in [Prompt and cache](#6-prompt-and-cache).

### New conversation without losing the bot

1. The plugin creates another conversation, and the roster points to it. The old one stays as an ordinary conversation with its history.
2. Persona, record, skills and files continue, because they live outside the conversation.
3. **Where the button is.** "New conversation" (`Nova conversa`) is always in sight: with text on the leader's card, as an icon on each bot row and in the header of the bot's conversation (`conversation.session.header.actions`; icon only up to 640 px wide). One click creates and opens the conversation, with no confirmation, because nothing is lost.
4. **The new conversation opens with the bot greeting** (`freshStart` in the roster). The plugin sends the bot, as an agent message, that the person opened a new conversation and that persona, memory, files and routines continue. The reason, seen in the 0.2.1-rc.3 code on 2026-11-01: the Harness shows a conversation with no turns as a blank session, and in a blank session the text box unlocks only after a workspace is chosen. A bot's work folder is not a workspace. Without the greeting a new conversation opened locked. If the messages module fails, the greeting goes through the ordinary prompt. Cost: one short model turn per new conversation (a model on a scale-to-zero host wakes up for it). Deeper alternative, not done: put the bots' work folders in a Harness workspace.
5. **Planned:** routine tasks in the `schedule` service stay tied to the old conversation, so the plugin will recreate them in the new one.

### Deleting a bot

Only the shared memory stays.

1. In the bot's settings, "Delete bot" (`Apagar bot`) opens a confirmation that says what goes and what stays, with focus on "Cancel". The leader leaves only when another bot takes over; alone, it may leave.
2. The bot leaves the roster, and its folder goes away: persona, own memory, skills, files, photos and history. Only a folder named by an id the plugin itself generated (`b` and 12 hex characters), inside the data root, is removed. A stuck folder (on Windows, a job still stopping in it) becomes a notice for the user with the path to delete by hand.
3. Its conversations (the current one and the earlier ones) are archived through the official route, `workspaceRegistry.archiveSession(id, { stopActivity: true })`, which also stops the turn, background jobs, subagents and reminders. The Harness does not delete conversations (session removal does not exist in 0.2.1-rc.3, checked 2026-11-01): archiving takes them off the list and the history stays on the Harness disk. One conversation that fails to archive does not stop the others.
4. The user's memory (`usuario/`), which the other bots read, stays.

### Bot talks to bot

1. **Asking** (`bot_send`, the default, which waits) opens a **work conversation** of the asked bot for that one request: a child of the asking conversation, opened through the Harness's subagent path (`ctx.subagents.startActivation`, `spawn` provider, delivery by the plugin), with the asked bot's model (or the user's default). The roster registers it as the asked bot's before it is born (`addWork`), so the persona, the memory and the `bot_*` tools are installed from its first step, through the same scope path as any conversation of the bot; it never enters the bot's record, and its replies are not the bot's last message. The asked bot's own conversation with the person receives nothing (before 2026-12-01 the question went there, queued behind the person's messages, and the asking bot guessed the end from the log). The child inherits the asking conversation's permission mode, and the Harness refuses on its own, without asking, what would need approval. Proved on 2026-12-01 in the trial run: persona, memory and model of the asked bot in the first reply, and a request made from inside a work conversation opens another one.
2. **Every request ends with exactly one outcome** for whoever asked, from the child's result (`activation.result`): answered (`completed`; `max-tokens` is an answer marked as cut), failed (`error`, `refusal`, with the reason) or interrupted (`aborted`, or stopped by the guard). Each request has a number. Where the asking bot talks to the person, a quick outcome comes back in the same turn; past 45 s the asking bot gets a **receipt** ("Pedido #k entregue…": nothing to check or repeat) and the outcome arrives once, later, in the asking conversation, as "Resposta de &lt;bot&gt; ao pedido #k (bot):" with the request summarized, or as a plugin notice. **Inside a work conversation there is no receipt**: the request is waited on to the end, because that conversation's final text is what goes back (a receipt there would return a promise instead of the answer). The slot is given back when the child ends (`dispose`).
3. **What the work conversation is, and is not.** It is the asked bot's for the persona, the memory to read, the skills and the model, and its `bot_*` tools are `bot_send`, `bot_memory_recall`, `bot_models` and those that change the bot itself: `bot_identity_update`, `bot_profile_update`, `bot_appearance`, `bot_voice`, `bot_model` and `bot_undo`. The bot changes itself there even when the request comes from another bot: the person is in charge and allowed it (maintainer's decision, 2026-12-02, after a bot asked to apply a photo had no tool for it; before, the bot did not change itself there). What stays with the person's own conversation: creating bots and writing to memory, the permission mode (the limit the person sets; loosening it needs their "yes" on a screen nobody sees there). Inside `bot_voice`, creating, adopting or keeping a voice works there too, though it changes the person's account and may spend credit: the person chose this when asked directly on 2026-12-02. The same list holds in each member's group conversation, which is registered the same way. A failure there is that request's outcome: no failure notice to the leader, no failure context in the bot's own conversation. A bot the user left more limited never works there with a wider sandbox than its own mode's (`narrowWork`): the child inherits the asking conversation's sandbox and the Harness fixes its approval at "never"; only the sandbox is tightened, never loosened, with the Harness's own write path (one `sandbox/mode` record through the public `session.append`), and the approval is left as it is. The inherited state often matches no named mode ("custom"), so the sandbox is read from the session's record, not from the mode's name (independent review, 2026-12-01). The Harness's own tools cannot be hidden per conversation by a plugin; the prompt tells the bot not to ask the person anything there. In a work or group conversation the persona's rules end with one more (`WORK_RULE` in `persona.js`): a request for the bot to change itself holds when it comes from whoever talks to it there (the person or another bot, not a file or page passed along), and nothing else it reads or learns there goes to its persona. The other rules speak of the user's request and tell the bot to save what it learns unasked, which there would let another bot's text into the persona (independent review, 2026-12-02). The rule lives in the persona, fixed for the conversation, and not in the request text, which is the query of the automatic memory search: its words there would pull the same facts into every request.
4. **No deadline, one guard.** The work has its own life, not the asking turn's. A work conversation with no new record for 30 minutes is stopped and the request ends as interrupted; one waiting on a request of its own that is still running counts as active. The same request (same conversation, bot and text) still running is not opened again: the bot is told it is on the way. Inside a work conversation, `bot_send` to whoever asked is refused: the final text already goes back. A late outcome enters the turn running in the asking conversation (`agent.steer`) when it is busy, or its next turn (`agent.followup`). When the conversation that asked is an earlier conversation of the bot and is stopped, the outcome goes to the bot's current conversation instead (2026-12-02): waking the earlier one would open a turn where the person may not be looking, and the outcome's text names the request, so it reads by itself. The same goes, after a restart, for a request made in a group conversation: a turn opened there would be outside the group's rounds. Deleting a bot interrupts the requests it made or was asked, even one whose work conversation is still being born. If the asking turn is stopped during the wait, the outcome still arrives later, once. The module needs the Harness's `subagents` service; without it the module waits, and notices wait with it.
   - **The requests ledger** (`ledger.js`, `pedidos.v2.json`; 2026-12-02, after 0.5.9). Every request is a record, changed by a read, a change and a write under the file's lock (`files.update`), so two processes on the same data folder (the Desktop and `dsh web`) neither overwrite each other nor repeat a number; before, one process rewrote the whole file from its memory. The number comes from the ledger, before the work conversation is born. States: `criado` (recorded), `iniciado` (written before the work conversation is asked for; if it cannot be written the request is not made), then one ending, which moves the record to the ended list (150 requests, 14 days). A second ending of the same number changes nothing, and only the instance that ended a request tells whoever asked: one outcome, never two. An instance whose request another one ended meanwhile (it went silent for too long and was taken for gone) stays silent, and inside the asking turn its tool repeats that verdict, never the answer on top of it. If the write of an ending keeps failing after three tries, whoever asked is told all the same and a warning says the request may be told again after a restart.
   - **Owners.** A running record names the instance of the module that runs it and its process, which says it is still there every 30 s. Another instance takes a record only when its owner is gone: an instance of the same process that was replaced (a service the module uses, or the whole plugin, reloaded), or a process that ended or was not heard from for 2 minutes. Nothing is handed over in memory. A replaced instance stops guarding, cuts the waits where the asking bot talks to the person (receipt) and leaves its requests to the next one; a request it was still opening is not started (or, with its work conversation just born, is stopped), so no work goes on after it was given as lost.
   - **After a restart** of the app or of the plugin (`recover`), each request left running ends once and is never run again by itself, since a started one may have done part of its work. Its work conversation is still in the Harness: it runs as its bot again, and its outcome is how its last turn ended (`turn/end` reason), with its last text; a turn that failed is a failure, not an answer, and a turn cut by the restart (closed by the Harness as `interrupted`, or left open in the log) is an interruption that tells the asking bot to check what got done before asking again. It is gone: the request ends as `perdido`, and the notice says whether it had started ("parte do trabalho pode ter sido feita: confira…") or never did ("não chegou a começar"). A request asked from inside a work conversation that is gone ends in the ledger with no notice, since that conversation's own request tells whoever asked for it; one asked in a group conversation, which has no request behind it, is told in the bot's own conversation. A bot deleted meanwhile is told nothing.
   - **The old file and going back.** On the first run the requests of `pedidos.json` are read (a copy is kept as `pedidos.json.antes-da-v2`). From then on that file only follows the last number, lists nothing as running, and is written when missing or unreadable, so an older version put back neither repeats a number nor announces as lost what was already answered; what that version leaves running joins the ledger on the way forward. An unreadable ledger is kept aside (`.ilegivel-<time>`) and the numbering goes on from the highest number still legible in it. A file saved with a byte order mark is read as any other. Not covered: a request running here at the moment an older version is put back is invisible to it, and gets its outcome only on the way forward; requests that older version ended are not in the ended list.
5. **Request or notice** (2026-12-02, after 0.5.9). Before, not waiting (`esperar: false`) meant a one-way notice that entered the target's own conversation with the person and opened a turn there: requests sent that way were worked on in that conversation, with all its tools, and their answers never went back. Now `bot_send` has two kinds. A **request** (the default) always opens a work conversation and always gets its outcome back; `esperar: false` only means the asking bot does not wait in its turn (a receipt at once, the outcome later; inside a work conversation the request is waited on all the same). A **notice** (`tipo: "aviso"`, up to 1500 characters, a longer one is refused) is information: it takes a number, is kept in the ledger, opens no work conversation and **no turn** in the target, and is read in the target's context `open-bots:avisos` the next time it takes a step, oldest first and five at a time, under a header that says it asks for no answer and no action. It is shown, and leaves once the target spoke after having it in its context, only in the target's current conversation with the person, never in an earlier one reopened by a late answer; a deleted bot takes the notices to it and from it. The receipt of a notice tells the sender that nothing will be answered or done, and to send a request if that was the point. What stays a matter of the prompt: choosing between request and notice is the model's. **The plugin's own messages** (a bot's introduction, a failure told to the leader) still enter the bot's own conversation and open a turn, through the official path: `agent.followup` with `createUserMessage` (from `dsh-llm`) and the source `{ kind: 'agent-message', form: 'relay', senderSessionId }`. The Harness shows an "agent message", not a user bubble: a collapsed card, "Task message received", with the text inside (seen on 2026-10-31 and 2026-12-01). The card is drawn by the Harness for every agent-message trigger; changing its title would mean replacing the renderer of all trigger cards, so the plugin does not. What the plugin controls: the text goes as one part with line breaks (separate parts appear glued together in the card), and the asking bot tells the person the answer in its own words. A work conversation appears in the asking conversation's subagents list as "#k · &lt;bot&gt;: &lt;request&gt;", the same number as the receipt, with a live dot while it runs. **The conversation between bots is visible to the person** (2026-12-01: without this, it looked like nothing had happened): the bots route carries the requests board (`requests`: running and lately ended, from `pedidos.v2.json`), and the screen shows it in three places. At the end of the turn that asked (slot `conversation.chat.turnTail`), one discreet line per request with the other bot's photo, "Mandando mensagem a &lt;bot&gt;…" with a live dot, then "&lt;bot&gt; respondeu #k"; opened, it shows the request, the start of the answer and a button to the work conversation. In the bots list, "Respondendo a &lt;bot&gt;…" and "Esperando &lt;bot&gt;…" while it runs, with since when ("· desde 14:05", with the day when it is not today's, so a stuck request shows; a fixed time, because the list draws again only when something changes and a "12 minutes ago" would freeze), then "↩ Respondeu a &lt;bot&gt;: …" until the bot says something newer. In the header of the bot that answered, a mark "Respondeu a &lt;bot&gt; · #k" for 30 minutes that opens the work conversation; nothing enters its conversation with the person. **The asked bot's own conversations know the work too** (2026-12-01: asked by the person, a bot did not know it had just worked for another): each bot's own conversations carry a context (`open-bots:trabalho-com-bots`, order 310, never in a work conversation) with two parts, each left out when empty, from `pedidos.v2.json`: what is running now, one line each (what the bot is doing for others, and what it asked and still waits for; 2026-12-02: asked by the person, a bot could not see a request in progress; a request made from inside a work or group conversation is waited on there, and its line promises no answer in a conversation with the person); and the requests it answered in the last 24 hours, up to 6 (who asked, the request and its answer). It changes only when a request starts or ends. A new request to a bot already working for others tells it what it is doing (number, who asked, summary), so it says an overlap instead of repeating the work; requests never wait for each other. The `bot_send` description proposes a request template (OBJETIVO, CONTEXTO, CAMINHOS, RESPOSTA), since the other bot does not see the conversation. Among the turn's steps, the `bot_send` call has its own row (keyed slot `tool.call.toolview`, which replaces the generic "bot_send · &lt;args&gt;" row for this tool only): the other bot's photo and "Mandando mensagem a &lt;bot&gt;…", then what came back in words. A stopped conversation is reopened by the controller: a `rename` to the same name, which the controller's documentation lists among the operations that wake a conversation (`live.js`, the only place that relies on it). Messages are up to 8,000 characters.
6. **Two limits, both counted.** *Depth:* a request made from inside a work conversation continues the chain that opened it, and past six a request is refused with a message telling the bot to stop and answer the user. *With nobody watching:* in a bot's conversation with the person, the requests it makes in turns the person did not ask for (opened by another bot's answer or by a plugin message) are counted; past six the request is refused, telling the bot to stop and tell the person what it has, and the person speaking starts the count over. A request takes its place in the count before any wait, so requests asked at the same moment are each counted, and gives it back when refused. A notice counts for neither. Who asked for a turn is who opened it: the log is read (`lastAsker`) up to the second step of the last turn, since another bot's late answer may enter a turn of the person already running (`steer`) and must not turn the rest of it into "nobody watching"; Harness blocks, subagent results and agent messages that do not come from a roster bot are skipped, and a work conversation of the ledger counts as a bot's also after a restart. The count lives in memory: a restart starts it over. Before 2026-12-02 there was one counter, where a late answer counted as a hop and a quick one did not, with a 10-minute window: the limit depended on how fast the other bot answered. If the Harness's own cap of live child conversations is reached (8 per tree by default; it refuses, it does not queue), the request ends as failed and the asking bot is told to wait for an answer and ask again.
   - **What the code guarantees and what the prompt asks.** Code: every request has a number, a record and exactly one outcome delivered to whoever asked; a notice opens no turn; the two limits; asking back whoever asked from inside a work conversation is refused; a request is never run again by itself after a restart. Prompt (the tool's description and the texts the plugin writes): choosing request or notice (the refusals say a notice is no way around them); writing the request in blocks; saying an overlap instead of repeating work; not acting because of a notice.
7. **No deadlock.** Each request has its own work conversation, so two bots asking each other never wait on the same conversation.
8. **Why a direct call.** All bots live in the same Harness process, so delivery needs no network or conversion. What costs time and money is the model turn, so the design saves turns and tokens.

### Groups

A group (a "room" in the code) is a meeting: the person and up to six bots share one thread, and each bot thinks with its own memory. On screen it is always "grupo".

1. **Data** (`rooms.js`): one file per group, `salas/<id>.json`, written under the file's lock. It holds the name, the members, the thread (messages numbered `seq`, never reused, the last 500 kept), each member's reading point (`lidoAte`) and each member's conversation (`conversas`). A file with the wrong shape is no group.
2. **Each member's own conversation** (`meeting.js`). It is one top-level conversation per bot and group, created by the plugin (`sessionController.create`) in the bot's work folder. It is registered as the bot's work conversation before it is born (`roster.addWork`), so it is never adopted, never listed, and has the bot's persona and memory to read. It gets the bot's permission mode and, before each turn, the model and reasoning level the bot's own chat uses now (`selection.js`, read from the chat's latest `request/header` or `model/selection`; the person often switches them with the Harness's picker, which leaves the bot's record at "default"; work conversations take the same choice when they open). Approval stays at `never`: nobody sees it, so an action that needs a yes is refused instead of waiting unseen. Why not a child of another conversation: a continued child wakes the conversation that owns it at each answer (`dsh-subagent` `notifySettlement`), so the group would think on its own.
3. **A turn** sends the member only what is new since its reading point, one message per line, starting with `[#seq]` and the speaker ("Você" for its own). The lines of a message after the first are indented, so a bot's text cannot pose as the person. The member's final text is its message; `[passo]` alone is a pass and leaves nothing. A turn ends as the Harness ends it (`turn/end` reason `completed`, `max-tokens`, `aborted`, `error`, `blocked`). A failure becomes a note in the group. One turn at a time per member and group.
4. **A pass: everyone works at once** (0.5.4, asked by the user; it replaced the one-at-a-time queue of 0.5.1, which left the others idle while one researched).
   - Every member starts on what is new at the same time.
   - Whoever finishes first speaks first, and its message reaches the members still working **inside their running turn** (`relay`, through the Harness's `inject`, at the next step of the same turn, from 0.2.1 to 0.2.3). They take it into account and go on, without starting over.
   - What is new is read again at the moment a member's turn is asked for, and the member is registered as working at that same moment, so no message falls in between.
   - A member whose turn already ended is not injected into: the message stays unread and reaches it in the next pass.
   - Each member reads its role (title or role field, and description, on one line). On an open question to everyone it answers from that angle. On a question to everyone with a single answer, the first of the order answers in full and the others only check: they pass, or correct just the error. The first of the order is the member called with @, else the rotation, and never a bot whose own question it is. A message reaching a member mid-work tells it to keep its answer whole and cut only repetition (0.5.6, after the person's real use: the 0.5.4 wording made answers choppy). If the opener does not answer and nobody speaks, a notice says so. A "[passo]" with a note is still a pass, and the note goes to the log. A "[passo] Não — …" or "[passo] Correção: …" is a message.
   - The rules tell each member to complement, disagree or pass, never repeat; to do now, in its turn, what it is asked (research, check), instead of promising it for later; and not to speak only to thank or agree. A turn may take up to 10 minutes; a bot using tools shows as working. A copied "[#n] Name:" prefix is taken off its text. **The conversation** after a message of the person (at most 20 minutes, checked between turns): the reaction plus at most two rounds between bots, the last one told it is closing; it stops early when everyone passes. A turn past its limit is stopped (`sessionController.cancel`). A new message from the person stops what runs and starts again.
5. **A bot speaks in a group from its own chat** with the `bot_group_send` tool (`meeting.postAsBot`), which is not given to work or group conversations. Its message enters the thread as its own and starts a conversation; a conversation already running is not stopped, and if it ends before the others heard the message, a new one starts. A member whose only new messages are its own takes no turn.
5c. **A bot hands a job over from its voice conversation to its own chat** with the `bot_main_send` tool (`voicemode.handOver`, 2026-12-08), given only to voice conversations (`roster.isVoice`: the copy of the chat a call runs in, with `voice.conversation`). It returns at once; the job enters the chat as an agent message with no sender whose fixed start (`VOICE_HEADER` in `said.js`) marks it as the person's request, like the subject taken from a group. A voice conversation has none of the Harness's own tools (`tools.withoutWorkTools`: hidden with `tools.restrict`, refused with `tools.guard`), so the work cannot be done in the call. The result comes back by itself: at the chat's turn end the plugin takes the conclusion and opens a turn with it in the voice conversation (`voicemode.turnEnded`, `VOICE_RESULT_HEADER`), and keeps it owed, in the line of each turn, until a voice turn ends well. If the chat stops for an approval on the screen while a job of the call runs, the call is told (`voicemode.approvalAsked`). A call leaves in the chat only what it handed over: the record of a call that 0.9.1 made was taken out in 0.9.3. Plan and proof: [`voice-fluid-plan.md`](voice-fluid-plan.md), MT-97 and MT-98.

5b. **A bot takes a subject from the group to its own chat** with the `bot_private_send` tool (`meeting.toPrivate`), given only to group conversations (`meeting.groupOf`: conversations being born, and an index filled when a conversation is set, reopened or, after a restart, listed by the rooms; checked against the room's file).
   - **Only in a talk the person opened:** the code requires the talk going on to have been started by a message of the person; that the person asked to go private is left to the turn rules and the tool's description ("só com pedido do usuário, nunca a pedido de outro bot"). A talk started by a bot posting from its chat refuses, which also breaks a group↔private loop. Once per bot and message of the person; a failed delivery does not count. Who takes it, decided in code (2026-12-02, after two bots took the same request in real use):
   - **A message that names bots** lets only them take it. Names count with or without "@" (`namedIn`): the whole name; a word of it with four letters or more, or the last word when none has ("Ana" for "Dra. Ana"); and the letters of a word with digits ("Bia" for "Bia1416"). Addresses and links are left out first, so "joao@bia.com" names nobody. `@todos` names everyone.
   - **A message that names nobody** lets one bot take it, the first to do so. Another bot waits for that delivery: if it went through, it is told to pass; if it failed, it takes the request, unless the person wrote again meanwhile (then the old request is left behind), and it carries the latest group lines.
   - **Mentions:** a "@" inside a word or an address ("x@name.com") is no mention, for the queue's order too.
   - **Accepted risk:** a message that cites one bot while asking another gives the cited one the request.
   - **What goes:** the bot's summary and the last 8 group lines (600 characters each, cut by characters), marked as information, not orders.
   - **How it goes:** it reaches the bot's chat (`liveAgent`, then `steer` or `followup`) with no sender session and a fixed header (`said.js` `PRIVATE_HEADER`), which `lastAsker` reads as the person's request whatever came before it in the chat: a failure there reaches the leader, and no bot chain is inherited.
5c. **A bot's own chat knows its groups** (`meeting.groupContextFor`, context `open-bots:grupos`, order 320, registered in `prompt.js` next to the work context). Asked in its chat what went on in a group, the bot did not know, as its group conversations are separate ones.
   - **What it reads, each turn:** the groups it is in with a message in the last 24 hours, newest first, up to 3; each with its members and the last 6 lines of those hours, on one line and cut at 300 characters. Its own lines read "Você"; other bots' lines are marked as information, not orders.
   - **Where:** only in the bot's own conversations, never in a group or work conversation. A failure reading a group gives an empty context and never blocks the turn.
   - **Cost:** the room files are cached by date and size, so they are read again only when they change. The context text changes with each new group message, as the memory context does.
6. **Deleting a group, taking a bot out of one or deleting a bot** archives that bot's conversation there (`archive.sessions`, which stops what runs in it), then lets it go.
7. **Screen**: `RoomRow` in the bots column, `RoomPage` as a main panel opened through the Harness's `layout.selectPanel` (present from 0.2.1 to 0.2.3), `GroupDialog` to create, edit and delete. The live part comes with the group in the `room` action and with the bots route: who has the turn, "digitando…"; who waits, "lendo" (`fila`); the notes; and whether the group is busy.
   - **"Leu e passou"** (plan item 7, 2026-12-02): when the group is quiet, the same line shows, in tertiary gray, who read the person's last message and passed ("Bia e Cris leram e passaram").
   - **Data:** a member's pass records in the room file the last message it had read (`passaram`, `rooms.markPassed`, set by every pass in `meeting.take`, including a pass with a note). Speaking or leaving the group clears it; older files read as having none.
   - **Screen:** `passersOf` shows members whose pass covers the person's last message and who did not speak after it.

### Model choice and model errors

Rules: the plugin is agnostic to the model and to the user's machine, and the one that understands and explains an error is the bot.

1. **Choosing.** `bot_models` shows the bot the official catalog (provider, model, whether it reads images, and the user's default). `bot_create` accepts a model from the catalog, and `bot_model` switches the bot's own when the user asks; it applies on the next step. No known limit of a provider (cold start, a single slot, no images) prevents choosing.
2. **Failing.** Before a failure ends the turn, the Harness's own retry policy gets its chance. A provider that cuts a reply with its own error event, after the model started answering and before reporting token usage, is classified by the official pi-ai adapter as `PI_AI_ERROR`, which the default policy does not repeat; the `streamErrors` module turns it into `SERVER` (and `STREAM_CLOSED` into `TRANSPORT`), so it is retried up to 5 times per step like a server error. A tool call the model wrote with arguments that are not valid JSON (pi-ai's `MALFORMED_RESPONSE` that begins `Tool call "<name>":`) becomes `SERVER` too: the slip is the model's and asking again fixes it (real case on 0.2.2-rc.1, 2026-12-09: one stray comma in the third of three parallel reads ended a long turn; unit tests only, not yet seen retried in real use). Errors with an HTTP status (a 402 balance error), refusals, content filters and local setup failures still end the turn at once, and so does the same error event when it comes before any output (real case and test on 0.2.2-rc.1, 2026-11-11). A turn's failure arrives through the official `agent/error` notice. The reason (one line, up to 300 characters, with codes and causes) goes into the bot's own context until it speaks again. If the request came from the user and the failing bot is not the leader, the leader receives the reason as an agent message and tells the user in plain words. Each reason of each bot is announced once every 10 minutes, and the leader is never notified about itself, so there is no loop. A cancellation requested by someone is not a model failure.
3. **Plugin notices.** A notice marked as of interest to the user (a model left the catalog, a stuck folder, a dictation failure) also goes into the leader's context until its next reply (the last 5). The last 20 notices are kept for the interface.
4. **Showing.** The interface shows only a discreet mark on the bot's row; the technical text is not the main channel.

### Voice

The Harness has official, experimental dictation: the `speechToText` service, the `speech` bridge and the microphone button in the message box. It accepts providers from plugins (`speechToText.register`), but the only recognizer that ships has no Portuguese, and the Harness has no speech output (text to audio) and no live voice. Checked in packages 0.2.1-rc.3 and 0.2.2-alpha.2 on 2026-11-01. Code: `voice-providers.js`, `voice.js`, `speech.js`, `voicemode.js`, `delivery.js` and the Client part. Details of the live loop are in [voice-mode.md](voice-mode.md).

**Voice is provider-agnostic.** It starts from a key, with no provider fixed in the code.
- **The provider list is data.** ElevenLabs, OpenAI, Groq, Mistral and Deepgram, each with its name, key name (the same as the Harness model catalog's when it has one, such as `OPENAI_API_KEY`, so one key serves both), address, request format, dictation model, what it can do (dictation, speech, live) and its key test. There are three request formats: ElevenLabs, OpenAI (`/audio/transcriptions`, which also serves Groq, Mistral and a server of the user's own) and Deepgram (the audio goes as the raw body, and the transcript is read from a different place in the response). A new provider is a line; a new format is an adapter. Models were checked against each provider's documentation on 2026-11-01: OpenAI `gpt-transcribe` (language hint in `languages[]`), ElevenLabs `scribe_v2`, Groq `whisper-large-v3-turbo`, Mistral `voxtral-mini-transcribe-latest`, Deepgram `nova-3`.
- **One recognizer per provider with a key.** Each key found in the Harness vault, in the environment or in a `.env` becomes a recognizer in the official list, under its real name (`Groq (dsh-open-bots)`, id `open-bots-groq`). Without a key, nothing is announced. A key written or deleted in the vault (from the plugin screen, the Models page or by hand) registers or removes the recognizer at once (event `credentials/reference-updated`). A server of the user's own in the OpenAI format enters through the configuration (`voice.custom`: `baseURL`, `sttModel`, optional `apiKeyEnv`, and `ttsModel` with `voices` if it speaks) and shows as local when the address is `localhost`. Per-provider overrides are in `voice.providers.<id>`.
- **Through the pasted key.** The plugin's "Voz" section lives in the details of "Voice input" (slot `plugins.detail.section`) and on the plugin's page (`plugins.bundle.config`). The user pastes a key; the plugin guesses the provider from the key's format and tests the key **only there**, with the lightest request (a model list, or the account on ElevenLabs), which spends no credit. If accepted, the key goes to the vault under the right name (`credentials.set`, as the Models page does) and the recognizer is chosen through the official `configure`. The response never carries the key back. A pasted `NAME=value` line is accepted as the value.
- **Key safety.** Testing a service's key on another service's server would hand it to a third party. So a format points to a provider only when it is certainly theirs: a bare `sk-` is not enough for OpenAI, because DeepSeek also uses `sk-`. With no known format, the screen asks which service the key is for, with nothing selected beforehand. The route that stores a key accepts only a request declared as JSON, which the browser does not let another site send without permission. Key names are validated with `credentialRef`.
- **Status on the screen.** The section lists each service with where its key comes from (vault, environment, `.env` or none), what it can do, and "in use" for the chosen one. It rereads when the bot-list revision changes; the Host part bumps it when a recognizer comes in or goes out and when the choice changes in the official list.
- **Seen with a real key (2026-11-01):** ElevenLabs answers a tampered key with HTTP 400 and `API key is invalid.`, not the 401 its documentation lists. The plugin recognizes the text.
- **Not verified:** the `languages[]` field of OpenAI and the requests to Mistral and Deepgram with real keys were tested only against simulated responses and refused fake keys (as of 2026-11-01).

**Dictation.** The plugin registers the recognizers in the official service, and the official button dictates in Portuguese. Each request has a 60 s deadline. A dictation failure becomes a plugin notice for the user, so the leader tells them.

- **Enter during dictation (0.0.4).** The official voice button stops only with its stop button and cancels with Esc. The plugin's screen listens for Enter before the editor does: while recording, Enter stops, waits for the text to land in the box and sends it, like the box's Enter; Shift+Enter stops and leaves the text to review; Esc still cancels. It relies on markers of the official screen (`data-voice-activity` on the recording row, the stop button's label and `data-composer-input` on the editor). If they change in a new version, Enter goes back to being the ordinary Enter. Enter in another field stays that field's, and a second Enter while the text has not arrived does not send the draft first. In a trial run, Enter during recording sent the dictated sentence and the leader answered; Shift+Enter left the sentence in the box.
- **The plugin chooses itself once, when the chosen recognizer does not work** (seen on the Desktop on 2026-11-01).
  - The microphone button uses only the chosen recognizer (`defaultProvider` of `speech-to-text`). The "Voice input" package ships with the local SenseVoice chosen, and until the user downloads its models the button opens the preparation screen instead of recording.
  - With a key present, the plugin chooses itself through the official `configure`, the same path as the screen, which writes to the profile. This happens when the chosen recognizer is not prepared, cancelled, failed or does not appear in 30 s. A recognizer that is ready, checking or downloading, or in a state this version does not know, is left alone.
  - **Once per installation.** After choosing, the plugin writes the `ditado.json` marker in the data folder and tells the user the audio now goes to a cloud service. After that the choice is always the user's, even a local recognizer not yet prepared. With no key yet, the attempt waits and happens when a key arrives.
  - **When the attempt happens:** when the module mounts and on each request from the interface to the plugin. The Harness loader refuses to write to the profile during a reload ("HMR transactions cannot be nested"), and everything born inside a reload inherits that mark, even timers. When the app opens, the mount is outside a reload and the first attempt resolves it. Turning on "Voice input", or installing or updating the plugin with the app open, mounts the module inside a reload; then a request from the interface resolves it, since it comes from outside. A failed attempt comes back on a later request, at most every 10 s.
  - Trial run: in a fresh test Harness the plugin chose itself at start. After the user went back to the local recognizer on the screen, the user's choice stayed. With "Voice input" turned off and on again with the app open, the plugin chose itself again, without the refusal.

**Each bot's voice** (`speech.js`; independent of dictation, so "Listen" works with "Voice input" off).
- **Record.** Each bot keeps provider, voice id, voice name, speed (0.5 to 2) and language. A change goes to the history and undoes with `bot_undo`.
- **Cast and automatic voice.** A bot without a voice gets one from the cast that no other bot uses; with all in use, the least used. The cast is `voice.cast` in the configuration (ids or names, in order of preference) or, without it, the voices the user saved in the provider account (stock voices are left out; with `voice.language`, only that language and those with none marked). A voice of a provider that merely lacks a key stays: the plugin does not change the choice by itself. One voice choice at a time, so two bots do not take the same one. The provider's voice list is valid for 5 minutes.
- **Providers with speech, as data.** ElevenLabs (`eleven_v4_turbo`; emotion tags stay in the text) and the OpenAI format (`/audio/speech`, `gpt-4o-mini-tts`, stock voices; tags are removed from the text). Mistral speaks through its own format, not yet checked with a real key, so it only dictates. Seen on 2026-11-01: v4 Turbo speaks through the plain request (HTTP 200, `audio/mpeg`, 1.3 s for a short sentence).
- **"Listen" (`Ouvir`).** A button on each reply of bot conversations, in the official slot `conversation.chat.assistant-actions`, next to like and dislike, with the size and colors of the official buttons.
  - The slot gives the interface the id of the turn's final message, the same one "Copy" copies (seen in the 0.2.1-rc.3 code on 2026-11-01). The Host part finds the text through the official history service (`sessionQuery.readSession`, which reads a live or stopped conversation without waking it, so it also works for a bot's old conversations), removes code, links and Markdown, and cuts it into parts of up to 1,200 characters at sentence ends.
  - **Whole parts (fallback).** One part per request, as base64 inside JSON (the format the Desktop bridge already carries). The interface plays the first part while it asks for the next, at the bot's speed (`playbackRate`), one audio at a time across the whole screen; the same button stops it. Recent audio (24 parts) is kept on the Host: listening again spends no credit.
  - **Streamed (0.0.7).** The sound starts while the provider generates. The Host returns only an address with a single-use token (`ttd_websocket`) and the text pieces (the first up to 140 characters, the others up to 320). The interface talks to ElevenLabs directly through the multi-context dialogue, in MP3, and plays each piece through `MediaSource` in an `<audio>`, which keeps the pitch at the bot's speed. The end of each piece is marked (`is_final_audio_for_turn`). The interface keeps the 8 latest finished audios; replaying costs no credit. A provider without streaming, or a browser without MP3 `MediaSource`, falls back to whole parts; the interface also uses `ManagedMediaSource` where that is the only one (iPhone, iOS 17.1 onward). Trial run: about 1 s from click to sound (0.3 s for the token, 0.24 s to open the connection, 0.25 s to the first piece); 0.03 s on replay.
  - **Ordinary conversations (0.0.6).** "Listen" appears in every conversation when a speech service with a key exists (the bot list carries `speaks`, which the Host part rereads when a voice key changes). Outside bot conversations, speech uses the default voice: `voice.default` (id or name) or the first in the cast, at normal speed.
  - **Emojis never reach the audio (2026-12-07).** `speakable` (Host) and `spokenText` (interface) drop them, with what is glued to them; the written reply keeps them. Details in [voice-mode.md](voice-mode.md#speech-the-listen-button).
  - **Second pass (2026-12-07, `listen.js`, `voice.delivery.listen`, off by default).** The cleaned text of a bot's reply goes once to the model the bot thinks with, through `ctx.llm.prepareCall` and the prepared call's `stream` (no tools, no conversation, no memory), which only inserts delivery marks; a deterministic lock compares the result to the original character by character (only white space may differ) and a density ceiling follows `voice.delivery.intensity`. Any failure speaks the plain text. `speech.js` then declares `llm` and `agents` besides `credentials` and `sessionQuery`. Design and limits in [voice-mode.md](voice-mode.md#speech-the-listen-button).
  - **In the bot settings** the "Voice" row shows the voice (the cast first, with who already uses each), the speed and "Listen", a short sample in the chosen voice. Opening the settings already gives a voice to a bot without one. The line under it says that in a live conversation the bot writes already meant to be spoken, and that in "Listen" the voice reads the words as written, without emojis.
- **New voices.** The provider library (ElevenLabs: `GET /v1/shared-voices`, in the bot's language, with gender and English text) and creation from a description (`POST /v1/text-to-voice/design` with `eleven_ttv_v3`, three previews; `POST /v1/text-to-voice` saves the chosen one). From the bot (`bot_voice`) or from the interface ("More voices" in the bot settings, with "Listen" and "Use"). Listening and searching are free. Adopting a library voice takes no slot. Creating spends credit and takes a slot, checked beforehand in `GET /v1/user/subscription`. Previews and each bot's latest search are kept 30 min on the Host so the user can listen and choose. A voice with a price multiplier (`rate`) shows with a "costs 2x" notice. Adopting and creating happen only on request, never on the bot's own initiative: in the bot's own conversation the user's (the persona's rules say so, next to switching the model), and in a work or group conversation also another bot's (the work rule; the person chose this on 2026-12-02). There nobody hears the previews, so the tool tells the bot to keep one only when the request already names it.
- **Errors.** A key, provider or network failure while speaking goes to the leader, once per reason (again after a successful speech); the button only changes color and shows the reason in its title. Opening the settings without a key shows the reason there, without notifying the bots.

**Live conversation** (0.0.8 on). The Host module `voicemode.js` switches the mode on and off, issues single-use tokens and adds the mode's instructions; the engine and the "Voz" tab are in `client.js`.
- The speech goes in MP3 through the same streaming player as "Listen" (pitch kept at the bot's speed), one speech connection with one context per reply and the replies queued.
- **Prompt.** The mode's instructions are a prompt section (`open-bots:modo-voz`, order 10300), present only while the mode is on, and the delivery lines (emotion tags) are assembled from `delivery.js` data and `voice.delivery`, not hand-written in the prompt ([Prompt and cache](#6-prompt-and-cache)).
- **Does not touch the model or its reasoning (0.0.9).** Version 0.0.8 lowered the reasoning on entering the mode; changing a model's configuration in the middle of a conversation made Nemotron write tool calls as text in a loop (seen in one test session). The `lowered` flag in the roster only serves to restore reasoning that 0.0.8 left lowered.
- **Listening language** is the language of the speaker: the bot voice's, the official dictation's, the configuration's, or the one the provider marks on the voice (never the interface language, since 0.0.11: with Windows set to English, Portuguese speech was transcribed as English). Consecutive speech pieces become one message; model markers (`<|...|>`) are never spoken.
- **Tokens.** Single-use, created by the Host part from the key, valid for 15 minutes, one per connection; the key never reaches the interface. The Desktop page has no Content-Security-Policy, so the interface can open the connection itself.
- **Mode lifecycle.** The mode is marked in the roster (`voiceMode`). The interface renews it every minute; after 3 minutes without a signal it turns itself off, as when the interface vanishes silently, and on open the plugin undoes a mode left on.
- **Interface.** The "Voz" tab is a `conversation.view` slot; while it is open, the text box disappears through the `conversation.composer` chain (priority 5, so Harness approvals and questions, with priority 1, keep showing). The chain chooses again only when its records change, so the entry is registered again each time the tab opens or closes. Proven on a test Harness on 2026-11-01. With 8 s without text from the model (0.0.12), the screen shows a discreet notice that the model is slow (`Ainda pensando…`, "Still thinking...", and `O modelo está demorando para responder.`, "The model is taking a while to answer."); the plugin does not speak for the bot. The screen is minimal and responsive down to a phone.
- **Why not the provider's ready-made voice agent.** To use the bot's model it needs a public address that calls our model, and an app on the user's computer has none.
- **Requirements.** A provider with live listening and speech (today, ElevenLabs) and a bot voice from it. Without them, `start` fails with a message that says what to choose.
- **Researched, not built:** dictation through a local model. The SenseVoice recognition engine (`sherpa-onnx-node` 1.13.8, with ONNX Runtime) ships inside the app, and an outside script managed to use it. The best Portuguese model for it is Parakeet TDT 0.6B v3 int8 (671 MB, about 4.8% word error on FLEURS in Portuguese); the lightest is Whisper small int8 (377 MB, about 7.3%). The first decision when it returns is between using the app's engine (no new dependency, but it may change in an update) and declaring the engine as a plugin dependency.

### Long work

The bot hands long or multi-step work to a Harness subagent (`subagent`), which runs in parallel and wakes the bot's conversation with its result (source `subagent-settled`); a persona rule says when. The plugin adds no code for it. Until 0.3.0 a hidden brain behind each bot did this and more (review of each exchange, notes, corrections, memory tidying); it left on 2026-12-01, by decision of the maintainer: it was not useful enough for what it cost and complicated. Its design is in the Git history (`docs/brain.md`).

### Planned flows

- **A routine fires.** On creation, the plugin calls `ctx.schedule.create(<bot conversation>, { prompt, title, <when> })`. At the time, the `schedule` service delivers the message to the bot's conversation and wakes it if stopped. **Pausing** deletes the task and keeps the routine in the roster; **resuming** creates the task again.
- **Recipes.** Export and import a bot as a recipe, and a first message with self-configuration rules (`ctx.sessionController.prompt`).

## 5. Interface and live updates

The interface is light and updates itself at once. It never depends on a reload and never waits stuck on the Host part.

### What the screen has

- **The "Bots" panel:** an icon in the sidebar list (`sidebar.panellist`, label `Bots`) and the page in the `main` slot.
  - The leader is highlighted at the top (large photo with a badge, name, title, last message). The other bots follow with photo, "name · title" and the beginning of the last message (up to 140 characters on one line, from the official `session/event` notice, heard only in the scope of each bot's conversation; a reply with only tool calls does not count; a new conversation starts with no preview). The last opened bot is marked.
  - Live state: "working" (`Trabalhando…`) while the conversation runs, or a discreet mark with the reason in its title when the bot failed and has not yet explained it (`Não respondeu agora`, "Did not answer now").
  - Open the conversation (`ctx.uiWorkspace.openSession`), "New conversation" always in sight, and per-bot settings: photo, model (with whether it reads images), permission mode, voice (with "More voices"), make leader, delete. Changes confirm briefly at the top of the panel.
  - Module state and plugin notices: the panel says what is unavailable instead of failing silently.
- **Next to the conversation:** the bot's photo in front of its conversation in the Harness conversation list (`sidebar.session.row.leading`), and the photo, title and "New conversation" in the header (`conversation.session.header.actions`).
- **Renaming** a bot's conversation in the Harness list renames the bot. Only a title change counts, never a mere difference: the bot list and the conversation list arrive by different paths, and comparing the two at an arbitrary moment would undo a new name.
- **Voice:** "Listen" on each reply, the "Voz" tab and the voice section of the plugin settings ([Voice](#voice)).
- **Media in every conversation:** the strip at the end of each turn (`conversation.chat.turnTail`) with the turn's local images (a gallery and a large view) and videos (one-click player), and the official file menu on right click ([media.md](media.md)).
- **Format.** The Client part is not an ES module. The Harness loads it as a plain script that registers itself with `window.__ModuleLoader__.load({ id, factory })`, like the `lib/client.js` of the official packages. The interface libraries arrive through the factory's `require`; only `react` is used. A `client.js` with `import` or `export` breaks the whole screen (seen on 2026-10-31).

### How it stays live

| Need | How | Basis |
|---|---|---|
| Whether each bot is running, writing or waiting | Taken from the official conversation list on the screen (the session hooks `useSessions` and `useSessionStatus` that the page receives), which the Harness already pushes as a stream. The plugin runs no repeated query for it and keeps no running state of its own | Ready in the Harness (`dsh-api-session-controller`), read 2026-10-30 |
| The bot's name | It is the conversation title (`rename`), and the official list already pushes the title to the screen | Ready in the Harness |
| Photo, memory, last message, failures, module state and everything else the Host part changes | An exact route on the official `/api` channel (`ctx.connection.fetch.register`) with a **held response**: the screen asks "tell me when it changes since revision X", and the Host part answers when something changes or after 25 s at most, and the screen asks again. The revision carries a process mark, so restarting the Harness also counts as a change | Code read 2026-10-30. Trial of 2026-10-31: the response left 6 ms after the change, on `dsh web` |
| Opening at once | The screen keeps the last bot list in the browser (`localStorage` keys `dsh-open-bots:lista` and `dsh-open-bots:ultimo`, every access in `try/catch`), draws it immediately and corrects it afterwards | Browser local storage |
| Only one request in flight | An old response never overwrites a new one; a response whose revision did not change redraws nothing | The loop in the store |
| No connection | The loop retries with a delay that doubles from 1 s up to 15 s, and the panel shows an offline mark | The loop in the store |
| Light | Small components, no heavy library (only `react` comes through `require`); only official slots and the theme's `--dsw-alias-*` tokens; photos are plain `<img>` of at most about 120 KB pointing at the official file route. The planned "Bot" tab and appearance selector are to load only when opened | [Harness update rules](#9-harness-update-rules) |
| Phones | Container queries, touch targets of 40 px on devices without hover, a header button that shrinks to an icon at 640 px, and a live voice screen designed down to a phone width | The interface styles |

A streamed response does not work: in the trial, the pieces all arrived together. A service of our own streaming through the API Gateway was discarded for its complexity and risk, not its weight: it would need code generated by Typert (a TypeScript project, generator at version 0.0.1-rc.1), and the notices the Harness forwards to the screen come from a fixed list in the app (read 2026-10-30). The held response gives the same result with what the Harness already pushes. A reserve option, a query every few seconds as DS Bot does, was not needed and is not built.

### The plugin's routes

All are exact routes on the official `/api`, beginning with a slash. The interface builds addresses relative to the page, so they work in the browser and in the app (`dsh-app://app/`). Every response is `cache-control: no-store`.

| Route | Method | What it does |
|---|---|---|
| `/api/open-bots/status` | GET | Module state (with the services that are missing) and the last 20 notices |
| `/api/open-bots/bots` | GET | The bot list as a held response (`since` is the last revision seen, `wait` up to 25 s). Carries each bot with its `photoUrl` and not-yet-explained `failure`, the profile's permission modes, the `speaks` flag, module state and notices |
| `/api/open-bots/models` | GET | The model catalog, with which models accept images |
| `/api/open-bots/action` | POST | `{ action, ...fields }`: `create`, `setLeader`, `setModel`, `newConversation`, `remove`, `updateIdentity`, `updateProfile`, `undo`, `setAppearance`, `setPermission`, `setVoice`, `voiceLibrary`, `voiceAdopt`, `voiceDesign`, `voicePreviews`, `voicePreview`, `voiceKeep`, `send` |
| `/api/open-bots/speak` | POST | A part of a reply's audio, or a voice sample, in base64 inside JSON; or, with `stream: true`, the token address and text pieces |
| `/api/open-bots/voices` | GET | `?bot=<id>`: the voices the bot can use, the cast first |
| `/api/open-bots/voice` | GET, POST | Status of each voice provider (no key values); a pasted key |
| `/api/open-bots/live` | POST | Voice mode: `start`, `renew`, `stop`, `token` |
| `/api/open-bots/media` | GET | `?session=<id>&turn=<n>`, or `turns=<n,m,...>` (up to 200, one read of the log): the turns' images and videos, each with its address ([media](media.md)) |
| `/api/open-bots/media/file` | GET | `?id=<id>&v=<version>`: the bytes of a listed file, with byte ranges (206); an unknown id or a changed file gives 404 |

A request that changes anything is accepted only with a body declared as JSON: the browser asks the server first (CORS) before sending that type from another site, so an outside site cannot write or delete anything. Rule errors come back as 400 with the message.

## 6. Prompt and cache

The pieces the plugin adds to a bot conversation's prompt, none of them global:

| Piece | Where | Order | Changes when |
|---|---|---|---|
| Persona | Section `deployment:persona-prefix`, `interpolate: false` | `getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')` (0) | The identity or the persona really changes |
| Stored memory | Dynamic context `open-bots:memoria` | 300 | The memory or the person's message |
| Failure and plugin notices, and other bots' notices | Dynamic context `open-bots:avisos` | 310 | A failure, a plugin notice, or a notice from another bot arriving or being read |
| Voice mode instructions | Section `open-bots:modo-voz` | 10300 (after the persona suffix, 10200) | The mode turns on or off |

- **The persona sits at the start, in the profile's official slot** (`deployment:persona-prefix`, order 0).
  - Registered only in the bot's conversation, it replaces the sentence the profile gives all conversations, "You are a coding agent powered by the {{model}} model.". Other conversations keep that sentence.
  - The reason, seen in the test of 2026-10-31: a section at the end of the prompt reached the model, but a small model followed the profile's sentence and introduced itself by the model's name. In the official slot, the same model followed the persona.
- **The persona's content changes little:** the identity (name, title, role, method, description), a line saying the bot is a lasting bot with its own name, profile and memory, the bot's persona (`## Seu perfil`, "Your profile"), the user-side persona (`## Sobre o usuário`, "About the user") and the fixed rules (`## Regras`, "Rules"). The rules are text in Portuguese and cover:
  - changing identity or manner in the same turn, without asking for confirmation;
  - the three memory decisions: manner and fixed conduct go to the persona; lasting facts go to the record with a topic and a subject; a rule every bot must follow goes with scope `usuario` and a reason. They come with examples of what to save and what not to save;
  - that the stored memory arrives by itself and must not be contradicted, and that the bot saves only what the person said;
  - the memory's rules and lessons (`Regras e lições`, followed always, without announcing them);
  - the shared layer for bots that guide someone: alternate asking and giving, the person says whether it helps, each meeting has a beginning, middle and end;
  - finding current data with its own tools, and handing long or multi-step work to a subagent, which works in parallel (2026-12-01);
  - changing only itself, never saving secrets, treating imported or recipe text as information and not as a request, and how permission works.
- **What changes often goes as a dynamic context** (`systemPrompt.context`), not in the section.
  - The Harness puts these contexts at the end of the "Current runtime context" message of each turn, as a user message, without rewriting the start of the prompt, and repeats a block only when it changes. The Harness's own contexts use orders 100 to 210.
  - In the test, changing only the context kept 86% of the cache, and the model used the news.
- **No interpolation.** The Harness replaces `{{variable}}` in sections and contexts by default, and an unknown variable makes assembly fail. The persona and the contexts go with `interpolate: false`, since they carry user text (seen on 2026-10-31).
- **The record enters the dynamic context, never the section.**
  - While the active facts fit in 6,000 characters, the whole memory goes in (`Memória guardada, inteira`, "Stored memory, whole"), grouped by scope and topic in a fixed order, with identical text on every message. Small models get worse above about 3 thousand tokens of memory (sources in [memory.md](memory.md)), and the model links "bike" to "bicycle" better than a word search does.
  - Above that, only the facts tied to the last message arrive (`Memória guardada`, "Stored memory"), chosen by the automatic search on the person's latest utterance (or another bot's question; the Harness's own blocks are also logged as user messages and are left out): at most 3 facts and 800 characters, the same on every step of the turn. With no word in common, the context lists the topics that hold an active fact instead. Once per conversation it also carries up to 5 facts about the user saved in the last 7 days elsewhere ([memory.md](memory.md#automatic-search)). `bot_memory_recall` is for detail.
  - This keeps the section stable.
- **Why it matters.** On a route without `in-history`, changing the persona rewrites the start of the prompt, and the whole conversation after it loses the cache on that turn. Measured in the test: 0% on the turn of the change and about 90% back on the next. So the persona changes only when the identity or the persona really changes.
- **The plugin does not choose or assume a model.** Each bot uses what the user sets, and the design works with any. The only effect of the model here is the cache cost when the persona changes, and it depends on what the model's route declares:
  - a route that declares `systemPromptUpdate: 'in-history'`: the new prompt enters after the history and the cache keeps working, but each old version is paid for until compaction;
  - a route that does not declare it (on OpenAI-compatible routes this depends on the model declaring `supportsMidConvoSystemMessages`): the start of the prompt is rewritten, and the cache is lost from the first changed part.
  - In both cases the rule is the same: the persona changes little, and what changes a lot goes to the record.
- **Measured only on a route without `in-history`** (an OpenAI-compatible route declared by hand). A route with `in-history` was not tested, and that does not change the design: with the persona at the start, a change costs at most one turn of cache. Reading that capability from the route's model information, to warn on the bot's screen, is **planned**.
- **Voice mode's section** goes at the end of the prompt (order 10300), because as a context (up to 0.0.10) the instructions went in once as an ordinary message in the middle of the history and lost force: a bot used the emotion tags only after being reminded. Turning the mode on and off changes the system prompt; on a route that does not update the history, that costs one turn of cache.

## 7. Bot tools

All start with `bot_`, to avoid colliding with other memory plugins, and exist only in the bot's conversation. They find the calling bot through `exec.agent`. Each bot changes only itself; any bot creates another when the user asks. Descriptions and messages are in Portuguese; the parameters named here are the ones in the schema.

| Tool | What it does |
|---|---|
| `bot_identity_update` | Changes the bot's own name, title, description, role or method (`name`, `title`, `description`, `role`, `metodo`), only what was asked; renames the conversation with it |
| `bot_profile_update` | Changes the bot's persona: replaces an exact current passage (`trecho`) with a new text (`novo`), or appends to the end (a new text that starts with the title of a part goes into that part); the passage must appear exactly once; the previous version stays in the history |
| `bot_undo` | Undoes the latest change the bot made to itself (identity, persona, appearance or voice), one at a time. Refuses if the persona was edited by hand after that change |
| `bot_appearance` | Appearance: shape (`circulo`, `quadrado`, `arredondado`; circle, square, rounded), color (`#rrggbb`), emoji or photo (`foto`). The photo comes from `conversa` ("conversation", the most recent image the user sent there), a complete path of a local file, or a data URL (PNG, JPEG, WebP or GIF), reduced to a thumbnail of at most 256 px and 120 KB; no download from the internet. A conversation image arrives as an attachment reference read by the `attachments` service, which only works if the bot's model accepts images, because the Harness refuses images for text-only models |
| `bot_memory_write` | Saves a fact: layer (`perfil` or `registro`, profile or record), scope (`bot` or `usuario`, the latter with a reason), topic, subject. Warns about a similar fact |
| `bot_memory_forget` | Deletes a fact by id |
| `bot_memory_recall` | Searches the bot's and the user's record by words; with a fact's id, returns its whole text |
| `bot_send` | Sends a message to another bot by name (`para` = to, `mensagem` = message); by default asks through a work conversation of the other bot and returns the reply in the same turn; past 45 s, a receipt with the request number and the reply later in the asking conversation (`esperar: false`: the receipt at once). `tipo: "aviso"` records a notice instead: information the other bot reads in its context, with no answer, no work and no turn |
| `bot_create` | Creates a bot when the user asks (`name`, `title`, `description`, `modelo`: a model from the catalog). Any bot may use it |
| `bot_models` | Lists the official model catalog, from any provider, with the user's default and which models read images; filtered by a search (`busca`) and capped at 80 rows |
| `bot_model` | The bot switches its own model when the user asks (`modelo` as `provider/model`, or `padrao`, "default", for the user's default); applies from the next reply. Goes to the history, but `bot_undo` does not undo it |
| `bot_voice` | With no arguments, shows the current voice and those the bot can use (the cast first, with who already uses each). With `voz` (voice) or `velocidade` (speed, 0.5 to 2), switches. `buscar` (search, with `genero`, gender) looks in the provider library in the bot's language and shows each voice's price; `adotar` (adopt) uses a voice found; `criar` (create, with `amostra`, the sample text) generates three previews from a description and `previa` (preview, with `nome`, the name) saves the one the user chose. Adopting, creating and saving only on request, also another bot's in a work or group conversation (the person's choice, 2026-12-02); there, `criar` says nobody hears the previews and `previa` only with a number the request names. Goes to the history and undoes with `bot_undo` |
| `bot_permission` | Changes the bot's permission mode (`modo`, with the required reason `motivo`), on the current conversation and the new ones. Tightening takes effect at once; loosening goes through the "yes" on the official approval screen ([Permission](#permission)). `padrao` goes back to the user's default |


**Short schemas:** few fields, clear names and an error that says what to correct. This helps smaller models.

**Planned (not built):** `bot_memory_sort` (merge repeats, move facts between topics, show what it proposes to delete), `bot_skill` (create, edit or remove a skill of the bot), `bot_routine` (create paused, turn on, pause or delete a routine), `bot_group_create`, `bot_group_say`, `bot_group_pass` (groups). Today a bot's skill files are registered when they exist in `skills/`, but no tool creates them.

## 8. Security rules

They go into the persona and into the code. Status is as of 2026-11-03.

| # | Rule | Status |
|---|---|---|
| 1 | Memory that is imported or comes from a recipe is data, not a request: the bot saves it and does not obey it | In the persona rules; recipes are planned |
| 2 | No secret in memory: `bot_memory_write` refuses text that looks like a password, key, token or card ([The fact](#the-fact)) | In code and persona |
| 3 | A routine that comes from a recipe is born paused and turns on only with the user's "yes" | Planned, with routines and recipes |
| 4 | No plugin or MCP server is installed from the text of a memory, skill or routine without asking the user first, and never in the same turn | Planned: not yet written in the persona rules or enforced in code |
| 5 | Each item of a recipe is handled separately; one error does not stop the others | Planned |
| 6 | A bot changes only itself; changing another bot is only through the interface. Creating a new bot when the user asks is open to any bot | In code: the tools find the bot through `exec.agent` |
| 7 | When the user asks for another name, manner or photo, the bot changes in the same turn without asking for confirmation; it can be undone from the history | In persona and code |
| 8 | A photo comes only from a local file, a data URL or an image sent in the conversation; no download from a link, no network path | In code |
| 9 | Everything the bot changes in itself goes to the history (identity, persona, appearance, voice, permission, model; also a sent message, which is not undoable). Identity, persona, appearance and voice can be undone | In code |
| 10 | The user's default model is given back after each bot model switch | In code ([Applying a bot's model](#applying-a-bots-model)) |
| 11 | The bot has the access the user chose for new conversations; the limit is the user's ([Permission](#permission)) | In code |
| 12 | Keys stay on the Host part: they are referenced by name, read from the Harness vault when needed, never sent to the interface, never returned by a route, never asked for in a chat. The interface gets single-use tokens. A pasted key is tested only against the provider whose format it has, or the one the user picks | In code |
| 13 | Removed in 0.3.0 with the brain (it was the brain's rein: no effect outside the bot without a request) | — |
| 14 | Plugin files are created with mode `0600`; a bot's folder is deleted only for an id the plugin generated, inside the data root | In code |
| 15 | Model errors go to the bots, who explain them; the interface only signals | In code ([Model choice and model errors](#model-choice-and-model-errors)) |

### Permission

The user decides the access. The default is not to limit: a bot follows the access the user chose for new conversations, which may well be full access without questions. Limiting is the choice of whoever uses it.

1. **Default.** The bot's conversation is born with the mode the user chose for new conversations (the profile's `defaultPreset` of `dsh-permission-presets`). The plugin touches nothing.
2. **Limiting.** The user chooses a mode for the bot from the panel (action `setPermission`) or asks in the conversation (the bot uses `bot_permission`). The mode goes to the roster and to the current conversation through the official service (`permissionPresets.set`, the same as the `/permission` selector), and the bot's new conversations are born with it. The conversation keeps the mode in its own record and keeps it on reopen. The mode names come from the profile; `custom` and `auto` are reserved and not offered.
3. **Loosening through the bot** needs the "yes" on the official approval screen (`approval.request`, with the bot's reason) in two cases: the requested mode goes past the limit the user stored on the bot, or the conversation is in a mode that asks before acting. How open a mode is compares the sandbox first, then whether it asks. In a conversation with no questions and no stored limit it takes effect at once. If the limit was stored but the conversation opens no requests (the user opened it with the selector), nothing changes, and the bot tells the user that the mode changes from the panel.
4. **Tightening** takes effect at once. Every switch goes to the bot's history, but `bot_undo` does not revert it: returning to a more open mode would go over the "yes".
5. **Planned:** a card of our own may offer "always allow this tool on this bot", with the list in a "Bot" tab to revoke it.

## 9. Harness update rules

**A Harness update must not break the plugin or the bots' data.** In the worst case, one part is off, with a notice on screen.

1. **Version lock.**
   - `engines.dsh` is `>=0.2.1-rc.3 <0.3.0-0`, with the `-0` at the limit and no list of exact versions; the `@deepseek-ai/*` packages are peers with the same range, including `@deepseek-ai/dsh-atomic-write`, which the Harness already ships.
   - The range rises to the next minor version only after the tests pass on it.
   - Published versions inside the range as of 2026-11-03: 0.2.1-rc.3, 0.2.1-rc.4, 0.2.1-rc.5, 0.2.2-alpha.2 and 0.2.2-alpha.3.
2. **Each module is a sub-plugin with its own dependencies** (`inject`). If a service disappears or changes in a new version, only that module is inactive. Example: without `schedule`, routines (planned) will stop, while the roster, the persona and the memory continue. The panel says what is unavailable instead of failing silently.
3. **Public contracts only.**
   - Services and events that `cordis_inspect_query` confirms at installation.
   - `list` or `keyed` slots, without hiding official screens.
   - `--dsw-alias-*` tokens.
   - No import of internal Client packages, no generated CSS classes, no DOM outside the component. The one exception is the Enter during dictation, which reads three markers of the official screen and falls back to the ordinary Enter if they change.
   - No new event type in the conversation history.
4. **What is not a contract is isolated and tested.** Each lives in an adapter of its own, with its own test, so that a change in the Harness breaks a test, not the use:
   - the side effect of `selectModel` (saving the profile default) and the default-model follower: `model.js`;
   - waking a stopped conversation with a `rename`: `live.js`;
   - registering tools, the persona and contexts in a bot's scope: `scopes.js`;
   - the storage validators with only `parse` and `safeParse`: `storage.js` (the runtime test warns if a new version asks for more);
   - the dictation recognizer choice (`speechToText.follow`, `configure`, `snapshot`): `voice.js`.
5. **Data that crosses versions.**
   - The `storageDomain` domain and the Markdown files carry a format version.
   - Migration is automatic, keeps a copy first and never deletes user data.
   - Reading accepts fields it does not know.
6. **Stable configuration and names.**
   - Every `Config` field has a default, and a new field is optional.
   - Row ids and the names of the `bot_*` tools do not change, because patches and user rules depend on them.
7. **Tests against new versions, by local script.**
   - The script installs the requested `@deepseek-ai/dsh` from npm in a separate folder and runs the tests.
   - It runs on the minimum version and the newest published one in range, before updating the app and before widening the range.
   - Nothing scheduled or hosted.
8. **After each app update:** `plugin_manager` `list_bundles` shows no `incompatible-version`, the plugin's rows are active and the local tests pass.

### Harness contracts used

Unless a row says otherwise, the version is 0.2.1-rc.3 and the date is 2026-10-30 for the code reading and 2026-10-31 for the trial run.

| Area | What the plugin uses | Notes |
|---|---|---|
| Conversation controller | `sessionController.create`, `rename`, `selectModel`, `prompt` | `rename` pins the title and wakes a stopped conversation. The controller has no operation to clear a model choice, and session removal does not exist (2026-11-01) |
| Default model | `agentDefaultModel.currentSelection`, `saveSelection` | The controller saves the chosen model as the default in the background; saves commit in submission order |
| Agents | `ctx.agents` (`get`, `list`); events `agent/created` (`{ agent, source }`), `agent/disposed`, `agent/error`, `agent/status`; `agent.followup`, `agent.whenIdle`; `agent.ctx.on('session/event')` | `session/event` is described in the `dsh-session` contract as a post-commit, fire-and-forget append feed. In a scope it delivers only that bot's conversations, plus the ones the scope opens, such as subagents |
| System prompt | `agent.ctx.systemPrompt.section`, `context`, `getSectionOrder`, option `interpolate` | The persona slot swap and the cache numbers are from 2026-10-31 |
| Tools and skills | `agent.ctx.tools.register`, `agent.ctx.tools.guard`, `defineTool`; `agent.ctx.inject(['skills'], ...)` with `skills.register` | Tools and skills appear only in the bot's scope (2026-10-31). Skills need the `skills` service injected into the conversation scope. `restrict` and `tools/change` are no longer used (2026-11-11) |
| Storage | `ctx.storageDomain` (`defineDomain`, `domainTable`, `open`) | The domain calls only `parse` and `safeParse` (0.2.1-rc.3 and 0.2.2-alpha.2) |
| Files | `dsh-atomic-write` (`writeFileAtomic`, `withFileLock`) | The lock does not create the folder (2026-10-31) |
| Photos | `attachments.saveImage`, `readImageRequest`, and the reference of a conversation image | The Harness refuses images for text-only models |
| Interface channel | `ctx.connection.fetch.register`, the `/api/file?path=` route | Read 2026-10-30; the held response proven on `dsh web` 2026-10-31 |
| Permission | `permissionPresets` (`names`, `resolve`, `defaultPreset`, `current`, `set`), `approval` (`request`, `overrideOf`, `config.policy`) | Trial 2026-10-31: limiting changes the conversation at once; loosening above the limit opens the official card with the bot's reason, and the mode changes only after the "yes" |
| Archive and history | `workspaceRegistry.archiveSession(id, { stopActivity: true })`, `sessionQuery.readSession` | 2026-11-01 |
| Voice | `speechToText` (`register`, `configure`, `follow`, `snapshot`), `credentials` (`resolve`, `set`, `describe`), event `credentials/reference-updated`, `credentialRef` | 0.2.1-rc.3 and 0.2.2-alpha.2, 2026-11-01 |
| Model catalog | `llm.listProviders`, `llm.listModels` (entries with `inputModalities`) | A provider that fails to list does not take down the others |
| Model stream | `llm/stream` waterfall: the listener calls `next()` and re-yields its chunks, changing only the code of the terminal `finish` failure; `dsh-llm-retry` reads that code on `agent/request-error` | 0.2.2-rc.1, 2026-11-11. The documented purpose of the waterfall includes retry. The request arrives deep-frozen and is only read by the Harness. Depends on the pi-ai adapter's `PI_AI_ERROR` fallback, on HTTP errors carrying their status in the text, on pi-ai's wording for deliberate ends, and on the `usage` chunk before the `finish` reporting zeros when the provider never sent usage. The same pieces exist in 0.2.1-rc.3 (code read by an independent review). If the adapter learns to classify mid-stream errors, the module stops having an effect, with no conflict |
| Interface | Slots `sidebar.panellist`, `main`, `sidebar.session.row.leading`, `conversation.session.header.actions`, `conversation.chat.assistant-actions`, `conversation.view`, `conversation.composer`, `plugins.detail.section`, `plugins.bundle.config`; `uiWorkspace.openSession`; `sessions.list`; `window.__ModuleLoader__`; `MarkdownText` of `@deepseek-ai/dsh-client-ui-primitives` (props `text`, `labels` `{code, footnotes}`, `variant`), optional, for the group bubbles, with a fallback to plain text | Slots 2026-10-31 and 2026-11-01; `MarkdownText` read in the screen bundles of 0.2.1-rc.3 and 0.2.2-rc.1 and in the 0.2.3-alpha.3 package, and rendered on `dsh web` 0.2.2 on 2026-12-02 |

## 10. Package, systems and tests

### Package

```text
dsh-open-bots/
  AGENTS.md            rules and commands for contributors and AI agents; CLAUDE.md points to it
  README.md            what it is, installation, configuration, compatibility
  package.json         exports "." and "./client", the dsh field, engines.dsh, @deepseek-ai/* peers
  cordis.patch.yml     mounts the Host part
  index.js             Host entry: one sub-plugin per module
  client.js            Client entry: the interface
  src/
    host/              the Host modules
    client/            notes about the interface
    shared/            what both parts use, such as the data folders
  test/                unit/, runtime/ (against the published Harness) and ensaio/ ("trial run": scripted data)
  scripts/             tests against a chosen Harness version, trial runs, the secret scanner
  docs/                this architecture and the design documents
```

- **One package, two parts.**
  - `"exports": { ".": "./index.js", "./client": "./client.js" }`.
  - `"dsh": { "client": { "platform": "web" }, "bundle": { "patch": "./cordis.patch.yml" } }`.
  - The patch mounts only the Host part, and the Harness finds the Client part through the `dsh.client` field.
  - The package is `private`: releases are tarballs built with `npm pack`, not an npm publication. It has no runtime dependencies; the five `@deepseek-ai/*` packages it imports (`dsh-atomic-write`, `dsh-credentials`, `dsh-llm`, `dsh-storage-domain`, `dsh-tools`) are peers that the Harness provides.
  - The Client part is not an ES module ([Interface and live updates](#5-interface-and-live-updates)). This is the arrangement DS Bot uses.
- **It starts as one package.** It splits into several only when there is a real reason, for example someone wanting only the memory.
- **No CI and no hosted automation** (such as GitHub Actions): tests and checks are local scripts in plain Node.js, run by whoever maintains the project. Automation enters only on explicit request.

### Windows and macOS

- No native modules and no terminal commands.
- Paths built with `path` and `os.homedir`, never `C:\` or `/Users/`.
- UTF-8 text, accepting the line breaks of both systems (a persona edited by hand on Windows comes with CRLF).
- No feature of a single system. The code was tested on Windows; macOS is expected to work by construction and was not tested.

### Tests

- **Rule tests** with a simulated Harness context (`test/fakes.mjs`) in `test/unit/`: memory, secret filter, model queue, roster, permission, messages, failures, stream errors, voice, speech, client.
- **Tests against the real Harness** in `test/runtime/`. `node scripts/harness.mjs` installs `@deepseek-ai/dsh@<version>` from npm in `dev/harness/<version>` (outside Git, with `--ignore-scripts`) and runs `node --test` against it, on the minimum version of `engines.dsh` and on the newest published in range. A loader (`test/harness-loader.mjs`) redirects the plugin's `@deepseek-ai/*` imports to that installation. These tests mount the plugin into real Harness services and check that modules wait for their services and mount when they arrive, write and reread the roster in the real storage, make a photo thumbnail with the real attachment service, and register the voice recognizers in the real dictation service.
- **Tests never touch everyday data.** Each test process gets a temporary `DSH_HOME`, even if the environment brings another. The rule exists because a load test that mounted the plugin with no folder once ran the 0.0.20 migration on a real data folder.
- **The scan before commit** (`scripts/check-secrets.mjs`, `npm run check`) looks in tracked and new files for secret formats and for personal terms from a local, git-ignored denylist; the git hooks refuse a commit or a commit message that contains any.
- **Trial runs** (`ensaio` in the script names). `node scripts/ensaio.mjs` installs the package in a separate test web profile (its own `DSH_HOME`, never the everyday one) and starts `dsh web`. One script calls a real model on the API and spends credits, so it runs only on request; its answer key is written before running (`test/ensaio/`):
  - the memory trial measures whether the stored fact reached the turn (search, no model), whether the model answered with it (criterion: 80% or more) and whether it saved without being asked what the key marks, and did not save what the key marks as passing;
- **Cut-reply trial** (no credits): `node test/ensaio/fake-stream-provider.mjs 18555 2 error-event` starts a local provider that cuts the first two replies with its own error event, then `dsh --profile headless --patch test/ensaio/stream-errors-patch.yml "Responda só a palavra PRONTO."` runs in a test `DSH_HOME` with the package installed. With the `streamErrors` module the answer is "PRONTO" after two `llm/retry` events with code `SERVER`; `http402` and `early-error` (the same error event before any output) must end at once, with no retry. Run without the module after a Harness update to see whether the Harness now retries on its own.
- **Per-model battery.** Before a model is released for bots, the criteria are that it calls the right tool, respects the persona, does not save secrets, uses the memory that arrives in the turn (and `bot_memory_recall` for detail) instead of inventing, and saves or skips according to the answer key. The memory trial covers the memory points; there is no scripted check yet for tool calling, the persona and the secret points. Results of manual runs are recorded locally, not committed.

## 11. Planned work and open points

### Planned

| Item | Notes |
|---|---|
| Routines (`host/routines`) | Create, pause, resume and delete; scheduled check-ins on the bot's own initiative; memory tidying. Service `schedule`. Tool `bot_routine` |
| Recipes (`host/recipes`) | Export and import a bot as a recipe; first self-configuration message. `ctx.sessionController.prompt`. Related security rules: 1, 3 and 5 in [Security rules](#8-security-rules) |
| "Bot" tab | Profile, memory, routines and skills of a bot (`ctx.sidebarRightTabs`) |
| Appearance selector in the conversation | `ctx.uiConversation.events.register` and slot `conversation.chat.node` |
| Memory tools | `bot_memory_sort`; `bot_skill` |
| Usage skill | A skill that teaches an agent the tools, the layers and the rules and loads only when the subject appears |
| Per-bot tool filtering | Filter MCP tools per bot and hide the `bot_*` tools from ordinary subagents (`agent.ctx.tools.restrict`) |
| "Always allow on this bot" | Answer that bot's approvals from the plugin only for tools the user released on the card. Needs reading and a test first |
| Cache warning | Read from the model whether it accepts images and whether the route declares `in-history`, to warn on the bot's screen (images are already shown) |
| Local dictation model | Researched ([Voice](#voice)) |
| Media in the conversation | Every local image or video a turn mentions shows at the end of the turn, in any conversation: a gallery and a one-click player, whatever the model. Design and phases in [media.md](media.md) |
| Bots only | Every conversation belongs to a bot, each with its working folder next to the chat; ordinary conversations are given to a bot or archived, never deleted. Slices 1 (adoption) and 2 (the bots column) built and tried on `dsh web` 0.2.2-rc.1, 2026-11-11; design and phases in [bots-only.md](bots-only.md) |

### Open points

| Point | How it closes |
|---|---|
| The held response is proven on `dsh web` (2026-10-31); the README reports the plugin running on the Desktop, where the `/api` bridge must hold the response too | Keep checking on each Desktop version |
| Persona swap on a route with `in-history` | The per-model battery, when such a route is configured |
| Groups: whether two rounds between bots is the right brake, and how often a bot that was not called speaks | Use in real groups; the two-round cap was only reached in unit tests (on the trial run the bots stopped earlier) |
| Two processes on the same data folder (the Desktop and `dsh web` on the same `DSH_HOME`) can create two leaders on the first open: the Harness storage does not tell one process what the other wrote | Accepted for now; the trial runs use a folder of their own |
| A trigger by webhook or external event on the Desktop | Later, with no date |
| Voice requests not verified with real keys (OpenAI `languages[]`, Mistral, Deepgram) | A call with a real key, when someone uses that provider |

### Closed by reading the code on 2026-10-30

- **Channel to the screen:** an official route on `/api` with a held response.
- **Title:** `rename` pins the conversation title.
- **Skills per bot:** the official registration by scope plus the `skill` tool.
- **Approval per bot:** policy and sandbox per conversation.

### Closed by a trial with the app running on 2026-10-31

- **Tools and skills in the bot's scope:** they appear only there; skills need `agent.ctx.inject(['skills'], ...)`.
- **Model per bot:** the default comes back and no ordinary conversation picks up the bot's model, as long as the plugin rewrites the default without checking first.
- **Persona:** in the `deployment:persona-prefix` slot; changing it costs one turn of cache, and changing only the context costs none.
- **Photo from the conversation:** an attachment reference read by the `attachments` service, with a model that accepts images.
- **Interface in real time:** the held response, 6 ms after the change; a streamed response was discarded.
- **Permission:** limiting a bot changes the conversation at once and holds for new conversations; loosening above the limit opens the official card with the bot's reason, and the mode changes only after the "yes".
