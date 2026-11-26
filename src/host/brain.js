// The bot's brain (docs/brain.md): a second look at the bot's conversation, behind the scenes, that
// never talks to the person. Since the measurement of 2026-11-11 (docs/brain.md, "What the brain is
// worth": its gain is the memory's hygiene, and in the moment only what it can prove), it works in two
// rhythms, plus the tasks the bot asks for:
// - in the pauses: when one of the bot's conversations goes idle after an exchange with the person, one
//   model call (no child agent, no tools) reviews it with the memory and the board and returns what to
//   save (what the bot left out, rules, lessons, behaviour), which facts are superseded, the corrections
//   it can prove with what it received (the memory, what the person said, a sum redone) and, for the
//   roles that lead the person, a technique for the conduct. The plugin applies them with the checks the
//   tools have;
// - requested task: the conversation calls cerebro_tarefa, gets a receipt right away, and the result
//   comes back as a message with its own source (stage B).
//
// The task is born through the official path (ctx.subagents.startActivation, spawn provider), with the id
// reserved by the plugin: at birth (agent/created) it gets its own prompt as a complete section of its
// scope and the board and memory tools, and keeps each global and mode tool (user, 2026-11-11). A short
// check with a search, for claims the review could not prove, was tried and left: in the trial it ran on
// 24 of 93 exchanges and corrected one claim (maintainer, 2026-11-11). Nothing shows up in the Harness mode picker (decision 19).
//
// The model is the brain's one from the roster, the one from the `cerebro` setting (trial) or, with
// neither, the one the conversation used last (decision 17). The brain is a bonus (decision 18): a model
// that does not answer falls back to the bot's; two failures in a row leave the brain out for 10 minutes,
// and the conversation does everything as before. Each conversation of a bot has its own state and board;
// the health is per bot (maintainer, 2026-11-11). Delivery belongs to the plugin ('caller' delivery).
import { randomUUID } from 'node:crypto'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createBoards, renderNotes, tookUp } from './board.js'
import { FACT_LIMIT, covered, newNumbers, sharedWords } from './facts.js'
import { consolidationEntry, failureEntry, reviewEntry, taskEntry } from './journal.js'
import { liveAgent } from './live.js'
import { RULES_TOPIC } from './memory.js'
import { personSaid, textOf } from './said.js'
import { callerOf, similarWarning, text } from './tools.js'

export const name = 'brain'
export const inject = ['agents', 'sessionController', 'subagents', 'llm', 'systemPrompt', 'tools']

export const TASK_LIMIT = 4000
/** Requested tasks at the same time per bot: each one is a paid agent, and the Harness only blocks at the eighth. */
export const BRAIN_LIMIT = 3
/** Own source for the result message: the bot-to-bot message source would make the failures and the chains think another bot asked. */
export const SOURCE_KIND = 'open-bots-cerebro'
export const BOARD_CONTEXT = 'open-bots:cerebro'
/** After the memory context (300). */
export const BOARD_CONTEXT_ORDER = 310
/** Decision 10: time budget. In stage B, one research run took more than 7 minutes. */
export const TASK_TIME_LIMIT = 300_000
/** The review is one call: the model may reason before the answer, and the limit holds back a stalled provider. */
export const REVIEW_TIME_LIMIT = 60_000
/** The answer is short, but a reasoning model thinks first: the budget has room for both. */
export const REVIEW_TOKENS = 8000
export const REVIEW_KIND = 'open-bots-revisao'
/** At most this many items of each kind in one review. */
export const REVIEW_ITEMS = 5
/**
 * Sleep time (maintainer, 2026-11-12; docs/brain.md, after sleep-time compute and Anthropic's dreaming):
 * the review runs when the conversation rests, SLEEP_AFTER_MS after the last exchange, or every
 * SLEEP_EVERY exchanges in a long stretch, and reads every exchange since the last review. Both can be
 * tuned in the plugin's `cerebro` setting: `sono: { trocas, minutos }`.
 */
export const SLEEP_EVERY = 5
export const SLEEP_AFTER_MS = 5 * 60_000

/** The sleep cadence: the setting's, or the defaults. */
export function sleepCadence(config) {
  const sono = config?.cerebro?.sono ?? {}
  return {
    every: Number.isInteger(sono.trocas) && sono.trocas > 0 ? sono.trocas : SLEEP_EVERY,
    after: Number.isFinite(sono.minutos) && sono.minutos > 0 ? sono.minutos * 60_000 : SLEEP_AFTER_MS,
  }
}
/**
 * The same pause consolidates one of the bot's topics, whole (docs/brain.md, 2026-11-12): a topic is due
 * with at least CONSOLIDATE_MIN active facts that grew since its last consolidation by CONSOLIDATE_GROWTH,
 * or by CONSOLIDATE_SHARE of its size when larger (a big topic is not sent whole for every few facts), or
 * that the model left unfinished, or that a write took past its size (TOPIC_FILE_LIMIT, memory.write); or one
 * that never had one. A larger call than the review's: a topic holds about 30,000 characters, more until its
 * consolidation runs, and at most CONSOLIDATE_ITEMS facts are written per pass.
 */
export const CONSOLIDATE_MIN = 8
export const CONSOLIDATE_GROWTH = 4
export const CONSOLIDATE_SHARE = 0.1
/** The longest a topic rests after failing to be consolidated several times in a row. */
export const CONSOLIDATE_REST_MAX = 24 * 60 * 60_000
export const CONSOLIDATE_TIME_LIMIT = 300_000
export const CONSOLIDATE_TOKENS = 16_000
export const CONSOLIDATE_ITEMS = 20
/** The share of a written fact's subject words that must come from the facts it replaces (facts.js, covered). */
export const CONSOLIDATE_COVERED = 0.5

/** Decision 18: two failures in a row leave the brain out for 10 minutes. */
export const FAILURES_TO_PAUSE = 2
export const PAUSE_MS = 10 * 60_000
const RECENT_EXCHANGES = 3
const KEPT_EXCHANGES = 10
const EXCHANGE_CHARS = 1500
const BOARD_HEADER = 'Anotações de bastidor (o que você já apurou; use quando a pessoa tocar no assunto, sem dizer de onde veio):'
// Trial on dynamic conversations (2026-11-11): with "corrija na sua próxima fala", a bot answered the
// next line without touching the wrong flight time, because the person had not brought it up again.
const CORRECTION_HEADER = 'Para corrigir (algo que você disse e estava errado): comece a sua próxima resposta corrigindo, numa frase, do seu jeito, mesmo que a pessoa não tenha voltado ao assunto, e sem dizer de onde veio a correção:'
const CONDUCT_HEADER = 'Como conduzir (técnica do seu ofício, só para você: aplique com as suas palavras quando servir; nunca conte, cite ou diga de onde veio):'
/** Destinations of the requested task (leak fix, 0.0.24): the data for the person, or material only for the conduct. */
export const TASK_DESTINATIONS = ['contar', 'usar']

/**
 * What the requested task returns, through the Harness structured_output tool. The facts go in one
 * text, one per line, and not in a list: Nemotron 3.5 Super VL sent the list as text in stage A
 * (Venice) and in B (NVIDIA, four times in a row, all rejected by the schema).
 */
export const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    resumo: {
      type: 'string',
      description: 'O essencial, em até 30 palavras, sem inventar: o dado em si (tarefa para contar) ou a orientação para o bot (tarefa para usar). Nunca um relato do seu trabalho, como "pesquisei" ou "deixei no quadro".',
    },
    fatos: { type: 'string', description: 'Nomes, números, datas e fontes exatos, um por linha. Vazio se não houver.' },
    estado: { type: 'string', enum: ['pronto', 'parcial', 'falhou', 'precisa_autorizacao'] },
  },
  required: ['resumo', 'fatos', 'estado'],
  additionalProperties: false,
}

const today = () => new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date())

const MEMORY_WHAT =
  'o fato sobre a pessoa que vale além desta conversa (preferência, fato da vida, decisão que ela tomou, compromisso com data) e que ainda não está na memória. "Vai a Curitiba no sábado" é compromisso; "quer jantar num lugar bom lá" é detalhe do mesmo plano e não se grava à parte. Não grave o passageiro, a vontade do momento nem o detalhe de um trabalho em andamento na conversa.'

/** The roles that lead the person. */
const CONDUCT_ROLES = 'terapeuta, professor, treinador, mentor'

/** When the brain leaves a conduct technique (leak fix, 0.0.24). */
const CONDUCT_WHEN =
  `quando o bot está num papel de conduzir a pessoa (${CONDUCT_ROLES}), pelo cadastro ou porque a pessoa pediu na conversa, e a troca pede uma técnica do ofício que ainda não está no quadro: a abordagem para o que a pessoa trouxe, o exercício certo para o nível dela, o cuidado com um sinal que apareceu. A técnica segue a abordagem do bot, como o papel dele a descreve (de uma psicanalista, técnica da psicanálise; não traga técnica de outra escola). A técnica que já está no quadro vale até a conversa mudar de rumo; não é preciso uma nova a cada fala. A condução também é ritmo: se o bot vem só perguntando, a técnica do momento é devolver o que entendeu, explicar ou propor. Uma queixa da pessoa sobre o jeito do bot pede ajuste (perguntar o que ajudaria e mudar), não a interpretação da queixa. Ajuste de voz, como volume ou velocidade da fala, ou um pedido de repetir, não é técnica do ofício. Bot de companhia ou de ajuda geral, sem esse papel, não pede condução.`

const SHARED_RULES = [
  'Notas: uma por assunto. Fato apurado (por busca, leitura ou cálculo) vai com nota_escrever (assunto, fato com os números exatos, fonte); o que você não apurou não entra. Técnica do ofício do bot vai com conducao_escrever (a técnica, quando usar, como aplicar em intenção e princípio, fonte quando houver); nunca escreva a fala pronta, porque o bot fala com as palavras dele. Cada nota substitui a do mesmo assunto.',
  'Sem pedido, nada que mexa fora do bot (gravar arquivo, mandar mensagem, mexer em conta, gastar crédito): isso só numa tarefa pedida, com o sim da pessoa.',
  'O que você faz chega ao bot só pela memória e pelo quadro: não use send_message nem outro jeito de escrever na conversa do bot ou falar com a pessoa.',
]

const TASK_RULES = [
  'A conversa do bot pediu uma tarefa: cubra o que ela pede, com as ferramentas que precisar. Não invente: se não achar o dado, devolva o estado "falhou" ou "parcial", dizendo o que faltou.',
  'Se a tarefa pedir algo que só a pessoa pode autorizar, não tente: devolva "precisa_autorizacao" e diga para quê.',
  'A tarefa diz o destino. "Para contar": a pessoa pediu um dado, e o resumo é o dado em si. "Para usar": é material para a condução do bot, que ele aplica sem contar; escreva cada técnica com conducao_escrever, e o resumo é a orientação para o bot, não para a pessoa.',
  ...SHARED_RULES,
  'Ao terminar, chame structured_output uma única vez com o resultado; uma resposta em texto não conta como resultado.',
]

/**
 * The board as the bot sees it on line `now`: the corrections first, then the facts and the conduct.
 * Exported so the trial run (scripts/ensaio-cerebro.mjs) gives the bot the same text.
 */
export function boardForBot(notes, now) {
  const facts = renderNotes(notes)
  const conduct = renderNotes(notes, 'conducao')
  const corrections = renderNotes(notes, 'correcao', { now })
  return [...(corrections ? [CORRECTION_HEADER, corrections] : []), ...(facts ? [BOARD_HEADER, facts] : []), ...(conduct ? [CONDUCT_HEADER, conduct] : [])]
}

/** The whole prompt of a task child, in place of the coding-agent one it would inherit. */
export function identity() {
  return [
    `Você é o cérebro de um bot: um segundo olhar sobre a conversa entre o bot e a pessoa, mas nunca fala com ela. O que você faz chega ao bot pela memória e por um quadro de notas que ele lê antes de cada resposta. Hoje é ${today()}.`,
    ...TASK_RULES,
  ].join('\n\n')
}

/**
 * What the review asks of the model, as the system of one call. The answer is a JSON object the plugin
 * applies (applyReview). Each job is what the measurement of 2026-11-11 showed the bot does not do alone;
 * a correction needs proof in what the review received.
 */
export function reviewRules() {
  return [
    `Você é o cérebro de um bot: um segundo olhar sobre a conversa entre o bot e a pessoa, nos bastidores, sem nunca falar com ela. Quando a conversa descansa, você recebe quem é o bot, a memória da pessoa, o quadro de notas do bot e as trocas desde a última vez, e devolve só o que o bot sozinho não faz. Na maioria das trocas não há nada a fazer. Hoje é ${today()}.`,
    `Memória: grave ${MEMORY_WHAT} O bot já grava muita coisa sozinho: confira a memória e não grave de novo o que já está lá, nem com outras palavras. Confira também as notas guardadas contra as trocas: se um fato mudou ou estava errado, ponha o id dele (o do fim da linha, como f-3k9q2a) em "superar" e grave o certo; se duas notas dizem o mesmo, ponha as duas em "superar" e grave uma só.`,
    `Regras: quando a pessoa pede ou mostra como quer ser tratada, de um jeito que vale além de hoje (tom, tamanho da resposta, o que evitar, como chamá-la), grave no tema "${RULES_TOPIC}", escrito como regra para o bot. Um pedido só para o momento não é regra.`,
    `Lições: quando o bot errou e a pessoa reclamou ou corrigiu, sobretudo se o erro se repete, grave no tema "${RULES_TOPIC}" o que o bot deve fazer da próxima vez, mesmo que a memória já tenha o fato: a correção conserta esta resposta, a lição evita a próxima.`,
    'Comportamento: quando um jeito da pessoa se repete (o que a anima, o que a irrita, como ela decide), grave no tema "comportamento". Um episódio só ainda não é padrão.',
    'Correção: só com prova no que você recebeu. Se uma resposta do bot nessas trocas contradiz a memória, o quadro ou o que a pessoa disse, ou traz uma conta que, refeita, dá outro resultado, e ele ainda não corrigiu, diga o que estava errado, o certo e a prova. Sem prova no que você recebeu, não corrija. Jeito de falar e andamento da conversa não são correção.',
    `Condução: ${CONDUCT_WHEN} Diga a técnica, quando usar e como aplicar, em intenção e princípio, sem fala pronta.`,
    'Responda só com um objeto JSON, sem texto antes nem depois, neste formato, com listas vazias quando não houver nada:',
    '{"gravar":[{"texto":"o fato ou a regra, numa frase","tema":"o tema","assunto":"o eixo, em uma ou duas palavras"}],"superar":[{"id":"f-..."}],"corrigir":[{"assunto":"...","errado":"o que o bot disse","certo":"o certo, com nomes e números exatos","prova":"de onde vem a prova"}],"conduzir":[{"assunto":"a técnica","quando":"o sinal que a pede","como":"como aplicar"}]}',
  ].join('\n\n')
}

/**
 * What the review receives: who the bot is, the memory, the board, a few exchanges before, and the
 * `fresh` exchanges since the last review (the newest last).
 */
export function reviewInput({ bot, memory, notes, exchanges, falas, fresh = 1 }) {
  const facts = renderNotes(notes)
  const conduct = renderNotes(notes, 'conducao', { now: falas })
  const corrections = renderNotes(notes, 'correcao', { now: falas })
  const count = Math.max(1, Math.min(fresh, exchanges.length))
  const latest = exchanges.slice(-count)
  const recent = exchanges.slice(0, -count).slice(-RECENT_EXCHANGES)
  return [
    `O bot: ${describeBot(bot)}`,
    `Memória da pessoa:\n${memory || '(nada guardado)'}`,
    `Quadro atual:\n${facts || '(sem fatos)'}${conduct ? `\nCondução:\n${conduct}` : ''}${corrections ? `\nPara corrigir:\n${corrections}` : ''}`,
    // In use (2026-11-12): models took the conversation for one they were in and answered the person.
    // The record is said to be a record, and the format comes last, at the moment of the answer.
    RECORD_HEADER,
    ...(recent.length ? [`Conversa recente:\n${recent.join('\n\n')}`] : []),
    count > 1 ? `Trocas novas (falas ${falas - count + 1} a ${falas}):\n${latest.join('\n\n')}` : `Troca nova (fala ${falas}):\n${latest[0] ?? ''}`,
    ANSWER_NOW,
  ].join('\n\n')
}

const RECORD_HEADER = 'Abaixo, o registro da conversa entre o bot e a pessoa, para você ler. Não é com você: você não responde a ela.'
const ANSWER_NOW = 'Agora devolva só o objeto JSON do formato combinado, com listas vazias se não houver nada. Você não é o bot e não fala com a pessoa.'

/** The second chance of a review that did not answer with the object. */
export function retryNote(answer) {
  const start = String(answer ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return `Sua resposta anterior não foi o objeto JSON pedido${start ? ` (começou assim: "${start}")` : ''}. Você não é o bot e não responde à pessoa: devolva só o objeto JSON, no formato combinado.`
}

/**
 * The review's answer as lists of items with text fields; null when it holds no JSON object. The model
 * may reason or wrap the object in text: the first `{` to the last `}` is read.
 */
export function parseReview(answer) {
  const value = readObject(answer)
  if (!value) return null
  const list = (key, fields) =>
    (Array.isArray(value[key]) ? value[key] : [])
      .filter((item) => item && typeof item === 'object')
      .map((item) => Object.fromEntries(fields.map((field) => [field, String(item[field] ?? '').trim()])))
      .filter((item) => item[fields[0]])
      .slice(0, REVIEW_ITEMS)
  return {
    superar: list('superar', ['id']),
    gravar: list('gravar', ['texto', 'tema', 'assunto']),
    corrigir: list('corrigir', ['errado', 'certo', 'prova', 'assunto']),
    conduzir: list('conduzir', ['assunto', 'quando', 'como']),
  }
}

/** The JSON object in a model's answer, even with reasoning or text around it; null when there is none. */
function readObject(answer) {
  const plain = String(answer ?? '').replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ')
  const start = plain.indexOf('{')
  if (start < 0) return null
  // From the last closing brace back: text after the object may hold braces of its own.
  let value
  for (let end = plain.lastIndexOf('}'); end > start && value === undefined; end = plain.lastIndexOf('}', end - 1)) {
    try {
      value = JSON.parse(plain.slice(start, end + 1))
    } catch {
      value = undefined
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

/**
 * What the consolidation asks of the model, as the system of one call: the topic arranged so that each
 * thing appears once, as it is now. The plugin checks the answer before applying it (applyConsolidation).
 */
export function consolidationRules() {
  return [
    `Você é o cérebro de um bot e cuida da memória dele nos bastidores, sem nunca falar com a pessoa. Agora você recebe um tema inteiro da memória do bot: os fatos ativos, do mais antigo ao mais novo, cada um com a data, o id e o assunto. Arrume o tema para que cada coisa apareça uma vez, como está agora. Hoje é ${today()}.`,
    'Juntar: fatos que dizem o mesmo, ou contam a mesma coisa em pedaços, viram um fato só, com o que importa de cada um (nomes, números, caminhos e datas exatos). Em "de", os ids de todos os fatos que ele substitui.',
    'Atualizar: quando dois fatos discordam sobre a mesma coisa, vale o mais novo. O antigo vai para "superar", ou entra no "de" do fato que junta os dois.',
    'Registro de trabalho: os passos de um trabalho (o que foi tentado, em que ordem) viram o estado em que ele ficou e o que se aprendeu; o passo a passo sai.',
    `Regras e lições: um fato que diz como a pessoa quer que o bot faça, ou o que o bot aprendeu com um erro, vai com tema "${RULES_TOPIC}", escrito como regra para o bot.`,
    'Não invente: tudo o que você escrever vem dos fatos que ele substitui. Fato que já está bom e não repete outro fica como está; não o reescreva. Se o tema já está arrumado, devolva listas vazias.',
    `Cada fato numa ou duas frases, até ${FACT_LIMIT} caracteres; o assunto em uma ou duas palavras, de preferência um que o tema já usa. No máximo ${CONSOLIDATE_ITEMS} fatos novos por resposta: com mais a arrumar, comece pelo que mais se repete ou se contradiz, e o resto fica para a próxima vez.`,
    'Responda só com um objeto JSON, sem texto antes nem depois, neste formato:',
    `{"juntar":[{"texto":"o fato, como está agora","assunto":"o eixo","tema":"o tema recebido, ou ${RULES_TOPIC}","de":["f-..."]}],"superar":[{"id":"f-..."}]}`,
  ].join('\n\n')
}

/** What the consolidation receives: who the bot is and the topic's active facts, oldest first. */
export function consolidationInput({ bot, topic, facts }) {
  const lines = facts.map((fact) => `- [${fact.date}] ${fact.text} (${fact.id}${fact.assunto ? `; assunto ${fact.assunto}` : ''})`)
  return [
    `O bot: ${describeBot(bot)}`,
    `Tema "${topic}", ${facts.length} fatos ativos, do mais antigo ao mais novo:\n${lines.join('\n')}`,
    'Agora devolva só o objeto JSON do formato combinado, com listas vazias se o tema já estiver arrumado.',
  ].join('\n\n')
}

/**
 * The consolidation's answer as lists; null when it holds no JSON object. An id may come as text or as { id }.
 * `cheio`: the answer reached CONSOLIDATE_ITEMS facts, so part of the topic may be left for the next pause.
 */
export function parseConsolidation(answer) {
  const value = readObject(answer)
  if (!value) return null
  const items = (key) => (Array.isArray(value[key]) ? value[key] : [])
  const id = (item) => String((item && typeof item === 'object' ? item.id : item) ?? '').trim()
  const juntar = items('juntar')
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({ texto: String(item.texto ?? '').trim(), assunto: String(item.assunto ?? '').trim(), tema: String(item.tema ?? '').trim(), de: (Array.isArray(item.de) ? item.de : [item.de]).map(id).filter(Boolean) }))
    .filter((item) => item.texto)
  return { juntar: juntar.slice(0, CONSOLIDATE_ITEMS), superar: items('superar').map(id).filter(Boolean), cheio: juntar.length >= CONSOLIDATE_ITEMS }
}

/** The topic due for consolidation (see CONSOLIDATE_MIN), the one that grew most since its last time; or nothing. */
export function dueTopic(topics, marks = {}, { min = CONSOLIDATE_MIN, growth = CONSOLIDATE_GROWTH, share = CONSOLIDATE_SHARE, skip = () => false } = {}) {
  let best
  for (const { topic, facts } of topics) {
    if (facts.length < min || skip(topic)) continue
    const mark = marks?.[topic]
    const before = Number(mark?.fatos)
    const known = Number.isFinite(before)
    const grew = known ? facts.length - before : facts.length
    const due = !known || mark.mais === true || grew >= Math.max(growth, Math.ceil(before * share))
    if (due && (!best || grew > best.grew)) best = { topic, facts, grew }
  }
  return best
}

/**
 * Applies a consolidation with the checks decided here, since nobody is left to answer a notice. A fact
 * written names the facts it replaces, all of them from this topic and still active (the memory may have
 * changed during the call); most of its subject words and every number in it come from them (it rewrites
 * and never adds), and it keeps something of each one (it does not drop one silently). The replaced facts
 * are superseded first (the room is freed, and the new one is not taken for a repeat of an old one) and
 * brought back if the write fails; a rule or a lesson goes to the rules topic. A fact superseded alone needs
 * a newer one about the same thing that stays, and no more than half of the topic goes that way in one pass.
 * Returns what was done with each item.
 */
export async function applyConsolidation(found, { memory, bot, topic, facts }) {
  const done = []
  const note = (kind, args, result) => done.push({ kind, args, result: String(result) })
  const byId = new Map(facts.map((fact) => [fact.id, fact]))
  const order = new Map(facts.map((fact, index) => [fact.id, index]))
  const gone = new Set()
  const written = []
  for (const item of found.juntar) {
    const args = { texto: item.texto, assunto: item.assunto, tema: item.tema, de: item.de }
    const sources = [...new Set(item.de)].map((id) => byId.get(id)).filter(Boolean)
    const refuse = (why) => note('juntar', args, `recusado: ${why}`)
    if (!sources.length) {
      refuse('sem os fatos deste tema que ele substitui')
      continue
    }
    // A fact already merged by an earlier item of this pass: writing again would leave two facts with it.
    const reused = sources.filter((fact) => gone.has(fact.id))
    if (reused.length) {
      refuse(`${reused.map((fact) => fact.id).join(', ')} já entrou noutra junção desta arrumação`)
      continue
    }
    if (covered(item.texto, sources.map((fact) => fact.text)) < CONSOLIDATE_COVERED) {
      refuse('traz o que não está nos fatos que substitui')
      continue
    }
    const added = newNumbers(item.texto, sources.flatMap((fact) => [fact.text, fact.date]))
    if (added.length) {
      refuse(`traz números que não estão nos fatos que substitui (${added.join(', ')})`)
      continue
    }
    // The memory keeps a longer text whole, as a body; a merge exists to leave the topic in lines.
    if (clean(item.texto).length > FACT_LIMIT) {
      refuse(`passa de ${FACT_LIMIT} caracteres: uma junção cabe numa linha`)
      continue
    }
    const dropped = sources.filter((fact) => !sharedWords(fact.text, item.texto))
    if (dropped.length) {
      refuse(`deixa de fora o que diziam ${dropped.map((fact) => fact.id).join(', ')}`)
      continue
    }
    const tema = foldText(item.tema).includes(RULES_TOPIC) ? RULES_TOPIC : topic
    if (sources.length === 1 && tema === topic && clean(sources[0].text) === clean(item.texto)) {
      note('juntar', args, 'igual')
      continue
    }
    const taken = []
    let changed = false
    for (const fact of sources) {
      if (gone.has(fact.id)) continue
      try {
        await memory.supersede(bot.id, fact.id)
        taken.push(fact.id)
        gone.add(fact.id)
      } catch {
        // Forgotten or superseded during the call: the merged text would bring it back.
        changed = true
        break
      }
    }
    const giveBack = async () => {
      for (const id of taken) {
        await memory.revive(bot.id, id).catch(() => {})
        gone.delete(id)
      }
    }
    if (changed) {
      await giveBack()
      refuse('a memória mudou durante a arrumação')
      continue
    }
    try {
      const saved = await memory.write(bot.id, { texto: item.texto, tema, assunto: item.assunto || sources.at(-1).assunto, origem: 'cerebro' })
      written.push(item.texto)
      note('juntar', args, saved.duplicate ? `já está: ${saved.id}` : saved.id)
    } catch (error) {
      await giveBack()
      refuse(error?.message ?? error)
    }
  }
  const limit = Math.floor(facts.length / 2)
  let alone = 0
  for (const id of new Set(found.superar)) {
    const fact = byId.get(id)
    if (!fact) {
      note('superar', { id }, 'recusado: não é deste tema')
      continue
    }
    if (gone.has(id)) continue
    const newer = [...facts.filter((other) => order.get(other.id) > order.get(id) && !gone.has(other.id)).map((other) => other.text), ...written]
    if (!newer.some((text) => sharedWords(fact.text, text) >= 2)) {
      note('superar', { id }, 'recusado: não há um fato mais novo sobre o mesmo assunto que fique')
      continue
    }
    if (alone >= limit) {
      note('superar', { id }, 'recusado: passaria de metade do tema numa vez')
      continue
    }
    try {
      await memory.supersede(bot.id, id)
      gone.add(id)
      alone++
      note('superar', { id }, id)
    } catch (error) {
      note('superar', { id }, `recusado: ${error?.message ?? error}`)
    }
  }
  return done
}

/** The bot's side of the last exchanges (three, or more when the review read more): what a correction must be about. */
const botLines = (exchanges, count = 3) =>
  exchanges
    .slice(-count)
    .map((exchange) => exchange.split('\nBot: ').slice(1).join('\nBot: '))
    .join('\n')

/** A text compared without accents, case, punctuation or extra spaces. */
const clean = (value) => foldText(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/**
 * Applies a review with the checks the tools have, decided here since nobody is left to answer a
 * notice: a superseded fact first (so the right one is not taken for a repeat); a fact like one already
 * kept is not saved again, and a rule like a fact outside the rules supersedes it and becomes the rule; a
 * correction needs its proof and something the bot did say; a conduct technique goes through the board's
 * own rules. Returns what was done with each item. Exported so the trial run applies reviews the same way.
 */
export async function applyReview(review, { boards, memory, bot, sessionId, exchanges, falas, fresh = 1 }) {
  const done = []
  const note = (kind, args, result) => done.push({ kind, args, result: String(result) })
  const refused = (error) => `recusado: ${error?.message ?? error}`
  for (const { id } of review.superar) {
    try {
      note('superar', { id }, (await memory.supersede(bot.id, id)).id)
    } catch (error) {
      note('superar', { id }, refused(error))
    }
  }
  for (const item of review.gravar) {
    const args = { texto: item.texto, tema: item.tema, assunto: item.assunto }
    try {
      const rule = foldText(item.tema).includes(RULES_TOPIC)
      const near = memory.similar?.(bot.id, args)
      // The same axis with other content is a fact that changed, not a repeat: it replaces the old one.
      const changed = Boolean(near && item.assunto && foldText(near.assunto) === foldText(item.assunto) && clean(near.text) !== clean(item.texto))
      // Trial on dynamic conversations (2026-11-11): the bot had kept "do not call him senhor" under
      // another topic, and the rule never reached the rules block; a rule like a fact outside the rules
      // takes its place.
      const moved = Boolean(near && rule && near.topic !== RULES_TOPIC)
      if (near && !changed && !moved) {
        note('gravar', args, `já está: ${near.id}`)
        continue
      }
      // A user fact is read by every bot: one bot's review does not take it from the others.
      if (near && near.alcance !== 'usuario') await memory.supersede(bot.id, near.id).catch(() => {})
      const saved = await memory.write(bot.id, { ...args, origem: 'cerebro' })
      note('gravar', args, saved.duplicate ? `já está: ${saved.id}` : saved.id)
    } catch (error) {
      note('gravar', args, refused(error))
    }
  }
  const said = botLines(exchanges, Math.max(3, fresh))
  for (const item of review.corrigir) {
    const args = { assunto: item.assunto || item.errado.slice(0, 60), errado: item.errado, certo: item.certo, fonte: item.prova }
    // Trial on dynamic conversations (2026-11-11): a brain corrected something the bot had not said.
    if (!item.certo || !item.prova) note('corrigir', args, 'sem prova')
    else if (said && !tookUp(said, item.errado)) note('corrigir', args, 'o bot não disse isso')
    else {
      try {
        note('corrigir', args, boards.write(bot.id, sessionId, args, 'correcao', { troca: falas }))
      } catch (error) {
        note('corrigir', args, refused(error))
      }
    }
  }
  for (const item of review.conduzir) {
    const args = { assunto: item.assunto, quando: item.quando, como: item.como }
    try {
      note('conduzir', args, boards.write(bot.id, sessionId, args, 'conducao', { heard: exchanges.join('\n'), troca: falas }))
    } catch (error) {
      note('conduzir', args, refused(error))
    }
  }
  return done
}

// Each state tells the bot what to do, depending on the destination; nothing says to talk about the
// brain (leak fix, 0.0.24). After a "falhou", the bot may do the work with its own tools: the brain
// adds and never limits the bot (user, 2026-11-11; stage B had told it not to try).
const NEXT_STEP = {
  contar: {
    pronto: 'Conte à pessoa com as suas palavras, como algo que você foi ver, sem mudar nomes, números e datas.',
    parcial: 'Conte à pessoa o que achou e o que faltou, com as suas palavras, sem mudar nomes, números e datas.',
    falhou: 'Tente você mesmo, com as suas ferramentas; se também não der, explique à pessoa em palavras simples que não conseguiu ver agora e pergunte se ela quer tentar de outro jeito.',
    precisa_autorizacao: 'Pergunte à pessoa se ela autoriza; com o sim, passe a tarefa de novo dizendo que está autorizada.',
  },
  usar: {
    pronto: 'É só para você: aplique na condução quando servir, do seu jeito, sem contar à pessoa nem dizer de onde veio.',
    parcial: 'É só para você: aplique o que servir, sem contar à pessoa nem dizer de onde veio.',
    falhou: 'Siga a conversa com o que você já sabe ou com as suas ferramentas, sem comentar com a pessoa.',
    precisa_autorizacao: 'Siga a conversa com o que você já sabe; se a autorização da pessoa for mesmo necessária, peça do seu jeito e, com o sim, passe a tarefa de novo dizendo que está autorizada.',
  },
}
const nextStep = (para, estado) => (NEXT_STEP[para] ?? NEXT_STEP.contar)[estado] ?? NEXT_STEP[para]?.pronto ?? NEXT_STEP.contar.pronto

const label = (route) => `${route.provider}/${route.model}`
const toOptions = (route) => ({ provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) })

/** Model from the `cerebro` setting ({ provider, model, reasoningEffort }), or nothing. */
export function brainOptions(config) {
  const route = config?.cerebro
  if (!route?.provider || !route?.model) return undefined
  return toOptions(route)
}

/** This bot's brain model: the roster one, the setting one, or nothing (the bot's own). */
export function brainOptionsFor(bot, config) {
  if (bot?.brain?.provider && bot.brain.model) return toOptions(bot.brain)
  return brainOptions(config)
}

/** The text that enters the bot's conversation when a requested task finishes. */
export function resultMessage(task, result, { earlier = false, para = 'contar' } = {}) {
  const asked = `tarefa "${task}"${earlier ? ', pedida numa conversa anterior' : ''}`
  const value = result?.structured
  if (result?.stopReason === 'completed' && value && typeof value === 'object') {
    const facts = String(value.fatos ?? '')
      .split('\n')
      .map((fact) => fact.replace(/^\s*[-*•]\s*/, '').trim())
      .filter(Boolean)
      .map((fact) => `- ${fact}`)
    return [
      para === 'usar' ? `Material para a sua condução (${asked}), só para você:` : `Resultado da ${asked}:`,
      `estado: ${value.estado}`,
      `${para === 'usar' ? 'orientação' : 'resumo'}: ${value.resumo}`,
      ...(facts.length ? ['fatos:', ...facts] : []),
      nextStep(para, value.estado),
    ].join('\n')
  }
  const reason = [result?.stopReason ?? 'erro', result?.diagnostic].filter(Boolean).join(': ')
  return `Não deu para terminar a ${asked} (motivo técnico: ${reason}). ${nextStep(para, 'falhou')}`
}

/** The roster description goes to every review and task: only the beginning. */
const DESCRIPTION_CHARS = 300

/** Who the bot is, from the roster: the review needs its role to know whether there is conduct work. */
const describeBot = (bot) =>
  [`${bot.name}${bot.title ? `, ${bot.title}` : ''}`, bot.role ? `Papel: ${bot.role}` : '', bot.metodo ? `Método: ${String(bot.metodo).slice(0, DESCRIPTION_CHARS)}` : '', String(bot.description ?? '').slice(0, DESCRIPTION_CHARS)]
    .map((part) => String(part).trim().replace(/\.$/, ''))
    .filter(Boolean)
    .join('. ')

const clip = (value) => {
  const said = String(value ?? '').replace(/\s+/g, ' ').trim()
  return said.length > EXCHANGE_CHARS ? `${said.slice(0, EXCHANGE_CHARS - 1)}…` : said
}

const foldText = (value) => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/**
 * The brain's own board and memory tools, as plain specs (name, description, parameters, run).
 * childTools wraps them with defineTool, and the trial run (scripts/ensaio-cerebro.mjs) offers the same
 * ones to the model, so what is measured is what runs. `owner()` gives the bot (it may have left),
 * `memory()` the memory module, `same()` whether the child's conversation is still the bot's.
 *
 * The reins are in what each tool answers, at the moment of the decision, and not in more prompt text:
 * models differ in what they take from a long prompt, and all of them read the answer to a call they
 * just made (direction of 2026-11-11, docs/brain.md).
 */
export function brainToolSpecs({ boards, memory, owner, sessionId, state, same = () => true }) {
  const botId = () => owner().id
  const needMemory = () => {
    const found = memory()
    if (!found) throw new Error('A memória está indisponível agora.')
    return found
  }
  // A rule or a correction the brain asked to write again, after the notice: the second time it is written.
  const warnedRules = new Set()
  const warnedCorrections = new Set()
  return [
    {
      name: 'nota_escrever',
      description: 'Escreve no quadro que o bot lê antes de cada resposta uma nota sobre um assunto; substitui a nota do mesmo assunto.',
      parameters: {
        assunto: { type: 'string', required: true, description: 'O assunto, em poucas palavras, como "previsão de sábado em Curitiba".' },
        fato: { type: 'string', required: true, description: 'O que foi apurado, com nomes, números e datas exatos.' },
        fonte: { type: 'string', description: 'De onde veio.' },
      },
      run: async (args) => (same() ? boards.write(botId(), sessionId, args) : 'A conversa mudou; esta nota não vale mais. Pare aqui.'),
    },
    {
      name: 'conducao_escrever',
      description: 'Escreve no quadro uma técnica do ofício do bot para ele aplicar na conversa, sem contar à pessoa; substitui a nota da mesma técnica.',
      parameters: {
        assunto: { type: 'string', required: true, description: 'A técnica ou o tema, em poucas palavras, como "registro de pensamento automático".' },
        quando: { type: 'string', required: true, description: 'O sinal na conversa que pede a técnica, como "quando ela generalizar um fracasso".' },
        como: { type: 'string', required: true, description: 'Como aplicar, em intenção e princípio, numa ou duas frases, como pedir a cena concreta deixando a pessoa escolher por onde entrar. Pode citar as palavras da pessoa; sem fala pronta: nada de "Ex.:" nem frase entre aspas.' },
        fonte: { type: 'string', description: 'De onde vem, se houver.' },
      },
      run: async (args) => (same() ? boards.write(botId(), sessionId, args, 'conducao', { heard: state.exchanges.join('\n'), troca: state.falas }) : 'A conversa mudou; esta nota não vale mais. Pare aqui.'),
    },
    {
      name: 'nota_apagar',
      description: 'Apaga do quadro a nota de um assunto que saiu da conversa.',
      parameters: { assunto: { type: 'string', required: true, description: 'O assunto da nota.' } },
      run: async (args) => {
        if (!same()) return 'A conversa mudou; o quadro dela é outro. Pare aqui.'
        return boards.erase(botId(), sessionId, args.assunto) ? 'Nota apagada.' : 'Não há nota com esse assunto.'
      },
    },
    {
      name: 'memoria_gravar',
      description: 'Grava um fato duradouro sobre a pessoa na memória do bot.',
      parameters: {
        texto: { type: 'string', required: true, description: 'O fato, numa frase, com as palavras da pessoa.' },
        assunto: { type: 'string', description: 'O eixo do fato, em uma ou duas palavras, para comparar com fatos parecidos.' },
        tema: { type: 'string', description: 'Tema, como "viagem" ou "saúde".' },
      },
      run: async (args) => {
        const found = needMemory()
        const bot = owner()
        // Trial on dynamic conversations (2026-11-11): the bot had kept "do not call him senhor" under
        // another topic, the similar-fact notice stopped the brain's rule, and the rule never reached the
        // rules block. The answer now says how to move it.
        if (foldText(args.tema).includes(RULES_TOPIC)) {
          const near = found.similar?.(bot.id, args)
          const key = foldText(args.texto).replace(/\s+/g, ' ').trim()
          if (near && near.topic !== RULES_TOPIC && !warnedRules.has(key)) {
            warnedRules.add(key)
            return `Já existe um fato parecido fora das regras: "${near.text}" (${near.id}). Para valer sempre como regra, marque-o como superado com memoria_esquecer e grave de novo no tema "${RULES_TOPIC}".`
          }
          // Trial on dynamic conversations (2026-11-11): two nearly equal rules written in one step, each
          // taking room in the rules block. A similar rule gets the same once-only notice as a fact.
          if (near && near.topic === RULES_TOPIC) {
            const warning = similarWarning(found, bot, args, 'cerebro')
            if (warning) return warning
          }
        } else {
          const near = similarWarning(found, bot, args, 'cerebro')
          if (near) return near
        }
        const saved = await found.write(bot.id, { texto: args.texto, assunto: args.assunto, tema: args.tema, origem: 'cerebro' })
        return saved.duplicate ? `Já estava guardado (${saved.id}).` : `Guardado (${saved.id}).`
      },
    },
    {
      name: 'correcao_escrever',
      description: 'Escreve no quadro um erro da última resposta do bot e o certo; o bot corrige na fala seguinte, e a correção sai do quadro depois dela.',
      parameters: {
        assunto: { type: 'string', required: true, description: 'O assunto, em poucas palavras, como "horário do voo".' },
        errado: { type: 'string', required: true, description: 'O que o bot disse ou fez de errado.' },
        certo: { type: 'string', required: true, description: 'O certo, com nomes, números e datas exatos.' },
        fonte: { type: 'string', required: true, description: 'De onde veio o certo: a busca, o cálculo, a memória ou o que a pessoa disse.' },
      },
      run: async (args) => {
        if (!same()) return 'A conversa mudou; esta correção não vale mais. Pare aqui.'
        // Trial on dynamic conversations (2026-11-11): a brain wrote a correction about something the bot
        // had not said (it was the bot's own fix of an earlier line). The tool checks the bot's last
        // replies first, and asks once to look again when it does not find what is called wrong there.
        const said = botLines(state.exchanges)
        const key = foldText(`${args.assunto} ${args.errado}`).replace(/\s+/g, ' ').trim()
        if (said && !tookUp(said, args.errado) && !warnedCorrections.has(key)) {
          warnedCorrections.add(key)
          return 'Não achei isso nas últimas respostas do bot. Releia o que ele disse antes de corrigir; se a correção estiver certa, chame de novo e ela é gravada.'
        }
        const written = boards.write(botId(), sessionId, args, 'correcao', { troca: state.falas })
        // The lesson is asked for right where the brain sees the mistake (trial, 2026-11-11: a brain that
        // corrected a steakhouse for a vegetarian saved no lesson when the person complained "again?").
        return `${written} Se o erro contradiz algo que já estava na memória ou se repetiu, grave também a lição, o que fazer da próxima vez, com memoria_gravar no tema "${RULES_TOPIC}".`
      },
    },
    {
      name: 'memoria_esquecer',
      description: 'Tira da memória um fato que mudou ou estava errado, pelo id que aparece no fim da linha (como f-3k9q2a): ele fica marcado como superado e sai das conversas, e dá para desfazer. Para trocar um fato, tire o antigo e grave o certo. Um fato "do usuário" vale para todos os bots, inclusive os que não viram esta conversa: tire só se ficou errado de verdade.',
      parameters: { id: { type: 'string', required: true, description: 'O id do fato.' } },
      // Superseded, not deleted: the brain changes the memory without a request, so nothing is lost for good.
      run: async (args) => `Marcado como superado: ${(await needMemory().supersede(botId(), args.id)).id}.`,
    },
  ]
}

export function createBrain(ctx, config, shared) {
  /** Task children in progress: child id → run. */
  const runs = new Map()
  /** Reserved ids that are yet to be born: agent/created recognizes them. */
  const expecting = new Map()
  /**
   * State of each conversation (key: the conversation id): its exchanges and its review. The bot is the
   * identity and the conversation the unit of work (maintainer, 2026-11-11): with "bots only" a bot keeps
   * several live conversations, one per folder, and each has its own review and board.
   */
  const states = new Map()
  /**
   * Health of each bot's brain (key: bot id), shared by its conversations: a model that fails, fails for
   * all of them. Two counts: the tasks', and the review's. In use (2026-11-12), a brain model that never
   * answered the review in its format rested the whole brain, and the bot, told the brain was out, took
   * its task for failed; a review that fails now rests the review only.
   */
  const healths = new Map()
  const reviewHealths = new Map()
  /** Topics whose consolidation failed (key: bot id and topic) → until when they rest; and the bots consolidating now. */
  const consolidationRest = new Map()
  const consolidating = new Set()
  /** The model chosen for a bot's brain that failed a call (key: bot id) → which one, until when it rests and why. */
  const chosenDown = new Map()
  const boards = createBoards()
  const warn = shared.warn ?? (() => {})
  const cadence = sleepCadence(config)
  /**
   * Writes a piece of the brain's work to the bot's journal (journal.js), for the person to read. The
   * record is written aside and never holds the work back: failing to write it is only a warning.
   */
  const log = (botId, entry) => {
    Promise.resolve()
      .then(() => shared.journal?.record(botId, entry))
      .catch((error) => warn(`o diário do cérebro de ${botId} não foi gravado: ${error?.message ?? error}`))
  }
  /** The text of each of the bot's facts by id, as the memory has them now: the journal names a superseded fact by what it said. */
  const factTexts = (botId) => {
    const texts = new Map()
    try {
      for (const topic of shared.memory?.topics?.(botId) ?? []) for (const fact of topic.facts ?? []) texts.set(fact.id, fact.text)
    } catch {
      // Without the memory's topics, the journal names the fact by its id.
    }
    return (id) => texts.get(id)
  }
  let disposed = false
  /** Stops the reviews in progress when the module is unmounted. */
  const halt = new AbortController()

  /**
   * The person turned this bot's brain off (docs/brain.md, "On and off"), read from the roster as it
   * is now. Off, the brain reads nothing and calls no model: no review, no consolidation, no task.
   */
  const isOff = (bot) => (shared.roster?.get?.(bot.id) ?? bot)?.brainMode === 'off'

  /** Whether the conversation is still the bot's: its current one, or an earlier one the roster still gives it. */
  const owns = (bot, sessionId) => sessionId === bot.sessionId || shared.roster?.bySession?.(sessionId)?.id === bot.id

  function healthOf(map, botId) {
    let health = map.get(botId)
    if (!health) map.set(botId, (health = { failures: 0, downUntil: 0, reason: '' }))
    return health
  }

  function stateOf(bot, sessionId = bot.sessionId) {
    let state = states.get(sessionId)
    if (state && state.botId === bot.id) return state
    state = { botId: bot.id, sessionId, exchanges: [], pending: 0, sleepTimer: null, active: false, again: false, health: healthOf(healths, bot.id), reviewHealth: healthOf(reviewHealths, bot.id), modelNote: '', person: '', reply: '', tasked: false, route: null, falas: 0 }
    states.set(sessionId, state)
    prune(bot)
    return state
  }

  /** A conversation that is no longer the bot's loses its state (its board belongs to it). */
  function prune(bot) {
    for (const [sessionId, state] of states) if (state.botId === bot.id && !owns(bot, sessionId)) forget(sessionId, state)
  }

  /** A conversation's state leaves, with its sleep timer. */
  function forget(sessionId, state) {
    clearTimeout(state.sleepTimer)
    states.delete(sessionId)
  }

  const resting = (health) => (health?.downUntil ?? 0) > Date.now()
  /** The tasks rest. */
  const isDown = (state) => resting(state?.health)
  /** The review rests. */
  const reviewDown = (state) => resting(state?.reviewHealth)

  function healthy(health) {
    Object.assign(health, { failures: 0, downUntil: 0, reason: '' })
  }

  /** One more failure in a row, of the tasks or of the review (`what` names it in the warning). */
  function failed(health, bot, reason, what = 'o cérebro') {
    health.failures++
    health.reason = reason
    if (health.failures >= FAILURES_TO_PAUSE && !resting(health)) {
      health.downUntil = Date.now() + PAUSE_MS
      warn(`${what} de ${bot.name} parou por ${PAUSE_MS / 60_000} minutos, depois de ${health.failures} falhas: ${reason}`)
    }
  }

  /** Decision 19: a chosen model that does not answer falls back to the bot's, with a note for the bot. */
  async function chooseModel(bot, state, signal) {
    // A reasoning level the model does not offer is dropped, so it never blocks the brain (the Harness
    // would refuse the call, and two refusals would rest the brain for 10 minutes).
    const chosen = brainOptionsFor(bot, config)
    const options = chosen && shared.model?.withSupportedEffort ? await shared.model.withSupportedEffort(chosen).catch(() => chosen) : chosen
    // What is known about a model that failed (chosenFailed) only holds for that model: with another
    // one chosen, or none, it is dropped, with the note that spoke of it.
    const known = chosenDown.get(bot.id)
    const down = known && options && known.model === label(options) ? known : undefined
    if (known && !down) chosenDown.delete(bot.id)
    if (!options) {
      state.modelNote = ''
      return undefined
    }
    // It failed a call a little while ago: the bot's model does the work until the rest ends.
    if (down && down.until > Date.now()) {
      noteFallback(bot, state, options, down.reason)
      return undefined
    }
    try {
      await ctx.llm.resolveCallConfig(options, signal)
      // After a failed call, the note stays until the model does a piece of work (chosenWorked): one that
      // keeps failing is announced once, and not at every retry. With no failed call on record, the note
      // spoke of a configuration that now resolves, or of another model.
      if (!down) state.modelNote = ''
      return options
    } catch (error) {
      noteFallback(bot, state, options, String(error?.message ?? error))
      return undefined
    }
  }

  /** The model chosen for the brain did a piece of work: it is the brain's model again, with no note. */
  function chosenWorked(bot, state) {
    chosenDown.delete(bot.id)
    state.modelNote = ''
  }

  /** The bot is told its brain works on the bot's own model for now, and the person gets one notice per reason. */
  function noteFallback(bot, state, options, reason) {
    const note = `O modelo escolhido para o seu cérebro (${label(options)}) não respondeu agora (${reason}); por enquanto ele usa o seu modelo.`
    // One warning per reason, not one per exchange: the panel list keeps only the last 20.
    if (note !== state.modelNote) warn(`o cérebro de ${bot.name} usa o modelo do bot: ${label(options)} não respondeu (${reason})`)
    state.modelNote = note
  }

  /**
   * The model chosen for the brain failed a call (decision 19). In use (2026-11-25): a brain model with
   * no balance at its provider passed the configuration check, failed every review, and nothing fell
   * back. The bot's model does the brain's work while the chosen one rests, and then it is tried again.
   */
  function chosenFailed(bot, state, options, reason) {
    chosenDown.set(bot.id, { model: label(options), until: Date.now() + PAUSE_MS, reason })
    noteFallback(bot, state, options, reason)
  }

  // The result of a task goes back to the conversation that asked for it, while it is the bot's; if it
  // no longer is, to the bot's current one, which has its persona, memory and tools (review of
  // 2026-11-02). The message carries the task and says when it came from an earlier conversation.
  async function deliver(run, result) {
    const bot = shared.roster?.get(run.botId)
    if (!bot) return warn(`o cérebro terminou, mas o bot ${run.botId} não existe mais`)
    const target = owns(bot, run.sessionId) ? run.sessionId : bot.sessionId
    const agent = await liveAgent(ctx, { ...bot, sessionId: target })
    const content = resultMessage(run.task, result, { earlier: target !== run.sessionId, para: run.para })
    const source = { kind: SOURCE_KIND, form: 'notice', summary: boundContextSummary(`${run.para === 'usar' ? 'Material de condução' : 'Resultado da tarefa'}: ${run.task}`), senderSessionId: run.childId }
    agent.followup(createUserMessage({ content: [{ type: 'text', text: content }], source }))
  }

  // Leaves the list right away: a stopped child does not count toward the limit, even before the result settles.
  function stop(run) {
    runs.delete(run.childId)
    expecting.delete(run.childId)
    clearTimeout(run.timer)
    run.canceled = true
    run.controller.abort()
    return run.activation ? run.activation.dispose() : Promise.resolve()
  }

  async function settle(run) {
    let result
    try {
      result = await run.activation.result
    } catch (error) {
      result = { stopReason: 'error', diagnostic: String(error?.message ?? error) }
    }
    clearTimeout(run.timer)
    runs.delete(run.childId)
    // A canceled run was already released by stop().
    if (run.canceled) return
    const bot = shared.roster?.get(run.botId)
    if (bot) {
      const reason = run.timedOut ? 'passou do tempo' : [result?.stopReason ?? 'erro', result?.diagnostic].filter(Boolean).join(': ')
      const value = result?.stopReason === 'completed' && result.structured && typeof result.structured === 'object' ? result.structured : undefined
      if (result?.stopReason === 'completed') {
        healthy(run.state.health)
        if (run.chosen) chosenWorked(bot, run.state)
      } else failed(run.state.health, bot, reason)
      // A task that errored on the model chosen for the brain: the next work runs on the bot's model (chosenFailed).
      if (result?.stopReason === 'error' && run.chosen && !run.timedOut) chosenFailed(bot, run.state, run.chosen, reason)
      log(bot.id, taskEntry({ sessionId: run.sessionId, task: run.task, para: run.para, state: value ? value.estado : run.timedOut ? 'timeout' : 'failed', summary: value?.resumo, reason: value ? '' : reason, ms: Date.now() - run.startedAt }))
    }
    // Releasing gives the slot back (the Harness allows 8 per tree).
    run.activation.dispose().catch((error) => warn(`o cérebro ${run.childId} terminou, mas não foi liberado: ${error?.message ?? error}`))
    try {
      await deliver(run, result)
    } catch (error) {
      warn(`o resultado do cérebro de ${run.botId} não chegou à conversa: ${error?.message ?? error}`)
    }
  }

  /** Opens a task child with the reserved id and the model already chosen; returns the run, or throws if the Harness refuses. */
  async function launch({ kind, bot, parent, prompt, task = '', para = 'contar', signal, options }) {
    const state = stateOf(bot, parent.id)
    const controller = new AbortController()
    const childId = randomUUID()
    const run = { kind, childId, botId: bot.id, sessionId: parent.id, task, para, state, chosen: options && brainOptionsFor(bot, config) ? options : undefined, startedAt: Date.now(), controller, canceled: false, timedOut: false, activation: null, timer: null }
    expecting.set(childId, run)
    run.timer = setTimeout(() => {
      run.timedOut = true
      controller.abort()
    }, TASK_TIME_LIMIT)
    // The time limit does not keep the process open (the Harness shutting down, or a test finishing).
    run.timer.unref?.()
    try {
      run.activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: task.slice(0, 80),
        childId,
        request: {
          prompt: [{ type: 'text', text: prompt }],
          parent,
          signal: controller.signal,
          outputSchema: RESULT_SCHEMA,
          ...(options ? { agentOptions: options } : {}),
        },
        signal: signal ?? controller.signal,
        delivery: 'caller',
      })
    } catch (error) {
      expecting.delete(childId)
      clearTimeout(run.timer)
      throw error
    }
    expecting.delete(childId)
    // The module was unmounted while the child was being born: nobody delivers the result anymore.
    if (disposed || run.canceled) {
      await stop(run).catch(() => {})
      throw new Error('O cérebro foi desligado. Tente de novo em instantes.')
    }
    runs.set(childId, run)
    void settle(run)
    return run
  }

  /** The memory the review sees, without marking the facts as delivered to the conversation. */
  const memoryOf = (state) => shared.memory?.contextFor?.(state.sessionId, { peek: true }) || '(nada guardado)'

  /** A call of the pause (the review's by default, or the consolidation's): the rules as the system, the input as one message; returns the answer's text. */
  async function ask(route, input, { system = reviewRules(), timeLimit = REVIEW_TIME_LIMIT, tokens = REVIEW_TOKENS, what = 'a revisão' } = {}) {
    const signal = AbortSignal.any([AbortSignal.timeout(timeLimit), halt.signal])
    // The level chosen for the brain; with none, the model's lowest: a review is short work, and a model at
    // its default (often high) spent the whole budget thinking in the triage's measurements of 2026-11-03.
    const call = await ctx.llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: tokens }, signal, (controls, model) => {
      const level = route.reasoningEffort ?? model?.reasoning?.efforts?.[0]?.id
      return level ? { ...controls, reasoningEffort: level } : controls
    })
    const message = createUserMessage({ content: [{ type: 'text', text: input }], source: { kind: REVIEW_KIND } })
    let said = ''
    let finish
    for await (const chunk of call.stream({ ...call.config, system, messages: [message], signal })) {
      if (chunk.type === 'text-delta') said += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    if (finish?.kind === 'error' || finish?.kind === 'aborted') throw new Error(`${what} falhou: ${finish.failure?.message ?? finish.kind}`)
    // An answer cut by the size limit is not a format failure: whoever reads it says which one it was.
    return { said, cut: finish?.kind === 'max-tokens' }
  }

  /** Why an answer could not be read. It is described and never quoted: it may carry what the memory holds. */
  const unread = (route, { said, cut }) => {
    const size = said.trim().length
    const what = cut ? `a resposta foi cortada pelo limite de tamanho, com ${size} caracteres` : !size ? 'a resposta veio vazia' : `vieram ${size} caracteres, ${said.includes('{') ? 'com um objeto que não fecha' : 'sem objeto'}`
    return `o modelo do cérebro (${label(route)}) não respondeu no formato combinado (um objeto JSON): ${what}`
  }

  /**
   * One piece of the pause's work: the model's answer read by `parse`, with a second chance when it does
   * not hold the object. It runs on the model chosen for the brain; when that one fails (the call, or
   * the format twice), the bot's model does the work and the chosen one rests (chosenFailed). Returns
   * undefined with no model known at all; a failure carries the model it happened on (`error.model`).
   */
  async function work(bot, state, input, parse, options) {
    const chosen = await chooseModel(bot, state)
    const own = state.route ?? shared.model?.defaultSelection?.()
    const usable = (route) => Boolean(route?.provider && route?.model)
    const first = chosen ?? own
    if (!usable(first)) return undefined
    const attempt = async (route) => {
      try {
        let answer = await ask(route, input, options)
        let found = parse(answer.said)
        // In use (2026-11-12): models answered the conversation as if they were the bot, or with a persona
        // of their own, instead of the object. One more chance, saying what was missing (a closed loop).
        if (!found && !disposed) {
          answer = await ask(route, `${input}\n\n${retryNote(answer.said)}`, options)
          found = parse(answer.said)
        }
        if (!found) throw new Error(unread(route, answer))
        return found
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { model: label(route) })
      }
    }
    try {
      const found = await attempt(first)
      if (chosen) chosenWorked(bot, state)
      return { found, route: first }
    } catch (error) {
      if (!chosen || disposed || !usable(own) || label(own) === label(chosen)) throw error
      chosenFailed(bot, state, chosen, String(error?.message ?? error))
      return { found: await attempt(own), route: own, insteadOf: label(chosen) }
    }
  }

  /**
   * The review of the exchanges since the last one, when the conversation rests (sleep). A sleep that
   * comes due during a review runs right after it, with what arrived in the meantime.
   */
  async function review(bot, parent, state) {
    state.active = true
    // What this review reads, as it was when it started: exchanges that arrive meanwhile wait for the next one.
    const exchanges = state.exchanges.slice()
    const falas = state.falas
    const fresh = Math.min(state.pending, exchanges.length)
    const startedAt = Date.now()
    try {
      const input = reviewInput({ bot, memory: memoryOf(state), notes: boards.notes(bot.id, state.sessionId), exchanges, falas, fresh })
      const got = await work(bot, state, input, parseReview)
      // No model known at all: nothing ran, and it is not a failure.
      if (!got) return
      const { found, route, insteadOf } = got
      healthy(state.reviewHealth)
      state.pending = Math.max(0, state.pending - fresh)
      // The conversation stopped being the bot's in the meantime (read again from the roster, not from the
      // bot as it was at the pause): its board and its memory are no longer this brain's.
      const now = shared.roster?.get?.(bot.id) ?? bot
      if (disposed || !owns(now, state.sessionId)) return
      // The fala the review read up to, like its exchanges: notes are stamped where they were seen.
      const textOf = factTexts(now.id)
      const done = await applyReview(found, { boards, memory: shared.memory, bot: now, sessionId: state.sessionId, exchanges, falas, fresh })
      // A review that found nothing to do is written too: the person sees that it ran.
      log(now.id, reviewEntry({ sessionId: state.sessionId, model: label(route), insteadOf, ms: Date.now() - startedAt, read: fresh, done, textOf }))
      // The same pause consolidates one of the bot's topics that grew (docs/brain.md).
      if (!disposed && !isOff(now)) await consolidate(now, state)
    } catch (error) {
      if (!disposed) {
        const reason = String(error?.message ?? error)
        failed(state.reviewHealth, bot, reason, 'a revisão do cérebro')
        log(bot.id, failureEntry({ sessionId: state.sessionId, what: 'review', reason, model: error?.model, restUntil: reviewDown(state) ? state.reviewHealth.downUntil : 0 }))
      }
    } finally {
      state.active = false
      // Only with something left to read: a sleep that came due for the exchanges this review already read
      // would spend one more call on the same last exchange.
      if (state.again && state.pending > 0 && !disposed && !reviewDown(state) && !isOff(bot)) {
        state.again = false
        void review(bot, ctx.agents?.get?.(state.sessionId) ?? parent, state)
      } else state.again = false
    }
  }

  /**
   * Consolidation of one of the bot's topics, after a review. It has its own rest, per topic: a model that
   * cannot do it is not asked again at every pause, and the review goes on. One at a time per bot: two of its
   * conversations resting at once would take the same topic.
   */
  async function consolidate(bot, state) {
    const memory = shared.memory
    if (!memory?.topics || consolidating.has(bot.id)) return
    const key = (topic) => `${bot.id}:${topic}`
    // The model the brain is set to use: a topic rests for it, so choosing another model for the brain
    // tries the topic again at once. Not the model of the last failure: after a fallback that is the bot's.
    const planned = brainOptionsFor(bot, config) ?? state.route ?? shared.model?.defaultSelection?.()
    const plannedModel = planned?.provider && planned?.model ? label(planned) : ''
    const resting = (topic) => {
      const rest = consolidationRest.get(key(topic))
      return Boolean(rest && rest.until > Date.now() && rest.model === plannedModel)
    }
    consolidating.add(bot.id)
    const startedAt = Date.now()
    let due
    try {
      due = dueTopic(memory.topics(bot.id), memory.marks(bot.id), { skip: resting })
      if (!due) return
      const input = consolidationInput({ bot, topic: due.topic, facts: due.facts })
      const got = await work(bot, state, input, parseConsolidation, { system: consolidationRules(), timeLimit: CONSOLIDATE_TIME_LIMIT, tokens: CONSOLIDATE_TOKENS, what: 'a arrumação' })
      if (!got || disposed) return
      const { found, route, insteadOf } = got
      const texts = new Map(due.facts.map((fact) => [fact.id, fact.text]))
      const done = await applyConsolidation(found, { memory, bot, topic: due.topic, facts: due.facts })
      // What was superseded leaves the topic file, read on every turn, for the archive (memory.archive).
      await memory.archive?.(bot.id, due.topic)
      const after = memory.topics(bot.id).find((item) => item.topic === due.topic)?.facts.length ?? 0
      await memory.mark(bot.id, due.topic, after, { mais: found.cheio })
      consolidationRest.delete(key(due.topic))
      log(bot.id, consolidationEntry({ model: label(route), insteadOf, ms: Date.now() - startedAt, topic: due.topic, before: due.facts.length, after, done, textOf: (id) => texts.get(id) }))
    } catch (error) {
      if (disposed) return
      let wait = 0
      if (due) {
        // In use (2026-11-25): a topic the model could not consolidate was tried again every ten minutes,
        // for as long as the conversation went on. Each failure in a row doubles the rest, up to a day.
        // The count is the topic's on this model: another model chosen for the brain starts from one.
        const prior = consolidationRest.get(key(due.topic))
        const failures = (prior?.model === plannedModel ? prior.failures : 0) + 1
        wait = Math.min(PAUSE_MS * 2 ** (failures - 1), CONSOLIDATE_REST_MAX)
        const until = Date.now() + wait
        consolidationRest.set(key(due.topic), { until, failures, model: plannedModel })
        log(bot.id, failureEntry({ what: 'consolidation', reason: `tema "${due.topic}": ${error?.message ?? error}`, model: error?.model, restUntil: until }))
      }
      warn(`a arrumação ${due ? `do tema "${due.topic}" ` : ''}da memória de ${bot.name} falhou${due ? ` e espera ${Math.round(wait / 60_000)} minutos` : ''}: ${error?.message ?? error}`)
    } finally {
      consolidating.delete(bot.id)
    }
  }

  /** A message of one of the bot's conversations went through the log (session/event). */
  function heard(bot, event, sessionId = bot.sessionId) {
    const state = stateOf(bot, sessionId)
    // The model the conversation used in the last request: with no brain model chosen, the review uses the same.
    if (event?.type === 'request/header') {
      const route = event.data?.header?.config
      if (route?.provider && route?.model) state.route = { provider: route.provider, model: route.model }
      return
    }
    // Off: nothing the conversation says is kept. The route above is, for when the brain is back.
    if (isOff(bot)) return
    const said = personSaid(event)
    if (said) Object.assign(state, { person: said, reply: '', tasked: false })
    else if (event?.type === 'assistant/message' && state.person) {
      const answer = textOf(event.data?.message).trim()
      if (answer) state.reply = answer
    }
  }

  /** The conversation rests: its review runs now, or right after the one in progress. */
  function sleep(bot, parent, state) {
    clearTimeout(state.sleepTimer)
    state.sleepTimer = null
    if (disposed || isOff(bot) || reviewDown(state) || !state.pending) return
    if (state.active) {
      state.again = true
      return
    }
    void review(shared.roster?.get?.(bot.id) ?? bot, ctx.agents?.get?.(state.sessionId) ?? parent, state)
  }

  /**
   * One of the bot's conversations stopped working after an exchange with the person: the exchange
   * waits for the review, which runs when the conversation rests (cadence.after with no new exchange)
   * or at once every cadence.every exchanges.
   */
  function idle(bot, parent) {
    if (!owns(bot, parent.id) || isOff(bot)) return
    const state = stateOf(bot, parent.id)
    if (!state.person || !state.reply) return
    state.exchanges.push(`Pessoa: ${clip(state.person)}\nBot: ${clip(state.reply)}`)
    if (state.exchanges.length > KEPT_EXCHANGES) state.exchanges.shift()
    // A correction the bot did not take up in this reply gets one more line (board.js, `answered`).
    boards.answered(bot.id, parent.id, state.reply, state.falas)
    // The conversation's line count: the technique on the board records how many lines ago it was written.
    state.falas++
    const tasked = state.tasked
    Object.assign(state, { person: '', reply: '', tasked: false })
    // Never more waiting than the exchanges kept: while the brain rests, the oldest leave unreviewed.
    state.pending = Math.min(state.pending + 1, state.exchanges.length)
    if (disposed || reviewDown(state)) return
    // The line that handed off a task does not bring the review forward: the task covers its subject,
    // and the review sees the line with the others when the conversation rests (accumulation review, 2026-11-03).
    if (!tasked && state.pending >= cadence.every) return sleep(bot, parent, state)
    clearTimeout(state.sleepTimer)
    state.sleepTimer = setTimeout(() => sleep(bot, parent, state), cadence.after)
    // The timer does not keep the process open (the Harness shutting down, or a test finishing).
    state.sleepTimer.unref?.()
  }

  /** What enters the bot's conversation context: the notes, the tasks in progress and, if applicable, how the brain is doing. */
  function contextFor(bot, sessionId = bot.sessionId) {
    // Off: no board, which nobody keeps up to date now. The bot is told, so it does not hand tasks over
    // and can explain if asked; a task already running still delivers its result.
    if (isOff(bot)) {
      const running = list(bot).filter((run) => run.sessionId === sessionId)
      return [
        'Seu cérebro está desligado, por escolha da pessoa: não há revisão nem tarefas do cérebro agora. Responda e faça as tarefas por conta própria, com as suas ferramentas, sem comentar isso. Se a pessoa perguntar, diga que ela liga o cérebro de novo na aba "Cérebro" desta conversa.',
        ...(running.length ? [`Tarefas que você já tinha passado ao cérebro e ainda estão em andamento (o resultado chega sozinho): ${running.map((run) => `"${run.task.slice(0, 120)}"`).join('; ')}.`] : []),
      ].join('\n')
    }
    const found = states.get(sessionId)
    const state = found?.botId === bot.id ? found : undefined
    // The bot sees the board now: a correction counts its line from here (board.js, `seen`).
    boards.seen(bot.id, sessionId, state?.falas)
    const lines = boardForBot(boards.notes(bot.id, sessionId), state?.falas)
    // Check in the test Harness (2026-11-03): without seeing what it had already asked for, a bot sent
    // a follow-up request for the same comparison while the first was still running, and tried a fourth.
    // Only this conversation's: another conversation's tasks are another subject.
    const pending = list(bot).filter((run) => run.sessionId === sessionId)
    if (pending.length) {
      lines.push(`Tarefas que você já passou ao cérebro e ainda estão em andamento (o resultado chega sozinho; não peça de novo o mesmo assunto): ${pending.map((run) => `"${run.task.slice(0, 120)}"`).join('; ')}.`)
    }
    const health = healths.get(bot.id)
    const reviewHealth = reviewHealths.get(bot.id)
    if (resting(health)) lines.push(`Seu cérebro está fora agora (${health.reason}). Responda e faça as tarefas por conta própria, com as suas ferramentas, como sempre.`)
    else if (state?.modelNote) lines.push(state.modelNote)
    // The review is background work: the bot only needs to know so it can explain if asked.
    if (resting(reviewHealth)) lines.push(`A revisão de memória do seu cérebro está parada agora (${reviewHealth.reason}). As tarefas que você passa ao cérebro seguem funcionando. Se a pessoa perguntar, explique em palavras simples e sugira escolher outro modelo para o cérebro nos ajustes do bot.`)
    return lines.join('\n')
  }

  /** The tools a task child gets in its scope: the bot's board and memory. */
  function childTools(run) {
    const bot = () => {
      const found = shared.roster?.get(run.botId)
      if (!found) throw new Error('O bot deste cérebro não existe mais.')
      return found
    }
    // A child writes only while its conversation is still the bot's (a board belongs to one conversation only).
    const sameConversation = () => owns(bot(), run.sessionId)
    const specs = brainToolSpecs({ boards, memory: () => shared.memory, owner: bot, sessionId: run.sessionId, state: run.state, same: sameConversation })
    return specs.map((spec) => defineTool({ name: spec.name, description: spec.description, parameters: spec.parameters, output: text, execute: (args) => spec.run(args) }))
  }

  /**
   * An agent was born: if it is a reserved task, it gets its own prompt and the board and
   * memory tools. A failure here refuses the child, and the conversation goes on alone (decision 18).
   */
  function setupChild(agent) {
    const run = expecting.get(agent?.id)
    if (!run) return
    const scope = agent.ctx
    // The section needs a numeric order even though it is complete (stage B2: without it, the Harness refused the child).
    scope.systemPrompt.section({ name: 'open-bots:cerebro-identidade', order: 0, complete: true, interpolate: false, text: () => identity() })
    for (const tool of childTools(run)) scope.tools.register(tool)
  }

  /** Opens a requested task, with the result's destination; returns the child id as soon as it is born. */
  async function start(bot, parent, task, signal, para = 'contar') {
    if (isOff(bot)) throw new Error('O cérebro está desligado, por escolha da pessoa. Faça a tarefa por conta própria, com as suas ferramentas.')
    if (list(bot).length >= BRAIN_LIMIT) {
      throw new Error(`Você já tem ${BRAIN_LIMIT} tarefas no cérebro. Espere uma terminar ou cancele uma com cerebro_cancelar.`)
    }
    const state = stateOf(bot, parent.id)
    const options = await chooseModel(bot, state, signal)
    const destination = para === 'usar' ? 'para usar: material de condução para o bot, nunca contado à pessoa' : 'para contar: a pessoa pediu este dado'
    const prompt = `O bot: ${describeBot(bot)}\n\nTarefa (${destination}): ${task}`
    const run = await launch({ kind: 'tarefa', bot, parent, task, para, signal, prompt, options })
    // The line that asked for the task is not reviewed now (idle): the task already covers its subject.
    state.tasked = true
    return run.childId
  }

  async function cancel(bot, childId) {
    const run = runs.get(childId)
    if (!run || run.botId !== bot.id || run.kind !== 'tarefa') return false
    // It is already aborted; failing to release does not undo the cancellation.
    await stop(run).catch((error) => warn(`o cérebro ${childId} parou, mas não foi liberado: ${error?.message ?? error}`))
    log(bot.id, taskEntry({ sessionId: run.sessionId, task: run.task, para: run.para, state: 'canceled', ms: Date.now() - run.startedAt }))
    return true
  }

  /** The bot's requested tasks in progress. */
  function list(bot) {
    return [...runs.values()].filter((run) => run.botId === bot.id && run.kind === 'tarefa')
  }

  /**
   * Whether the bot's brain is doing something now: a review or a requested task, in any of its
   * conversations. The interface shows a brain icon only then (maintainer, 2026-11-11; docs/brain.md).
   */
  function working(botId) {
    if ([...runs.values()].some((run) => run.botId === botId)) return true
    return [...states.values()].some((state) => state.botId === botId && state.active)
  }

  /**
   * What the bot's brain is doing now, for the "Cérebro" tab of one of its conversations: whether it works,
   * how many of that conversation's exchanges wait for a review, the tasks running, and until when a part
   * of it rests after failing, with the reason (null when it does not).
   */
  function status(bot, sessionId = bot.sessionId) {
    const state = states.get(sessionId)
    const mine = state?.botId === bot.id ? state : undefined
    const rest = (health) => (resting(health) ? { until: health.downUntil, reason: health.reason } : null)
    const off = isOff(bot)
    return {
      off,
      working: working(bot.id),
      reviewing: Boolean(mine?.active),
      pending: off ? 0 : (mine?.pending ?? 0),
      cadence: { every: cadence.every, afterMs: cadence.after },
      tasks: [...runs.values()].filter((run) => run.botId === bot.id).map((run) => ({ task: run.task, para: run.para, since: run.startedAt, here: run.sessionId === sessionId })),
      reviewRest: rest(reviewHealths.get(bot.id)),
      taskRest: rest(healths.get(bot.id)),
    }
  }

  /**
   * The person turned the bot's brain on or off. Off: what waited for a review in the bot's conversations
   * is let go, with its timers; a review or a task already running ends by itself. On: nothing to do, the
   * next exchange is heard again.
   */
  function switched(bot) {
    if (!isOff(bot)) return
    for (const state of states.values()) {
      if (state.botId !== bot.id) continue
      clearTimeout(state.sleepTimer)
      Object.assign(state, { sleepTimer: null, exchanges: [], pending: 0, again: false, person: '', reply: '', tasked: false })
    }
  }

  // The interface waits on shared.pulse; the brain bumps it when a bot's "working" flips. A light
  // in-process check once a second: the moments it flips are spread over the reviews and the tasks, and one check is simpler and safer than a bump at each of them. The same check lets go of the
  // conversations that are no longer a bot's (archived, or the bot removed).
  let lastWorking = ''
  const watcher = setInterval(() => {
    if (shared.roster) {
      for (const botId of new Set([...states.values()].map((state) => state.botId))) {
        const bot = shared.roster.get(botId)
        if (bot) prune(bot)
        else for (const [sessionId, state] of states) if (state.botId === botId) forget(sessionId, state)
      }
    }
    const botIds = new Set([...states.values()].map((state) => state.botId))
    for (const run of runs.values()) botIds.add(run.botId)
    const now = [...botIds].filter((botId) => working(botId)).sort().join(',')
    if (now === lastWorking) return
    lastWorking = now
    shared.pulse?.bump()
  }, 1000)
  watcher.unref?.()

  function disposeAll() {
    disposed = true
    clearInterval(watcher)
    halt.abort()
    for (const run of runs.values()) stop(run).catch(() => {})
    for (const state of states.values()) clearTimeout(state.sleepTimer)
    runs.clear()
    expecting.clear()
    boards.clear()
  }

  return { start, cancel, list, disposeAll, setupChild, heard, idle, contextFor, working, status, switched, isDown: (bot) => resting(healths.get(bot.id)), boards }
}

/** The calling bot, with the brain up. */
function brainCaller(shared, exec) {
  const bot = callerOf(shared, exec)
  if (!shared.brain) throw new Error('O cérebro está indisponível agora. Faça a tarefa por conta própria, com as suas ferramentas.')
  return bot
}

/** Hands a task to the brain and returns a receipt right away. */
export function brainTask(shared) {
  return defineTool({
    name: 'cerebro_tarefa',
    description:
      'Manda uma tarefa ao seu cérebro, que pesquisa e trabalha em segundo plano e nunca fala com a pessoa. Use para trabalho longo ou de várias etapas que ainda não está nas suas notas (o que você resolve rápido, resolva com as suas ferramentas), e para buscar técnica do seu ofício que ajude a conduzir a conversa. Devolve um recibo na hora; o resultado chega nesta conversa depois.',
    parameters: {
      tarefa: { type: 'string', required: true, description: 'O pedido completo, com o que a pessoa quer saber ou fazer: o cérebro não vê esta conversa inteira.' },
      para: {
        type: 'string',
        enum: TASK_DESTINATIONS,
        description: '"contar" (padrão): a pessoa pediu um dado e vai ouvir o resultado. "usar": material só para você conduzir a conversa (técnica, exercício, abordagem), que a pessoa nunca ouve.',
      },
    },
    output: text,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const bot = brainCaller(shared, exec)
      const task = String(args.tarefa ?? '').trim()
      if (!task) throw new Error('Diga a tarefa.')
      if (task.length > TASK_LIMIT) throw new Error(`A tarefa passa de ${TASK_LIMIT} caracteres; resuma o pedido.`)
      // Decision 18: with the brain out, the conversation does things as before, with no error for the person.
      if (shared.brain.isDown(bot)) return 'Seu cérebro está fora agora. Faça a tarefa por conta própria, com as suas ferramentas, como sempre.'
      const para = args.para === 'usar' ? 'usar' : 'contar'
      const id = await shared.brain.start(bot, exec.agent, task, exec.signal, para)
      // Leak fix (0.0.24): the receipt told the bot to announce it ("tell the person you will go
      // look"), and the bot talked about the brain. Now it only says what applies to each destination.
      if (para === 'usar') return `Tarefa em andamento (id ${id}); o material chega nesta conversa, só para você. Siga a conversa normalmente, sem anunciar nada.`
      return `Tarefa em andamento (id ${id}); o resultado chega nesta conversa. Se a pessoa estiver esperando, diga do seu jeito que vai ver, sem falar em cérebro. Não conte resultado nenhum antes de ele chegar.`
    },
  })
}

/** Stops a brain task that has not finished yet. */
export function brainCancel(shared) {
  return defineTool({
    name: 'cerebro_cancelar',
    description: 'Para uma tarefa do seu cérebro que ainda não terminou, quando a pessoa pedir para parar ou mudar o pedido.',
    parameters: {
      id: { type: 'string', required: true, description: 'O id do recibo da tarefa.' },
    },
    output: text,
    async execute(args, exec) {
      const bot = brainCaller(shared, exec)
      return (await shared.brain.cancel(bot, String(args.id ?? '').trim())) ? 'Tarefa cancelada.' : 'Não há tarefa em andamento com esse id.'
    },
  })
}

export function apply(ctx, config, shared) {
  shared.brain = createBrain(ctx, config, shared)
  const tools = [brainTask(shared), brainCancel(shared)]
  ctx.effect(() => ctx.on('agent/created', ({ agent }) => shared.brain?.setupChild(agent)), 'dsh-open-bots: identidade do cérebro')
  ctx.effect(
    () =>
      shared.scopes.use((agent) => {
        const botOf = () => shared.roster?.bySession(agent.id)
        const undo = tools.map((tool) => agent.ctx.tools.register(tool))
        undo.push(
          agent.ctx.systemPrompt.context({
            name: BOARD_CONTEXT,
            order: BOARD_CONTEXT_ORDER,
            interpolate: false,
            text: () => {
              const bot = botOf()
              return bot ? (shared.brain?.contextFor(bot, agent.id) ?? '') : ''
            },
          }),
        )
        // The scope also receives the sessions it opened, such as the brains themselves: only the bot's conversation counts.
        undo.push(
          agent.ctx.on('session/event', (session, event) => {
            const bot = botOf()
            if (bot && session?.id === agent.id) shared.brain?.heard(bot, event, agent.id)
          }),
        )
        undo.push(
          agent.ctx.on('agent/status', ({ agent: changed, status }) => {
            const bot = botOf()
            if (bot && status === 'idle' && changed?.id === agent.id) shared.brain?.idle(bot, agent)
          }),
        )
        return () => undo.forEach((dispose) => dispose?.())
      }),
    'dsh-open-bots: cérebro na conversa do bot',
  )
  ctx.effect(
    () => () => {
      shared.brain?.disposeAll()
      shared.brain = undefined
    },
    'dsh-open-bots: cérebros em andamento',
  )
}
