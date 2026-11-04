// The bot's brain (docs/brain.md): a hidden subagent that follows the bot's conversation, gets
// ahead on what will be useful and feeds the conversation through a board of notes, without ever
// talking to the person. Two ways of working:
// - active: on each exchange between the person and the bot, a short triage, with no session, says
//   whether there is anything to get ahead on; only then is the brain born, with the exchange, the
//   memory, the board and the searches already done, and it searches and writes notes, which enter
//   the conversation's context before each model step (decisions 12 to 16; the triage came out of
//   the accumulation review, 2026-11-03). It stays: the following exchanges reach it through the
//   aguardar_troca tool, with no triage (the resident brain, 0.0.27);
// - requested task: the conversation calls cerebro_tarefa, gets a receipt right away, and the result
//   comes back as a message with its own source (stage B).
//
// The brain is born through the official path (ctx.subagents.startActivation, spawn provider), with
// the id reserved by the plugin: at birth (agent/created) it gets its own prompt as a complete
// section of its scope and its tools restricted to search and reading, plus those of the board and
// the memory. Nothing shows up in the Harness mode picker (decision 19).
//
// The model is the brain's one from the roster, the one from the `cerebro` setting (trial) or, with
// neither, the bot's (decision 17). The brain is a bonus (decision 18): a model that does not answer
// falls back to the bot's; two failures in a row leave the brain out for 10 minutes, and the
// conversation does everything as before. Delivery belongs to the plugin ('caller' delivery): with
// 'parent', the Harness notice is lost if the bot's conversation is reopened in the middle
// (notifySettlement in dsh-subagent 0.2.1-rc.3).
import { randomUUID } from 'node:crypto'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createBoards, renderNotes } from './board.js'
import { liveAgent } from './live.js'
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
export const ACTIVE_TIME_LIMIT = 120_000
export const TASK_TIME_LIMIT = 300_000
/** Search budget per conversation, which the brain sees; the ceiling only holds back a loop. */
export const SEARCH_BUDGET = 15
export const SEARCH_CEILING = 25
export const SEARCHES_PER_RUN = { ativo: 3, tarefa: 8 }
/** Pages opened per job: in stage B2, one task opened 25 and spent 116 thousand input tokens. */
export const FETCHES_PER_RUN = { ativo: 4, tarefa: 15 }
/**
 * The triage answers with one word, but the model may reason first, even at the lowest effort;
 * the time limit holds back a stalled provider.
 */
export const TRIAGE_TIME_LIMIT = 20_000
export const TRIAGE_TOKENS = 2000
export const TRIAGE_KIND = 'open-bots-triagem'
/**
 * The resident brain (0.0.27): one child per bot conversation. When it finishes what fits in one
 * exchange, it calls aguardar_troca, which returns the next exchange when it arrives. The wait
 * happens inside the tool, not with the child stopped: in dsh-subagent 0.2.1-rc.3, a child that
 * stops is released on its own (watchLocalSettlement), and one that is resumed later (sendMessage,
 * coldResume) notifies the bot's conversation when it finishes (notifySettlement with 'parent'
 * delivery), which would wake it up. It is renewed after this many exchanges (its context does not
 * grow forever) or this much time without an exchange; the next one is born through the triage,
 * with the board and the memory that were left.
 */
export const RESIDENT_MESSAGES = 30
export const RESIDENT_IDLE_MS = 20 * 60_000
export const WAIT_TOOL = 'aguardar_troca'
/** What aguardar_troca returns when the resident leaves. */
const RESIDENT_END = 'Encerre agora: responda só "fim", sem chamar ferramenta. Outro cérebro segue a conversa.'
/** Decision 18: two failures in a row leave the brain out for 10 minutes. */
export const FAILURES_TO_PAUSE = 2
export const PAUSE_MS = 10 * 60_000
/**
 * Search and reading, and nothing that touches anything outside the bot (decision 15). The active one
 * only searches and reads pages (in stage B2 it looked for files for no reason); the requested task
 * also reads files and images.
 */
export const BRAIN_TOOLS = {
  ativo: ['web_search', 'web_fetch'],
  tarefa: ['web_search', 'web_fetch', 'read', 'glob', 'grep', 'read_image', 'structured_output'],
}
export const SEARCH_TOOL = 'web_search'
export const FETCH_TOOL = 'web_fetch'
/** Everything each brain may call: search and reading, its own tools, and the PTC mode transport; the active one also waits for the next exchange. */
const BRAIN_ALLOWED = Object.fromEntries(
  Object.entries(BRAIN_TOOLS).map(([kind, tools]) => [kind, new Set([...tools, 'nota_escrever', 'conducao_escrever', 'nota_apagar', 'memoria_gravar', 'run_code', ...(kind === 'ativo' ? [WAIT_TOOL] : [])])]),
)
const RECENT_EXCHANGES = 3
const KEPT_EXCHANGES = 10
const EXCHANGE_CHARS = 1500
const BOARD_HEADER = 'Anotações de bastidor (o que você já apurou; use quando a pessoa tocar no assunto, sem dizer de onde veio):'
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

// Stage A2, second round: with this wording, DeepSeek and Nemotron passed the same test scripts.
/** When to research and what to record: the same criteria in the active brain and in the triage. */
const RESEARCH_WHEN =
  'quando a pessoa contou um plano com data, uma viagem, uma compra que está decidindo, um compromisso, ou fez uma pergunta que pede dado atual. Humor, cansaço, gosto, comentário solto e conversa de passatempo não pedem pesquisa. Exemplos: "vou para Recife mês que vem" pede a previsão e o que fazer lá; "comprei um tênis novo hoje" não pede nada; "tô em dúvida entre dois notebooks, o X e o Y" pede o preço e a ficha dos dois; "que dia lindo" não pede nada.'
const MEMORY_WHAT =
  'o fato sobre a pessoa que vale além desta conversa (preferência, fato da vida, decisão que ela tomou, compromisso com data) e que ainda não está na memória. "Vai a Curitiba no sábado" é compromisso; "quer jantar num lugar bom lá" é detalhe do mesmo plano e não se grava à parte. Não grave o passageiro, a vontade do momento, nem o que você pesquisou.'

/** The roles that lead the person: the same in the brain and in the triage. */
const CONDUCT_ROLES = 'terapeuta, professor, treinador, mentor'

/** When the brain leaves a conduct technique (leak fix, 0.0.24). */
const CONDUCT_WHEN =
  `quando o bot está num papel de conduzir a pessoa (${CONDUCT_ROLES}), pelo cadastro ou porque a pessoa pediu na conversa, e a troca pede uma técnica do ofício que ainda não está no quadro: a abordagem para o que a pessoa trouxe, o exercício certo para o nível dela, o cuidado com um sinal que apareceu. A técnica segue a abordagem do bot, como o papel dele a descreve (de uma psicanalista, técnica da psicanálise; não traga técnica de outra escola). A técnica que já está no quadro vale até a conversa mudar de rumo; não é preciso uma nova a cada fala. A condução também é ritmo: se o bot vem só perguntando, a técnica do momento é devolver o que entendeu, explicar ou propor. Uma queixa da pessoa sobre o jeito do bot pede ajuste (perguntar o que ajudaria e mudar), não a interpretação da queixa. Ajuste de voz, como volume ou velocidade da fala, ou um pedido de repetir, não é técnica do ofício. Bot de companhia ou de ajuda geral, sem esse papel, não pede condução.`

/**
 * The same criterion, trimmed down, for the triage: the brain's caveats (approach, conversation
 * adjustment) say how to write the note, not whether there is work to do. Measured on 2026-11-03
 * with the lines of a therapy test session, with empty memory, one call per model and case
 * (Nemotron varies from one call to the next):
 * - with the brain's caveats, Nemotron wavered and, on 2 of 4 lines, spent the 2,000 tokens
 *   thinking, without answering;
 * - trimmed down, without saying that the board's technique already covers the subject, DeepSeek
 *   did not answer in the case where it did (8,598 characters of thinking), and the brain would be
 *   born for nothing;
 * - with the short sentence about the board's technique, both got the 5 cases right (no, yes, yes,
 *   yes, no).
 */
const CONDUCT_TRIAGE =
  `o bot está num papel de conduzir a pessoa (${CONDUCT_ROLES}) e a troca trouxe algo novo para trabalhar, como um pensamento, uma emoção, uma dificuldade, um erro ou uma dúvida, que ainda não tem técnica no quadro. Se uma técnica do quadro já serve ao que a pessoa trouxe, não há o que fazer.`

const SHARED_RULES = [
  'Notas: uma por assunto. Fato apurado vai com nota_escrever (assunto, fato com os números exatos, fonte); o que a busca não trouxer não entra. Técnica do ofício do bot vai com conducao_escrever (a técnica, quando usar, como aplicar em intenção e princípio, fonte quando houver); nunca escreva a fala pronta, porque o bot fala com as palavras dele. Ela pode vir do que você já sabe do ofício, sem busca, e é para o bot aplicar, nunca para contar. Nenhuma nota é ordem sobre o andamento da conversa (o que já foi perguntado, quantas vezes, o que falta). Cada nota substitui a do mesmo assunto; apague com nota_apagar a de um assunto que saiu da conversa.',
  `Memória: grave com memoria_gravar ${MEMORY_WHAT}`,
  'Sem pedido, você só lê, pesquisa, escreve notas e grava na memória do bot. Nada que mexa fora disso (arquivo, mensagem, conta, crédito).',
]

const ACTIVE_RULES = [
  // The resident brain (0.0.27): in a therapy test session, a new brain on every line wrote a tiny
  // technique for each line; one that follows the whole conversation remembers what it already wrote.
  `Você acompanha a conversa inteira. Ao terminar o que couber em cada troca, chame ${WAIT_TOOL} com o número da última fala que recebeu: a troca seguinte chega como resposta dela, com o quadro de agora. Na maioria das falas não há nada a fazer. Você lembra o que já escreveu: a condução muda quando a conversa vira (um assunto novo, uma resistência, uma queixa, um pedido diferente), não a cada fala.`,
  'A cada troca nova, faça só o que couber:',
  `1. Adiantar: pesquise só o que serve ao assunto em andamento, ${RESEARCH_WHEN}`,
  `2. Conduzir: deixe uma nota de condução ${CONDUCT_WHEN}`,
  '3. Antes de buscar ou escrever, confira o quadro e as buscas já feitas: não repita o que já está lá. Sem novidade, deixe o quadro como está.',
  ...SHARED_RULES.map((rule, index) => `${index + 4}. ${rule}`),
  `Você tem um orçamento de buscas por conversa, que aparece na entrada. Se não houver nada a fazer, chame ${WAIT_TOOL} sem usar outra ferramenta. Quando ${WAIT_TOOL} disser para encerrar, responda só "fim".`,
]

const TASK_RULES = [
  'A conversa do bot pediu uma tarefa. Use as ferramentas que precisar. Não invente: se não achar o dado em até três tentativas, pare e devolva o estado "falhou" ou "parcial", dizendo o que faltou.',
  'Se a tarefa pedir algo que só a pessoa pode autorizar, não tente: devolva "precisa_autorizacao" e diga para quê.',
  'A tarefa diz o destino. "Para contar": a pessoa pediu um dado, e o resumo é o dado em si. "Para usar": é material para a condução do bot, que ele aplica sem contar; escreva cada técnica com conducao_escrever, e o resumo é a orientação para o bot, não para a pessoa.',
  ...SHARED_RULES,
  'Ao terminar, chame structured_output uma única vez com o resultado; uma resposta em texto não conta como resultado.',
]

/** The brain's whole prompt, in place of the coding-agent one it would inherit. */
export function identity(kind) {
  return [
    `Você é o cérebro de um bot. Acompanha a conversa entre o bot e a pessoa, mas nunca fala com ela: o que você apura chega ao bot por um quadro de notas que ele lê antes de cada resposta. Hoje é ${today()}.`,
    ...(kind === 'tarefa' ? TASK_RULES : ACTIVE_RULES),
  ].join('\n\n')
}

/** What the triage asks the model, with the same input as the active brain. */
export function triageRules() {
  return [
    `Você faz a triagem do cérebro de um bot. O cérebro acompanha a conversa entre o bot e a pessoa, sem falar com ela, e só trabalha quando há o que fazer. Hoje é ${today()}.`,
    'Responda "sim" se a troca nova pede ao menos uma destas coisas, e "não" se não pede nenhuma:',
    `- pesquisar o que serve ao assunto em andamento e ainda não está no quadro nem nas buscas já feitas, ${RESEARCH_WHEN}`,
    `- gravar na memória ${MEMORY_WHAT}`,
    `- conduzir: ${CONDUCT_TRIAGE}`,
    'Responda só "sim" ou "não".',
  ].join('\n\n')
}

/** "sim" or "não" in the triage answer, whichever comes first; with neither, or in doubt, undefined. */
export function triageAnswer(text) {
  const plain = String(text ?? '')
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ')
    .toLowerCase()
  if (/n[ãa]o (sei|tenho certeza)|talvez/u.test(plain)) return undefined
  const match = /(?<!\p{L})(sim|n[ãa]o)(?!\p{L})/u.exec(plain)
  return match ? match[1] === 'sim' : undefined
}

// Stage B: after a "falhou", the conversation redid the work with its own tools. Each state tells
// the bot what to do, depending on the destination; nothing says to talk about the brain (leak
// fix, 0.0.24).
const NEXT_STEP = {
  contar: {
    pronto: 'Conte à pessoa com as suas palavras, como algo que você foi ver, sem mudar nomes, números e datas.',
    parcial: 'Conte à pessoa o que achou e o que faltou, com as suas palavras, sem mudar nomes, números e datas.',
    falhou: 'Explique à pessoa em palavras simples que não conseguiu ver agora, sem tentar fazer a tarefa você mesmo, e pergunte se ela quer tentar de outro jeito.',
    precisa_autorizacao: 'Pergunte à pessoa se ela autoriza; com o sim, passe a tarefa de novo dizendo que está autorizada.',
  },
  usar: {
    pronto: 'É só para você: aplique na condução quando servir, do seu jeito, sem contar à pessoa nem dizer de onde veio.',
    parcial: 'É só para você: aplique o que servir, sem contar à pessoa nem dizer de onde veio.',
    falhou: 'Siga a conversa com o que você já sabe, sem comentar com a pessoa.',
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

/** The roster description goes to every triage and every brain: only the beginning. */
const DESCRIPTION_CHARS = 300

/** Who the bot is, from the roster: the brain and the triage need its role to know whether there is conduct work. */
const describeBot = (bot) =>
  [`${bot.name}${bot.title ? `, ${bot.title}` : ''}`, bot.role ? `Papel: ${bot.role}` : '', bot.metodo ? `Método: ${String(bot.metodo).slice(0, DESCRIPTION_CHARS)}` : '', String(bot.description ?? '').slice(0, DESCRIPTION_CHARS)]
    .map((part) => String(part).trim().replace(/\.$/, ''))
    .filter(Boolean)
    .join('. ')

const clip = (value) => {
  const said = String(value ?? '').replace(/\s+/g, ' ').trim()
  return said.length > EXCHANGE_CHARS ? `${said.slice(0, EXCHANGE_CHARS - 1)}…` : said
}

export function createBrain(ctx, config, shared) {
  /** Brains in progress, both kinds: child id → run. */
  const runs = new Map()
  /** Reserved ids that are yet to be born: agent/created recognizes them. */
  const expecting = new Map()
  /** State of each bot: the conversation, the exchanges, the searches, the active brain and its health. */
  const states = new Map()
  const boards = createBoards()
  const warn = shared.warn ?? (() => {})
  let disposed = false
  /** Stops the triages in progress when the module is unmounted. */
  const halt = new AbortController()

  function stateOf(bot) {
    let state = states.get(bot.id)
    if (!state) {
      state = { sessionId: bot.sessionId, exchanges: [], searches: [], active: null, again: false, health: { failures: 0, downUntil: 0, reason: '' }, modelNote: '', person: '', reply: '', tasked: false, route: null, falas: 0, resident: null, unsent: [] }
      states.set(bot.id, state)
    }
    // New conversation: exchanges and searches start over (the board too, in boards).
    if (state.sessionId !== bot.sessionId) {
      // The previous conversation's resident leaves with it: its board belongs to another conversation.
      dismiss(state)
      Object.assign(state, { sessionId: bot.sessionId, exchanges: [], searches: [], again: false, person: '', reply: '', tasked: false, falas: 0, unsent: [] })
    }
    return state
  }

  const isDown = (state) => Boolean(state && state.health.downUntil > Date.now())

  function healthy(state) {
    state.health = { failures: 0, downUntil: 0, reason: '' }
  }

  /** One more failure in a row; `triage` marks the triage's own, which clears when the triage answers again. */
  function failed(state, bot, reason, { triage = false } = {}) {
    const health = state.health
    health.failures++
    health.reason = reason
    health.triage = triage
    if (health.failures >= FAILURES_TO_PAUSE && !isDown(state)) {
      health.downUntil = Date.now() + PAUSE_MS
      warn(`o cérebro de ${bot.name} está fora por ${PAUSE_MS / 60_000} minutos, depois de ${health.failures} falhas: ${reason}`)
    }
  }

  /** Decision 19: a chosen model that does not answer falls back to the bot's, with a note for the bot. */
  async function chooseModel(bot, state, signal) {
    const options = brainOptionsFor(bot, config)
    if (!options) return undefined
    try {
      await ctx.llm.resolveCallConfig(options, signal)
      state.modelNote = ''
      return options
    } catch (error) {
      const reason = String(error?.message ?? error)
      const note = `O modelo escolhido para o seu cérebro (${label(options)}) não respondeu agora (${reason}); por enquanto ele usa o seu modelo.`
      // One warning per reason, not one per exchange: the panel list keeps only the last 20.
      if (note !== state.modelNote) warn(`o cérebro de ${bot.name} usa o modelo do bot: ${label(options)} não respondeu (${reason})`)
      state.modelNote = note
      return undefined
    }
  }

  // The result of a task goes to the bot's current conversation, which has its persona, memory and
  // tools (review of 2026-11-02). The message carries the task and says when it came from an
  // earlier conversation.
  async function deliver(run, result) {
    const bot = shared.roster?.get(run.botId)
    if (!bot) return warn(`o cérebro terminou, mas o bot ${run.botId} não existe mais`)
    const agent = await liveAgent(ctx, bot)
    const content = resultMessage(run.task, result, { earlier: bot.sessionId !== run.sessionId, para: run.para })
    const source = { kind: SOURCE_KIND, form: 'notice', summary: boundContextSummary(`${run.para === 'usar' ? 'Material de condução' : 'Resultado da tarefa'}: ${run.task}`), senderSessionId: run.childId }
    agent.followup(createUserMessage({ content: [{ type: 'text', text: content }], source }))
  }

  // Leaves the list right away: a stopped brain does not count toward the limit, even before the result settles.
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
      if (result?.stopReason === 'completed') healthy(run.state)
      else failed(run.state, bot, run.timedOut ? 'passou do tempo' : [result?.stopReason ?? 'erro', result?.diagnostic].filter(Boolean).join(': '))
    }
    // Releasing gives the slot back (the Harness allows 8 per tree).
    run.activation.dispose().catch((error) => warn(`o cérebro ${run.childId} terminou, mas não foi liberado: ${error?.message ?? error}`))
    if (run.kind === 'ativo') {
      // A resident that stopped on its own (answered without waiting for the next exchange, or ran out
      // of time) leaves, and the exchanges that were waiting go through the triage. One that had
      // already left changes nothing.
      if (run.state.resident === run.resident) {
        detach(run.state)
        if (bot) release(bot, run.state)
      }
      return
    }
    try {
      await deliver(run, result)
    } catch (error) {
      warn(`o resultado do cérebro de ${run.botId} não chegou à conversa: ${error?.message ?? error}`)
    }
  }

  /** Opens a brain with the reserved id and the model already chosen; returns the run, or throws if the Harness refuses. */
  async function launch({ kind, bot, parent, prompt, task = '', para = 'contar', signal, options, resident }) {
    const state = stateOf(bot)
    // The conversation changed between the triage and here: the resident already left, and the child would be born an orphan.
    if (resident && state.resident !== resident) throw new Error('A conversa mudou antes de o cérebro nascer.')
    const controller = new AbortController()
    const childId = randomUUID()
    const run = { kind, childId, botId: bot.id, sessionId: parent.id, task, para, state, resident, searches: 0, startedAt: Date.now(), controller, canceled: false, timedOut: false, activation: null, timer: null }
    // The resident knows the child from now on: leaving in the middle of the birth also stops it.
    if (resident) resident.run = run
    expecting.set(childId, run)
    run.timer = setTimeout(() => {
      run.timedOut = true
      controller.abort()
    }, kind === 'ativo' ? ACTIVE_TIME_LIMIT : TASK_TIME_LIMIT)
    // The time limit does not keep the process open (the Harness shutting down, or a test finishing).
    run.timer.unref?.()
    try {
      run.activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: kind === 'ativo' ? 'Cérebro acompanhando a conversa' : task.slice(0, 80),
        childId,
        request: {
          prompt: [{ type: 'text', text: prompt }],
          parent,
          signal: controller.signal,
          ...(kind === 'tarefa' ? { outputSchema: RESULT_SCHEMA } : {}),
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
    // The module was unmounted, or the resident left, while the brain was being born: nobody delivers the result anymore.
    if (disposed || run.canceled) {
      await stop(run).catch(() => {})
      throw new Error('O cérebro foi desligado. Tente de novo em instantes.')
    }
    runs.set(childId, run)
    void settle(run)
    return run
  }

  /** The memory the brain sees, without marking the facts as delivered to the conversation. */
  const memoryOf = (bot) => shared.memory?.contextFor?.(bot.sessionId, { peek: true }) || '(nada guardado)'

  /** What the active brain and the triage receive: the bot's role, memory, board, searches done, recent exchanges and the new one. */
  function activePrompt(bot, state) {
    const notes = boards.notes(bot.id, bot.sessionId)
    const facts = renderNotes(notes)
    const conduct = renderNotes(notes, 'conducao', { now: state.falas })
    const searches = state.searches.length ? state.searches.map((query) => `"${query}"`).join('; ') : 'nenhuma'
    const [latest, ...older] = [...state.exchanges].reverse()
    const recent = older.slice(0, RECENT_EXCHANGES).reverse()
    return [
      `O bot: ${describeBot(bot)}`,
      `Memória da pessoa:\n${memoryOf(bot)}`,
      `Quadro atual:\n${facts || '(sem fatos)'}${conduct ? `\nCondução:\n${conduct}` : ''}`,
      `Buscas já feitas nesta conversa: ${searches}. Restam ${Math.max(SEARCH_BUDGET - state.searches.length, 0)} de ${SEARCH_BUDGET}.`,
      ...(recent.length ? [`Conversa recente:\n${recent.join('\n\n')}`] : []),
      `Troca nova (fala ${state.falas}):\n${latest}`,
    ].join('\n\n')
  }

  /**
   * The triage (accumulation review, 2026-11-03): a short model call, with no session and no
   * child, at the lowest reasoning the model has, says whether the exchange calls for brain work. In
   * a real conversation, 7 of 9 brains only answered "nothing to do" and stayed on the list forever.
   * With no known model, or with an answer that says neither yes nor no, the brain is born and
   * decides on its own.
   */
  async function triage(route, prompt) {
    if (!route?.provider || !route?.model) return true
    const signal = AbortSignal.any([AbortSignal.timeout(TRIAGE_TIME_LIMIT), halt.signal])
    const call = await ctx.llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: TRIAGE_TOKENS }, signal, (controls, model) => {
      const lowest = model?.reasoning?.efforts?.[0]?.id
      return lowest ? { ...controls, reasoningEffort: lowest } : controls
    })
    const message = createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: TRIAGE_KIND } })
    let said = ''
    let finish
    for await (const chunk of call.stream({ ...call.config, system: triageRules(), messages: [message], signal })) {
      if (chunk.type === 'text-delta') said += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    if (finish?.kind === 'error' || finish?.kind === 'aborted') throw new Error(`a triagem falhou: ${finish.failure?.message ?? finish.kind}`)
    return triageAnswer(said) ?? true
  }

  /** The active brain's place is freed; the exchange that arrived in the middle goes now, through the triage. */
  function release(bot, state, parent) {
    state.active = null
    // With no resident, the exchanges that were waiting are already in the next triage's recent
    // conversation; the task's exchange alone does not open a brain.
    if (!state.resident && state.unsent.length) {
      if (state.unsent.some((entry) => !entry.tasked)) state.again = true
      state.unsent = []
    }
    if (!state.again || disposed) return
    state.again = false
    const live = ctx.agents?.get?.(bot.sessionId) ?? parent
    if (live) observe(bot, live)
  }

  /** Takes the resident out of the state; its wait, if any, ends with the notice to finish. */
  function detach(state) {
    const resident = state.resident
    state.resident = null
    clearTimeout(resident.idleTimer)
    resident.waiting?.(RESIDENT_END)
    resident.waiting = null
    return resident
  }

  /**
   * The resident leaves. With `now` (the conversation changed, the module left, the brain is out),
   * the child stops right away; without it, it finishes on reading the notice, and is stopped at the
   * time limit if it does not.
   */
  function dismiss(state, { now = true } = {}) {
    if (!state?.resident) return
    const run = detach(state).run
    if (!run || run.canceled) return
    if (now) {
      stop(run).catch((error) => warn(`o cérebro ${run.childId} saiu, mas não foi liberado: ${error?.message ?? error}`))
      return
    }
    clearTimeout(run.timer)
    run.timer = setTimeout(() => stop(run).catch(() => {}), ACTIVE_TIME_LIMIT)
    run.timer.unref?.()
  }

  /** The short message of each exchange to the resident: the new lines, the board, the searches and the memory, if it changed. */
  function residentMessage(bot, state, entries) {
    const notes = boards.notes(bot.id, bot.sessionId)
    const facts = renderNotes(notes)
    const conduct = renderNotes(notes, 'conducao', { now: state.falas })
    const memory = memoryOf(bot)
    const changed = memory !== state.resident.memory
    state.resident.memory = memory
    const searches = state.searches.length ? state.searches.map((query) => `"${query}"`).join('; ') : 'nenhuma'
    const heading = entries.length > 1 ? `Trocas novas (falas ${entries[0].fala} a ${entries.at(-1).fala})` : `Troca nova (fala ${entries[0].fala})`
    return [
      `${heading}:\n${entries.map((entry) => `${entry.text}${entry.tasked ? '\n(Nesta troca o bot passou uma tarefa ao cérebro sobre o assunto: não pesquise o mesmo.)' : ''}`).join('\n\n')}`,
      `Quadro atual:\n${facts || '(sem fatos)'}${conduct ? `\nCondução:\n${conduct}` : ''}`,
      `Buscas já feitas nesta conversa: ${searches}. Restam ${Math.max(SEARCH_BUDGET - state.searches.length, 0)} de ${SEARCH_BUDGET}.`,
      ...(changed ? [`Memória da pessoa, que mudou:\n${memory}`] : []),
    ].join('\n\n')
  }

  /** Hands the resident the exchanges that were waiting. Each handoff is a job: the search and page limits and the time limit start over. */
  function hand(bot, state) {
    const resident = state.resident
    const run = resident.run
    const entries = state.unsent
    state.unsent = []
    resident.sent++
    Object.assign(run, { searches: 0, fetches: 0 })
    clearTimeout(run.timer)
    run.timer = setTimeout(() => {
      run.timedOut = true
      run.controller.abort()
    }, ACTIVE_TIME_LIMIT)
    run.timer.unref?.()
    return residentMessage(bot, state, entries)
  }

  /**
   * aguardar_troca: the resident finished what fit in the exchange. Returns the exchanges that were
   * waiting, or waits for the next one. After RESIDENT_MESSAGES exchanges, or RESIDENT_IDLE_MS with
   * none, it leaves, and the next one is born through the triage.
   */
  function next(run, signal) {
    const state = run.state
    const resident = run.resident
    // One that already left keeps its time limit to stop: calling again does not clear it.
    if (disposed || !resident || state.resident !== resident) return RESIDENT_END
    clearTimeout(run.timer)
    // Getting here means the exchange's work finished well.
    healthy(state)
    const bot = shared.roster?.get(run.botId)
    if (!bot || bot.sessionId !== run.sessionId || resident.sent >= RESIDENT_MESSAGES) {
      dismiss(state, { now: false })
      if (bot) release(bot, state)
      return RESIDENT_END
    }
    if (state.unsent.length) return hand(bot, state)
    // Two waits together (parallel calls): the earlier one returns right away, so the step is not left stuck.
    resident.waiting?.('Esta espera foi trocada por outra chamada de aguardar_troca; chame uma vez só.')
    clearTimeout(resident.idleTimer)
    return new Promise((resolve) => {
      resident.waiting = resolve
      resident.idleTimer = setTimeout(() => state.resident === resident && dismiss(state, { now: false }), RESIDENT_IDLE_MS)
      resident.idleTimer.unref?.()
      signal?.addEventListener(
        'abort',
        () => {
          // An interrupted wait does not stay up: the next exchange does not go to a call that has ended.
          if (resident.waiting === resolve) {
            resident.waiting = null
            clearTimeout(resident.idleTimer)
          }
          resolve(RESIDENT_END)
        },
        { once: true },
      )
    })
  }

  /** The active brain looks at the last exchange; with one still triaging or working, the next time goes along with it. */
  function observe(bot, parent) {
    const state = stateOf(bot)
    if (disposed || isDown(state) || !state.exchanges.length) return
    if (state.active) {
      state.again = true
      return
    }
    state.active = 'triando'
    void watch(bot, parent, state)
  }

  /** Triage and, on "sim", the active brain. */
  async function watch(bot, parent, state) {
    let options
    let prompt
    let worth
    try {
      options = await chooseModel(bot, state)
      prompt = activePrompt(bot, state)
      worth = await triage(options ?? state.route, prompt)
    } catch (error) {
      if (!disposed) failed(state, bot, String(error?.message ?? error), { triage: true })
      // The exchange that arrived in the middle is not lost; when out (two failures), observe stops on its own.
      return release(bot, state, parent)
    }
    // The triage answered: a failure that only it had had no longer counts as being in a row.
    if (state.health.triage) healthy(state)
    if (!worth || disposed) return release(bot, state, parent)
    state.active = 'nascendo'
    // The resident brain (0.0.27): it is born here and stays; the following exchanges go to it, with no triage.
    const resident = { run: null, sent: 0, memory: memoryOf(bot), waiting: null, idleTimer: null }
    state.resident = resident
    try {
      await launch({ kind: 'ativo', bot, parent, prompt, options, resident })
      // A brain that finished before getting here already freed the place in settle, and may have opened another triage.
      if (state.active === 'nascendo') state.active = null
    } catch (error) {
      // Being stopped mid-birth (the conversation changed, the module left) is not a brain failure,
      // and neither is a full slot (8 live children per tree, shared with team mode): it just is not
      // born this time.
      const halted = disposed || state.resident !== resident
      if (state.resident === resident) detach(state)
      if (!halted && error?.code !== 'ACTIVATION_LIMIT_REACHED') failed(state, bot, String(error?.message ?? error))
      release(bot, state, parent)
    }
  }

  /** A message of the bot's conversation went through the log (session/event). */
  function heard(bot, event) {
    const state = stateOf(bot)
    // The model the conversation used in the last request: with no brain model chosen, the triage uses the same.
    if (event?.type === 'request/header') {
      const route = event.data?.header?.config
      if (route?.provider && route?.model) state.route = { provider: route.provider, model: route.model }
      return
    }
    const said = personSaid(event)
    if (said) Object.assign(state, { person: said, reply: '', tasked: false })
    else if (event?.type === 'assistant/message' && state.person) {
      const answer = textOf(event.data?.message).trim()
      if (answer) state.reply = answer
    }
  }

  /** The bot's conversation stopped working: if there was an exchange with the person, the active brain looks. */
  function idle(bot, parent) {
    const state = stateOf(bot)
    if (!state.person || !state.reply || parent.id !== bot.sessionId) return
    const text = `Pessoa: ${clip(state.person)}\nBot: ${clip(state.reply)}`
    state.exchanges.push(text)
    if (state.exchanges.length > KEPT_EXCHANGES) state.exchanges.shift()
    // The conversation's line count: the technique on the board records how many lines ago it was written.
    state.falas++
    const tasked = state.tasked
    Object.assign(state, { person: '', reply: '', tasked: false })
    // The resident brain (0.0.27): alive or being born, it receives the exchange, the task's too, with
    // the notice not to research the same thing; if waiting, it receives it right away. With the brain
    // out, it leaves. With a triage in progress, the exchange goes next time.
    if (state.resident && isDown(state)) dismiss(state)
    if (state.resident || state.active) {
      state.unsent.push({ text, tasked, fala: state.falas })
      const resident = state.resident
      if (resident?.waiting) {
        const deliver = resident.waiting
        resident.waiting = null
        clearTimeout(resident.idleTimer)
        deliver(hand(bot, state))
      }
      return
    }
    // With no resident, the task's exchange stays in the next brain's recent conversation, but does not open one now.
    if (!tasked) observe(bot, parent)
  }

  /** What enters the bot's conversation context: the notes, the tasks in progress and, if applicable, how the brain is doing. */
  function contextFor(bot) {
    const state = states.get(bot.id)
    const notes = boards.notes(bot.id, bot.sessionId)
    const facts = renderNotes(notes)
    const conduct = renderNotes(notes, 'conducao')
    const lines = [...(facts ? [BOARD_HEADER, facts] : []), ...(conduct ? [CONDUCT_HEADER, conduct] : [])]
    // Check in the test Harness (2026-11-03): without seeing what it had already asked for, a bot sent
    // a follow-up request for the same comparison while the first was still running, and tried a fourth.
    const pending = list(bot)
    if (pending.length) {
      lines.push(`Tarefas que você já passou ao cérebro e ainda estão em andamento (o resultado chega sozinho; não peça de novo o mesmo assunto): ${pending.map((run) => `"${run.task.slice(0, 120)}"`).join('; ')}.`)
    }
    if (isDown(state)) lines.push(`Seu cérebro está fora agora (${state.health.reason}). Responda e faça as tarefas por conta própria, com as suas ferramentas, como sempre.`)
    else if (state?.modelNote) lines.push(state.modelNote)
    return lines.join('\n')
  }

  /** The tools the brain gets in its scope: the bot's board and memory. */
  function childTools(run) {
    const bot = () => {
      const found = shared.roster?.get(run.botId)
      if (!found) throw new Error('O bot deste cérebro não existe mais.')
      return found
    }
    // A brain from the previous conversation does not touch the current one's board (a board belongs to one conversation only).
    const sameConversation = () => bot().sessionId === run.sessionId
    return [
      defineTool({
        name: 'nota_escrever',
        description: 'Escreve no quadro que o bot lê antes de cada resposta uma nota sobre um assunto; substitui a nota do mesmo assunto.',
        parameters: {
          assunto: { type: 'string', required: true, description: 'O assunto, em poucas palavras, como "previsão de sábado em Curitiba".' },
          fato: { type: 'string', required: true, description: 'O que foi apurado, com nomes, números e datas exatos.' },
          fonte: { type: 'string', description: 'De onde veio.' },
        },
        output: text,
        async execute(args) {
          if (!sameConversation()) return 'A conversa mudou; esta nota não vale mais. Pare aqui.'
          return boards.write(run.botId, run.sessionId, args)
        },
      }),
      defineTool({
        name: 'conducao_escrever',
        description: 'Escreve no quadro uma técnica do ofício do bot para ele aplicar na conversa, sem contar à pessoa; substitui a nota da mesma técnica.',
        parameters: {
          assunto: { type: 'string', required: true, description: 'A técnica ou o tema, em poucas palavras, como "registro de pensamento automático".' },
          quando: { type: 'string', required: true, description: 'O sinal na conversa que pede a técnica, como "quando ela generalizar um fracasso".' },
          como: { type: 'string', required: true, description: 'Como aplicar, em intenção e princípio, numa ou duas frases, como pedir a cena concreta deixando a pessoa escolher por onde entrar. Pode citar as palavras da pessoa; sem fala pronta: nada de "Ex.:" nem frase entre aspas.' },
          fonte: { type: 'string', description: 'De onde vem, se houver.' },
        },
        output: text,
        async execute(args) {
          if (!sameConversation()) return 'A conversa mudou; esta nota não vale mais. Pare aqui.'
          return boards.write(run.botId, run.sessionId, args, 'conducao', { heard: run.state.exchanges.join('\n'), troca: run.state.falas })
        },
      }),
      defineTool({
        name: 'nota_apagar',
        description: 'Apaga do quadro a nota de um assunto que saiu da conversa.',
        parameters: { assunto: { type: 'string', required: true, description: 'O assunto da nota.' } },
        output: text,
        async execute(args) {
          if (!sameConversation()) return 'A conversa mudou; o quadro dela é outro. Pare aqui.'
          return boards.erase(run.botId, run.sessionId, args.assunto) ? 'Nota apagada.' : 'Não há nota com esse assunto.'
        },
      }),
      defineTool({
        name: 'memoria_gravar',
        description: 'Grava um fato duradouro sobre a pessoa na memória do bot.',
        parameters: {
          texto: { type: 'string', required: true, description: 'O fato, numa frase, com as palavras da pessoa.' },
          assunto: { type: 'string', description: 'O eixo do fato, em uma ou duas palavras, para comparar com fatos parecidos.' },
          tema: { type: 'string', description: 'Tema, como "viagem" ou "saúde".' },
        },
        output: text,
        async execute(args) {
          if (!shared.memory) throw new Error('A memória está indisponível agora.')
          const owner = bot()
          const near = similarWarning(shared.memory, owner, args, 'cerebro')
          if (near) return near
          const saved = await shared.memory.write(owner.id, { texto: args.texto, assunto: args.assunto, tema: args.tema, origem: 'cerebro' })
          return saved.duplicate ? `Já estava guardado (${saved.id}).` : `Guardado (${saved.id}).`
        },
      }),
      ...(run.kind === 'ativo'
        ? [
            // Check in the test Harness (2026-11-03): with no argument that changes, the third wait in a
            // row got the Harness repeated-call notice (dsh-repeat-tool-reminder, "try another
            // approach"), and the brain went off researching what the requested task was already researching.
            defineTool({
              name: WAIT_TOOL,
              description: 'Espera a próxima troca da conversa e a devolve, com o quadro de agora. Chame ao terminar o que couber na troca.',
              parameters: { fala: { type: 'number', required: true, description: 'O número da última fala que você recebeu, como aparece na entrada ("fala 4").' } },
              output: text,
              execute: (_args, exec) => next(run, exec?.signal),
            }),
          ]
        : []),
    ]
  }

  /**
   * What the brain may call, checked at execution (the second net, in case the visible list still
   * shows another tool), and the search budget: per job and per conversation.
   */
  function guard(run, execution) {
    if (!BRAIN_ALLOWED[run.kind].has(execution?.name)) return `${execution?.name} não faz parte do trabalho do cérebro: use só a busca, a leitura, as notas e a memória.`
    if (execution.name === FETCH_TOOL) {
      run.fetches = (run.fetches ?? 0) + 1
      return run.fetches > FETCHES_PER_RUN[run.kind] ? 'Limite de páginas deste trabalho atingido. Use o que já achou.' : undefined
    }
    if (execution.name !== SEARCH_TOOL) return undefined
    // The search may carry several queries in one call (Brave's uses "queries"). The job limit counts
    // calls, and the conversation budget counts queries: when the job counted queries, a call with
    // four was refused whole and the brain gave up (stage B2).
    const args = execution.arguments ?? {}
    const queries = (Array.isArray(args.queries) ? args.queries : [args.query ?? args.q ?? args.consulta ?? JSON.stringify(args)]).map((query) => String(query).slice(0, 120))
    run.searches++
    if (run.searches > SEARCHES_PER_RUN[run.kind]) return 'Limite de buscas deste trabalho atingido. Use o que já achou.'
    if (run.state.searches.length + queries.length > SEARCH_CEILING) return 'Limite de buscas desta conversa atingido. Use o que já está no quadro.'
    run.state.searches.push(...queries)
    return undefined
  }

  /**
   * Hides from the brain, by name, every tool that is not search, reading, board or memory.
   * By name, and not by a list of what stays: the tools that the agent's mode assembles only get
   * removed when named (as in dsh-redeas), and some arrive after the agent is born (tools/change).
   * A name the Harness does not recognize is dropped from the list, and the restriction is tried once
   * more; if it still fails, the lock at execution holds.
   */
  function contain(agent, run) {
    const visible = (ctx.tools?.schemas?.(agent) ?? agent.ctx.tools.schemas?.(agent) ?? []).map((schema) => schema.name)
    let deny = [...new Set(visible.filter((name) => !BRAIN_ALLOWED[run.kind].has(name)))].sort()
    // Compares with what was wanted the last time it took effect, and not with what went in: without
    // this, a scope name that the restriction refuses would redo everything on every step. A
    // restriction that failed is tried again on the next step.
    const wanted = deny.join('\n')
    if (wanted === run.wanted) return
    if (!deny.length) {
      run.restriction?.()
      Object.assign(run, { restriction: null, denied: [], wanted })
      return
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const restriction = agent.ctx.tools.restrict({ deny })
        run.restriction?.()
        Object.assign(run, { restriction, denied: deny, wanted })
        return
      } catch (error) {
        // The brain already left (the Harness notifies tool changes on unmount): nothing to hide.
        if (/inactive context/.test(String(error?.message ?? error))) {
          living.delete(agent)
          return
        }
        // Stage B2: tools from the child's own scope (such as "subagent") cannot go into the
        // restriction; the Harness error carries the list of known globals, and only those are denied.
        const listed = /known global tools: ([^\n"]+)/.exec(String(error?.message ?? error))?.[1]?.split(/,\s*/)
        const known = listed ? deny.filter((name) => listed.includes(name)) : []
        if (attempt === 0 && known.length && known.length < deny.length) {
          deny = known
          continue
        }
        // Only when no restriction applies (an earlier one still stands), and once per brain.
        if (!run.restriction && !run.warned) {
          warn(`o cérebro ${agent.id} ainda vê ferramentas que não usa (a trava na execução segura): ${error?.message ?? error}`)
          run.warned = true
        }
        return
      }
    }
  }

  /** Live brains: the agent and its job, to redo the restriction when the tools change. */
  const living = new Map()
  let containing = false

  function recontain() {
    // The restriction may emit tools/change right away; redoing it inside that would loop.
    if (containing) return
    containing = true
    try {
      for (const [agent, run] of living) contain(agent, run)
    } finally {
      containing = false
    }
  }

  /**
   * An agent was born: if it is a reserved brain, it gets its own prompt, the tool lock and those of
   * the board and the memory. A failure here refuses the brain, and the conversation goes on alone
   * (decision 18).
   */
  function setupChild(agent) {
    const run = expecting.get(agent?.id)
    if (!run) return
    const scope = agent.ctx
    // The section needs a numeric order even though it is complete (stage B2: without it, the Harness refused the child).
    scope.systemPrompt.section({ name: 'open-bots:cerebro-identidade', order: 0, complete: true, interpolate: false, text: () => identity(run.kind) })
    scope.tools.guard((execution) => guard(run, execution))
    for (const tool of childTools(run)) scope.tools.register(tool)
    Object.assign(run, { agent, restriction: null, denied: [], wanted: null, warned: false })
    living.set(agent, run)
    const now = () => {
      containing = true
      try {
        contain(agent, run)
      } finally {
        containing = false
      }
    }
    now()
    // Stage B2: at agent/created, the agent mode's tools are not yet assembled, and the first request
    // went out with all of them. Before each step, the list is already complete.
    scope.on?.('agent/pre-step', (payload, next) => {
      now()
      return typeof next === 'function' ? next() : undefined
    })
  }

  function forgetAgent(agent) {
    living.delete(agent)
  }

  /** Opens a requested task, with the result's destination; returns the child id as soon as it is born. */
  async function start(bot, parent, task, signal, para = 'contar') {
    if (list(bot).length >= BRAIN_LIMIT) {
      throw new Error(`Você já tem ${BRAIN_LIMIT} tarefas no cérebro. Espere uma terminar ou cancele uma com cerebro_cancelar.`)
    }
    const state = stateOf(bot)
    const options = await chooseModel(bot, state, signal)
    const destination = para === 'usar' ? 'para usar: material de condução para o bot, nunca contado à pessoa' : 'para contar: a pessoa pediu este dado'
    const prompt = `O bot: ${describeBot(bot)}\n\nTarefa (${destination}): ${task}`
    const run = await launch({ kind: 'tarefa', bot, parent, task, para, signal, prompt, options })
    // The line that asked for the task is not followed: the follow-up would research the same subject
    // in parallel and compete with it for the board (accumulation review, 2026-11-03).
    if (parent.id === bot.sessionId) state.tasked = true
    return run.childId
  }

  async function cancel(bot, childId) {
    const run = runs.get(childId)
    if (!run || run.botId !== bot.id || run.kind !== 'tarefa') return false
    // It is already aborted; failing to release does not undo the cancellation.
    await stop(run).catch((error) => warn(`o cérebro ${childId} parou, mas não foi liberado: ${error?.message ?? error}`))
    return true
  }

  /** The bot's requested tasks in progress. */
  function list(bot) {
    return [...runs.values()].filter((run) => run.botId === bot.id && run.kind === 'tarefa')
  }

  function disposeAll() {
    disposed = true
    halt.abort()
    for (const run of runs.values()) stop(run).catch(() => {})
    // The residents' waits end, and any still being born stop.
    for (const state of states.values()) dismiss(state)
    runs.clear()
    expecting.clear()
    living.clear()
    boards.clear()
  }

  return { start, cancel, list, disposeAll, setupChild, recontain, forgetAgent, heard, idle, observe, contextFor, isDown: (bot) => isDown(states.get(bot.id)), boards }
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
      'Manda uma tarefa ao seu cérebro, que pesquisa e trabalha em segundo plano e nunca fala com a pessoa. Use para pesquisa na web, fato atual, arquivo, conta ou trabalho de várias etapas que ainda não está nas suas notas, e para buscar técnica do seu ofício que ajude a conduzir a conversa. Devolve um recibo na hora; o resultado chega nesta conversa depois.',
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
  ctx.effect(() => ctx.on('tools/change', () => shared.brain?.recontain()), 'dsh-open-bots: ferramentas do cérebro')
  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => shared.brain?.forgetAgent(agent)), 'dsh-open-bots: cérebros que saíram')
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
              return bot ? (shared.brain?.contextFor(bot) ?? '') : ''
            },
          }),
        )
        // The scope also receives the sessions it opened, such as the brains themselves: only the bot's conversation counts.
        undo.push(
          agent.ctx.on('session/event', (session, event) => {
            const bot = botOf()
            if (bot && session?.id === agent.id) shared.brain?.heard(bot, event)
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
