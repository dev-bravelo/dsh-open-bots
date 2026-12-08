# Voice

Voice works with the speech service the user already has; the plugin does not fix a provider. It
has four parts. **Dictation** types what the person says into the message box, through the
Harness's official microphone button. The **Listen** button reads any answer aloud. Each bot has
**its own voice**, taken from a cast or found in the provider's library, and keeps it across
conversations. The **live voice conversation** turns a bot's conversation into a face-to-face
call: the microphone stays open, the person's speech enters the conversation as a written
message, and the bot's answer is spoken sentence by sentence while the model still writes. It is
the same bot, with the same model, persona, memory and conversation; every word stays written.
The interface talks straight to the provider with single-use tokens that the host part creates,
so a key never leaves the host. This document describes the design as of plugin version 0.1.0 on
DeepSeek Harness 0.2.1-rc.3; the code is in `src/host/voice.js`, `voice-providers.js`,
`speech.js`, `listen.js`, `voicemode.js`, `delivery.js` and, for the interface, `client.js`.

**Contents:** [providers and keys](#providers-and-keys) · [dictation](#dictation) ·
[speech: the Listen button](#speech-the-listen-button) ·
[the voice of each bot and the cast](#the-voice-of-each-bot-and-the-cast) ·
[the live conversation](#the-live-conversation) · [the loop](#the-loop) ·
[where each part runs, tokens and keys](#where-each-part-runs-tokens-and-keys) ·
[listening](#listening) · [speaking](#speaking) · [interruption](#interruption) ·
[echo](#echo) · [work in the background](#work-in-the-background) ·
[instructions given to the model](#instructions-given-to-the-model) ·
[emotion tags and `voice.delivery`](#emotion-tags-and-voicedelivery) ·
[the screen](#the-screen) · [phones](#phones) · [provider tests](#provider-tests-2026-11-01) ·
[timing and cost](#timing-and-cost) · [errors](#errors) ·
[risks, limits and what is unproven](#risks-limits-and-what-is-unproven) ·
[configuration](#configuration) · [sources](#sources)

**Marks.** A fact with no mark comes from documentation, code or a test. *[inferred]* is a
deduction. *[unproven]* has not been shown in a real run. Provider documentation was read on
2026-11-01 and 2026-11-02, the Harness code (0.2.1-rc.3, compared with 0.2.2-alpha.2) on
2026-11-01.

**Language.** The prompts, the interface labels and the tool messages are in Brazilian
Portuguese. Where this document quotes one, the Portuguese is in backticks, followed by an
English gloss.

## Providers and keys

A provider is a line in `VOICE_PROVIDERS` (`voice-providers.js`) plus a request format in
`FORMATS`. The voice code is the same for all. A provider shows up when its key exists in the
Harness credential vault, in the environment or in a `.env`; the key is referenced by name and
never stored in the plugin's files. Models were checked against each provider's documentation on
2026-11-01.

| Service | Key name | Dictation model | Speech model | Live conversation |
|---|---|---|---|---|
| ElevenLabs | `ELEVENLABS_API_KEY` | `scribe_v2` | `eleven_v4_turbo` (emotion tags) | yes: `scribe_v2_realtime` and the dialogue WebSocket |
| OpenAI | `OPENAI_API_KEY` | `gpt-transcribe` (language in `languages[]`) | `gpt-4o-mini-tts`, 13 stock voices (`marin` and `cedar` recommended) | no adapter yet |
| Groq | `GROQ_API_KEY` | `whisper-large-v3-turbo` | none | no |
| Mistral | `MISTRAL_API_KEY` | `voxtral-mini-transcribe-latest` | none (its speech endpoint has its own fields, not yet checked with a real key) | no adapter yet |
| Deepgram | `DEEPGRAM_API_KEY` | `nova-3` | none | no adapter yet |
| Own server (`voice.custom`) | optional, by `apiKeyEnv` | `sttModel`, default `whisper-1` | `ttsModel` and `voices` from the configuration | no |

- **The live mode works by capability, not by provider.** Live listening, streamed speech, the
  markup the voice accepts and how to interrupt are separate concerns. The first three sit in the
  provider's format adapter on the host (the token request, the WebSocket address, and
  `delivery(model)`); how to interrupt (`close_context`) sits in the interface engine. A provider
  without tags receives instructions without them and clean text.
- The provider table also lists `ao-vivo` ("live") as a capability for OpenAI, Mistral and
  Deepgram, but only ElevenLabs has the live adapter, and the live mode checks for the adapter,
  not for the label. Another provider needs a host adapter and an interface engine for its
  message protocol; today the engine speaks ElevenLabs's.
- A live conversation needs a service with live listening and speech in Portuguese. OpenAI and
  Deepgram have parts of it with their own formats and limits; Deepgram's speech does not cover
  Portuguese.
- `voice.providers.<id>` overrides `sttModel`, `ttsModel` and `baseURL` of a known provider.
- **Pasting a key.** The plugin's "Voz" section (in the details of the Harness's "Voice input"
  package, or on the plugin's own page) takes a pasted key, recognizes the provider by its format,
  tests the key only against that provider, stores it in the vault under the right name and starts
  using it. A key is never tested on a service it might not belong to: that would hand it to a
  third party. Formats that identify a provider with certainty: ElevenLabs `sk_…`, Groq `gsk_…`,
  OpenAI `sk-proj-…`, `sk-svcacct-…`, `sk-admin-…` and old keys that carry `T3BlbkFJ` (a bare
  `sk-` is not enough: DeepSeek uses it too). Mistral and Deepgram have no distinctive format, so
  the user chooses. No provider documents its key format; the patterns come from a survey of real
  keys on 2026-11-01 and only suggest, never reject.
- **The key test** is the lightest request: ElevenLabs `GET /user` (no credit), OpenAI-format
  `GET /models`, Deepgram `GET /auth/token`. Verdicts: `ok`, `sem-permissao` (valid key without
  permission for the test), `invalida`, `erro`. A tampered ElevenLabs key returned HTTP 400 with
  "API key is invalid." instead of the documented 401 (seen on 2026-11-01), so the response text
  decides before the status.
- A name for a key that the vault does not accept (it must be upper case, digits and `_`) becomes
  a warning and the entry is left out.

## Dictation

The Harness already has official dictation: a `speechToText` service and a microphone button in
the message box, from the "Voice input" package (`@deepseek-ai/dsh-experimental-voice-input-bundle`),
which the user turns on in the Plugins panel. Its built-in recognizer does not understand
Portuguese, so the plugin brings its own.

- **Recognizers.** Each provider with a key registers one recognizer in the official list under
  its real name (`Groq (dsh-open-bots)`, id `open-bots-<provider>`). No key, nothing is announced.
  A local URL is marked `host-local`, any other `cloud`.
- **Request.** The official service records up to 120 s and hands over a WAV file (16 kHz, mono).
  The plugin sends it as multipart (`file`, model, language) or, for Deepgram, as raw audio.
  Time limit 60 s per request. `auto` means no language hint; Deepgram assumes English without
  one, so `auto` asks it to detect the language. Languages the service accepts: `auto`, `pt`,
  `en`, `es`, `fr`, `de`, `it`, `nl`, `ja`, `ko`, `zh`, `ru`, `ar`, `hi`.
- **Failures** become a notice of interest to the user, and the leader bot tells them in plain
  words (the plugin's rule is that bots explain errors, and the screen only signals).
- **Choosing the recognizer once.** The Voice input package ships with its local recognizer
  selected, and the microphone button uses only the selected one: until the local model is
  downloaded, the button asks the user to download it. So, when a key is present and the selected
  recognizer is unusable (`unprepared`, `cancelled` or `failed`; the plugin waits up to 30 s for
  one that is still getting ready), the plugin selects its own, once per installation. A marker
  file (`ditado.json` in the data root) records it, and the user is told that microphone audio
  now goes to a cloud service. If the user later goes back to another recognizer, the plugin
  never switches again. The attempt runs on mount and on requests from the screen: the Harness
  loader refuses to write to the profile during a reload ("HMR transactions cannot be nested"), so
  a mount inside a reload cannot select, and the next request from the screen does.
- **Enter during dictation.** The official button only stops with its stop button, or cancels
  with Esc. The plugin makes Enter stop the recording, wait for the text to reach the box (up to
  70 s) and send it; Shift+Enter stops and leaves the text for review. It relies on two markers of
  the official screen (`data-voice-activity` and `data-composer-input`); if a new Harness version
  removes them, Enter goes back to its usual behavior. A failed or empty dictation sends nothing.

## Speech: the Listen button

A **Listen** button on every answer of a conversation reads it aloud. The module is independent of
dictation: it works with "Voice input" turned off, and in ordinary (non-bot) conversations, which
speak in the default voice.

- **Which text.** The slot `conversation.chat.assistant-actions` gives the interface the id of
  the answer's final message (`assistant/message`), the same one the official "Copy" copies (seen
  in the 0.2.1-rc.3 code on 2026-11-01). The host reads the text through the official history
  service (`sessionQuery.readSession`), which reads a live or stopped conversation without waking
  it, so Listen also works on a bot's old conversations.
- **Cleaning.** Code blocks, images, links, emojis and Markdown marks are removed (tables become
  comma-separated items), and model markers such as `<|tool_call|>` are never spoken. Emotion
  tags such as `[laughs]` stay only for a speech model that understands them; for the others
  every bracket, including the combined (`[low, sensual]`) and the described
  (`[starting calm, then losing patience]`) forms, is removed, because the model would read it
  aloud. The interface has the same rule for live speech (`spokenText`).
- **Emojis (2026-12-07).** A speech model reads an emoji aloud or makes a noise of it, in "Listen"
  and in live speech alike, so both drop them (`withoutEmoji` in `speech.js`, and the same rule
  in `client.js`, which cannot import the Host module: a test keeps the two equal). An emoji
  goes with what is glued to it (variation selector, skin tone, keycap, joined sequences such as a
  family or a profession, flags) and the space around it collapses to one, or to none before
  punctuation and at the edge of a line (the cleaning is linear: a first version whose pattern began
  with the spaces took 3.5 s on 100,000 of them). `©`, `®` and `™` stay: they are text for speech. Only the
  audio loses them; the written conversation keeps them. The bot's name in the voice sample goes
  through the same cleaning.
- **In the bot settings (2026-12-07).** The line under the voice picker says what each place does:
  in a live conversation the bot writes already meant to be spoken; in "Listen" the voice reads the
  words as they are written, without emojis. The "Listen" button of that same row is the sample of
  the voice, not a reply.
- **Second pass (`voice.delivery.listen`, 2026-12-07; off by default).** A reply the bot wrote with no
  delivery marks is read flat by a voice that understands them; before, marks in "Listen" depended on
  the bot having put them in the chat. With `listen: true` the cleaned text of a reply goes once more
  to the model the bot thinks with (what its own conversation uses now, as `selection.js` reads
  it), which only inserts marks, and a lock in code decides whether the result may be spoken:
  - **When it applies:** the setting is on and `off` is not; the voice understands marks
    (`deliveryFor`); the reply belongs to a bot (an ordinary conversation has no model of its own
    to ask); the text has 20 to 4,000 characters; and it has no mark yet (when the bot directed the
    reading in the chat, that stays). Anything else is spoken as before.
  - **The lock, character by character (`lockTags`, `listen.js`).** The model's text, with its marks
    taken out, must equal the text that would have been spoken: only runs of white space (spaces,
    tabs, line breaks) may differ. One changed, dropped, added or reordered character, a preamble,
    quotes or a code fence, and the plain text is spoken instead. A mark must stand between spaces
    or at the edge of the text, never inside or glued to a word. The model is never trusted with
    the words.
  - **Density ceiling.** At most `ceil(words / n)` marks, with `n` = 25 (`sparse`), 12 (`natural`,
    the default) or 6 (`rich`) from `voice.delivery.intensity`, at least one and never more than 40.
    The prompt asks for no more than that; if the model gives more, the ones kept are spread over the
    text (the first, the last and the ones between), which never touches a word.
  - **The prompt** is the rules about the words plus `deliveryLines` (the same delivery direction of
    the live mode, with `intensity` and `extra`). It carries no vocabulary and no emoji-to-mark or
    punctuation-to-mark mapping (directive of 2026-12-07: the model reads intent, state and turns).
  - **The call.** `ctx.llm.prepareCall(config, signal, configure)` and the prepared call's
    `stream(options)`: one system text and the reply as the only user message, no tools, no
    conversation, no memory, the lightest reasoning level the model offers, 25 s limit. Checked on
    2026-12-07 in the `dsh-llm` packages of 0.2.1-rc.3, 0.2.2-rc.1, 0.2.3-alpha.2 and 0.2.3-alpha.3
    (`prepareCall` is documented in the package README, and the official `dsh-session-title-llm`
    makes its auxiliary call the same way). The text of the model's chunks is read directly (only
    `text-delta`, ending with a `stop` finish; a text cut at the token limit is never spoken).
  - **The output cap.** The model's own (`defaultMaxTokens` of its exact metadata) or 8,192 when it
    announces none, and never more than 16,384. A first version asked for about 1,600 tokens, and on
    a reasoning model that cannot be turned down (the two NVIDIA models of the trial offer no
    level) its thoughts used them up: the call ended at the limit and nothing was spoken. The
    deadline, not the cap, is what bounds the wait. A call that ends without `stop` says why in the
    notice (`chegou ao limite de tokens`, or the provider's own reason for an error).
  - **Cache and failure.** The marked text is kept by conversation, message and voice model (16
    replies): the parts of one reply, its stream and a second listening speak the same marks and
    the model is asked once; two clicks at once share one call. A failure (the model changed a word,
    was cut, did not answer, was refused, or the bot has no model) speaks the plain text, records the
    reason once in the notice list and the Harness log (it is not an alert: the leader is not
    told) and is remembered for 2 minutes, so listening again does not wait again. The 25 s limit
    also wins over a model adapter that ignores the cancellation signal.
  - **Cost and wait.** One model call per reply listened to (the bot's own model, no voice
    credit), and the sound starts after it. That is why it is off by default. The written
    conversation is never changed. How long the wait is depends entirely on the model: measured on
    2026-12-07 on the free NVIDIA route (reasoning models, no level to turn thinking down), it
    took 12 to 24 s on the 120B model (3 of 3 replies marked) and 23 to 25 s on the 30B one (1 of 3
    marked; the other two hit the 25 s limit and were spoken plain). The bot's own reply on the same
    route took 2 to 10 s. A fast model should make it short *[unproven: not measured on the user's
    own models]*. Repeating "Listen" on a reply costs no model call.
  - **Tried end to end (2026-12-07), isolated Harness, real model and real ElevenLabs `eleven_v4_turbo`
    in Portuguese.** A test bot with a log of what the voice receives: the text sent to the voice was
    the written reply plus marks (`[sympathetic]`, `[calm, reassuring]`, `[hopeful]`, `[playful]`,
    `[measured]`...), word for word, with the emojis out; the stream pieces and the whole parts
    carried the same marks; a second request for the same reply made no new model call and no new
    voice request; with a model that did not answer in time, the plain text was spoken and the reason
    was recorded once. About 1,500 characters of speech were spent in all.
  - **Not verified (2026-12-07):** whether the marked audio sounds better to the user than the plain
    one (two side-by-side pairs were made for listening, in the local evidence folder), how it
    behaves with several voices and with long replies, and the wait on the models the user actually
    uses *[unproven]*.
- **Streaming.** Where the provider has a live format, `POST /api/open-bots/speak` with `stream`
  returns a single-use WebSocket address, the voice and the text pieces: a short first piece
  (up to 140 characters, the first sentence or the start of it) so that sound starts soon, then
  pieces up to 320 characters. The interface opens one context (`ouvir`) on the multi-context
  dialogue WebSocket, sends the pieces with `flush`, and plays the MP3 as it arrives. The
  provider marks the end of each piece with `is_final_audio_for_turn`.
- **Without streaming** (the provider has none, or the browser cannot play MP3 through a media
  source), the host sends the answer in whole parts of up to 1,200 characters, cut at sentence
  ends; the next part is requested while the current one plays. ElevenLabs `eleven_v4_turbo`
  speaks through the non-streaming `POST /text-to-speech/{voice}?output_format=mp3_44100_64`
  (seen on 2026-11-01); the OpenAI format uses `POST /audio/speech` with `response_format: mp3`.
- **Cache.** The host keeps the last 24 audio parts (by provider, model, voice, language and
  text), and the interface the last 8 whole audios, so listening again costs no credit. The voice
  list is valid for 5 minutes, so a new voice in the account appears without a restart.
- **Speed** (0.5 to 2, 1 is normal) is applied while playing (`playbackRate` with
  `preservesPitch`), because v4 has no speed setting.
- **Errors.** A key, provider or network failure while speaking becomes a notice to the leader,
  once per reason (the same failure is reported again only after a speech that worked); the button
  shows its state (`loading`, `playing`, `error` with the message).

## The voice of each bot and the cast

A bot's voice is `{ provider, id, name, speed, language }`, saved in the roster. Changes go to the
bot's history and `bot_undo` undoes them. The bot changes its voice when asked, with the
`bot_voice` tool, and the user does it in the bot's settings in the Bots panel, with a sample
sentence (`Oi! Eu sou <name>, e esta é a minha voz.`, "Hi! I'm <name>, and this is my voice.").

- **The cast** is a list of voices for new bots: `voice.cast` (names or ids, in order of
  preference) or, without it, the voices the user saved in the provider account (stock voices
  left out; with `voice.language`, only that language and voices with none set). A bot without a
  voice, or with a voice from a provider that left the list, gets the first cast voice that no
  other bot uses, or the least used one when all are taken; one choice at a time, so two bots do
  not take the same voice. A voice from a provider that only lacks a key stays, because the choice
  is the user's, and speech asks to paste the key.
- **Default voice** for non-bot conversations: `voice.default` (id or name) or the first cast
  voice, at normal speed.
- **The library** (ElevenLabs `GET /v1/shared-voices`, read on 2026-11-01): the search takes the
  bot's language, a gender and free text, 12 voices per page, sorted by trending. Listening to
  previews is free. Adding a voice to the account (`POST /v1/voices/add/{owner}/{id}`) takes no
  account slot but needs a paid plan. Each voice shows its price multiplier (`rate`; 2 is double
  the credit per character), and whether it is already in the account. Library voices are native
  and work with v4.
- **Creating a voice from a description** (Voice Design): `POST /v1/text-to-voice/design` with
  model `eleven_ttv_v3` makes 3 previews and costs credit; `POST /v1/text-to-voice` saves the
  chosen one and takes an account slot, which the plugin checks first (`GET /v1/user/subscription`,
  `voice_slots_used` against `voice_limit`). Previews stay valid for 30 minutes. The description
  is written in English with the components the provider recommends (native language and accent,
  gender and age, audio quality, persona, emotion, timbre and pace), 20 to 1,000 characters, for
  example `Native Brazilian Portuguese. Female, 25–30. Perfect audio quality. Persona: friendly
  companion. Emotion: sweet, gentle, warm. Soft, light timbre, smiling delivery, relaxed pace.`
  The sample the previews speak is 100 to 1,000 characters in the conversation's language. The
  documentation warns that voices created by description can sound less expressive on v4, so
  the library comes first.
- **Choosing.** For each profile the user wants, the plugin makes previews or library candidates;
  all say the same test sentence, with tags, on v4 Turbo; the user listens and chooses, and only
  then is a voice saved or added. Searching and listening are free; generating previews, saving
  and adding change the account or spend credit, so they happen only on request, never on the bot's
  own initiative (the tool says so to the bot; in the interface the user is the one who clicks). In
  the bot's own conversation the request is the user's (the persona's rules say so); in a work or
  group conversation another bot may ask too, as the person chose on 2026-12-02, and there the tool
  tells the bot nobody hears the previews and to keep one only when the request names it.

## The live conversation

What the person sees:

1. **Turning it on.** In a bot's conversation, the **Voz** tab sits next to Chat. Opening it turns
   the mode on. Without a speech service with live listening and speech, the tab says how to paste
   a key in the plugin's voice section; in a conversation that is not a bot's, it says the call is
   with a bot.
2. **The screen changes** to a call: the bot's photo, large and uncropped, its name, a state word, a
   caption and three controls (microphone, keyboard, end). There is no Harness text box; the
   keyboard control opens the plugin's own field ([immersive screen and keyboard](#immersive-screen-and-the-keyboard-direction-of-2026-11-11)).
3. **States,** each with a short word besides the animation, so nothing depends on color or
   movement alone: *listening* (the ring follows the microphone level), *thinking*, *speaking*
   (the ring follows the voice), *paused* (microphone muted), *connecting* and *stopped*. After 8 s
   with no text from the model, *thinking* becomes "Ainda pensando…" ("Still thinking…", announced
   to screen readers) and the caption says `O modelo está demorando para responder.` ("The model
   is taking a while to answer."). The plugin does not speak for the bot; it only shows that
   nothing froze.
4. **Controls.** Tapping the photo, the "Encerrar" ("End") button or Esc ends the call and goes
   straight back to Chat, with the text box back. (Esc is ignored when it comes from a dialog or
   menu opened on top.) A round button mutes the microphone without leaving. Leaving the tab also
   ends the mode. If the bot is in the middle of an answer, the voice stops and the text keeps
   arriving in the chat.
5. **Interrupting.** Talking over the bot stops its voice at once and cancels the rest of its
   answer; background work continues. What the person said becomes the next message. Speaking
   while the bot works in silence cancels nothing: the speech enters the work in progress.
6. **Long work.** The bot says what it will do, goes on talking, and tells the result when it is
   ready, without being asked. If the person left the mode before, the result stays written.
7. **Back in the chat,** the written conversation shows everything said, on both sides.

## The loop

```
microphone → PCM 16 kHz → live transcription (VAD) → final text
   → user message in the bot's conversation → the bot's model (streamed text)
   → sentence splitter → speech (sentence by sentence, flush) → MP3 → player
talk over it → the voice stops, the turn is cancelled, the new speech follows the loop
```

1. **Capture.** `getUserMedia` with echo cancellation and noise suppression on and automatic
   gain **off** (see [echo](#echo)). An `AudioContext` at 16 kHz and an `AudioWorklet` produce mono
   PCM16 in pieces of 100 ms (1,600 samples), each with its level.
2. **Transcription.** The pieces go to the live listening WebSocket as `input_audio_chunk`
   (`audio_base_64`, `commit: false`, `sample_rate: 16000`). The `partial_transcript` shows the
   person that the bot is listening and detects interruption; the `committed_transcript` closes a
   segment (see [listening](#listening)).
3. **Message.** The closed text goes into the bot's conversation through the same path as the
   official message box (`conversation.send`, through the Harness's session scope), so it appears
   in the conversation and follows the Harness's queue rules: with the bot busy, it waits for the
   turn to end, and the next turn starts by itself.
   - **Bot working in silence** (a tool running, nothing being spoken): the speech goes as a
     *steer* (`session.prompt(content, 'steer')` of the session, through the screen), which enters
     the turn's next step without killing the tool; if the turn ends first it becomes the next
     turn. If the steer fails, the plugin falls back to the ordinary send. Using that route from a
     plugin's screen has not been shown in a real session *[unproven]*.
4. **Streamed answer.** The screen follows the session (`binding.eventSource`). The pieces arrive
   as `assistant/live-chunk` entries of type `text-delta`; reasoning (`reasoning-delta`) is
   ignored. A model step that ends is `settle-assistant`.
5. **Sentence splitter.** It cuts at a period, exclamation, question mark, ellipsis or line break
   followed by a space. The first sentence goes out as soon as it closes, so the voice starts
   early; the following ones gather until about 40 characters (`MIN_PIECE`), which is how much the
   provider waits for before generating. Formatting leftovers (asterisks, backticks, list marks)
   are cleaned, and model markers (`<|…|>`) are never spoken. When the model starts a tool call,
   whatever is in the splitter goes out at once, even without punctuation, so the warning sentence
   does not wait for the tool.
6. **Speech.** See [speaking](#speaking). Replies play in order: the first plays, and the others
   gather their audio and wait for their turn.
7. **Interruption, echo and turns opened by the Harness** have their own sections below.

## Where each part runs, tokens and keys

| Part | Where | Why |
|---|---|---|
| Microphone, transcription, speech, audio queue, sentence splitter | The interface (client) | The audio is born and played there. The interface opens WebSockets straight to the provider, without passing through the host, which saves a hop. The Desktop page has no CSP, and a WebSocket does not depend on CORS |
| Single-use tokens | The host, route `POST /api/open-bots/live` | The key stays in the vault. The host asks the provider for a token and hands it to the interface |
| The mode's instructions | The host, a section of the system prompt per bot | Turned on and off by the same route |
| Message and cancel | The interface, through the official session | The same path as the message box and the stop button |

- **The route.** `POST /api/open-bots/live` takes `{ action, sessionId, kind? }` with `action` one
  of `start`, `renew`, `stop`, `token` (`kind` is `fala`, "speech", or `escuta`, "listening").
  Like the plugin's other write routes, it accepts only a request declared as JSON, so the browser
  asks first (CORS) and a page from another origin cannot write.
- **The tokens.** ElevenLabs `POST /v1/single-use-token/{type}` with the key in `xi-api-key`. The
  token type for speech on the multi-context dialogue WebSocket is **`ttd_websocket`**; the
  documented `tts_websocket` is refused ("Token type mismatch: expected 'ttd_websocket'"), found
  by testing on 2026-11-01. For listening it is `realtime_scribe`. A token lasts 15 minutes and
  works once, so each (re)connection asks for a new one. The request has a 15 s limit and a
  failure carries the provider's reason (cut at 200 characters). The key never goes to the screen.
- **The mode's state.** The host marks the mode in the bot's roster entry (`voiceMode`). `start`
  answers with the provider, the voice (id, name, speed), whether the voice takes tags, and
  `renewMs` (one third of the idle limit, so 60 s). The interface renews every minute; with no
  signal for 3 minutes the mode turns itself off, as when the interface vanishes silently. On
  startup, a mode left on (the app closed midway) is turned off. The `lowered` flag of that mark
  belongs to an early pre-release that lowered the model's reasoning while the mode was on; the
  host still restores any reasoning that version left lowered and clears the mark.
- **The mode does not touch the model or its reasoning.** An early version lowered the reasoning
  when the mode turned on and restored it when it turned off. Changing the configuration in the
  middle of a conversation made one open-weight model write its tool calls as plain text
  (`<|tool_call|>`), in a loop (a test session on 2026-11-01; a search of all the available
  conversations found the defect only there). The rule is general: the plugin does not change a
  model's configuration in the middle of a conversation to adjust a mode.
- **The microphone.** On the Desktop it is allowed without a question on Windows, for the main
  window and audio only (from the app's `main.js`); on macOS the system asks the first time
  *[inferred]*. In a phone browser the microphone opens only on a secure page (HTTPS or
  localhost); over a plain local-network address it does not *[inferred]*.

## Listening

`wss://api.elevenlabs.io/v1/speech-to-text/realtime`, with a single-use token in the `token`
query parameter and:

| Parameter | Value | Why |
|---|---|---|
| `model_id` | `scribe_v2_realtime` | the only live model of the provider; `scribe_v2`, more precise, only transcribes whole audio (documentation of 2026-11-02) |
| `audio_format` | `pcm_16000` | what the microphone produces |
| `commit_strategy` | `vad` | the provider detects the end of speech |
| `vad_silence_threshold_secs` | `1.2` | see below |
| `filter_background_audio` | `true` | the provider ignores background voices, including the bot's own voice leaking in |
| `language_code` | see below | without it a short "okay, okay" was transcribed as Chinese |
| `keyterms` | bot's name and `voice.keyterms` | up to 50 terms, each up to 20 letters; costs a little more |

- **The pause that closes a segment** went from 0.5 s (cut the sentence at a natural pause after a
  one-word greeting, in the provider test of 2026-11-01) to 0.7 s (the speaker felt unable to
  finish) to 1.2 s (2026-11-02). Short segments were also transcribed without the rest of the
  sentence and made more mistakes. The provider's default, 1.5 s, is too slow for conversation.
- **One speech, one message.** A closed segment waits `JOIN_MS` = 1.2 s for the person to go on;
  if more speech follows, the next segment joins it, so a speech with a pause becomes one message.
  A segment that has started and not yet closed holds the wait for up to 4 s (`HOLD_MS`); an empty
  segment (noise) adds nothing and releases what was waiting. The message goes out about 2.4 s
  after the person stops (1.2 s plus 1.2 s). Without this, in a test session two fragments of one
  sentence became two messages, and the second interrupted the answer to the first.
- **The language** is not guessed from the screen: with the system set to English, Portuguese speech
  came out as English (2026-11-01). The host decides it once when the mode turns on, in this
  order: the language chosen for the bot's voice, the one of the Harness's official dictation (when
  not "automatic"), the plugin's `voice.language`, and the one the provider marks on the voice (a
  voice may be labeled `pt`). `pt-BR` becomes `pt` (the provider does not tell Brazilian from
  European Portuguese in transcription). With none of them, the provider detects it.
- **Key terms** help with names: the bot's name and the user's own list. Other bots' names are left
  out, because generic names would pull in words nobody said.
- **Limits and costs of the provider.**
  - Transcription only starts after the first 2 s of audio of the session, so the connection stays
    open for the whole conversation.
  - The server closes after 15 s without a message, so silence is sent too (when the microphone is
    muted, or the volume barrier is closed). Silence is billed.
  - A Bluetooth headset with a microphone records at call quality, which limits accuracy.
- **Decision on accuracy (2026-11-02):** fine tuning only (the settings above), not a second,
  more precise transcription pass over the whole audio.

## Speaking

- **Model and channel.** `eleven_v4_turbo`: about 100 ms of server time, the v4 languages with
  Portuguese (Brazil), emotion tags, US$ 0.04 per 1,000 characters. It does not speak through the
  `text-to-speech/{voice}/stream-input` or `multi-stream-input` speech WebSockets. It speaks through
  the dialogue WebSockets, and the **multi-context** one accepts it (first voice in 234 ms in the
  test): `wss://api.elevenlabs.io/v1/text-to-dialogue/multi-stream-input` with `model_id`,
  `output_format=mp3_44100_64`, `single_use_token`, and `language_code` when the bot's voice (or
  `voice.language`) has one.
- **One connection per conversation, one context per reply.** On open the interface sends
  `{ voices: [id], context_id: 'espera' }` ("waiting", a placeholder context that also carries the
  keep-alive; Listen uses `ouvir`, "listen"); each reply gets its own context (`r1`, `r2`…), started
  with `{ voices: [id], context_id }` and fed with
  `{ inputs: [{ text, voice_id, new_turn }], flush: true, context_id }`, where `new_turn` is true
  for the first sentence of each reply. Audio comes back as base64 MP3 with the context id; the
  end of a reply's speech is `is_final_audio_for_turn`.
- **MP3, not PCM.** The URL builder can ask for `pcm_24000`, and the provider test of 2026-11-01
  played PCM correctly, but the mode asks for MP3: it uses the same streaming player as Listen,
  and the bot's speed applies at playing without changing the pitch.
- **Idle limit.** The provider closes a speech connection after 20 s without a message; the
  interface sends `keep_alive` every 10 s.
- **Settings.** v4 has no speed or style; the dialogue WebSocket only adjusts `stability` and
  `clone_strength`.
- **Capacity.** Each open connection takes a "session" of the plan (Starter 21, Creator 35 per the
  documentation). One speech and one listening connection per conversation fit with room to spare.
- **If the connection drops,** the replies waiting on it play what already arrived and leave the
  queue, and the interface reopens it after 1.5 s while the mode is on. The same goes for
  listening.
- **Plan B** if v4 Turbo changes: `eleven_v3_conversational`, about 165 ms, tags and the same
  price on the same channel. The model is `voice.providers.elevenlabs.ttsModel`; the tag support
  check accepts any `eleven_v3*` or `eleven_v4*` model.
- **Playback** is by `MediaSource` (or `ManagedMediaSource`) when the browser plays MP3 through
  it; otherwise each segment that the provider closes plays whole, in order. Details in
  [phones](#phones).

## Interruption

An interruption needs the bot speaking a reply to a user utterance and a `partial_transcript`
with at least two words (`BARGE_WORDS`; a short noise does not count). Then, in this order:

1. the audio queue is emptied and audio still arriving for those replies is ignored;
2. every context in the queue gets `{ close_context: true, context_id }`; the connection stays
   open, because `close_socket` would flush pending audio and a new connection costs time;
3. the bot's turn is cancelled with `conversation.cancel()`, the same call as the official stop
   button. That stops only what runs in the foreground: background commands and subagents go on,
   and the Harness's queue is kept.

In the provider tests, closing a connection in the middle of speech took 169 ms and no piece came
after it; a spare connection already open started speaking in 266 ms. The multi-context channel
made the spare unnecessary: a context change needs no new connection. Talking over the bot
interrupts only the reply to a user utterance: a result the Harness opened by itself keeps
speaking. A committed speech of the person, though, always goes out as a message, and if anything
is still speaking it is interrupted the same way.

## Echo

The browser's echo cancellation keeps the bot from hearing its own voice through the speaker, and
the two-word rule keeps a short noise from interrupting. That was not enough on an iPhone
(2026-11-02), so the plugin has three more defenses.

- **Word filter.** While the bot speaks and for 4 s after (`ECHO_TAIL_MS`), a transcript is
  compared with what the bot was told to say (remembered for 90 s). The comparison uses words of
  3 letters or more, without accents, by their first 4 letters, with repeated letters counted as
  one (`Ééé` is `é`). A speech of 3 long words or more is an echo when all of them, or at least 3
  and half of them, are in what the bot said. A shorter speech is an echo when all its words, even
  short ones, are. An echo does not become a message, does not show in the caption and does not
  interrupt; a speech with new words goes through. A stop command (`para`, `pare`, `espera`,
  `pera`, `chega`, `calma`, `stop`: "stop", "wait", "enough", "calm down", in up to three words)
  is never an echo, so interrupting by voice keeps working. While the bot speaks, only a speech of
  two words or more counts, the same rule as interrupting. Observed cases: without headphones, a
  sentence the bot had just spoken came back with slightly different wording and the bot answered
  itself; with headphones, the start of replies came back stretched and interrupted them.
- **No automatic gain.** The microphone opens with `autoGainControl: false`: with the person
  silent, automatic gain raised the volume until the little sound that leaks from headphones
  became speech in the transcription.
- **Volume barrier.** While the bot speaks (from the play, without waiting for the notice that it
  started) and for 0.8 s after, only sound with at least half the strength of the person's voice
  reaches the listening, and at least twice the recent leak, which the barrier follows (if the
  device ignores the gain request and the leak grows, the barrier rises with it). The person's
  strength is measured only while the listening shows what they say, not with noise. The rest
  becomes silence. After a piece passes, the barrier stays open for 0.5 s so syllable ends are not
  cut. Whoever speaks softly may need to speak a little louder to interrupt.
- **Limits.** A quick reply from the person, said in that window and repeating almost only the
  bot's words, is also dropped, and with the bot speaking a single word such as `para` does not
  interrupt. There is no microphone pause while the bot speaks, because interrupting by voice, with
  no touch, is part of the design.

## Work in the background

Speak first, work afterwards: the bot answers at once, sends what takes time to the background,
narrates the step when it changes, and gives the result as soon as it is ready. The Harness allows
this with nothing new (code of 0.2.1-rc.3 read on 2026-11-01):

- **Background work:** commands with `run_in_background` (`pwsh`, `bash`) and subagents. The
  `subagent` tool answers at once with "started subagent <id>" while the child goes on alone.
  `job_output`, `job_list` and `job_kill` follow the commands.
- **The bot wakes by itself.** When the work ends with the bot idle, the Harness opens a new turn
  (the `tool-jobs` default `completionDelivery: "wakeup"`, which the profile does not change; a
  subagent notifies its parent the same way). With the bot busy, the notice enters the turn's
  next step. The origins of those turns are `tool-jobs` and `subagent-settled`, the latter already
  with the child's final text.
- **Stopping a turn does not kill background work:** the stop interrupts only the foreground tool.
- **No progress notices:** the model does not receive the progress of background work, and asking
  with `job_output` holds the turn. So the bot narrates the steps of what it does in the
  foreground, and from the background only the result *[inferred]*.
- **Turns the bot opens by itself** are spoken like any answer (and stay written outside the
  mode). They do not count as an interruption. The design intent was to hold such a turn until the
  person falls silent instead of speaking over them; the engine does not do that today.
- **Known gap:** a notice that arrives at the very instant the loop goes idle may not wake the bot.
  To be covered in a trial *[unproven]*.

## Instructions given to the model

A section of the system prompt (`ctx.systemPrompt.section`, name `open-bots:modo-voz`, order
10300, after the persona suffix at 10200, without interpolation), registered per bot conversation,
with text only while the mode is on; empty, it disappears. The text is built by `voicePrompt`
(`voicemode.js`) and, for the delivery lines, by `deliveryLines` (`delivery.js`).

**Why a system prompt section and not a context.** As a context, the instructions entered the
history once, as an ordinary message in the middle, and lost force as the conversation went on: a
bot only used emotion tags after the user reminded it (2026-11-01). As a section the rule holds on
every turn. The cost: turning the mode on and off changes the system prompt, and on a route that
does not update the history that costs one turn of cache (measured with the persona: 0% on the
turn of the change, about 90% on the next).

The rules, in order (the Portuguese is in `src/host/voicemode.js`):

1. `Você está numa conversa por voz, ao vivo. Tudo o que você escrever será falado em voz alta pela sua voz.`
   ("You are in a live voice conversation. Everything you write will be spoken aloud by your
   voice.")
2. Talk like in a conversation: short sentences, one to three at a time, and hand the floor back;
   if the subject needs more, ask whether to continue.
3. No Markdown, lists, headings, tables, links, emojis or code; if something must stay written,
   say in one sentence that it was left in the conversation and speak only the summary.
4. Write numbers, dates, times, values, acronyms and symbols as they are spoken
   (`vinte e três reais`, `três e meia da tarde`: "twenty-three reais", "half past three in the
   afternoon").
5. The delivery direction, when the voice understands tags (next section).
6. Ellipses and dashes for pauses; capital letters only for a rare emphasis.
7. Speak first, always. Before any tool, say in one short sentence what is about to happen, naming
   the task (`vou abrir a sua agenda de amanhã`, "I'll open your agenda for tomorrow"); no empty
   "okay, understood", and do not say a tool is being called.
8. Work that takes more than a few seconds goes to the background (a subagent, or a command with
   `run_in_background`): say it started, go on with a useful question or suggestion, and do not
   check on it, because the result arrives by itself.
9. In multi-step work, tell the concrete step when it changes, in one sentence and with no tool
   names, commands or paths; do not repeat that it is still working; if asked, say the current
   step or that it has not changed.
10. When a background result arrives, tell the essentials at once in one or two sentences; if the
    subject has changed, make a short bridge and go back.
11. If the person interrupts, drop what was being said and answer what they said.
12. What the person says arrives through speech recognition and sometimes comes out wrong: when a
    word or phrase makes no sense in the conversation, ask what was meant, without guessing or
    building on it. (Added after a test session in which misrecognized words were taken as real
    and built upon.)
13. If the person ends the conversation with work running, say that it will finish and leave the
    result written in the conversation.

**What is not in the prompt:** no text of any tag vocabulary. It comes from data.

**In the written conversation** the tags stay in the answer text, as `[laughs]`: the official
conversation screen is not the plugin's, so they show there. The voice screen shows no text of the
bot at all (its caption is what the person says), so the tags do not appear there.

## Emotion tags and `voice.delivery`

A voice that understands tags gets a delivery direction in the instructions; one that does not
gets instructions without it, and the splitter removes brackets before speaking. The capability
comes from the provider and the model: `FORMATS[format].delivery(model)` returns the entry of
`DELIVERY` (`delivery.js`) that the model understands, or `null`. For ElevenLabs, `eleven_v3*` and
`eleven_v4*` get `audio-tags`; Flash and the other models would read the brackets aloud and get
`null`; the OpenAI format has no tag markup. A new family of marks is an entry in `DELIVERY` and a
line in the provider's format.

**What the provider understands** (ElevenLabs documentation read on 2026-12-07: the "Prompting Eleven v4"
section of the best practices, the model page and the audio tags list; `eleven_v4_turbo` is the real-time v4
and takes the same marks):

- a mark is a short natural-language instruction in brackets, placed where the delivery changes: right
  before the passage, or right after it for a reaction (`difícil assim. [sighs]`);
- the emotion carries forward until the next mark, so one mark opens a passage and another comes only where
  the delivery shifts (every official example opens its passage with a mark);
- an invented mark is accepted, and should describe the voice clearly (`[low, gravelly voice]`): v4 also makes
  sound effects, and a vague mark can come out as a sound;
- only what is voice (`[standing]` and `[grinning]` are not spoken), and variety across the conversation (the
  official "Enhance" prompt);
- punctuation directs too (ellipses pause and weigh, capitals stress), and a mark should suit the voice.

The "about 5 words per mark" of the 2026-11-02 reading is no longer in the documentation and was dropped; it
pushed the model to mark too often.

**The direction** (`deliveryLines`, rewritten on 2026-12-07 with the user's approval; it replaced 25 lines and
a list of examples by family): seven lines, in Portuguese, each from one capability flag of `DELIVERY`:

1. marks in English in brackets, before the passage or after it for a reaction (`after`);
2. open each speech with the delivery it starts in; the mark holds until the next, so mark again only where
   the delivery changes (`carriesForward`);
3. the mark is the model's reading of the intent and state of the speech, not a list: describe the sound of the
   voice clearly, as `[low, steady voice]` or `[warm, a little amused]`; a vague mark can become a sound effect
   (`acceptsFreeform`, `soundEffects`);
4. only what is voice: no gesture or scene;
5. vary with the moment: the same mark in every speech becomes a tic;
6. punctuation directs too (`punctuation`);
7. match the mark to the voice (`voiceMatch`).

`intensity` adds a quantity line only when it is `sparse` or `rich`, and the user's own marks
(`voice.delivery.extra`) come last. The mode's general rule about ellipses and capitals is left out when the
direction already says it. History: a `[softly]` at the start of every line (2026-11-03) left a session in a
whisper, and `[pause]` came in 20 of 23 answers; the old answer was a rule naming the quiet voice and another
letting a speech go without a mark. Two text tests on 2026-12-07 found no clear tic with either prompt (plan,
section 5), and naming `[softly]`, `[whispers]` and `[low]` was dropped: it put them in the model's mouth.
**One source, no list of its own (directive of 2026-12-07).** The tags are not a closed list and not
a table of fixed rules: the model interprets the intent, the state and the emotional turns of what
is said and applies tags as it understands, in the live mode and in any other prompt that asks for
them. The second pass over a written reply, for Listen, is one such prompt (built in 0.7.0 as `listen.js`, off by default; the user wants
tags only in the live mode, correction of 2026-12-07). It must assemble its direction from `deliveryLines`, with no list of its own and no
emoji-to-tag or punctuation-to-tag mapping, and it must give the model the reply as written, emojis
included, as clues to the tone: the emojis leave only the text that is spoken (`withoutEmoji` in
`speakable`), after the model has read them. `voice.delivery.extra` stays the user's optional
preference and is not a default. `test/unit/delivery.test.mjs` guards the default direction: no
arrow, no emoji and no "pick from the list" wording.

**The line of each turn: why the bot does not forget the marks (built 2026-12-07).** The direction is a
section of the system prompt (`open-bots:modo-voz`), in the fixed part, far from the last words in a long
conversation. Sending it once in the middle of the history was tried until 0.0.10 and lost force. So, while
the mode is on and the voice takes marks, each turn also carries one line in the turn's dynamic contexts
(`open-bots:modo-voz-turno`, order 330, after the memory, the work and the groups):

> Modo voz, fala 4: esta resposta será falada. Abra com a entrega que ela pede. Suas últimas marcas foram
> [clear, upbeat], [steady] e [warm]; se o momento mudou, a voz muda também.

- **Where it lands.** The Harness appends the dynamic contexts after the last message, so the line comes right
  after what the person just said, where the model looks most. It does so only when the contexts change
  (`RuntimeContextProjection.project` in `dsh-agent-loop`, read in 0.2.2-rc.1): a fixed line goes in once and is
  buried, which is what happened in 0.0.10. The number of the spoken reply makes the line new on every voice
  turn.
- **What it carries.** The marks the bot really used in its last 3 spoken replies (at most 6, each once, at its
  newest use), read from the conversation's `assistant/message` events; or "Suas últimas falas saíram sem marca"
  when they had none. A mechanism and not a rule: it names no mark to use, so the model sees its own habit and
  varies by itself. Only replies spoken with the mode on count; turning the mode on starts over.
- **What it costs.** Each voice turn sends the whole block of dynamic contexts again (the Harness has no partial
  update): about 1,100 characters for a bot with no memory in the proof, plus the memory when it goes whole (up
  to 6,000 characters). A bot with a large memory already sends the block on almost every turn, because the
  memory search changes with each message. It goes after the history, so the cached prefix is kept.
- **What it does not do.** It does not delay the first sound, does not change any word and is empty with the mode
  off, with `voice.delivery.off` or with a voice that takes no marks.

Proof in an isolated Harness on 2026-12-07 (the user's Claude plan, Sonnet 5.5, a test bot with a short persona,
the voice mode turned on through the plugin's route, ten lines of a real conversation in order;
`verification/2026-12-07-marcas-modo-voz/`): the line came right after the person's words in 10 of 10 turns,
and the system prompt carried the short direction; 10 of 10 replies opened with a mark; 34 different mark parts,
the most used `warm` in 6 of 10 (the persona says warm); the quiet voice only in the hospital, the long day and
the goodbye; about 3 s per reply.

**Not built: the delivery director.** A pass per piece of speech without a mark, by the model, with the
character lock of Listen, stays a proposal: it would delay the speech, and the line of each turn made it
unnecessary in the proof. It comes back only if real use shows replies without marks. Rejected before: one
instruction at the switch (tried until 0.0.10), a pass over the whole reply (kills the streaming) and a tool
call `speak(delivery, text)` (changes the shape of the history).
**The setting `voice.conversation`** (2026-12-08, off by default; only the boolean `true` turns it on). With
it, the call runs in a **voice conversation**: a copy of the bot's chat made when the mode turns on (the
Harness's session fork), the bot's own, at the lightest reasoning level the chat's model offers, retired when
the mode turns off. This section's direction and the line of each turn then belong to the copy, and the chat
carries no voice rule and keeps its model and level. It is not the 0.0.8 mistake (lowering the reasoning of a
conversation in the middle of it): the level is set on a new conversation before its first turn. What it is
for, what was proven and what is still missing before it is worth turning on: [`voice-fluid-plan.md`](voice-fluid-plan.md),
MT-97.

**The setting `voice.delivery`:**

| Key | Effect |
|---|---|
| `off: true` | Removes the delivery direction and the line of each turn; the mode's other rules (speak first, speak briefly) stay |
| `intensity` | A quantity rule on top of the direction. `natural` (default) adds none: the direction itself says to open with a mark and mark again where the delivery changes. `sparse`: `Na dúvida, fique em uma por resposta.` ("When in doubt, stay with one per answer."); `rich`: mark every clause that changes tone, since too many tags hurt less than too few |
| `extra` | Pairs of intention → tag, in the user's own way, with no code. Example: `extra: { shy: '[timid, hesitant]' }`. A value is a text or a list of texts; anything else is ignored, so a badly written setting does not become `[object Object]` in the prompt |
| `listen: true` | Turns on the second pass of "Listen" ([Speech: the Listen button](#speech-the-listen-button)): the bot's model inserts the marks in a reply that has none, and a lock keeps every word. Off by default (only the boolean `true` turns it on); `off: true` turns it off too. `intensity` and `extra` apply to it |

`start()` still answers the interface with `tags`, now derived from the capability. Tests:
`test/unit/delivery.test.mjs` (the seven lines, word for word) and the prompt and turn-line cases in
`test/unit/voicemode.test.mjs`.

**Checked by listening** (2026-11-01, four voices in Portuguese): the tags sound natural. The
provider makes no official statement about tags with Portuguese text. The denser rule of
2026-11-02 may need an `intensity` adjustment per bot; how it sounds on v4 Turbo with Portuguese in
a long run has not been checked *[unproven]*.

## The screen

Surfaces the Harness offers for a plugin (code of 0.2.1-rc.3):

| Surface | What it does | Pros and cons |
|---|---|---|
| A tab in `conversation.view`, next to Chat and Trajectory, plus an entry in the `conversation.composer` chain that hides the text box | The conversation gets a "Voz" tab, and the text box disappears while it is active | Stays inside the conversation, with the header and the bot's name. The tab does not show in a blank conversation, but a bot's conversation is never blank. The chain takes a priority number: the plugin's entry uses 5, and the Harness's approvals and questions (priority 1) are chosen first, so they keep showing |
| Its own key in the `main` slot, with the session held by `ctx.sessions.retain` | A full-screen plugin page, like the Bots panel | Full control of the screen, but leaves the conversation and needs navigating back |
| Overriding `main.conversation` | Replaces the shell of every conversation | Too heavy. Discarded |

**Decision, proven on a test Harness on 2026-11-01:** the "Voz" tab (id `dsh-open-bots-voz`, order
50) plus the composer entry (priority 5). The tab receives the conversation id and fills the
conversation area. The header button of the Harness cannot switch tabs (it receives nothing from
the Harness), so the tab is the entry; the exit uses the `openView` that the tab receives, back to
Chat. The composer chain only chooses again when its records change, so the plugin registers the
entry again each time the tab opens or closes, and the box disappears or returns at once.

Design direction: a calm, face-to-face conversation. The face fills the screen, a ring around it
breathes with whoever speaks, and only two controls stay within thumb reach. The direction of the
motion says who speaks: when listening, waves enter the photo and follow the microphone (neutral
color); when speaking they leave it (accent color); when connecting or thinking an arc spins,
because there is no volume to show. The photo does not move. The microphone level goes into a CSS
variable written outside React, with no invented number: stopped, the ring stays still. Colors come
from the Harness theme tokens (light and dark), and `prefers-reduced-motion` stops the animation.

**Responsive,** from the Desktop to a phone (375 px): the photo is `clamp(120px, min(44vw, 36vh),
240px)`, and on screens under 560 px high `clamp(84px, 30vh, 160px)`, so the photo shrinks before
anything disappears. The controls are 52 px, at the bottom, respecting the safe areas. On the
Desktop the photo and the ring are centered, with the same arrangement.

### Immersive screen and the keyboard (direction of 2026-11-11)

The maintainer asked for a larger, more immersive screen, the photo in good quality instead of the
thumbnail, and a keyboard: the person writes and the bot answers in voice. **Built on 2026-11-11.**
Checked by unit tests; the large photo against the real attachment service of 0.2.1-rc.3 and
0.2.2-rc.1 (an original that already fits the Harness's limits, an 8-bit PNG of 1200 × 800, is kept
byte for byte); the screen in a preview page running the plugin's own `client.js` with a simulated
voice engine, on the Desktop width, at 375 × 812 and at 375 × 450 (phone keyboard open). A real
call with a voice key has not been made with this screen yet *[unproven]*.

- **The photo in good quality.** Saving a photo also keeps the large version the Harness already
  makes of every image it receives (`saveImage`: up to 2048 × 2048 px and 4 MB, quality 85, JPEG,
  or WebP when the image has transparency), as `foto-<version>-grande.<ext>` next to the
  thumbnail. The list gives its address (`photoLargeUrl`) when the file exists. The thumbnail
  stays for the lists. A photo saved before this change has only the thumbnail; the screen uses it
  until the person sends the photo again.
- **A call screen.** The photo fills the conversation area: a blurred, darkened copy as the
  backdrop, and the photo itself, whole and uncropped, as large as the area allows, with rounded
  corners. Its frame glows with whoever speaks, keeping the earlier rule: it follows the
  microphone while listening (neutral), it pulses outward in the accent color while the bot speaks,
  and it pulses slowly while thinking or connecting. The name, the state and the caption sit over
  a dark gradient, in white, in light and dark themes alike, as on a video call. A bot with no
  photo keeps its color, emoji or initial, large, over its color.
- **The keyboard.** A third round control, "Escrever" (write), opens a text field above the
  controls. Opening it pauses the microphone, so typing makes no noise in the listening, and the
  state reads "Escrevendo" (writing). Enter or the send button sends the text by the same path as
  speech (the message, or a steer while the bot works), and the bot answers in voice. Closing the
  field, with its button or Esc, gives the microphone back as it was; Esc in the field only closes
  the field, never the call. On a phone the system keyboard pushes the field up, and the photo
  shrinks before the controls move out of reach.
- **Unchanged:** the controls stay within thumb reach (52 px), the states keep their words, and
  reduced motion stops the animation.

## Phones

Voice mode on a phone browser has three constraints, found on an iPhone on 2026-11-02 (Chrome on
the iPhone uses the same engine).

- **MP3 streaming.** The iPhone has no `new MediaSource()`; it has `ManagedMediaSource` from iOS
  17.1, whose `<audio>` must have remote playback (AirPlay) disabled. The engine uses whichever
  exists and plays the MP3 through it; with neither for `audio/mpeg`, each segment the provider
  closes plays whole, in order: it starts a little later, but it speaks. Listen uses the same
  player.
- **A tap per element.** The iPhone unlocks sound per `<audio>` element, so the conversation uses
  **one `<audio>`** for all replies, which each reply takes only when it starts playing. On opening
  the tab the engine plays a tenth of a second of silence; if the browser refuses
  (`NotAllowedError`), a "Ligar o som" ("Turn the sound on") button appears before the bot speaks,
  and one tap is valid for the whole conversation. "Tentar de novo" ("Try again") is itself a tap,
  so the sound starts unlocked. A refusal in the middle of a reply shows the button in place of
  the microphone, and the tap plays the same answer without asking the voice again.
- **Echo.** See [echo](#echo): the device can ignore the request to turn gain off, and the bot's
  voice returns through the microphone.

The microphone and live transcription work on a phone over HTTPS (checked on an iPhone,
2026-11-02).

## Provider tests (2026-11-01)

Done with a real key, in scripts outside the plugin and in a test Harness with temporary code,
since removed. Interruption and the screen tests are reported in [interruption](#interruption)
and [the screen](#the-screen).

| Test | Result |
|---|---|
| Speech: v4 Turbo on the dialogue WebSocket with a single-use token and PCM | Works. The token type is `ttd_websocket`. PCM at 24 kHz arrived correctly. First voice 353 ms with a new connection, 234 to 275 ms on the following ones |
| Multi-context with v4 Turbo | **Accepted** (first voice 234 ms), contrary to what a guide said. Decision: one multi-context connection per conversation; interrupting switches context (`close_context` on the old one, its audio ignored), without reopening the connection. Reconnecting stays as the fallback |
| Live listening with a `realtime_scribe` token | Works in Portuguese. With 0.7 s of silence the final text came 1.1 s after the end of speech; the first partial 2.3 s after the start (listening starts only after the first 2 s). With 0.5 s the segment closed at the pause after the first word |
| Emotion tags in Portuguese | Samples with several voices, without tags, with `[excited]`, `[sighs]`, `[laughs]` and with `[whispers]`, `[curious]`. The tags turn into sound (the versions with tags are 1 to 2 s longer). Repeated with four voices, checked by listening: natural in Portuguese |
| Streamed answer through the screen | `binding.eventSource` delivered the `text-delta` pieces (`assistant/live-chunk`) and the closing `settle-assistant`. A short answer: first text in 1.7 s, end in 1.9 s (Nemotron, in the trial). A "why" question: 38 s, from the model's reasoning. The message went through the official path (`conversation.send`) |

## Timing and cost

**Measured on 2026-11-01** in the test Harness, with a 0.7 s listening pause, about 3 s from the
end of speech to the bot's first word: 1.1 s to the final text, 1.7 s to the first text of the
test model, 0.25 to 0.35 s to the first voice. The ElevenLabs servers are in the US (none in South
America), which is part of the 0.25 to 0.35 s. With reasoning on, the same model took 38 s on a
"why" question. The mode does not touch the reasoning, so the first word depends on each bot's
model. The settings of 2026-11-02 (a 1.2 s pause plus a 1.2 s wait for more speech) trade latency
for not cutting the person off: the message goes out about 2.4 s after the person stops.

| Stage | Estimate |
|---|---|
| Pause that closes a segment and wait for more speech | 1.2 s plus 1.2 s (adjustable in code) |
| Final text of the transcription | about 0.15 s (documentation) |
| First piece from the bot's model | 0.2 to 0.8 s, by model *[inferred]* |
| First sentence ready | 0.1 to 0.3 s *[inferred]* |
| Speech on the server and the round trip to the US | 0.25 to 0.35 s |

**Cost** (ElevenLabs list prices read on 2026-11-01), without the language model *[inferred]*:

- continuous listening, `scribe_v2_realtime`: US$ 0.39 per hour, about US$ 0.0065 per minute;
- speech, `eleven_v4_turbo`: US$ 0.04 per 1,000 characters, so about US$ 0.02 per minute with the
  bot speaking half the time and US$ 0.04 speaking all the time;
- total: **about US$ 0.03 to 0.05 per minute**.

**Slow models.** A model that thinks before it writes delays the first word, and instructions do
not shorten a model's reasoning: in a trial, a reasoning model thought for about 40 s (about 6,000
characters), planning the whole task, before it spoke, by which time the person had already asked
"Hello?". In another, a model took 97 s to tell a story, at about 6 tokens per second against
about 80 in the earlier turns with the cache valid: the provider's slowness, not the plugin's.
That is why the screen warns discreetly after 8 s. A structural answer would be a fast
conversational front agent that hands work to the bot; it is not built, and not decided. A model
that wakes slowly (for example on a cold remote machine) adds its start-up to the first answer.

## Counters of the live mode

Added 2026-12-07 (slice 0 of [`voice-fluid-plan.md`](voice-fluid-plan.md)); built and tested, not installed.
They give numbers from real use to the questions the plan leaves open, and change nothing in how the mode
behaves.

- **What is counted,** per conversation with the mode on: spoken replies and those that answered the person;
  replies that opened with a mark and replies with no mark at all; marks per reply; how many different opening
  marks there were and the five most used; every mark each reply used (each part of a combined mark such as
  `[warm, curious]` counts once per reply), the eight most used with the share of the marked replies they were
  in (`topMarkShare`: near 1 is the same mark everywhere, which is the tic); the time from the person's
  last words going to the conversation until the first sound, for answers to the person only (median, 90th
  percentile and maximum); interruptions and interrupted replies.
- **How.** The screen sends one sample per spoken reply and one per interruption to the live route
  (`action: "medida"`). A sample carries counts and the delivery marks the reply used (`[...]`, of the same
  shape the tag cleaner uses, up to 62 characters each), never the text of the conversation or of the reply;
  anything else is dropped by `sampleOf` (`voicestats.js`). A mark is a direction for the voice, not spoken
  text, but a free-form mark ("[worried about the hospital]") can carry a few words of context: the file stays
  on this machine, in the data root, and is never sent anywhere. The Host counts only while the mode is on in
  that conversation, and a lost or invalid sample is not an error and never stops the speech.
- **Where it ends up.** When the mode turns off, one JSON line per conversation goes to `voz-medidas.jsonl`
  in the data root (`at`, `botId` and the summary). Nothing is shown on the screen yet: where it should appear
  is decided after looking at the real screen.
- **Limits.** Distinct opening marks are kept up to 40 and first-sound times up to 500 per conversation. A
  reply still speaking when the mode is turned off may or may not be counted (the screen closes everything
  and then tells the Host to stop; the report of that reply races with the stop). The first-sound time is measured on the
  screen, from the message going to the conversation to the audio starting to play, so it does not include
  the wait that closes the person's speech (1.2 s of pause plus 1.2 s for more speech today, about 2.4 s):
  add it to know how long the person really waited.

## Errors

The plugin's rule is that a bot explains an error to the user, and the screen only signals.

- **No key, no quota or provider down:** the screen shows one short line and ends the mode, with
  "Tentar de novo" ("Try again"). The start errors carry the reason: no speech service with a key,
  a voice from a service that does no live conversation (`Escolha uma voz da ElevenLabs nos
  ajustes do bot`, "Choose an ElevenLabs voice in the bot's settings"), a missing key
  (`Falta a chave ELEVENLABS_API_KEY para a conversa por voz`, "The key … is missing for the voice
  conversation").
- **Microphone denied, missing or in use:** the mode ends with an explanation on the screen and
  "Tentar de novo".
- **A connection dropped:** see [speaking](#speaking); if the speech does not recover, the answer
  stays written in the conversation.
- **A model error:** the failure flow explains it, in writing, on the next turn.
- **A conversation poisoned by a loop:** the loop stays in the history and the model tends to
  repeat it. The remedy is the bot's "New conversation", which keeps profile, memory, skills and
  files.
- **A start that is cut off** (the tab closed while turning on) turns the mode off again in the
  host. Starting again does not inherit the previous wait: before, the first speech went as a
  steer to a stopped bot.

## Risks, limits and what is unproven

Proven on 2026-11-01 (see the tests above): speech with v4 Turbo on the dialogue WebSocket and
the token type; interruption without audio left behind; the tags in Portuguese; the tab and the
composer chain; the streamed answer through the screen; the full timing with the test model.

Still *[unproven]*:

- **Speak first:** that each bot's model says the warning sentence before a tool and sends the
  long work to the background.
- **Waking:** that a background subagent ends, the Harness opens the turn and the voice speaks the
  result.
- **Steer through the screen:** that speaking while a tool runs enters the turn without killing it.
- **The notice at the instant the loop goes idle** (above).
- **Tags on a long run** (above).

Known risks and limits:

- v4 "continues to be trained and may change". The plan is B above.
- ElevenLabs has no server in South America.
- The Harness's voice packages are experimental.
- The tab and the composer chain are official surfaces, but new.
- Quoted limits that depend on a provider (sessions per plan, token validity, silence billing)
  come from documentation read on 2026-11-01 and 2026-11-02, and may change.
- The interface engine speaks ElevenLabs's message protocol; the host side is per format.
- A phone needs a secure page for the microphone *[inferred]*.
- A very quick reply from the person that repeats the bot's words is dropped as an echo, and a
  single word does not interrupt.

## Configuration

In the profile's `cordis.patch.yml`, under the plugin's `config.voice`:

| Key | What it does |
|---|---|
| `language` | Language of listening and speech when the bot's voice has none (default: the dictation language) |
| `default` | Voice (id or name) for Listen in non-bot conversations |
| `cast` | Voices for new bots, in order (names or ids) |
| `keyterms` | Words the live listening recognizes better: up to 50, each up to 20 letters |
| `delivery` | `off`, `intensity` (`sparse`, `natural`, `rich`) and `extra`; see above |
| `providers.<id>` | `sttModel`, `ttsModel` and `baseURL` of a known provider |
| `custom` | A server of the user's own in the OpenAI format: `name`, `baseURL`, `apiKeyEnv`, `sttModel`, `ttsModel`, `voices` |

Keys are referenced by name (the table in [providers and keys](#providers-and-keys)) and live in
the Harness credential vault, never in these files.

## Sources

ElevenLabs:

- [Models](https://elevenlabs.io/docs/overview/models)
- [Eleven v4](https://elevenlabs.io/docs/overview/capabilities/text-to-speech/eleven-v4)
- [Prompting Eleven v4](https://elevenlabs.io/docs/overview/capabilities/text-to-speech/best-practices#prompting-eleven-v4)
- [Audio tags with v3 and v4](https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/how-do-audio-tags-work-with-eleven-v3-and-v4)
- [Text to dialogue](https://elevenlabs.io/docs/capabilities/text-to-dialogue)
- [Speech and dialogue WebSockets](https://elevenlabs.io/docs/eleven-api/guides/how-to/websockets/tts-vs-ttd-websockets)
- [Realtime dialogue](https://elevenlabs.io/docs/eleven-api/guides/how-to/websockets/realtime-tdd)
- [Dialogue WebSocket reference](https://elevenlabs.io/docs/api-reference/text-to-dialogue/ttd-websocket)
- [Live transcription](https://elevenlabs.io/docs/api-reference/speech-to-text/v-1-speech-to-text-realtime)
- [End of speech and commit](https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/realtime/transcripts-and-commit-strategies)
- [Single-use tokens](https://elevenlabs.io/docs/api-reference/tokens/create)
- [Voice Design](https://elevenlabs.io/docs/eleven-creative/voices/voice-design)
- [Voice library](https://elevenlabs.io/docs/api-reference/voices/voice-library/get-shared)
- [Latency](https://elevenlabs.io/docs/eleven-api/concepts/latency)
- [Pricing](https://elevenlabs.io/pricing/api)

Harness 0.2.1-rc.3 (`@deepseek-ai` packages):

- the slots `conversation.composer`, `conversation.view`, `conversation.chat.assistant-actions` and
  `main` in `dsh-client-ui-conversation` and `dsh-cordis-client-runner`;
- sending and cancelling in `dsh-api-session-controller`;
- the answer stream in `dsh-agent` (`agent/assistant-stream`) and on the screen
  (`assistant/live-chunk`);
- context by scope in `dsh-system-prompt`;
- background jobs in `tool-jobs` and the subagent settlement;
- the microphone and the absence of a CSP in the app's `main.js`.

Related documents: [architecture.md](architecture.md) for modules, prompt and cache;
[memory.md](memory.md) for how the transcribed
speech reaches the memory search.
