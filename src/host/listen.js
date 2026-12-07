// The second pass of "Listen" (added 2026-12-07). A reply the bot wrote without delivery marks, read by a
// voice that understands them ([sighs], [low, sensual]...), came out flat: it depended on luck, on the bot
// having put marks in the chat. With voice.delivery.listen turned on, the reply's text goes once more to the
// model of the bot that wrote it, which only inserts marks, and a deterministic lock decides whether the
// result may be spoken. Off by default: it spends a model call per reply listened to.
//
// The model is never trusted with the words. The lock compares the model's text, with its marks taken out,
// to the text that would have been spoken, character by character (only runs of white space may differ): one
// changed, dropped, added or reordered character and the original plain text is spoken instead. A mark must
// stand between spaces (never inside a word), and the number of marks has a ceiling that follows the
// intensity of voice.delivery. The written conversation is not touched: the marks live only in the audio.
//
// No vocabulary here: the prompt is assembled from deliveryLines (delivery.js), the same source of the live
// mode, and carries no list and no emoji-to-mark or punctuation-to-mark mapping (directive, 2026-12-07).
//
// The call goes through the public contract of the runtime, the same way the official session title package
// makes its auxiliary call (checked on 2026-12-07 in 0.2.1-rc.3, 0.2.2-rc.1, 0.2.3-alpha.2 and
// 0.2.3-alpha.3): ctx.llm.prepareCall(config, signal, configure) binds the adapter, and the prepared call's
// stream(options) returns the chunks. No conversation, no tools, no memory: one system text, one user text.
import { deliveryLines } from './delivery.js'

/** Shorter than this is not worth a model call. */
export const LISTEN_MIN_CHARS = 20
/** Longer than this is read plain: one call must hold the whole text and its answer. */
export const LISTEN_MAX_CHARS = 4000
/** Time limit of the second pass; past it, the plain text is spoken. */
export const LISTEN_TIMEOUT_MS = 25_000
/** After a failure, the same reply is not asked again for this long (listening again must not wait again). */
export const LISTEN_FAILURE_TTL_MS = 120_000
/** The output cap asked when the model does not announce its own: room for a reasoning model to think and then answer. */
export const LISTEN_MAX_TOKENS = 8192
/** Hard ceiling of marks in one reply, whatever its length. */
export const LISTEN_MAX_TAGS = 40
/** Words per mark by intensity: the density ceiling is ceil(words / this), at least one. */
export const WORDS_PER_TAG = { sparse: 25, natural: 12, rich: 6 }

/** A delivery mark: letters, spaces, commas, apostrophes and hyphens in brackets (same shape the speech cleaner removes). */
const TAG = /\[[a-z][a-z' ,-]{0,60}\]/gi

/** The marks found in a text, in order. */
export const tagsIn = (text) => String(text ?? '').match(TAG) ?? []

/** Whether the text already carries a delivery mark (the bot directed it in the chat). */
export const hasTags = (text) => tagsIn(text).length > 0

const words = (text) => String(text ?? '').split(/\s+/).filter(Boolean).length

/** The most marks a text may carry: one per few words, by intensity, never more than LISTEN_MAX_TAGS. */
export function tagBudget(text, intensity = 'natural') {
  const per = WORDS_PER_TAG[intensity] ?? WORDS_PER_TAG.natural
  return Math.min(LISTEN_MAX_TAGS, Math.max(1, Math.ceil(words(text) / per)))
}

/** White space runs become one space and each line is trimmed; empty lines go. */
const tidy = (text) =>
  String(text ?? '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')

/** The text with only its first max marks spread evenly kept: the first, the last and the ones between. */
export function limitTags(text, max) {
  const found = [...String(text).matchAll(TAG)]
  if (found.length <= max) return text
  const keep = new Set(max <= 1 ? [0] : Array.from({ length: max }, (_, i) => Math.round((i * (found.length - 1)) / (max - 1))))
  let seen = 0
  return tidy(text.replace(TAG, (mark) => (keep.has(seen++) ? mark : '')))
}

/**
 * The deterministic lock. source is the text that would be spoken (no marks); candidate is what the model
 * returned. Gives the candidate, with the marks kept within maxTags, when and only when the candidate is the
 * source plus marks (possibly none); otherwise null. The comparison is character by character on everything that is not a
 * mark: only runs of white space (spaces, tabs, line breaks) may differ, because a mark brings its own spaces.
 */
export function lockTags(source, candidate, { maxTags = LISTEN_MAX_TAGS } = {}) {
  const text = String(candidate ?? '').replace(/\r\n/g, '\n').trim()
  if (!text) return null
  const marks = [...text.matchAll(TAG)]
  // A mark stands between spaces or at the edge of the text, never inside or glued to a word.
  for (const mark of marks) {
    const before = text[mark.index - 1]
    const after = text[mark.index + mark[0].length]
    if ((before !== undefined && !/\s/.test(before)) || (after !== undefined && !/\s/.test(after))) return null
  }
  const flat = (value) => String(value).replace(/\s+/g, ' ').trim()
  if (flat(text.replace(TAG, ' ')) !== flat(source)) return null
  return limitTags(tidy(text), maxTags)
}

/**
 * The system text of the second pass. The rules about the words come first and are the model's whole job;
 * the delivery direction is the same assembled from deliveryLines for the live mode.
 */
export function listenPrompt({ capability, extra, intensity, maxTags }) {
  return [
    'Você prepara um texto que já está escrito para ser lido em voz alta por uma voz sintética. A mensagem do usuário é esse texto, inteira. A sua única tarefa é inserir marcações de entrega entre colchetes nele e devolvê-lo.',
    '',
    'Regras que valem sempre:',
    '- Devolva exatamente o mesmo texto: as mesmas palavras, na mesma ordem, com a mesma pontuação. Não troque, não tire, não acrescente, não corrija, não traduza e não resuma nada. Só entram marcações.',
    '- Cada marcação fica entre espaços, ou no começo ou no fim do texto, nunca dentro de uma palavra.',
    '- Responda só com o texto marcado, sem explicação, sem aspas e sem bloco de código.',
    '- Se o texto não pede marcação nenhuma, devolva-o igual.',
    `- No máximo ${maxTags} marcações neste texto.`,
    ...deliveryLines({ capability, extra, intensity }),
  ].join('\n')
}

/**
 * What a call's chunks said: the text and, when it did not end by itself (cut at the token limit, failed or
 * aborted), why. Only text blocks count: what a reasoning model thought is never part of the text.
 */
async function readCall(chunks, signal) {
  let text = ''
  let finish
  for await (const chunk of chunks) {
    signal?.throwIfAborted?.()
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk?.type === 'finish') finish = chunk.reason
  }
  if (!finish || finish.kind === 'stop') return { text }
  // A text that stopped at the token limit is cut in the middle: never spoken.
  const cause =
    finish.kind === 'max-tokens'
      ? 'chegou ao limite de tokens (o raciocínio do modelo também conta)'
      : `${finish.kind}: ${String(finish.failure?.message ?? finish.failure?.code ?? 'sem detalhe').slice(0, 120)}`
  return { text: null, cause }
}

/**
 * The second pass. llm: the runtime's llm service; selectionOf(bot): the provider and model the bot thinks
 * with (or null); settings: voice.delivery from the configuration (listen, off, intensity, extra); warn:
 * receives why a pass did not give marks (once per reason).
 */
export function createListen({ llm, selectionOf, settings = {}, warn = () => {}, timeoutMs = LISTEN_TIMEOUT_MS } = {}) {
  const enabled = settings?.listen === true && !settings?.off
  const intensity = settings?.intensity
  let lastWarn = ''

  return {
    enabled,
    /**
     * The text with marks, or the plain text. Returns { text, marked, failed }: marked tells the model's text
     * passed the lock; failed tells a call or the lock went wrong (the plain text is returned, and the caller
     * does not ask again for a while). Never throws.
     * @param request - { bot, capability, text }: the bot that wrote the reply, the voice's delivery capability
     *   and the text that would be spoken.
     */
    async annotate({ bot, capability, text }) {
      const plain = { text, marked: false, failed: false }
      if (!enabled || !capability || !bot || typeof text !== 'string') return plain
      if (text.length < LISTEN_MIN_CHARS || text.length > LISTEN_MAX_CHARS || hasTags(text)) return plain
      /** The plain text, and the reason it is plain, told once per reason. */
      const fail = (reason) => {
        if (reason !== lastWarn) {
          lastWarn = reason
          warn(`o Ouvir com marcações não valeu e a resposta foi lida sem elas: ${reason}`)
        }
        return { ...plain, failed: true }
      }
      // A timer of its own (not AbortSignal.timeout, whose timer stays after the call): cleared in finally.
      const controller = new AbortController()
      const limit = controller.signal
      const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
      // The deadline also wins over an adapter that ignores the signal: the wait is a race against it.
      const late = new Promise((_, reject) => limit.addEventListener('abort', () => reject(limit.reason), { once: true }))
      late.catch(() => {})
      const within = (work) => Promise.race([work, late])
      try {
        const selection = await within(selectionOf(bot))
        if (!selection?.provider || !selection?.model) return fail('o bot não tem modelo para a segunda passada')
        const maxTags = tagBudget(text, intensity)
        const system = listenPrompt({ capability, extra: settings.extra, intensity, maxTags })
        const call = await within(
          llm.prepareCall(
            { provider: selection.provider, model: selection.model },
            limit,
            (controls, model) => ({
              ...controls,
              // The lightest reasoning the model offers: this is a rewrite with marks, not a problem to think over.
              ...(model?.reasoning?.efforts?.[0]?.id ? { reasoningEffort: model.reasoning.efforts[0].id } : {}),
              // A reasoning model that cannot be turned down thinks first, and its thoughts count against the output cap:
              // the cap is the model's own (or a generous one), and the deadline is what bounds the wait.
              maxTokens: Math.min(model?.defaultMaxTokens ?? LISTEN_MAX_TOKENS, 16_384),
            }),
          ),
        )
        const read = await within(readCall(call.stream({ ...call.config, system, messages: [{ role: 'user', content: [{ type: 'text', text }] }], signal: limit }), limit))
        if (read.text === null) return fail(`a resposta do modelo não terminou: ${read.cause}`)
        const locked = lockTags(text, read.text, { maxTags })
        if (!locked) return fail('o modelo mexeu no texto ou na posição das marcações')
        lastWarn = ''
        // The model found nothing to mark: the same words, no marks. That is an answer, not a failure.
        return hasTags(locked) ? { text: locked, marked: true, failed: false } : plain
      } catch (error) {
        return fail(limit.aborted ? `o modelo não respondeu em ${Math.round(timeoutMs / 1000)} s` : (error?.message ?? String(error)).slice(0, 160))
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
