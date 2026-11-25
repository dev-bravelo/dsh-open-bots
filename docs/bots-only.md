# Bots only: every conversation belongs to a bot, each one in its folder

**Status: phase 1 started** (2026-11-11): the maintainer asked to start with the recommended answers to the [decisions](#decisions-for-the-maintainer). **Slice 1, adoption on the Host part, is built and tried** on `dsh web` 0.2.2-rc.1 with a fake model: a conversation started from "New Session" became the leader's, its first request carried the bot's persona and tools, its title became the bot's name, and an older conversation with messages stayed out ([what the trial taught](#what-the-trial-of-slice-1-taught)). **Slice 2, the bots column, is built and tried** the same day on `dsh web`: the bots replace the Harness's conversation list, in light and dark, with the sidebar collapsed and in the phone drawer ([what it taught](#what-the-trial-of-slice-2-taught)). Harness facts on this page come from reading the code of DeepSeek Harness **0.2.2-rc.1** on 2026-11-11 and from looking at `dsh web` the same day, in a test `DSH_HOME`, with and without the plugin. The points marked *phase 0* still need a trial.

**Contents:** [Goal](#goal) · [What stays as it is](#what-stays-as-it-is) · [What the plugin has today](#what-the-plugin-has-today) · [What the Harness offers](#what-the-harness-offers) · [Design](#design) · [Experience](#experience) · [Trial of slice 1](#what-the-trial-of-slice-1-taught) · [Trial of slice 2](#what-the-trial-of-slice-2-taught) · [Scope of the change](#scope-of-the-change) · [Phases](#phases) · [Decisions for the maintainer](#decisions-for-the-maintainer) · [Open points](#open-points)

## Goal

With the plugin on, the person sees only bots. There is no conversation outside a bot:

- the sidebar lists the bots (the leader first) and, under each bot, its conversations;
- every new conversation, however the person starts it, is a conversation **of a bot**;
- every conversation keeps a working folder, shown next to the chat, and the bot works there as an ordinary Harness agent does today: it reads and edits files, runs commands, starts jobs and subagents, under the permission mode and the approvals of the Harness.

The rule for the build: **reuse the existing structure first**, the Harness's (conversations, workspaces, the folder picker, permission modes, approvals, archive, the conversation header) and the plugin's (roster, Bots panel, scopes, permission and archive modules). Build only what is missing.

## What stays as it is

- **The conversation is a Harness session.** Each bot conversation has its own log, title, model, permission mode and folder, as today.
- **Commands, files and tools.** Nothing changes in how a bot works on the computer: the folder of its conversation is the session's working folder, and the Harness's tools, sandbox and approvals apply to it.
- **No data is deleted.** The Harness has no session removal, and the plugin does not add one.
- **Headless and CLI runs** (`dsh --profile headless`) have no sidebar and keep working as they do.

## What the plugin has today

| Piece | Where | What it does now | In this plan |
|---|---|---|---|
| Roster | `src/host/roster.js` | A bot is a stored record with one current conversation (`sessionId`) and the earlier ones (`previousSessions`). Each conversation is created with `sessionController.create({ sessionId, cwd })` in the bot's own folder `bots/<id>/trabalho/`, so it sits under "Ungrouped" in the Harness list. It listens to `agent/created` and attaches the bot's scope | Same record. It adopts the conversations the person creates, and creates its own in a chosen folder |
| Scopes | `src/host/scopes.js` | Persona, memory, tools and voice install only in bot conversations | Unchanged: every conversation the person sees is now a bot's |
| New conversation | `roster.newConversation`, header button `dsh-open-bots-nova-conversa` | A fresh conversation of the same bot, with a short opening (an empty session shows as blank) | Built in 0.2.7: born in the bot's own folder; the folder control chooses another before the first message ([Folder](#folder)) |
| Bots page | `client.js`: `sidebar.panellist` icon and the page in the `main` slot | Bot cards (leader first, photo, status, "Nova conversa", "Ajustes"), "Novo bot" | Kept for creating and setting up bots |
| Header | `conversation.session.header.actions` | Bot badge and "Nova conversa" | Gains the folder and the bot that owns the conversation |
| Bots column | `client.js`: `BotsColumn` in `sidebar.workspaces`, priority `-10` (slice 2) | Takes the place of the Harness's conversation list: the leader in front, one row per bot, search, "+" | Built |
| Row avatar | `sidebar.session.row.leading` | The bot's photo in front of its conversation in the Harness list | Removed on 2026-11-11 with the rename sync: the list it decorated is no longer on screen |
| Permission | `src/host/permission.js` | Permission mode per bot through `permissionPresets.set`; loosening asks for a "yes" on the official card | Unchanged; the writable root is the conversation's folder |
| Archive | `src/host/archive.js` | `workspaceRegistry.archiveSession(id, { stopActivity: true })` for a deleted bot's conversations | Reused for conversations the person archives |
| Storage | `src/host/storage.js` | Domain `open_bots`, table `bots`, format 1 | Unchanged: the folder of each conversation comes from the Harness |

## What the Harness offers

Each line is a documented contract (README, the generated Client catalog or the Remote types) unless it says *code*.

| Need | What exists | Consequence for the plan |
|---|---|---|
| Replace the conversation list | `sidebar.workspaces` is a `single` slot that holds the whole list (occupant `WorkspaceBrowser`, `replaceRisk: shadows-shipped-ui`). An entry with a lower `priority` renders in its place; the slot hands the hooks `useSessions`, `useWorkspaces`, `useSessionStatus`, `useSessionAccess`. The whole column (`sidebar`) can be replaced too, taking the brand, the panel list and the settings along | The bots list goes in `sidebar.workspaces`. The rest of the column stays the Harness's |
| What survives the replacement | Outside the slot: the "New Session" button and the brand click, the `session.new` shortcut (Mod+N on the Desktop, Mod+Alt+N on the web), the restore at start, the dialogs | These still create ordinary conversations: the plugin adopts them (below) |
| Turning entry points off | The `session/create` access gate checks peers only, never the owner; a plugin cannot take the `session.new` shortcut (duplicate ids are refused); turning `ui-workspace` off breaks the conversation view, which injects `uiWorkspace` | Blocking is not possible by contract. Adopting is |
| Other entry points | "+" on a workspace row and on "Ungrouped", "Add workspace" (Mod+O), the folder selector of the blank screen (`conversation.hero.workspace`, `single`), the Creator mode, "New task" in Automation, fork | The first two go away with the list; the others are adopted |
| Start of the app | It reopens the last conversation (browser storage) or a blank one in the latest workspace; no setting turns this off; opening a panel (`selectPanel`) cancels it (*code*) | The plugin can open the Bots home or the bot's conversation on start |
| Folder on creation | `sessions.create` / `sessionController.create` take `cwd` or `workspaceId` (not both). With `workspaceId` the session joins the workspace (its list group, the blank screen's folder); with `cwd` it is "Ungrouped". `ctx.workspaces.create({ path })` registers a folder that exists | Bot conversations in a chosen folder are created with `workspaceId`, registering the folder first (*phase 0*: whether the bot's own folder should be a workspace too) |
| Folder of a live conversation | Host only: `workingDirectory.set`, the `working_directory` tool (`cd`). It moves the effective directory; the header's `cwd` does not move, and neither do the sandbox's writable root, the list group and the log folder | "Change folder" opens a new conversation of the same bot in the new folder |
| Folder picker for the Client | `ctx.uiWorkspace.pickDirectory()` (native dialog, local host) and `listDirectory` / `createDirectory` (browse, remote host or SSH); the wrong one fails with `directory-picker/unavailable`, and nothing says which is mounted | Try `pickDirectory`, and fall back to the recent folders when it is unavailable |
| Permissions | The default preset is applied on `agent/created`, to any creator. The writable root is the session header's `cwd` (*code*: `dsh-sandbox-policy`) | A conversation created in the chosen folder gets exactly the rules of an ordinary one |
| What the list knows | Session summaries carry `cwd`, `origin`, `parentSessionId`, `blank` and the projections; a Host plugin can add its own projection to the summary | The bots list reads folder and state from the summaries. Nothing new is stored |
| Archive | Host, Remote and Client. The log stays; an archived conversation runs no steps (nor its subagents); `stopActivity` deletes the scheduled tasks that point to it; unarchiving works | Archive only on the person's request |
| Other creators | Subagents: `origin: subagent`, hidden from the list, inherit the parent's roots. Agent Teams: children of the lead, same folder. Schedule: `create` with `cwd`, then attached to that folder's workspace. Headless: its own profile. Fork: keeps the folder | Children stay inside their bot conversation; schedule conversations are adopted |
| Phone | The same web client; the sidebar becomes a drawer below 768 px | The bots list has to work in the drawer |
| Already on screen (seen) | The blank screen offers the folder ("Default workspace ▾", with "Add workspace…"), the agent mode and the access mode. The conversation header has "Open in File Explorer" and "More ways to open". The list menu groups, orders and filters archived conversations | "Open the folder" exists: the plugin does not build it |

## Design

### Every new conversation becomes a bot's: adopt, don't block

Since the owner can always start an ordinary conversation, the plugin does not fight the entry points. It adopts:

- **Which conversations:** a root conversation the person creates (not a subagent, not a child of a bot conversation, not one the roster created itself), from any entry point: "New Session", the shortcut, the blank screen, fork, Automation.
- **When:** on `agent/created`, which the roster already listens to, so the persona, the memory, the tools, the bot's model and its permission mode are in place before the first step. The agent loop announces a new conversation with `source: "startup"` and a reopened one with `"resume"`; a reopened conversation is adopted only while it is a blank draft (no message yet), because the Harness reopens the draft it left.
- **A draft becomes current with the person's first message.** Until then it is the bot's (in `previousSessions`) and the real conversation stays current, with its brain and its messages from other bots. An unused draft leaves the list when a newer one comes, so drafts do not pile up. A conversation that already has messages (a fork, the Automation) becomes current at once.
- **Its title:** the bot's name, which pins it, as for the conversations the roster creates. The Harness's automatic title would otherwise read, on screen, as the person renaming the bot.
- **To which bot:** the bot whose conversation was open last, or the leader ([decision](#decisions-for-the-maintainer)). The header lets the person move the conversation to another bot.
- **What adoption does:** the conversation joins the bot's list (`previousSessions`, or `sessionId` when it is the newest), the scope attaches, the bot's model and permission mode apply, as for any bot conversation. The folder the person picked stays.

### The sidebar: one row per bot

The target is a two-column screen whose left column lists **bots, not conversations**:

- **Top:** search and "+" (new bot, or new conversation with the bot that is open).
- **The leader** in front: a large photo with its live state and "name · title".
- **One row per bot:** photo, "name · title", the start of the last message, the live state from `useSessionStatus` (working, waiting for approval, failed). A click opens the bot's current conversation. Groups, when built, are rows too, with the members' photos.
- **Footer:** the account and a grid button that holds what the Harness puts in the column today ("Plugins", "Automation tasks", settings, the Bots page).
- **The other conversations of a bot** are not in the sidebar: they open from the conversation's header ("Conversas") and from the bot's card in the Bots page, each with its folder and its last message.

How to get there with the Harness's slots, from the most to the least kept by the Harness:

1. **Only the list:** an entry in `sidebar.workspaces` with a lower `priority`. The Harness keeps its brand, its "New Session" button and its panels above the bots. It is the smallest change, and it is the Harness's column with our list inside.
2. **The whole column:** an entry in `sidebar` with a lower `priority`. The target layout above needs this. The plugin then draws the brand, the panels and the settings entry itself, through the official services, and has to keep them in step with each Harness update ([decision](#decisions-for-the-maintainer)).

Opening a conversation is `ctx.uiWorkspace.openSession`, as the panel does today. The Bots page stays for creating bots and their settings.

**Built in slice 2 (option 1, the list only):**

- **Top:** the label "Bots", the search (name or title, ignoring case and accents; Esc closes it and gives the keyboard back to its button) and "+", a new conversation with the bot that is open, or with the leader.
- **The leader** in front, compact as in the reference: a 52 px photo with a star and "name · title"; under it only a live state (working, a failure, its brain at work), never the start of its last message. When it is the open bot, the mark hugs the photo and the name (2026-11-12: a full-width 117 px block read as out of proportion on the Desktop).
- **Geometry of the Harness sidebar:** the column keeps the list's right padding (`--dsh-sidebar-inline-padding`), and rows are painted 3 px inside the edges (`--dsh-sidebar-paint-inset`) with 12 px corners and the photo where the Harness puts its icons (`--dsh-sidebar-row-padding`), so the open bot lines up with "Plugins" and "Bots" above.
- **One row per bot:** a 36 px photo, "name · title", and the second line the Bots page already uses (working, "Não respondeu agora", the start of the last message, or the model).
  - Working counts any of the bot's conversations, an older one included.
  - A click opens the bot's current conversation; a bot with none gets one, so no row is a dead end.
- **The open bot** is marked by reading the open conversation the way the Harness's own list does: the session the main view holds (`retainedBy.mainView`). The blank screen is a draft that is already a bot's, so it marks that bot: the first message goes to it.
- **Sidebar collapsed:** the photos only, each named for screen readers ("Abrir a conversa com Bia, trabalhando").
- **States:** skeleton while loading, "Os bots estão indisponíveis agora…", "Nenhum bot ainda…", "Nenhum bot com esse nome."
- **Look:** the Harness's tokens (`--dsw-alias-*`), so light and dark follow the app; 44 px targets on touch screens; no pulse with reduced motion.

### The conversation screen

- **Header:** the bot's photo and name, the folder chip ("projeto-x ▾") and the menu with "Conversas", "Nova conversa", "Trocar pasta", "Mover para outro bot". The Harness's "Open in File Explorer" stays next to it. *Phase 0:* how far the Harness's own header (tabs Chat, Trajectory, Voz; agent mode) can be reduced through its slots.
- **Composer:** "Mensagem para <bot>", with the Harness's "+", access mode and model; the plugin's voice button, as today.

### Folder

Built in 0.2.7 (2026-11-25), with a simpler rule than the one first drawn here: **the folder belongs to the conversation and is chosen at its start.**

- **What a folder is for.** It is focus, not a fence. A conversation born in a project folder gets, from the Harness, that project's Git (the changed-files summary), its instruction files (`AGENTS.md`, `CLAUDE.md`) and its writable root under `workspace-write`. The bot may still work elsewhere, under the conversation's access mode. The bot's own folder (`bots/<id>/trabalho/`) stays its place for its own files.
- **The rule.** "Nova conversa" opens the chat with no folder: the conversation is born in the bot's own folder. Before the person's first message, the folder control in the composer's tool row chooses a folder, or not. From the first message on, the folder is fixed until the next new conversation, which starts with no folder again.
- **Why "before the first message".** The Harness never moves the folder a conversation was born in (`cwd` in its header is immutable, and the writable root and the Git discovery follow it). The effective working directory can move mid-conversation (`workingDirectory.set`, the `working_directory` tool), but only the instructions and the context line follow it: Git and the writable root stay behind. That half-focus is why changing the folder mid-conversation was dropped (maintainer, 2026-11-25).
- **How it is done.** The opening the roster sends has already created the conversation when the chat shows. Choosing a folder then opens a conversation born in it (`sessionController.create({ sessionId, cwd })`) in place of the untouched one, which is archived and leaves the bot. It costs a second greeting. If the person wrote in the meantime, the old conversation is kept instead of archived.
- **The control.** `FolderControl` in `conversation.input.left`, after the access mode, which speaks of the same folder: folder icon, the folder's name ("Sem pasta" when it is the bot's own) and a caret; below 600 px the icon alone, with a 44 px target. Its menu, drawn in the page body, shows the whole path and, while the folder can still be chosen: "Escolher pasta…" (`ctx.uiWorkspace.pickDirectory()`, where the Harness itself picks the native chooser or its in-app browser), the last five folders chosen for this bot, a field to paste a path, and "Sem pasta" when a folder is set.
- **Who chooses.** Only the person, on screen. Choosing the folder moves what the bot may write without asking, so no `bot_*` tool does it. A folder inside the plugin's data is refused.
- **What the bot is told.** In a conversation born outside its own folder, the persona gains a "Projeto em foco" section: the project folder, that other folders may be used, and where the bot's own folder is. The text is fixed for the whole conversation.
- **Not built:** registering the folder as a Harness workspace (`ctx.workspaces.create`); a folder kept by the bot across conversations; a tool for the bot to open a conversation in a folder.

### Ordinary conversations that already exist

On the first open in bots-only mode, a one-time card in the Bots page lists them, grouped by folder, with two actions per conversation or per folder: **give to a bot** (adoption, as above) and **archive**. A conversation the person does not touch stays kept by the Harness, out of sight.

### Other creators

- **Subagents, the brain and Agent Teams members:** children of a bot conversation; they stay inside it, as today.
- **Routines** (planned module): every routine belongs to a bot. Until then, a conversation the Automation creates is adopted like any other.

## Experience

The visual design is done in phase 2 with the `ultra-design` skill. This section fixes what the screens must do.

### Flows

| # | The person wants to | What happens |
|---|---|---|
| 1 | Open the app | The current conversation of the bot opened last, or the Bots page when there is none. The sidebar shows the bots |
| 2 | Talk to another bot | A click on the bot's row opens its current conversation |
| 2b | Go back to an older conversation of a bot | "Conversas" in the header: the bot's conversations, each with its folder and last message |
| 3 | Start a conversation with a bot in a folder | "Nova conversa" in the header, then the folder control in the composer's tool row, before the first message |
| 4 | Use "New Session" or the shortcut | The Harness's blank screen, with its folder selector. The first message makes it a conversation of the current bot; the header shows which one |
| 5 | Change the folder | Not mid-conversation. "Nova conversa", then the folder control; the earlier conversation stays the bot's |
| 6 | See the bot working | The live state on the conversation's row and in the header; approvals on the Harness's card, as today |
| 7 | Move a conversation to another bot | The bot badge in the header, then the other bot |
| 8 | Deal with old conversations | The one-time card in the Bots page: give each to a bot, or archive it |

### States

| State | What shows |
|---|---|
| No bots yet | The leader being born; the list shows it as soon as it exists |
| Loading | The rows keep their size while the list fills; no blank flash |
| Folder no longer on disk | The chip turns to a warning, "Pasta não encontrada", with "Escolher outra" (a new conversation in another folder) |
| Read-only mode | A lock next to the folder; the bot explains if a write is refused |
| Picker unavailable | The list of the bot's recent folders, with a line saying why |
| Model failure | As today: the bot tells, the row only marks it |
| Archived conversation | Out of the bot's list, behind "Arquivadas" at the end of it |

### Words on screen

The column the plugin draws speaks plain Portuguese and never shows the Harness's technical names: no "Workspaces", "Ungrouped", "Default workspace", "New Session", "Session" or "Standard mode". It says "Bots", "Conversas", "Nova conversa", "Pasta" and the folder's own name. The parts the Harness keeps (the conversation header, the composer) are reduced through their slots where the contract allows (*phase 0*).

### Phone

- The bots list lives in the Harness's drawer below 768 px.
- Rows with touch targets of at least 44 px.
- The folder choice falls back to the recent folders, because a native dialog would open on the computer, not on the phone.
- Checked at 375 px wide and on short screens.

### Done when

- No list of ordinary conversations shows, on the Desktop, on `dsh web` and on the phone.
- Every entry point ends in a conversation of a bot, with its persona from the first step.
- The folder shows in the header and on the row; "Open in File Explorer" opens it.
- The bot runs commands and edits files in the chosen folder under `workspace-write`, and a write outside it asks for approval, as in an ordinary session.
- No old conversation is lost: each one is in a bot's list, archived, or kept by the Harness.
- Light and dark themes, keyboard (the shortcuts keep working), 375 px.

## What the trial of slice 1 taught

`dsh web` 0.2.2-rc.1, test `DSH_HOME`, the fake provider of `test/ensaio/` as the default model (2026-11-11):

- **A new conversation is announced with `source: "startup"`**, not `"create"`: the first version treated it as a reopening and adopted nothing. Fixed and tested with the real values.
- **The Harness reopens its blank draft with `"resume"`** when the person writes in it: adopted while it is a draft.
- **The automatic title renamed the bot** ("PRONTO"): the interface took the new title of the bot's current conversation as the person renaming it. Fixed by pinning the bot's name as the title on adoption.
- **A fresh install with the plugin has no "Default workspace"**: the leader's conversation is the first, so the Harness skips its empty-install default, and "New Session" asks for a folder through the native picker, which a phone cannot show. Slice 2 registers a folder as a workspace (the bot's own folder, or the person's documents folder as the Harness does).
- **The folder works with the bot:** the adopted conversation stays in the folder chosen on the blank screen, under `workspace-write`.

## What the trial of slice 2 taught

`dsh web` 0.2.2-rc.1, test `DSH_HOME`, three bots, no model key (2026-11-11):

- **An installed plugin must pass its own priority.** Without one, the entry collides with the Harness's list and the page refuses it with "single slot "sidebar.workspaces" already has a registration at priority 0". The column registers at `-10`; the lowest priority renders.
- **The list only, not the whole column, for now.** Replacing `sidebar` would drop the seats inside it (the panel list with Bots, Plugins and Automation; the settings), which the plugin would then have to redraw and keep in step with each Harness update. The Harness's brand, "New Session" and panels stay above the bots ([decision 4](#decisions-for-the-maintainer)).
- **The Harness tells which conversation is open** through its session list: the one the main view holds. The header no longer reports it.
- **A draft becomes current with the first message, seen live:** "oi" typed on the blank screen made it Bia's current conversation, and her earlier one went to `previousSessions`.
- **Drafts closed without a message leave the bot's list** (`agent/disposed`): the Harness drops blank drafts, and a closed one can no longer be told apart from a real conversation.
- **The leader sorted first only when every bot carries the flag:** the comparison read a missing flag as `NaN`, which a sort takes as "equal". It now reads it as false, in the column and in the Bots page.
- **What stays in English is the Harness's:** "New Session", "Plugins", "Automation tasks" and "More" sit above the column, outside the seat. Only the whole column would change them.
- **Every style block shares the page** (seen in the Desktop, 2026-11-17): a bot at work stood 97 px tall because its "Trabalhando…" status and the frame of the voice screen had the same class name, and the frame's centred full-height column won. Each block names its own classes; a unit test checks it.

## Scope of the change

- **Host:** `roster.js` (adoption, a conversation in a folder, moving a conversation to another bot), `api.js` (routes for the list and the card), `archive.js` (reused as is).
- **Interface:** `client.js` (the bots column in `sidebar.workspaces` or `sidebar`, the header with the folder chip and the "Conversas" menu, the folder choice, the one-time card).
- **Not touched by this front, but affected:** the brain, the model and the permission modules work on the bot's **current** conversation only (`bot.sessionId`). The older conversations now stay the bot's, with persona and tools, but:
  - the brain ignores their exchanges and resets when the current conversation changes (`brain.js`, the state follows `bot.sessionId`);
  - changing the bot's model or mode reaches only the current one.

  The rule to settle with the brain's work, before phase 2: **the bot is the identity, the conversation is the unit of work**, with the brain's state per conversation (the board already is). Those files belong to the brain's work; this front does not change them.
- **Untouched and unaffected:** memory, voice, media and messages (messages go to the current conversation, as before).

## Phases

| Phase | What | Done when |
|---|---|---|
| 0. Confirm | Mostly closed by the code reading and the look of 2026-11-11. Tried on `dsh web`: adopting a conversation created by "New Session" with the persona in place before the first step (slice 1); an entry in `sidebar.workspaces` with a lower priority, and the 375 px drawer (slice 2). Still to try, on `dsh web` and on the Desktop: the same on the Desktop; how far the conversation header can be reduced; `pickDirectory` on the Desktop and on the web; a conversation created with `workspaceId` of a folder registered by the plugin; the phone | Each point tried, and the design adjusted |
| 1. Host | Adoption; a conversation in a folder; moving a conversation to another bot; the routes for the list and the card | Unit tests for each rule, a test that fails without each fix, and the runtime tests on the minimum and the newest Harness in range |
| 2. Interface | The bots list, the header (folder chip, bot badge), the folder choice, the one-time card, the phone. Designed with `ultra-design` | [Done when](#done-when), on `dsh web` and on the Desktop |
| 3. Creators and trial | Routines in bot conversations when the routines module is built; a day of use on the Desktop with real folders and commands | A day of use with no ordinary conversation in sight |

## Decisions for the maintainer

Taken on 2026-11-11 with the recommended answers, when the maintainer asked to start: (1) the bot opened last, the leader when none; (2) the folder of the bot's current conversation; (3) old conversations stay kept by the Harness, out of sight, and the one-time card comes in phase 2; (4) the whole column. Any of them can change before phase 2.

**Deleting a bot (maintainer, 2026-11-12): archive.** Every conversation of a deleted bot is archived, the ones it adopted from outside the plugin included; none passes to the leader. Archived, they leave the screen and stay kept (the log stays, and unarchiving works). This is what `roster.remove` already did; the confirmation in the Bots page now says it in these words.

**Decision 4 changed in the build (2026-11-11): the list first.** Slice 2 ships the middle path below: the bots column in `sidebar.workspaces`, because the whole `sidebar` takes the panel list and the settings with it ([trial](#what-the-trial-of-slice-2-taught)). The same component can move to the whole column later.

1. **Who adopts a conversation started by "New Session" or the shortcut:** the bot opened last, or always the leader.
2. **Default folder of "+" on a bot's row:** the folder of its current conversation, the bot's own folder, or always ask.
3. **Old ordinary conversations:** the one-time card, or all given to the leader at once.
4. **How much of the column:** only the list (`sidebar.workspaces`: the Harness's brand, "New Session" and panels stay above the bots), or the whole column (`sidebar`), which the target layout needs, at the cost of drawing the brand, the panels and the settings entry in the plugin and keeping them in step with every Harness update. A review from another work session (2026-11-11) suggests a middle path: ship the bots list in `sidebar.workspaces` first and the whole column later, with the same component and a switch back, because the catalog marks the slot `shadows-shipped-ui` and the Harness changed three times in four weeks.

## Open points

| Point | How it closes |
|---|---|
| Another plugin taking `sidebar.workspaces` too: the lowest priority wins | Phase 0; the plugin's README says it |
| The Desktop's native menus (outside the extracted packages) may hold another way to start a conversation | Phase 0, on the Desktop; adoption covers it anyway |
| Folder choice on the phone when the host has the native picker | Phase 2, on a real phone |
| A tool for the bot to open a conversation in a folder | Only if the trial shows the person needs it |
| Each conversation keeps the bot's name as its title (pinned on creation and on adoption, as since 0.1.0); the rename sync that needed it left on 2026-11-11 | Decided with the "Conversas" menu: per-conversation titles would tell the conversations apart there, and the header would then show the bot's name next to the title |
| The Harness's labels above the column stay in English | Only the whole column changes them ([decision 4](#decisions-for-the-maintainer)) |
| Agent Teams members created from a bot conversation | Phase 0: check that they stay children and are not adopted |
