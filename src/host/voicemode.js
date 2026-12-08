// Voice conversation mode, the host part. Turns the mode on and off in a bot conversation,
// gives the interface single-use tokens to speak and listen straight to the provider (the key stays
// here) and puts the mode's instructions in the system prompt. The engine (microphone, listening,
// speech, interruption) runs in the interface.
// Plan: docs/voice-mode.md.
//
// The mode does not touch the model or its reasoning. Version 0.0.8 lowered the reasoning on turning
// on and restored it on turning off; changing the model configuration in the middle of a conversation
// made Nemotron write tool calls as text ("<|tool_call|>"), in a loop (seen in one session on
// 2026-11-01, the only one with this defect). The lowered flag in the roster only serves so that
// startup restores the reasoning that 0.0.8 left lowered.
//
// The mode is marked in the bot's roster entry (voiceMode). The interface renews the mode every
// minute; with no signal for IDLE_MS, it turns itself off, as when the interface disappears silently.
//
// With voice.conversation (off by default; 2026-12-08, plan docs/voice-fluid-plan.md), the call does not run
// in the bot's chat: it runs in a copy of it, made when the mode turns on and retired when it turns off, at the
// lightest reasoning level the chat's model offers. That is not the 0.0.8 mistake: the level is set on a new
// conversation before its first turn, and the chat's own model and level are never touched.
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { deliveryFor, deliveryLines } from './delivery.js'
import { liveAgent } from './live.js'
import { OFFER_LIMIT, OUTSIDE_SOURCE, RECORD_HEADER } from './outside.js'
import { VOICE_HEADER, textOf } from './said.js'
import { botSelection } from './selection.js'
import { FORMATS } from './voice-providers.js'
import { bodyOf, detailOf, fetchWithin, voiceEntries } from './voice.js'

export const name = 'voiceMode'
// sessionController: the copy of the chat for the voice conversation (fork, rename, cancel). agents: the
// chat's model and level, read from the live conversation (selection.js).
export const inject = ['credentials', 'sessionController', 'agents']

/**
 * The mode's instructions go in the system prompt, at the end (after the persona suffix, 10200), and
 * apply on every turn while the mode lasts. As context (up to 0.0.10), they went in once, as an
 * ordinary message in the middle of the history, and lost force: a bot only used the emotion tags
 * after the user reminded it (2026-11-01). Turning the mode on and off changes the system prompt; on
 * a route that does not update the history, that costs one turn of cache (measured with the persona).
 */
export const VOICE_SECTION = 'open-bots:modo-voz'
export const VOICE_SECTION_ORDER = 10300

/**
 * The line of each turn in the live mode, with the turn's dynamic contexts (after the memory, the work and the
 * groups, 300 to 320): the direction above lives in the fixed part of the system prompt, far from the last
 * words in a long conversation, and the model forgets the marks; this line comes next to what the person just
 * said and carries the marks the bot really used in its last replies, so it neither forgets them nor repeats
 * the same ones (2026-12-07). Empty with the mode off or with a voice that takes no marks.
 *
 * The Harness appends the dynamic contexts after the last message only when they change
 * (RuntimeContextProjection.project in dsh-agent-loop, read in 0.2.2-rc.1): a fixed line goes in once and is
 * buried by the history, which is how the rule sent as a context in 0.0.10 lost force. The number of the
 * spoken reply makes the line new on every voice turn, so it always comes right after the person's words.
 */
export const VOICE_TURN_CONTEXT = 'open-bots:modo-voz-turno'
export const VOICE_TURN_CONTEXT_ORDER = 330
/** Replies whose marks the line recalls, and the most marks it names. */
export const RECENT_REPLIES = 3
export const RECENT_MARKS = 6
/** A delivery mark in a reply: the same shape the speech cleaner uses (speech.js). */
const MARK = /\[[a-z][a-z' ,-]{0,60}\]/gi

/** The marks of a reply, lower case, each once, in the order they appear. */
export function marksOf(text) {
  return [...new Set((String(text ?? '').match(MARK) ?? []).map((mark) => mark.toLowerCase().replace(/\s+/g, ' ')))]
}

/** "a", "a e b", "a, b e c". */
const listed = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} e ${items.at(-1)}`)

/**
 * The line of the turn. replies: the marks of each of the last replies spoken with the mode on (oldest first),
 * or an empty list before the first reply; next: the number of the reply about to be spoken (1 for the first).
 */
export function turnLine(replies = [], next = 1) {
  const base = `Modo voz, fala ${next}: esta resposta será falada. Abra com a entrega que ela pede.`
  if (!replies.length) return base
  // Each mark once, at its newest use: a mark repeated in the last reply is the sign of a tic, and must not be
  // the one cut by the limit.
  const marks = [...new Set(replies.flat().reverse())].reverse().slice(-RECENT_MARKS)
  if (!marks.length) return `${base} Suas últimas falas saíram sem marca.`
  return `${base} Suas últimas marcas foram ${listed(marks)}; se o momento mudou, a voz muda também.`
}

/** Language code the provider accepts ("pt", "por"); "pt-BR" becomes "pt", and anything else becomes empty. */
export function languageCode(value) {
  const code = String(value ?? '').trim().toLowerCase().split(/[-_]/)[0]
  return /^[a-z]{2,3}$/.test(code) ? code : ''
}
/** With no signal from the interface for this long, the mode turns itself off. */
export const IDLE_MS = 3 * 60_000
/** Time limit for the token request to the provider. */
export const TOKEN_TIMEOUT_MS = 15_000

/**
 * The voice mode instructions. The core rule (2026-11-01): speak first, leave long work in the
 * background and report the result when it arrives.
 *
 * The delivery direction (2026-11-02) has no hand-written list: it comes from the provider's capability
 * and the vocabulary in delivery.js, and the user extends it through the configuration
 * (voice.delivery.extra). Before, the prompt said "at most one tag per sentence", forbade effect markup
 * and carried ten fixed tags: the model answered with one tag, two at most, and no breath, pause or anger.
 */
export function voicePrompt({ capability = null, extra = {}, intensity = 'natural', conversation = false } = {}) {
  const delivery = deliveryLines({ capability, extra, intensity })
  /**
   * In a voice conversation (voice.conversation; plan MT-98) the bot talks here and works in its chat: what
   * is conversation it answers itself, what is work it hands over, says so in its own words and stays free.
   * No list of what is work and no fixed phrase: the model reads the request against what it is and can do.
   */
  const work = conversation
    ? [
        '- Fale primeiro, sempre. Não comece com um "ok, entendi" vazio e não diga que está chamando ferramenta.',
        '- Esta chamada é para conversar. O que é conversa você responde aqui, na hora: papo, opinião, o que você já sabe e o que está no histórico. Um fato para lembrar ou guardar, que se resolve num instante, também.',
        `- O que é trabalho não se faz aqui: o que pedir arquivo, pesquisa, conta longa, várias etapas ou mais que alguns segundos vai para a sua conversa principal, com ${HANDOVER_TOOL}. Lá você trabalha com calma, e o usuário vê o trabalho escrito. Na dúvida entre responder de cabeça e mandar, mande: é melhor que chutar.`,
        '- Antes de mandar, diga ao usuário numa frase curta, do seu jeito, que já está mandando. Escreva o pedido completo: lá não se ouve esta chamada.',
        '- Depois de mandar, não espere nem fique conferindo. Siga a conversa: puxe outro assunto, faça uma pergunta útil ou devolva a palavra. O resultado chega aqui sozinho.',
        '- Quando o resultado chegar, conte o essencial na hora, em uma ou duas frases. Se a conversa mudou de assunto, faça uma ponte curta ("ah, aquilo da planilha ficou pronto") e depois volte ao assunto.',
      ]
    : [
        '- Fale primeiro, sempre. Antes de qualquer ferramenta, diga numa frase curta o que vai fazer, nomeando a tarefa ("vou abrir a sua agenda de amanhã"). Não comece com um "ok, entendi" vazio e não diga que está chamando ferramenta.',
        '- Trabalho que leva mais que alguns segundos vai para segundo plano: um subagente, ou um comando com run_in_background. Diga que começou, siga a conversa com uma pergunta ou sugestão útil e não fique conferindo o andamento: quando terminar, o resultado chega sozinho para você.',
        '- Em trabalho com vários passos, conte o passo concreto quando ele muda, numa frase ("achei a planilha... agora tô somando"), sem nomes de ferramentas, comandos ou caminhos. Não repita que ainda está trabalhando; se perguntarem, diga a etapa em que está, ou que ainda não mudou.',
        '- Quando chegar o resultado de um trabalho em segundo plano, conte o essencial na hora, em uma ou duas frases. Se a conversa mudou de assunto, faça uma ponte curta ("ah, aquilo da planilha ficou pronto") e depois volte ao assunto.',
      ]
  return [
    'Você está numa conversa por voz, ao vivo. Tudo o que você escrever será falado em voz alta pela sua voz.',
    '- Fale como numa conversa: frases curtas, de uma a três por vez, e devolva a palavra. Se o assunto pedir mais, pergunte se a pessoa quer que você continue.',
    '- Nada de Markdown, listas, títulos, tabelas, links, emojis ou código. Se algo precisar ficar escrito, diga em uma frase que deixou na conversa e fale só o resumo.',
    '- Escreva números, datas, horas, valores, siglas e símbolos como se fala: "vinte e três reais", "três e meia da tarde".',
    ...delivery,
    // The delivery direction already says what punctuation does; a voice with no marks still needs it.
    ...(delivery.length ? [] : ['- Use reticências e travessões para pausas, e MAIÚSCULAS só para uma ênfase rara.']),
    ...work,
    '- Se a pessoa interromper, deixe o que estava dizendo e responda ao que ela disse.',
    // Speech recognition sometimes mishears. In a test session, misrecognized words were taken as real
    // and the bot kept building on them; the rule below makes it ask instead.
    '- O que a pessoa diz chega pelo reconhecimento de fala e às vezes vem trocado. Se uma palavra ou frase não fizer sentido na conversa, pergunte o que ela quis dizer, sem adivinhar nem construir em cima dela.',
    conversation
      ? '- Se a pessoa encerrar a chamada com trabalho rodando, diga que ele termina na sua conversa principal e que o resultado fica escrito lá.'
      : '- Se a pessoa encerrar a conversa com trabalho rodando, diga que termina e deixa o resultado escrito na conversa.',
  ].join('\n')
}

/** The tool of a voice conversation that hands a job over to the bot's chat (tools.js). */
export const HANDOVER_TOOL = 'bot_main_send'
/** How much of a handed-over job goes to the chat, and how many of the call's last lines go with it. */
export const HANDOVER_LIMIT = 8000
export const HANDOVER_LINES = 8
export const HANDOVER_LINE_CHARS = 300
/** What the chat is asked to end its work with, for the voice to tell (read by the plugin, plan MT-99). */
export const CONCLUSION_LABEL = 'Conclusão para a voz:'

/**
 * The lines of a call, oldest first: what the person said and what the bot said, from the voice conversation's
 * events after `baseline` (the events the copy was born with are the chat's, which the chat already has). A
 * bot line goes without its delivery marks; each line is cut.
 */
export function callLines(events = [], baseline = 0, limit = HANDOVER_LINES) {
  const lines = []
  for (const event of events.slice(baseline)) {
    const source = event?.data?.source ?? event?.data?.message?.source
    const who = event?.type === 'user/message' && (!source || source.kind === 'user') ? 'Usuário' : event?.type === 'assistant/message' ? 'Você' : ''
    if (!who) continue
    const chars = Array.from(textOf(event.data?.message ?? event.data).replace(MARK, ' ').replace(/\s+/g, ' ').trim())
    if (!chars.length) continue
    lines.push(`${who}: ${chars.length > HANDOVER_LINE_CHARS ? `${chars.slice(0, HANDOVER_LINE_CHARS - 1).join('')}…` : chars.join('')}`)
  }
  return limit > 0 ? lines.slice(-limit) : lines
}

/** How long an approval asked in the chat waits before the call is told about it. */
export const APPROVAL_GRACE_MS = 5000
/** How much of a call its record carries: the latest lines, within a total size. */
export const CALL_RECORD_LINES = 40
export const CALL_RECORD_CHARS = 6000
const JOB_ENDS = { pronto: 'terminou', falhou: 'não terminou', andamento: 'ainda não tinha terminado quando a chamada acabou' }
const clockOf = (ms) => new Date(ms).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

/**
 * The record of a call that ended, for the bot's own chat (outside.js; second half of MT-100, 2026-12-08: a
 * call that was only talk left nothing, and back to typing the bot did not know what was agreed by voice).
 * lines: every line of the call (callLines with no limit). Returns '' when the person said nothing.
 */
export function callRecord({ header, lines = [], jobs = [], startedAt, endedAt }) {
  if (!lines.some((line) => line.startsWith('Usuário: '))) return ''
  const kept = []
  let size = 0
  for (const line of lines.slice(-CALL_RECORD_LINES).reverse()) {
    if (size + line.length > CALL_RECORD_CHARS && kept.length) break
    kept.unshift(line)
    size += line.length
  }
  const older = lines.length - kept.length
  const when = startedAt && endedAt ? ` Início ${clockOf(startedAt)}, fim ${clockOf(endedAt)}.` : ''
  return [
    header,
    `Fluxo: chamada de voz entre você e o usuário, numa conversa de voz separada desta, que começou como cópia desta.${when}`,
    ...(jobs.length ? [`Trabalhos que você mandou de lá para cá:\n${jobs.map((job) => `#${job.number}: ${cutAt(job.request, RESULT_REQUEST_CHARS)} (${JOB_ENDS[job.state] ?? job.state})`).join('\n')}`] : []),
    `O que foi dito na chamada (as suas falas, sem as marcas de voz${older > 0 ? `; antes destas houve mais ${older}` : ''}):\n${kept.join('\n')}`,
    'O que vocês combinaram por voz vale aqui: siga a partir daí quando o usuário voltar a escrever.',
  ].join('\n\n')
}

/** What the voice conversation reads when the chat stops to ask the person for an approval on the screen. */
export function waitingText({ jobs, tool = '' }) {
  const many = jobs.length > 1
  return [
    `Da sua conversa principal: ${many ? 'os trabalhos de voz' : 'o trabalho de voz'} ${numbered(jobs)} ${many ? 'pararam' : 'parou'} esperando uma aprovação do usuário na tela${tool ? ` (para usar ${tool})` : ''}. Enquanto ele não aprovar ou recusar lá, o trabalho não anda.`,
    'Diga isso a ele agora, numa frase, do seu jeito: que precisa que ele olhe a tela da conversa principal. Depois siga a conversa.',
  ].join('\n\n')
}

/**
 * What the chat reads when the voice conversation hands a job over. The fixed start is what said.js reads
 * (VOICE_HEADER): the person asked for it, whatever came before in the chat.
 */
export function handOverText({ number, request, lines = [] }) {
  return [
    `Da sua conversa por voz: a pedido do usuário, você trouxe um trabalho de lá para cá (trabalho de voz #${number}). Ele segue falando com você por voz e não está lendo esta conversa agora.`,
    `O pedido, como você o escreveu na chamada:\n${request}`,
    ...(lines.length ? [`Últimas falas da chamada (as suas, sem as marcas de voz):\n${lines.join('\n')}`] : []),
    `Faça o trabalho aqui, com as suas ferramentas, do jeito de sempre; o resultado completo fica escrito nesta conversa. Não pergunte nada a ele aqui: se faltar algo para seguir, diga o que falta na conclusão. Termine com um parágrafo que comece com "${CONCLUSION_LABEL}" e diga o resultado em uma ou duas frases, como se fala: é o que ele vai ouvir.`,
  ].join('\n\n')
}

/** How much of a conclusion, of a request and of a failure goes back to the voice conversation. */
export const RESULT_CHARS = 600
export const RESULT_REQUEST_CHARS = 200
const cutAt = (value, limit) => {
  const chars = Array.from(String(value ?? '').replace(/\s+/g, ' ').trim())
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : chars.join('')
}
const said = (event) => (event?.type === 'assistant/message' ? textOf(event.data?.message).trim() : '')

/** The conclusions written in these replies: each paragraph that follows the label, in order. */
export function conclusionsOf(texts = []) {
  const found = []
  for (const text of texts) {
    for (const part of String(text ?? '').split(CONCLUSION_LABEL).slice(1)) {
      const paragraph = cutAt(part.trim().split(/\n\s*\n/)[0], RESULT_CHARS)
      if (paragraph) found.push(paragraph)
    }
  }
  return found
}

/**
 * What a turn end of the chat means for the jobs still running (MT-99): a job is over when its message entered
 * the chat (after `job.mark`, the chat's size when it was handed over) and the chat answered after it, or
 * when the turn failed (a failure is an outcome too: dsh-agent-loop turn/end reason, as meeting.js reads it).
 * A job whose message came in after the turn's last step is answered in one more turn, and waits for it.
 * Returns null with none over; else the jobs, the failure in plain words ('' when it ended well), the
 * conclusions written after the first of them and the last reply (for a chat that wrote no conclusion).
 */
export function finishedJobs(events = [], jobs = [], end) {
  const kind = end?.data?.reason?.kind
  const failure =
    kind === 'error'
      ? `deu erro (${cutAt(end.data.reason.error?.message ?? 'erro do modelo', RESULT_REQUEST_CHARS)})`
      : kind === 'aborted'
        ? 'foi parado antes de terminar'
        : kind && kind !== 'completed' && kind !== 'max-tokens'
          ? `terminou como ${kind}`
          : ''
  const over = []
  let first = Infinity
  for (const job of jobs) {
    const tag = `(trabalho de voz #${job.number})`
    const at = events.findIndex((event, index) => {
      if (index < (job.mark ?? 0) || event?.type !== 'user/message') return false
      const source = event.data?.source ?? event.data?.message?.source
      if (source?.kind !== 'agent-message' || source.senderSessionId) return false
      const text = textOf(event.data?.message ?? event.data)
      return VOICE_HEADER.test(text) && text.includes(tag)
    })
    if (at < 0) continue
    if (!failure && !events.slice(at + 1).some((event) => said(event))) continue
    over.push(job)
    first = Math.min(first, at)
  }
  if (!over.length) return null
  const texts = events.slice(first + 1).map(said).filter(Boolean)
  return { jobs: over, failure, conclusions: conclusionsOf(texts), last: texts.at(-1) ?? '' }
}

/** "#1", "#1 e #2", "#1, #2 e #3". */
const numbered = (jobs) => {
  const tags = jobs.map((job) => `#${job.number}`)
  return tags.length > 1 ? `${tags.slice(0, -1).join(', ')} e ${tags.at(-1)}` : tags[0]
}

/** The gist of an outcome, on one line: for the line of each turn while the result was not told. */
export function gistOf({ failure = '', conclusions = [], last = '' }) {
  const result = conclusions.length ? conclusions.join(' ') : cutAt(last, RESULT_CHARS)
  return cutAt([failure ? `Não terminou: ${failure}.` : '', result].filter(Boolean).join(' '), RESULT_CHARS)
}

/**
 * What the voice conversation reads when jobs it handed over are over. The fixed start is what said.js reads
 * (VOICE_RESULT_HEADER). No words are given to the bot: it tells the result its own way.
 */
export function resultText({ jobs, failure = '', conclusions = [], last = '' }) {
  const many = jobs.length > 1
  const head = failure
    ? `Da sua conversa principal: ${many ? 'os trabalhos de voz' : 'o trabalho de voz'} ${numbered(jobs)} ${many ? 'não terminaram' : 'não terminou'}: ${failure}.`
    : `Da sua conversa principal: ${many ? 'os trabalhos de voz' : 'o trabalho de voz'} ${numbered(jobs)} ${many ? 'terminaram' : 'terminou'}.`
  const result = conclusions.length
    ? `${conclusions.length > 1 ? 'As conclusões, como você as escreveu lá, em ordem' : 'A conclusão, como você a escreveu lá'}:\n${conclusions.join('\n')}`
    : last
      ? `Você não escreveu a conclusão lá; este é o fim da sua resposta:\n${cutAt(last, RESULT_CHARS)}`
      : ''
  return [
    head,
    `O que você tinha mandado para lá:\n${jobs.map((job) => `#${job.number}: ${cutAt(job.request, RESULT_REQUEST_CHARS)}`).join('\n')}`,
    ...(result ? [result] : []),
    failure
      ? 'Conte isso agora ao usuário, numa frase, do seu jeito, sem inventar resultado, e pergunte se ele quer que você tente de novo. Se a conversa estava em outro assunto, faça uma ponte curta e depois volte a ele.'
      : 'Conte agora ao usuário, em uma ou duas frases, do seu jeito: o veredito primeiro e o fato que importa; se couber, ofereça detalhar. O resultado completo está escrito na conversa principal. Se a conversa estava em outro assunto, faça uma ponte curta e depois volte a ele.',
  ].join('\n\n')
}

/**
 * The address of a direct connection from the interface to the provider, with a single-use token:
 * 'fala' (speech) or 'escuta' (listening). output: 'pcm' (voice mode) or 'mp3' ("Listen" as a stream).
 * Serves both voice mode and speech.
 */
export async function liveUrl({ entry, key, kind, language = '', output = 'pcm', keyterms = [], fetchImpl = (...args) => fetch(...args) }) {
  const format = FORMATS[entry.format].live
  const request = format.token({ baseURL: entry.baseURL, key, kind })
  const response = await fetchWithin(fetchImpl, request.url, { method: 'POST', headers: request.headers }, {
    timeoutMs: TOKEN_TIMEOUT_MS,
    timeoutMessage: `${entry.name} não deu o token em ${TOKEN_TIMEOUT_MS / 1000} s.`,
  })
  const body = await bodyOf(response)
  if (!response.ok) throw new Error(`${entry.name} recusou o token de ${kind}: HTTP ${response.status}: ${detailOf(body)}`)
  const token = format.tokenOf(body)
  if (!token) throw new Error(`${entry.name} não mandou o token de ${kind}.`)
  return format.url({ baseURL: entry.baseURL, kind, token, ttsModel: entry.ttsModel, sttModel: entry.liveSttModel, language, output, keyterms })
}

/**
 * The voice mode. entries: the providers (voiceEntries); resolveKey: the key by name; shared: the
 * roster, speech (the bot's voice) and the model (the reasoning).
 */
export function createVoiceMode({
  entries,
  resolveKey,
  shared,
  language = '',
  /** Listening keywords from the configuration (voice.keyterms): the user's name, their terms. */
  keyterms: keyterms0 = [],
  /**
   * Delivery direction from the configuration (voice.delivery): off turns the tags section off;
   * intensity picks the quantity rule (sparse, natural, rich); extra adds intent → tag pairs,
   * with no code changes.
   */
  delivery: deliverySettings = {},
  /**
   * The voice conversation (voice.conversation, off by default; plan docs/voice-fluid-plan.md, MT-97): the
   * call runs in a copy of the bot's chat at the lightest reasoning level its model offers, so the first word
   * does not wait on the chat's level, and the chat itself is left as it is. openCopy(bot) makes the copy and
   * returns its id; closeCopy(id) retires it. Without them, or if the copy fails, the call runs in the chat.
   */
  conversation = false,
  openCopy,
  closeCopy = async () => {},
  /**
   * Delivers a handed-over job to the bot's chat: toChat(bot, text, voiceId). It opens a turn there (or
   * enters the one running) and returns as soon as the chat has it, never waiting for the work.
   */
  toChat,
  /**
   * Delivers a result to the voice conversation: toVoice(voiceId, text, bot). It opens a turn there (or
   * enters the one running), which the screen's engine speaks. Without it, results stay written in the chat.
   */
  toVoice,
  /** Reads a voice conversation's events (live, or from its stored log), for the record of the call: readCall(voiceId). */
  readCall,
  /** How long an approval asked in the chat may wait before the call is told (the person may answer at once). */
  approvalGraceMs = APPROVAL_GRACE_MS,
  warn = () => {},
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  idleMs = IDLE_MS,
}) {
  const live = entries.filter((entry) => entry.ttsModel && entry.liveSttModel && FORMATS[entry.format]?.live)
  /**
   * Chats with the mode on: the bot's chat id → { botId, timer, voiceId }. voiceId is the voice conversation
   * of this call, when there is one: the instructions, the line of each turn and the replies are its, and the
   * chat carries no voice rule.
   */
  const active = new Map()
  /** The call a conversation speaks in: the chat itself, or the voice conversation of a chat. */
  const callOf = (sessionId) => {
    const own = active.get(sessionId)
    if (own) return own.voiceId ? undefined : own
    for (const call of active.values()) if (call.voiceId === sessionId) return call
    return undefined
  }
  /** The marks of the last replies spoken with the mode on, per conversation (oldest first, RECENT_REPLIES at most). */
  const recent = new Map()
  /** How many replies were spoken with the mode on, per conversation: it numbers the line of each turn. */
  const spoken = new Map()
  const roster = () => {
    if (!shared.roster) throw new Error('O cadastro de bots está indisponível agora. Tente de novo em instantes.')
    return shared.roster
  }
  const keyOf = async (entry) => (entry.keyName ? await resolveKey(entry.keyName).catch(() => '') : '')
  const botOf = (sessionId) => {
    const bot = roster().bySession(sessionId)
    if (!bot) throw new Error('O modo voz é só para a conversa atual de um bot.')
    return bot
  }
  const entryOf = (voice) => live.find((entry) => entry.id === voice.provider)
  /**
   * What the bot's voice understands of delivery marks, or null: a voice with none, or voice.delivery.off
   * (which removes only the direction; the mode's rules, speak first and briefly, stay).
   */
  const capabilityOf = (current) => {
    if (deliverySettings?.off) return null
    const voice = roster().get(current.botId)?.voice
    const entry = voice && entryOf(voice)
    return entry ? deliveryFor(FORMATS[entry.format], entry.ttsModel) : null
  }

  function arm(sessionId, botId, copy) {
    const current = active.get(sessionId)
    if (current) clearTimer(current.timer)
    const timer = setTimer(() => {
      stop(sessionId).catch((error) => warn(`o modo voz não se desligou sozinho: ${error?.message ?? error}`))
    }, idleMs)
    timer?.unref?.()
    // The call keeps what it had (its voice conversation, the jobs it handed over) when it is only renewed.
    active.set(sessionId, { chatId: sessionId, jobs: [], news: [], asked: new Map(), notified: new Set(), startedAt: now(), baseline: 0, ...current, ...(copy ? { voiceId: copy.sessionId, baseline: copy.baseline ?? 0 } : {}), botId, timer })
  }

  /**
   * A turn of the chat ended (MT-99): the jobs of the call that were answered there are over, and their
   * outcome goes to the voice conversation at once, as one piece of news. The news is kept as "not told"
   * until a turn of the voice conversation ends well after it (see told): a delivery that fails, or a turn
   * the person cut, leaves it owed, and the line of each turn carries it until it is told.
   */
  async function bring(call, events, end) {
    const running = call.jobs.filter((job) => job.state === 'andamento')
    const over = running.length ? finishedJobs(events, running, end) : null
    if (!over) return
    const gist = gistOf(over)
    for (const job of over.jobs) {
      job.state = over.failure ? 'falhou' : 'pronto'
      job.endedAt = new Date(now()).toISOString()
      job.outcome = gist
    }
    if (!toVoice) return
    const news = { numbers: over.jobs.map((job) => job.number), gist, told: false, delivered: false, offered: false }
    call.news.push(news)
    try {
      await toVoice(call.voiceId, resultText(over), roster().get(call.botId))
      news.delivered = true
    } catch (error) {
      warn(`o resultado do trabalho de voz não chegou à chamada agora e vai na próxima fala: ${error?.message ?? error}`)
    }
  }

  /** A turn of the voice conversation ended: the news it had in hand is told, unless the turn was cut or failed. */
  function told(call, events, end) {
    const kind = end?.data?.reason?.kind
    if (kind && kind !== 'completed' && kind !== 'max-tokens') return
    const start = events.findLastIndex((event) => event?.type === 'turn/start')
    if (!events.slice(start + 1).some((event) => said(event))) return
    for (const news of call.news) if (news.delivered || news.offered) news.told = true
  }

  /** The line of each turn while a result was not told: the bot opens its next reply with it. */
  function owedLine(call) {
    const owed = call.news.filter((news) => !news.told)
    if (!owed.length) return ''
    for (const news of owed) news.offered = true
    const tags = owed.flatMap((news) => news.numbers).map((number) => `#${number}`).join(', ')
    return `Notícia da sua conversa principal que o usuário ainda não ouviu (trabalho de voz ${tags}): abra esta fala com ela, em uma frase, e depois siga. ${owed.map((news) => news.gist).join(' ')}`
  }

  /** Retires a voice conversation; a failure is warned and never keeps the mode from turning off. */
  const retire = (voiceId, botName = 'um bot') =>
    Promise.resolve()
      .then(() => closeCopy(voiceId))
      .catch((error) => warn(`a conversa de voz de ${botName} não foi encerrada: ${error?.message ?? error}`))

  /** Turns the bot's mode off: restores the reasoning if it was lowered and removes the roster mark. */
  async function finish(bot) {
    if (bot.voiceMode?.lowered && shared.model) {
      await shared.model.restoreEffort(bot).catch((error) => warn(`o raciocínio de ${bot.name} não voltou ao de antes: ${error?.message ?? error}`))
    }
    if (bot.voiceMode) await roster().setVoiceMode(bot.id, null)
  }

  /**
   * The language the person speaks, so listening does not guess (without it, a short "okay, okay"
   * was transcribed as Chinese). In this order: the bot voice's, the Harness official dictation's,
   * the plugin configuration's and the one the provider marks on the voice (a voice may be labeled
   * "pt"). The interface language does not work: with Windows set to English, Portuguese speech
   * was transcribed as English (2026-11-01).
   */
  async function heardLanguage(bot) {
    let dictation = ''
    try {
      dictation = shared.voice?.language?.() ?? ''
    } catch {}
    const named = [bot.voice.language, dictation, language].map(languageCode).find(Boolean)
    if (named) return named
    return languageCode(await Promise.resolve(shared.speech?.voiceLanguage?.(bot.voice)).catch(() => ''))
  }
  /** The listening language of each conversation, found once on turning on: the token does not wait for the voice list. */
  const heard = new Map()

  async function stop(sessionId) {
    const current = active.get(sessionId)
    if (current) clearTimer(current.timer)
    active.delete(sessionId)
    heard.delete(sessionId)
    for (const id of [sessionId, current?.voiceId]) {
      recent.delete(id)
      spoken.delete(id)
    }
    for (const pending of current?.asked?.values() ?? []) clearTimer(pending)
    const bot = roster().bySession(sessionId) ?? (current && roster().get(current.botId))
    if (current?.voiceId) {
      // Before the copy goes: what was said in the call becomes a record for the chat.
      if (bot) await recordCall(bot, { voiceId: current.voiceId, baseline: current.baseline, jobs: current.jobs, startedAt: current.startedAt })
      await retire(current.voiceId, bot?.name)
    }
    if (bot) await finish(bot)
    return { on: false }
  }

  /**
   * The record of a call, for the bot's own chat: what was said and what was handed over (callRecord). Read
   * from the voice conversation before it is retired. A call where the person said nothing leaves none, and a
   * failure here is warned and never keeps the mode from turning off.
   */
  async function recordCall(bot, { voiceId, baseline, jobs = [], startedAt }) {
    if (!readCall || !shared.outside?.add || !Number.isInteger(baseline) || baseline <= 0) return
    try {
      const lines = callLines(await readCall(voiceId), baseline, 0)
      const texto = callRecord({ header: RECORD_HEADER, lines, jobs, startedAt, endedAt: now() })
      if (!texto) return
      await shared.outside.add({ bot: bot.id, fluxo: 'voz', chave: `voz:${voiceId}`, texto, dados: { falas: lines.length, trabalhos: jobs.length } })
    } catch (error) {
      warn(`a chamada de voz de ${bot.name} não ficou registrada na conversa dele: ${error?.message ?? error}`)
    }
  }
  /** A voice conversation left by a call that never ended (the app closed): recorded, then retired. */
  async function leftover(bot) {
    const { conversa, base, since } = bot.voiceMode ?? {}
    if (!conversa) return
    await recordCall(bot, { voiceId: conversa, baseline: base, startedAt: Date.parse(since) || undefined })
    await retire(conversa, bot.name)
  }

  /**
   * The chat stopped to ask the person for an approval on the screen while a job of the call runs (seen in
   * the proof of MT-99: nobody in a call looks at the screen, the job never ends and the call never hears of
   * it). After a short grace (the person may be at the screen and answer at once) the call is told, once per
   * request, as news that stays owed like a result.
   */
  async function tellWaiting(call, ask) {
    call.asked.delete(ask.id)
    call.notified.add(ask.id)
    const running = call.jobs.filter((job) => job.state === 'andamento')
    if (!running.length || active.get(call.chatId) !== call) return
    const news = { numbers: running.map((job) => job.number), gist: 'A sua conversa principal parou esperando uma aprovação dele na tela.', told: false, delivered: false, offered: false, approval: ask.id }
    call.news.push(news)
    try {
      await toVoice(call.voiceId, waitingText({ jobs: running, tool: ask.toolName }), roster().get(call.botId))
      news.delivered = true
    } catch (error) {
      warn(`o aviso de aprovação pendente não chegou à chamada agora e vai na próxima fala: ${error?.message ?? error}`)
    }
  }

  return {
    /** Whether the mode is on in this conversation (for the instructions). */
    isOn: (sessionId) => active.has(sessionId),
    /** The mode's instructions for the conversation the call speaks in, or empty: the mode off, or a chat whose call runs in a voice conversation. */
    contextFor(sessionId) {
      const current = callOf(sessionId)
      if (!current) return ''
      const settings = deliverySettings ?? {}
      // In a voice conversation the work rules are the hand-over ones, when there is a way to hand over.
      return voicePrompt({ capability: capabilityOf(current), extra: settings.extra, intensity: settings.intensity, conversation: Boolean(current.voiceId && toChat) })
    },
    /**
     * A job handed over from a voice conversation to the bot's chat (the tool bot_main_send). It returns as
     * soon as the chat has the job, with the job's number in this call; the work itself is not waited for.
     * events: the voice conversation's own events, for the call's last lines.
     */
    async handOver(voiceSessionId, request, events = []) {
      const call = [...active.values()].find((one) => one.voiceId === voiceSessionId)
      if (!call || !toChat) throw new Error('Isto só funciona numa conversa de voz, com a chamada ligada.')
      const text = String(request ?? '').trim()
      if (!text) throw new Error('Escreva o pedido completo: o que fazer e o que o usuário quer saber no fim.')
      if (text.length > HANDOVER_LIMIT) throw new Error(`O pedido passa de ${HANDOVER_LIMIT} caracteres. Resuma: o essencial do que fazer e do que o usuário quer saber.`)
      const bot = roster().get(call.botId)
      if (!bot) throw new Error('Não achei o bot desta chamada.')
      // The number is taken at once and never given twice in a call, also when two jobs are handed over
      // together or one of them does not arrive (which leaves a gap, not a repeated number).
      call.lastJob = (call.lastJob ?? 0) + 1
      const number = call.lastJob
      const job = { number, request: text, at: new Date(now()).toISOString(), state: 'andamento' }
      call.jobs.push(job)
      try {
        // toChat tells how big the chat was when the job went in: its message is looked for after that.
        const mark = await toChat(bot, handOverText({ number, request: text, lines: callLines(events, call.baseline) }), voiceSessionId)
        job.mark = Number.isInteger(mark) ? mark : 0
      } catch (error) {
        call.jobs.splice(call.jobs.indexOf(job), 1)
        throw new Error(`O trabalho não chegou à sua conversa principal: ${error?.message ?? error}. Diga isso ao usuário e tente de novo, ou responda aqui o que souber.`)
      }
      return { number, bot: bot.name }
    },
    /** The jobs a call handed over, by the chat's or the voice conversation's id (for the screen and the next steps of the plan). */
    jobsOf(sessionId) {
      const call = active.get(sessionId) ?? [...active.values()].find((one) => one.voiceId === sessionId)
      return (call?.jobs ?? []).map((job) => ({ ...job }))
    },
    /** The line of each turn (VOICE_TURN_CONTEXT): empty with the mode off or with a voice that takes no marks. */
    turnFor(sessionId) {
      const current = callOf(sessionId)
      if (!current) return ''
      const marks = capabilityOf(current) ? turnLine(recent.get(sessionId) ?? [], (spoken.get(sessionId) ?? 0) + 1) : ''
      // A result not told yet goes with it, with or without marks (only a voice conversation has any).
      return [marks, owedLine(current)].filter(Boolean).join(' ')
    },
    /**
     * A turn ended in a conversation (its events, and the turn/end event itself). In the chat of a call that
     * runs in a voice conversation, the jobs answered there are over and their outcome goes to the call; in
     * the voice conversation, the news it had in hand is told.
     */
    async turnEnded(sessionId, events = [], end) {
      const own = active.get(sessionId)
      if (own?.voiceId) return bring(own, events, end)
      const call = callOf(sessionId)
      if (call?.voiceId === sessionId) told(call, events, end)
    },
    /** The chat asked the person for an approval ({ id, toolName }): the call is told after a short grace, if a job of it runs. */
    approvalAsked(sessionId, ask = {}) {
      const call = active.get(sessionId)
      if (!call?.voiceId || !toVoice || !ask.id || call.asked.has(ask.id) || call.notified.has(ask.id)) return
      if (!call.jobs.some((job) => job.state === 'andamento')) return
      const tell = () => tellWaiting(call, ask).catch((error) => warn(`o aviso de aprovação pendente falhou: ${error?.message ?? error}`))
      if (approvalGraceMs <= 0) return void (call.asked.set(ask.id, undefined), tell())
      const timer = setTimer(tell, approvalGraceMs)
      timer?.unref?.()
      call.asked.set(ask.id, timer)
    },
    /** The person answered the approval: a notice not sent yet is dropped, and one already sent is no longer owed. */
    approvalDecided(sessionId, id) {
      const call = active.get(sessionId)
      if (!call || !id) return
      if (call.asked.has(id)) {
        clearTimer(call.asked.get(id))
        call.asked.delete(id)
      }
      for (const news of call.news) if (news.approval === id) news.told = true
    },
    /** A reply of the bot in the conversation the call speaks in: counted and its marks kept, only while the mode is on. */
    heardReply(sessionId, text) {
      if (!callOf(sessionId) || !String(text ?? '').trim()) return
      const replies = [...(recent.get(sessionId) ?? []), marksOf(text)]
      recent.set(sessionId, replies.slice(-RECENT_REPLIES))
      spoken.set(sessionId, (spoken.get(sessionId) ?? 0) + 1)
    },
    /**
     * Turns the mode on in a bot's current conversation. Needs a provider that speaks and listens
     * live, with a key, and the bot's voice must be from it. Returns what the interface needs to
     * play: provider, voice, speed and tags.
     */
    async start(sessionId) {
      const bot = botOf(sessionId)
      if (!shared.speech) throw new Error('A fala está indisponível agora: o módulo de fala do plugin não está ativo.')
      const voice = await shared.speech.ensure(bot)
      const entry = entryOf(voice)
      if (!entry) throw new Error(`A voz de ${bot.name} é de um serviço que ainda não faz conversa ao vivo pelo plugin. Escolha uma voz da ElevenLabs nos ajustes do bot.`)
      if (entry.keyName && !(await keyOf(entry))) throw new Error(`Falta a chave ${entry.keyName} para a conversa por voz.`)
      let voiceId = active.get(sessionId)?.voiceId
      let copy
      if (!active.has(sessionId)) {
        // A 0.0.8 mode that was left with the reasoning lowered goes back to normal before turning on; a voice
        // conversation left by a call that never ended (the app closed) is retired.
        await leftover(bot)
        if (bot.voiceMode?.lowered) await finish(bot)
        if (conversation && openCopy) {
          // Without the copy the call still works, in the chat itself, as before. The copy comes as its id,
          // or as { sessionId, baseline } (how many events it was born with: the chat's own history).
          const made = await Promise.resolve()
            .then(() => openCopy(bot))
            .catch((error) => void warn(`a conversa de voz de ${bot.name} não abriu, e a chamada segue na conversa dele: ${error?.message ?? error}`))
          copy = typeof made === 'string' ? { sessionId: made, baseline: 0 } : made?.sessionId ? made : undefined
          voiceId = copy?.sessionId
        }
        // base: how many events the copy was born with, so a restart can still tell the call's lines apart.
        await roster().setVoiceMode(bot.id, { since: new Date(now()).toISOString(), lowered: false, ...(voiceId ? { conversa: voiceId, ...(copy?.baseline > 0 ? { base: copy.baseline } : {}) } : {}) })
        // Only the replies spoken from now on count: a typed reply before the mode carries no marks.
        for (const id of [sessionId, voiceId]) {
          recent.delete(id)
          spoken.delete(id)
        }
      }
      heard.set(sessionId, heardLanguage({ ...bot, voice }))
      arm(sessionId, bot.id, copy)
      return {
        on: true,
        // The conversation the screen speaks and listens in, when it is not the chat itself.
        ...(voiceId ? { conversa: voiceId } : {}),
        provider: { id: entry.id, name: entry.name },
        voice: { id: voice.id, name: voice.name, speed: voice.speed },
        tags: Boolean(deliveryFor(FORMATS[entry.format], entry.ttsModel)),
        renewMs: Math.floor(idleMs / 3),
      }
    },
    /** The interface is staying in the mode: postpones the automatic turn-off. */
    renew(sessionId) {
      const current = active.get(sessionId)
      if (!current) return { on: false }
      arm(sessionId, current.botId)
      return { on: true }
    },
    stop,
    /**
     * The address with a single-use token for a connection: 'fala' (the bot's voice) or 'escuta'
     * (the microphone). Only with the mode on in this conversation.
     */
    async token(sessionId, kind) {
      if (kind !== 'fala' && kind !== 'escuta') throw new Error('Peça o token de "fala" ou de "escuta".')
      const current = active.get(sessionId)
      if (!current) throw new Error('O modo voz não está ligado nesta conversa.')
      const bot = roster().get(current.botId)
      const entry = bot?.voice && entryOf(bot.voice)
      if (!entry) throw new Error('A voz deste bot não faz conversa ao vivo.')
      const spoken = kind === 'escuta' ? await (heard.get(sessionId) ?? heardLanguage(bot)) : languageCode(bot.voice.language) || languageCode(language)
      // Speech goes as MP3: the interface plays it through the same streaming player as "Listen", at the
      // bot's speed without changing the pitch.
      // Listening carries as keywords this bot's name and the ones from the configuration (the user's
      // name, their terms). Other bots' names are left out: generic ones would pull in words nobody said.
      const keyterms = kind === 'escuta' ? [bot.name, ...keyterms0] : []
      const url = await liveUrl({ entry, key: await keyOf(entry), kind, language: spoken, output: kind === 'fala' ? 'mp3' : 'pcm', keyterms, fetchImpl })
      arm(sessionId, current.botId)
      return { url, voice: bot.voice.id }
    },
    /** At startup: a mode left on (the app closed midway) is turned off and undone. */
    async recover() {
      for (const bot of roster().list()) {
        if (!bot.voiceMode || active.has(bot.sessionId)) continue
        await leftover(bot)
        await finish(bot).catch((error) => warn(`o modo voz de ${bot.name} não foi desfeito: ${error?.message ?? error}`))
      }
    },
    async dispose() {
      for (const sessionId of [...active.keys()]) await stop(sessionId).catch(() => {})
    },
  }
}

export function apply(ctx, config, shared) {
  const entries = voiceEntries(config).filter((entry) => {
    if (!entry.keyName) return true
    try {
      credentialRef(entry.keyName)
      return true
    } catch {
      return false
    }
  })
  const resolveKey = async (keyName) => (await ctx.credentials.resolve(credentialRef(keyName)))?.value || ''
  const warn = (message) => shared.warn?.(message)
  /**
   * The voice conversation of a call: a copy of the bot's chat (the Harness's session fork), the bot's own
   * (roster.forkVoice), named after the bot, at the lightest reasoning level the chat's model offers. The
   * name and the level are best effort: without them the copy still talks, at the chat's level.
   */
  const openCopy = async (bot) => {
    const voiceId = await shared.roster.forkVoice(bot.id, async (sessionId) => (await ctx.sessionController.fork({ sessionId }))?.sessionId)
    await Promise.resolve(ctx.sessionController.rename({ sessionId: voiceId, title: `${bot.name} · voz` })).catch(() => {})
    try {
      const chat = (await botSelection(ctx, shared, bot)) ?? shared.model?.defaultSelection?.()
      const lightest = chat && shared.model ? (await shared.model.effortsOf(chat))[0] : undefined
      // A model that declares no level, or already at its lightest, stays as the copy inherited it.
      if (lightest && lightest !== chat.reasoningEffort) await shared.model.apply(voiceId, { provider: chat.provider, model: chat.model, reasoningEffort: lightest })
    } catch (error) {
      warn(`a conversa de voz de ${bot.name} ficou no nível de raciocínio da conversa dele: ${error?.message ?? error}`)
    }
    // What the copy was born with is the chat's own history: the call's lines are what comes after.
    const baseline = ctx.agents.get(voiceId)?.session?.snapshotEvents?.().length ?? 0
    seedCopy(bot, voiceId)
    return { sessionId: voiceId, baseline }
  }
  /**
   * What the chat is still owed goes to the copy too. A record enters the chat's history only at the person's
   * next line there (outside.js), so a call made right after another, with nothing typed in between, would be
   * born without the record of the first: the bot would not know what was said a minute ago. The records wait
   * in the copy's inbox and enter its first turn; their delivery to the chat is not touched.
   */
  function seedCopy(bot, voiceId) {
    try {
      const agent = ctx.agents.get(voiceId)
      const owed = shared.outside?.owedTo?.(bot.id, bot.sessionId) ?? []
      if (!agent || typeof agent.inject !== 'function') return
      for (const record of owed.slice(-OFFER_LIMIT)) {
        agent.inject(createUserMessage({ content: [{ type: 'text', text: record.texto }], source: { kind: OUTSIDE_SOURCE, fluxo: record.fluxo } }))
      }
    } catch (error) {
      warn(`a conversa de voz de ${bot.name} nasceu sem os registros que a conversa dele ainda não leu: ${error?.message ?? error}`)
    }
  }
  /**
   * A job from the voice conversation enters the bot's chat as an agent message with no sender (its fixed
   * start tells said.js the person asked): in the turn running there, or opening one. Not awaited further.
   */
  const toChat = async (bot, text) => {
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'agent-message', form: 'relay' } })
    const agent = await liveAgent(ctx, bot)
    const mark = agent.session?.snapshotEvents?.().length ?? 0
    if (agent.status === 'running') agent.steer(message)
    else agent.followup(message)
    return mark
  }
  /**
   * A result enters the voice conversation the same way: in the turn running there, or opening one, which the
   * screen's engine speaks as a turn nobody asked for by voice. A stopped conversation is reopened by a rename
   * to the name it already has (live.js).
   */
  const toVoice = async (voiceId, text, bot) => {
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'agent-message', form: 'relay' } })
    let agent = ctx.agents.get(voiceId)
    if (!agent) {
      await ctx.sessionController.rename({ sessionId: voiceId, title: `${bot?.name ?? 'Bot'} · voz` })
      agent = ctx.agents.get(voiceId)
    }
    if (!agent) throw new Error('a conversa de voz não está aberta')
    if (agent.status === 'running') agent.steer(message)
    else agent.followup(message)
  }
  /** A voice conversation's events: from the live conversation, else from its stored log (after a restart). */
  const readCall = async (voiceId) => {
    const live = ctx.agents.get(voiceId)?.session?.snapshotEvents?.()
    if (live) return live
    return (await Promise.resolve(shared.sessionLog?.read?.(voiceId)).catch(() => undefined))?.events ?? []
  }
  /** Stopped and archived first, still as the bot (as a group conversation is retired), then let go. */
  const closeCopy = async (voiceId) => {
    const missed = shared.archive ? await shared.archive.sessions([voiceId]) : [voiceId]
    for (const sessionId of missed) await Promise.resolve(ctx.sessionController.cancel?.({ sessionId })).catch(() => {})
    shared.roster?.dropVoice?.(voiceId)
  }
  ctx.effect(() => {
    const mode = createVoiceMode({
      entries,
      resolveKey,
      shared,
      language: config.voice?.language ?? '',
      keyterms: config.voice?.keyterms ?? [],
      delivery: config.voice?.delivery ?? {},
      // Only the boolean true turns it on.
      conversation: config.voice?.conversation === true,
      openCopy,
      closeCopy,
      toChat,
      toVoice,
      readCall,
      warn,
    })
    shared.voiceMode = mode
    // The instructions go only in bot conversations, and only with the mode on (empty, the section disappears).
    // So does the line of each turn, which recalls the marks the bot used in its last spoken replies.
    const offScopes = shared.scopes.use((agent) => {
      const offSection = agent.ctx.systemPrompt.section({
        name: VOICE_SECTION,
        order: VOICE_SECTION_ORDER,
        interpolate: false,
        text: () => mode.contextFor(agent.id),
      })
      const offTurn = agent.ctx.systemPrompt.context({
        name: VOICE_TURN_CONTEXT,
        order: VOICE_TURN_CONTEXT_ORDER,
        interpolate: false,
        text: () => mode.turnFor(agent.id),
      })
      const offReply = agent.ctx.on?.('session/event', (session, event) => {
        if (session?.id !== agent.id) return
        if (event?.type === 'assistant/message') mode.heardReply(agent.id, textOf(event.data?.message))
        // The end of a turn, in the chat or in the voice conversation of a call: results go to the call.
        else if (event?.type === 'turn/end' && (mode.isOn(agent.id) || shared.roster?.isVoice?.(agent.id))) {
          let events = []
          try {
            events = agent.session?.snapshotEvents?.() ?? []
          } catch {}
          mode.turnEnded(agent.id, events, event).catch((error) => warn(`o fim de um turno não foi lido pelo modo voz: ${error?.message ?? error}`))
        }
        // The chat stops to ask for an approval on the screen (dsh-user-approval: approval/asked and
        // approval/decided, read in a stored log on 2026-12-08): the call must hear of it.
        else if (event?.type === 'approval/asked') mode.approvalAsked(agent.id, { id: event.data?.id, toolName: event.data?.toolName })
        else if (event?.type === 'approval/decided') mode.approvalDecided(agent.id, event.data?.id)
      })
      return () => {
        offSection()
        offTurn()
        offReply?.()
      }
    })
    // The roster may open after this module: recovery waits for it.
    let tries = 0
    const recover = () => {
      if (shared.roster) return mode.recover().catch((error) => warn(`o modo voz não foi recuperado: ${error?.message ?? error}`))
      if (++tries < 30) timer = setTimeout(recover, 1000)
    }
    let timer = setTimeout(recover, 0)
    return async () => {
      clearTimeout(timer)
      offScopes()
      if (shared.voiceMode === mode) shared.voiceMode = undefined
      await mode.dispose()
    }
  }, 'dsh-open-bots: modo conversa por voz')
}
