# Layers: what belongs to every bot and what does not

**Status: proposed on 2026-11-24, for plugin 0.2.2. Nothing here is built.** The code today mixes these layers; this document is the rule that new work follows, and the map for moving existing pieces when they are touched.

**Contents:** [Why](#why) · [The bot and the environment](#the-bot-and-the-environment) · [The five layers](#the-five-layers) · [The entry question](#the-entry-question) · [How each layer is kept](#how-each-layer-is-kept) · [What does not change now](#what-does-not-change-now)

## Why

Each rule in this plugin came from a real case, and the code says which one. That is good evidence and a weak filter: a rule born in one conversation, with one model, in one kind of bot, was added to the text every bot receives. Over time the shared part filled with particular cases.

Examples in 0.2.2:
- The conduct of a bot that leads a person (a guiding role) is sent to every bot, and a list of professions is written in the brain's code.
- Thirty size and time limits are fixed numbers spread over seven modules. None reads the model's context window, and they were tuned on one family of models.
- Structure keys are in a natural language: tool parameter names, stored memory values the code branches on, and block titles that the rules quote.
- Every bot is offered every tool of the plugin, including the voice tool when no voice service is set.

## The bot and the environment

Two things meet in a bot conversation, and only one of them is the plugin's.

- **The bot** is identity, memory, state and reasoning. The plugin owns it.
- **The environment** is the tools, servers, skills and models each person turned on. The Harness and the person's profile own it.

The plugin does not choose the environment, does not manage it and does not know any of its names. It keeps its own part small, shows how its part compares in size with the rest, and is tested to work with a bare environment and with a loaded one. A design decision never comes from measuring one installation: a measurement raises a question, and the answer must hold for any installation.

## The five layers

| Layer | What it holds | Where it lives |
|---|---|---|
| **Core** | The mechanics true for every bot: identity, memory, the brain, permission, bot-to-bot messages | The shared rules and the modules of each mechanic |
| **Role** | The conduct and method of one kind of work, as data of the bot | The bot's record and files, never the shared rules or the code |
| **Budget** | One policy that gives every size limit that depends on the model, from the model's context window | One module; the others ask it |
| **Language** | Neutral keys in the structure; the text shown to the person and to the model in one table per language | One table; code compares keys, never displayed text |
| **Adapters** | Providers and the Harness, each declaring what it supports | One module per provider or contract |

A piece that needs a condition (the brain is on, a voice service is set, the bot is the leader) says the condition, and is sent or offered only when it holds.

## The entry question

Before adding a rule, a limit, a tool or a stored field, ask:

> **Is this true for any bot, any model, any language and any environment?**

- **Yes:** it is core.
- **True only for one kind of work:** it is role, and it becomes data of the bot.
- **True only for some models:** it is budget, or it belongs to a model's adapter.
- **True only in one language:** it is text in the language table, with a neutral key in the structure.
- **True only with one provider or service:** it belongs to that adapter, which declares it.
- **True only when something is on or set:** it carries that condition.
- **It names something of the environment** (a tool, server, skill or model that is not the plugin's): rewrite it to describe the situation, without the name.

The real case that led to the rule is still written next to it, with the date and no personal data. The layer is written with it.

## How each layer is kept

**Core.** A shared rule stays only if it needs the model's judgment and holds for every bot. What a tool's description or answer already says is not repeated, and what the code already guarantees is not asked of the model.

**Role.** The bot's record already has a role and a method. Conduct for a kind of work is a block the bot has or does not have, written by whoever creates the bot, or picked from examples the plugin offers. The code never lists professions.

**Budget.**
- One module answers "how much fits" for every limit that depends on the model.
- There are two windows: the conversation model's (persona, memory, board) and the brain model's (review, consolidation). They can be different models.
- The window comes from the Harness model catalog. When the catalog does not give it, today's numbers apply, so no bot gets worse.
- A limit with a reason that is not the model stays a fixed number, with the reason in its comment: the definition of a fact, the size of a file a person edits, protection against a stalled provider.
- A limit that is the person's spending is a setting.

**Language.**
- A new stored field, tool parameter or block name has a neutral key.
- The code decides by key and never by displayed text.
- Displayed text for the person and for the model comes from one table.

**Adapters.** A provider's name appears only in its adapter. The adapter declares what the provider supports, and a tool offers only what the adapter in use declares.

## What does not change now

- **Nothing in use is renamed or translated.** Stored memory values, tool parameter names and block titles keep working as they are. Each one moves to a neutral key when its piece is next changed, with a migration that keeps the old data readable.
- **The runtime text stays in Brazilian Portuguese for now,** as [architecture.md](architecture.md) says. This document is about the keys of the structure, not about the text.
- **No number changes with this document.** The budget policy starts by giving today's numbers for the window they were tuned on; changing a number needs a trial.
