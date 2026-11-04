# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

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
