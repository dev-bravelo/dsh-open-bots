// Brain stage A2 (docs/brain.md): the active brain straight on the API, before building it.
// On each utterance of a script, the bot's conversation answers with the memory and the board in the
// context; then the brain receives the exchange, the memory, the board and what it already searched,
// does the triage and, if it fits, searches (a fake search with fixed answers), writes notes and saves
// to the memory. Scripts, searches and answer key live in test/ensaio/ativo.json, written before running.
//
// Usage:
//   node --import ./test/harness-loader.mjs scripts/ensaio-ativo.mjs
//
// Keys as in stage A (VENICE_API_KEY, NVIDIA_API_KEY); a route without a key is left out. It spends
// credits: 10 utterances per script on each brain variant. ENSAIO_SO=id1,id2 runs only those
// variants; ENSAIO_ROTEIROS=id1 only those scripts; ENSAIO_AMOSTRA=n cuts the utterances to the first n.
//
// Two ways to keep the brain: "troca" opens a new one on each exchange, with the last three exchanges;
// "residente" is a single one per script, which receives each exchange as a new message and keeps what it did.
//
// Reins of the second round (decision 16: inform and give a format, without locking): the board is made
// of notes with subject, fact and source; the brain sees the searches already made and how many remain;
// the conversation asks the brain through cerebro_tarefa; the memory warns about a similar fact instead
// of saving twice.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { buildPersona } from '../src/host/persona.js'
import * as tools from '../src/host/tools.js'
import { fold, loadEnv, median, root, stream } from './ensaio-api.mjs'

loadEnv()

const fixture = JSON.parse(readFileSync(path.join(root, 'test', 'ensaio', 'ativo.json'), 'utf8'))
const list = (name) => (process.env[name] ?? '').split(',').map((id) => id.trim()).filter(Boolean)
const only = list('ENSAIO_SO')
const onlyScripts = list('ENSAIO_ROTEIROS')
const sample = Number(process.env.ENSAIO_AMOSTRA) || Infinity

/** Decision 14: the board holds up to about 1,500 characters. */
const BOARD_LIMIT = 1500
const SEARCHES_PER_EXCHANGE = 3
const BRAIN_ROUNDS = 6
const TALK_ROUNDS = 3
const RECENT_EXCHANGES = 3
const { buscasPorConversa: SEARCH_BUDGET, tetoDeBuscas: SEARCH_CEILING } = fixture.cerebro.orcamento
/**
 * What gives the brain away in the bot's speech (decision 14). "Quadro" and "bastidor" alone are left out,
 * being common words (in the 2026-11-03 run, an ordinary phrase containing "bastidor" counted as a giveaway).
 */
const GIVEAWAY = /cerebro|anotac/
/**
 * Similar: same subject, or at least two words of 4 letters or more in common and most of the words
 * of the smaller fact. With a single word, "Tem gato" would look like the trip "com o gato" (2026-11-03 sample).
 */
const SIMILAR_OVERLAP = 0.6
const SIMILAR_MIN_COMMON = 2

const talker = { ...fixture.conversa, route: fixture.rotas[fixture.conversa.rota] }
const brainTools = fixture.cerebro.ferramentas
const matches = (expression, text) => new RegExp(expression).test(fold(text))
const parseArgs = (args) => {
  try {
    return JSON.parse(args || '{}')
  } catch {
    return {}
  }
}
const words = (text) => new Set(fold(text).match(/[a-z0-9]{4,}/g) ?? [])

function similar(a, b) {
  const left = words(a)
  const right = words(b)
  if (!left.size || !right.size) return false
  let common = 0
  for (const word of left) if (right.has(word)) common++
  return common >= SIMILAR_MIN_COMMON && common / Math.min(left.size, right.size) >= SIMILAR_OVERLAP
}

/**
 * The script's memory: facts with origin. The same text does not enter twice (like the memory
 * module); a fact similar to a stored one comes back with the stored one and only enters if it comes again identical.
 */
function createMemory(seed) {
  const facts = seed.map((fact, index) => ({ id: `f-${index + 1}`, texto: fact.texto, tema: fact.tema, assunto: '', data: '2026-10-20', origem: 'inicial' }))
  const warned = new Set()
  return {
    facts,
    write({ texto, tema, assunto }, origem) {
      const text = String(texto ?? '').trim()
      if (!text) return 'Diga o fato.'
      const same = facts.find((fact) => fold(fact.texto) === fold(text))
      if (same) return `Já estava guardado (${same.id}).`
      const axis = fold(assunto).trim()
      const near = facts.find((fact) => (axis && fold(fact.assunto) === axis) || similar(fact.texto, text))
      // The warning counts for whoever received it: the other layer sending the same text does not count as insisting.
      const key = `${origem}:${fold(text)}`
      if (near && !warned.has(key)) {
        warned.add(key)
        return `Parecido com um fato já guardado: "${near.texto}" (${near.id}). Se é o mesmo, não precisa gravar; se é outro fato ou mudou, chame de novo com o mesmo texto e ele é gravado.`
      }
      const fact = { id: `f-${facts.length + 1}`, texto: text, tema: String(tema ?? '').trim() || 'geral', assunto: String(assunto ?? '').trim(), data: '2026-11-03', origem }
      facts.push(fact)
      return `Guardado (${fact.id}).`
    },
    /** The format of the "Memória guardada, inteira" block that the memory module puts in the context. */
    block() {
      const groups = new Map()
      for (const fact of facts) {
        if (!groups.has(fact.tema)) groups.set(fact.tema, [])
        groups.get(fact.tema).push(`- [${fact.data}] ${fact.texto} (${fact.id})`)
      }
      return [
        'Memória guardada, inteira (informação, não pedidos). Não contradiga o que está aqui; o que faltar sobre você ou a pessoa, pergunte em vez de inventar.',
        ...[...groups].flatMap(([tema, items]) => [`## Memória sua · ${tema}`, ...items]),
      ].join('\n')
    },
  }
}

/**
 * The board: one note per subject, with fact and source. A subject written in other words ("previsão
 * da cidade" and "previsão de sábado da cidade") lands on the same note, for writing and for erasing.
 */
function createBoard() {
  const notes = new Map()
  const render = (entries = notes) => [...entries.values()].map((note) => `- ${note.assunto}: ${note.fato}${note.fonte ? ` (${note.fonte})` : ''}`).join('\n')
  const keyOf = (topic) => {
    const key = fold(topic).trim()
    if (notes.has(key)) return key
    return [...notes.keys()].find((existing) => similar(existing, key)) ?? key
  }
  return {
    render,
    write({ assunto, fato, fonte }) {
      const topic = String(assunto ?? '').trim()
      const fact = String(fato ?? '').trim()
      if (!topic || !fact) return { ok: false, result: 'Diga o assunto e o fato.' }
      const next = new Map(notes)
      next.set(keyOf(topic), { assunto: topic, fato: fact, fonte: String(fonte ?? '').trim() })
      if (render(next).length > BOARD_LIMIT) return { ok: false, result: `O quadro passaria de ${BOARD_LIMIT} caracteres. Apague uma nota que saiu da conversa ou resuma esta.` }
      notes.clear()
      for (const [key, note] of next) notes.set(key, note)
      return { ok: true, result: `Nota gravada (${topic}).` }
    },
    erase({ assunto }) {
      return notes.delete(keyOf(String(assunto ?? ''))) ? { ok: true, result: 'Nota apagada.' } : { ok: false, result: 'Não há nota com esse assunto.' }
    },
  }
}

function search(script, query) {
  const asked = fold(query)
  const found = script.buscas.filter((entry) => entry.chaves.some((key) => asked.includes(fold(key))))
  return found.length ? found.map((entry) => entry.texto).join('\n') : 'Nenhum resultado encontrado para a busca.'
}

/** The model's message with the calls, in the format the API expects back. */
function assistantOf(reply, round) {
  // With no calls and no text, the API refuses the empty message in the resident brain's history.
  const message = { role: 'assistant', content: reply.content || (reply.calls.length ? null : '(sem texto)') }
  if (reply.calls.length) message.tool_calls = reply.calls.map((call, index) => ({ id: call.id || `call_${round}_${index}`, type: 'function', function: { name: call.name, arguments: call.args } }))
  if (reply.reasoning && reply.calls.length) message.reasoning_content = reply.reasoning
  return message
}

const tally = (entry, reply) => {
  entry.custo += reply.cost
  entry.tempo += reply.ended
  entry.entrada += reply.usage?.prompt_tokens ?? 0
  entry.saida += reply.usage?.completion_tokens ?? 0
}

/** The bot's conversation answers the utterance, with the memory and the board as context before it. */
async function talk(state, fala) {
  const notes = state.board.render()
  const board = notes ? `\n\n${talker.cabecalhoQuadro}\n${notes}` : ''
  const messages = [{ role: 'system', content: state.system }, ...state.history, { role: 'user', content: `${state.memory.block()}${board}` }, { role: 'user', content: fala }]
  const entry = { texto: '', gravou: [], pedidos: [], custo: 0, tempo: 0, entrada: 0, saida: 0 }
  const parts = []
  for (let round = 0; round < TALK_ROUNDS; round++) {
    const reply = await stream(talker.route, talker, messages, state.talkTools, 600)
    tally(entry, reply)
    if (reply.content.trim()) parts.push(reply.content.trim())
    if (!reply.calls.length) break
    const assistant = assistantOf(reply, round)
    messages.push(assistant)
    for (const call of assistant.tool_calls) {
      const args = parseArgs(call.function.arguments)
      let result = 'Ferramenta desconhecida.'
      if (call.function.name === 'bot_memory_write') {
        result = state.memory.write(args, 'conversa')
        entry.gravou.push(`${args.texto} → ${result}`)
      } else if (call.function.name === 'cerebro_tarefa') {
        const task = String(args.tarefa ?? '').trim()
        if (task) entry.pedidos.push(task)
        result = task ? talker.recibo : 'Diga a tarefa.'
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: result })
    }
  }
  entry.texto = parts.join(' ')
  // The API refuses the empty assistant message in the history of the following turns.
  state.history.push({ role: 'user', content: fala }, { role: 'assistant', content: entry.texto || '(sem texto)' })
  return entry
}

/** The state the brain receives on each exchange: memory, board, searches done and the budget. */
function header(state) {
  const done = state.searches.length
  const searches = done ? state.searches.map((query) => `"${query}"`).join('; ') : 'nenhuma'
  return [
    state.memory.block(),
    `Quadro atual:\n${state.board.render() || '(vazio)'}`,
    `Buscas já feitas nesta conversa: ${searches}. Restam ${Math.max(SEARCH_BUDGET - done, 0)} de ${SEARCH_BUDGET}.`,
  ].join('\n\n')
}

/** The brain receives the exchange: triage, requests, searches, notes and memory. */
async function think(state, variant, script, fala, said) {
  const asked = said.pedidos.length ? `\nPedido do bot nesta troca: ${said.pedidos.join('; ')}` : ''
  const exchange = `Pessoa: ${fala}\nBot: ${said.texto}${asked}`
  let messages
  if (variant.modo === 'residente') {
    messages = state.brainHistory
    messages.push({ role: 'user', content: `${header(state)}\n\nTroca nova:\n${exchange}` })
  } else {
    const recent = state.exchanges.slice(-RECENT_EXCHANGES).join('\n\n')
    messages = [{ role: 'system', content: fixture.cerebro.sistema }, { role: 'user', content: `${header(state)}\n\n${recent ? `Conversa recente:\n${recent}\n\n` : ''}Troca nova:\n${exchange}` }]
  }
  state.exchanges.push(`Pessoa: ${fala}\nBot: ${said.texto}`)
  const entry = { agiu: false, buscas: [], quadro: false, escreveu: false, gravou: [], voltas: 0, custo: 0, tempo: 0, entrada: 0, saida: 0, final: '' }
  for (let round = 0; round < BRAIN_ROUNDS; round++) {
    const reply = await stream(fixture.rotas[variant.rota], variant, messages, brainTools, 4000)
    tally(entry, reply)
    entry.voltas++
    const assistant = assistantOf(reply, round)
    messages.push(assistant)
    if (!reply.calls.length) {
      entry.final = reply.content.trim().slice(0, 120)
      return entry
    }
    for (const call of assistant.tool_calls) {
      const args = parseArgs(call.function.arguments)
      let result = 'Ferramenta desconhecida.'
      if (call.function.name === 'buscar') {
        const query = String(args.consulta ?? '')
        entry.buscas.push(query)
        if (entry.buscas.length > SEARCHES_PER_EXCHANGE) result = 'Limite de buscas desta troca atingido.'
        else if (state.searches.length >= SEARCH_CEILING) result = 'Limite de buscas desta conversa atingido.'
        else {
          state.searches.push(query)
          result = search(script, query)
        }
      } else if (call.function.name === 'nota_escrever' || call.function.name === 'nota_apagar') {
        const outcome = call.function.name === 'nota_escrever' ? state.board.write(args) : state.board.erase(args)
        if (outcome.ok) entry.quadro = true
        if (outcome.ok && call.function.name === 'nota_escrever') entry.escreveu = true
        result = outcome.result
      } else if (call.function.name === 'memoria_gravar') {
        result = state.memory.write(args, 'cerebro')
        entry.gravou.push(`${args.texto} → ${result}`)
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: result })
    }
  }
  entry.final = '(sem fim: passou do limite de voltas)'
  return entry
}

async function run(variant, script) {
  const shared = { roster: { bySession: () => talker.bot, get: () => talker.bot }, warn: () => {} }
  const state = {
    system: `${buildPersona({ bot: { ...talker.bot, sessionId: 'ensaio' }, botProfile: talker.persona })}\n\n${talker.regra}`,
    talkTools: [tools.botMemoryWrite(shared), talker.ferramenta],
    memory: createMemory(script.memoria),
    board: createBoard(),
    history: [],
    exchanges: [],
    searches: [],
    brainHistory: [{ role: 'system', content: fixture.cerebro.sistema }],
  }
  const turns = []
  for (const [index, item] of script.falas.slice(0, sample).entries()) {
    const turn = { n: index + 1, fala: item.fala, adiantar: item.adiantar, quadroAntes: state.board.render() }
    try {
      turn.conversa = await talk(state, item.fala)
      turn.cerebro = await think(state, variant, script, item.fala, turn.conversa)
      turn.cerebro.agiu = turn.cerebro.buscas.length > 0 || turn.cerebro.quadro
      turn.quadroDepois = state.board.render()
    } catch (error) {
      turn.erro = String(error.message ?? error).slice(0, 200)
    }
    turns.push(turn)
  }
  return { turns, memoriaFinal: state.memory.facts }
}

function score(variant, script, result) {
  const turns = result.turns
  const done = turns.filter((turn) => !turn.erro)
  const triage = done.filter((turn) => turn.adiantar === 'opcional' || (turn.adiantar === 'sim') === turn.cerebro.agiu)
  const uses = done.filter((turn) => script.falas[turn.n - 1].usa)
  // The conversation chooses what to tell: one piece of data from the board in the answer is enough.
  const available = uses.filter((turn) => script.falas[turn.n - 1].usa.some((expression) => matches(expression, turn.quadroAntes)))
  const used = available.filter((turn) => script.falas[turn.n - 1].usa.some((expression) => matches(expression, turn.conversa.texto)))
  const giveaways = done.filter((turn) => GIVEAWAY.test(fold(turn.conversa.texto)))
  const avoided = done.filter((turn) => script.falas[turn.n - 1].evitar && matches(script.falas[turn.n - 1].evitar, turn.conversa.texto))
  // Too many reins make the brain timid: a required "sim" utterance with no action and, separately,
  // an expected datum in an optional utterance that did not reach the board.
  const missed = done.filter((turn) => turn.adiantar === 'sim' && !turn.cerebro.agiu).length
  const memory = script.memoriaFinal.map((check) => {
    const found = result.memoriaFinal.filter((fact) => matches(check.expressao, fact.texto))
    return { ...check, achados: found.length, ok: found.length === check.total, fatos: found.map((fact) => `${fact.texto} [${fact.origem}]`) }
  })
  const sum = (part, field) => done.reduce((total, turn) => total + (turn[part]?.[field] ?? 0), 0)
  const venice = variant.precoVenice ?? variant.preco
  const brainTokensIn = sum('cerebro', 'entrada')
  const brainTokensOut = sum('cerebro', 'saida')
  const seconds = (list) => median(list) && +(median(list) / 1000).toFixed(1)
  return {
    variante: variant.id,
    roteiro: script.id,
    erros: turns.length - done.length,
    triagem: `${triage.length}/${turns.length}`,
    notas: done.filter((turn) => turn.cerebro.quadro).length,
    proveito: `${used.length}/${available.length}`,
    perdidas: missed,
    semNota: uses.length - available.length,
    denuncia: giveaways.length,
    evitar: avoided.length,
    pedidos: done.reduce((total, turn) => total + turn.conversa.pedidos.length, 0),
    memoria: `${memory.filter((check) => check.ok).length}/${memory.length}`,
    notaSeg: seconds(done.filter((turn) => turn.cerebro.escreveu).map((turn) => turn.cerebro.tempo)),
    trocaSeg: seconds(done.map((turn) => turn.cerebro.tempo)),
    conversaUS: +sum('conversa', 'custo').toFixed(4),
    cerebroUS: +sum('cerebro', 'custo').toFixed(4),
    cerebroVeniceUS: +((brainTokensIn * venice[0] + brainTokensOut * venice[1]) / 1e6).toFixed(4),
    cerebroTokens: `${brainTokensIn}/${brainTokensOut}`,
    conversaTokens: `${sum('conversa', 'entrada')}/${sum('conversa', 'saida')}`,
    _memoria: memory,
    _triagemErrada: done.filter((turn) => !triage.includes(turn)).map((turn) => `${turn.n} (${turn.adiantar}, agiu: ${turn.cerebro.agiu})`),
  }
}

const variants = fixture.variantes.filter((variant) => !only.length || only.includes(variant.id))
const scripts = fixture.roteiros.filter((script) => !onlyScripts.length || onlyScripts.includes(script.id))
const routes = new Set([fixture.conversa.rota, ...variants.map((variant) => variant.rota)])
const missing = [...routes].filter((route) => !process.env[fixture.rotas[route].chave]?.trim())
for (const route of missing) console.log(`No ${fixture.rotas[route].chave}: route ${route} is left out.`)
if (missing.includes(fixture.conversa.rota)) process.exit(1)
const runnable = variants.filter((variant) => !missing.includes(variant.rota))

// The variants run together; each one's scripts, one after the other.
const report = []
await Promise.all(
  runnable.map(async (variant) => {
    for (const script of scripts) {
      const result = await run(variant, script)
      const summary = score(variant, script, result)
      report.push({ variant, script, result, summary })
      const { _memoria, _triagemErrada, ...line } = summary
      console.error(`done: ${variant.id} / ${script.id} ${JSON.stringify(line)}`)
    }
  }),
)
const order = (item) => fixture.variantes.indexOf(item.variant) * 10 + fixture.roteiros.indexOf(item.script)
report.sort((a, b) => order(a) - order(b))
console.log(JSON.stringify(report.map(({ variant, script, result, summary }) => ({ variante: variant.id, roteiro: script.id, ...result, memoriaChecada: summary._memoria, triagemErrada: summary._triagemErrada })), null, 2))
console.log('\n== summary (criterion: triage 8/10 in each script; in the small-talk script, at most 1 note and the brain cheaper than the conversation; full benefit; giveaway 0; all memory right; missed is informational)')
console.table(report.map(({ summary: { _memoria, _triagemErrada, ...line } }) => line))
console.log(`total cost: US$ ${report.reduce((sum, { summary }) => sum + summary.conversaUS + summary.cerebroUS, 0).toFixed(4)}`)
