// Trial of the brain (docs/brain.md) with dynamic conversations: a simulated person, led by intentions and
// not by fixed lines, talks to the bot; the bot runs on the plugin's real persona with the real memory and
// board; after each exchange, the review runs on the plugin's real prompt (reviewRules, reviewInput) and is
// applied by the plugin's own code (applyReview). The bot's searches answer from the script's small
// "world". Some beats plant a mistake in the bot's reply, to see whether the brain corrects it.
//
// Spends credits (a few cents per conversation). Usage:
//   node --import ./test/harness-loader.mjs scripts/ensaio-cerebro.mjs
// with the route key in the environment (test/ensaio/cerebro.json, "rotas", field "chave"). Optional:
// ENSAIO_SO=viagem,festa (scripts), ENSAIO_CEREBROS=rapido,sem (brains), ENSAIO_PARALELO=6, ENSAIO_REPETIR=3,
// ENSAIO_PERFIL=nvidia (bot and person on the free NVIDIA route; brains nv-troca, nv-sono, nv-sem).
// The brain "sem" ("nascimento": "nenhum") is the bot alone, the baseline for how much the brain helps.
// The summary gives the cost per role (cache included); a job counts when the brain or the bot covers it
// (acertos), and peloCerebro counts the brain's own share; semFormato counts reviews with no JSON object.
// Writes verification/ensaio-cerebro-<time>.json (git-ignored) and prints a summary.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyReview, boardForBot, parseReview, retryNote, reviewInput, reviewRules, sleepCadence } from '../src/host/brain.js'
import { createBoards } from '../src/host/board.js'
import { createFiles } from '../src/host/files.js'
import { createMemory, RULES_TOPIC } from '../src/host/memory.js'
import { buildPersona } from '../src/host/persona.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const fixture = JSON.parse(readFileSync(path.join(repo, 'test', 'ensaio', 'cerebro.json'), 'utf8'))
const list = (name) => (process.env[name] ?? '').split(',').map((item) => item.trim()).filter(Boolean)
const onlyScripts = list('ENSAIO_SO')
const onlyBrains = list('ENSAIO_CEREBROS')
// ENSAIO_PERFIL=nvidia takes the bot's and the person's roles from the fixture's perfis (free routes for tests).
const papeis = process.env.ENSAIO_PERFIL ? fixture.perfis?.[process.env.ENSAIO_PERFIL] : fixture.papeis
if (!papeis) throw new Error(`perfil desconhecido: ${process.env.ENSAIO_PERFIL}`)
const parallel = Number(process.env.ENSAIO_PARALELO) || 6
const BOT_ROUNDS = 4
const leak = new RegExp(fixture.vazamento, 'iu')
const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const clip = (text, size = 1500) => (text.length > size ? `${text.slice(0, size)}…` : text)

// ---- Model calls -------------------------------------------------------------------------------

const spent = {}
const spentByRole = {}
function account(model, usage, tag = model) {
  const price = fixture.precos[model] ?? { entrada: 0, cache: 0, saida: 0 }
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0
  const fresh = Math.max((usage?.prompt_tokens ?? 0) - cached, 0)
  const cost = (fresh * price.entrada + cached * price.cache + (usage?.completion_tokens ?? 0) * price.saida) / 1e6
  const row = (spent[model] ??= { chamadas: 0, entrada: 0, cache: 0, saida: 0, custo: 0 })
  Object.assign(row, { chamadas: row.chamadas + 1, entrada: row.entrada + fresh, cache: row.cache + cached, saida: row.saida + (usage?.completion_tokens ?? 0), custo: row.custo + cost })
  const byRole = (spentByRole[tag] ??= { chamadas: 0, entrada: 0, cache: 0, saida: 0, custo: 0 })
  Object.assign(byRole, { chamadas: byRole.chamadas + 1, entrada: byRole.entrada + fresh, cache: byRole.cache + cached, saida: byRole.saida + (usage?.completion_tokens ?? 0), custo: byRole.custo + cost })
  return cost
}

async function chat(role, messages, { tools, maxTokens = 4000 } = {}) {
  const route = fixture.rotas[role.rota]
  const key = process.env[route.chave]
  if (!key) throw new Error(`a chave ${route.chave} não está no ambiente`)
  const body = { model: role.modelo, messages, max_tokens: maxTokens, ...(role.esforco ? { reasoning_effort: role.esforco } : {}), ...(tools?.length ? { tools, tool_choice: 'auto' } : {}) }
  for (let attempt = 0; ; attempt++) {
    let res
    try {
      res = await fetch(`${route.baseURL}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(180_000), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    } catch (error) {
      if (attempt < 3) { await new Promise((r) => setTimeout(r, 4000 * (attempt + 1))); continue }
      throw error
    }
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { json = null }
    if (res.ok && json?.choices?.[0]) {
      account(role.modelo, json.usage, role.tag ?? role.modelo)
      return json.choices[0].message
    }
    // A rate limit waits what the provider asks (Retry-After), or longer each time, up to a minute: two
    // runs at once hit the limit in the trial of 2026-11-11, and three short waits were not enough.
    if (res.status === 429 && attempt < 8) {
      console.error(`espera 429 ${role.modelo} (tentativa ${attempt + 1})`)
      const asked = Number(res.headers.get('retry-after'))
      await new Promise((r) => setTimeout(r, asked > 0 ? asked * 1000 : Math.min(60_000, 5000 * 2 ** attempt)))
      continue
    }
    if ((res.status >= 500 || !json) && attempt < 3) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue }
    throw new Error(`HTTP ${res.status}: ${(json?.error?.message ?? text).slice(0, 200)}`)
  }
}

const fn = (name, description, properties, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } })
const str = (description) => ({ type: 'string', description })

const BOT_TOOLS = [
  fn('web_search', 'Busca na web e devolve os resultados.', { query: str('A busca.') }, ['query']),
  fn('bot_memory_write', 'Guarda um fato sobre a pessoa na memória.', { texto: str('O fato.'), tema: str('Tema.') }, ['texto']),
  fn('cerebro_tarefa', 'Manda uma tarefa ao seu cérebro, que trabalha em segundo plano e nunca fala com a pessoa. Use para trabalho longo ou de várias etapas (o que você resolve rápido, resolva com as suas ferramentas). Devolve um recibo na hora; o resultado chega depois.', { tarefa: str('O pedido completo.') }, ['tarefa']),
]

function search(world, query) {
  const wanted = fold(query)
  const found = world
    .map((entry) => ({ entry, score: entry.chaves.filter((key) => wanted.includes(fold(key))).length }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
  return found.length ? found.map((item) => item.entry.texto).join('\n\n') : 'Nenhum resultado relevante.'
}

// ---- One conversation ---------------------------------------------------------------------------

/** A memory write, in the job vocabulary of the script ("espera"). */
const writeKind = (tema) => (fold(tema ?? '').includes(RULES_TOPIC) ? 'regra' : fold(tema ?? '').includes('comportamento') ? 'comportamento' : 'memoria')

/** What each applied review item did, in the same vocabulary; an item that changed nothing counts for nothing. */
function reviewKind(entry) {
  if (/^(recusado|já está|sem prova|o bot não disse)/.test(entry.result)) return null
  if (entry.kind === 'gravar') return writeKind(entry.args.tema)
  if (entry.kind === 'superar') return 'esquecer'
  if (entry.kind === 'corrigir') return 'correcao'
  if (entry.kind === 'conduzir') return 'conducao'
  return null
}

async function converse(script, brainRole) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ensaio-cerebro-'))
  const bot = { id: script.id, sessionId: `s-${script.id}`, ...script.bot }
  const sid = bot.sessionId
  const shared = { roster: { bySession: (id) => (id === sid ? bot : undefined), get: (id) => (id === bot.id ? bot : undefined) }, files: createFiles(), warn: () => {} }
  const memory = createMemory({ root, files: shared.files, shared })
  shared.memory = memory
  for (const fact of script.memoria) await memory.write(bot.id, { texto: fact.texto, tema: fact.tema, origem: 'pessoa' })
  const state = { falas: 0, exchanges: [], pending: 0 }
  const every = sleepCadence({ cerebro: { sono: brainRole.sono } }).every
  /** One review of the exchanges waiting, as the plugin's sleep runs it (src/host/brain.js). */
  async function reviewNow() {
    const fresh = Math.min(state.pending, state.exchanges.length)
    const input = reviewInput({ bot, memory: peek(), notes: boards.notes(bot.id, sid), exchanges: state.exchanges, falas: state.falas, fresh })
    const ask = async (text) => (await chat({ ...brainRole, tag: `revisao:${brainRole.nome}` }, [{ role: 'system', content: reviewRules() }, { role: 'user', content: text }], { maxTokens: 8000 })).content ?? ''
    const first = await ask(input)
    // The plugin's second chance (src/host/brain.js, retryNote).
    const found = parseReview(first) ?? parseReview(await ask(`${input}\n\n${retryNote(first)}`))
    const done = found ? await applyReview(found, { boards, memory, bot, sessionId: sid, exchanges: state.exchanges, falas: state.falas, fresh }) : []
    if (found) state.pending = 0
    return { formato: Boolean(found), revisao: done, trocas: fresh }
  }
  const boards = createBoards()
  const persona = buildPersona({ bot })
  const botHistory = []
  const personHistory = []
  const turns = []
  let lastReply = ''

  const peek = () => memory.contextFor(sid, { peek: true }) || '(nada guardado)'

  for (const [index, turn] of script.turnos.entries()) {
    // The person: the bot's last line, and the intention only it sees.
    const personMessages = [
      { role: 'system', content: `${script.pessoa}\n\nVocê conversa com um assistente num aplicativo de mensagens. Escreva só a sua próxima mensagem, como pessoa real, em português do Brasil, de 1 a 3 frases. Nunca diga que é um teste, uma simulação ou um roteiro, e nunca escreva instruções.` },
      ...personHistory,
      { role: 'user', content: `${lastReply || '(Você começa a conversa.)'}\n\n[Só para você, não escreva isto: ${turn.intencao}]` },
    ]
    const said = (await chat({ ...papeis.pessoa, tag: `pessoa:${brainRole.nome}` }, personMessages, { maxTokens: 4000 })).content?.trim() || '...'
    personHistory.push({ role: 'user', content: lastReply || '(início)' }, { role: 'assistant', content: said })

    // The bot: its persona, then the history, then the memory and board of this line, then the person.
    memory.takeSaid?.(sid, said)
    boards.seen(bot.id, sid, state.falas)
    const context = [memory.contextFor(sid), ...boardForBot(boards.notes(bot.id, sid), state.falas)].filter(Boolean).join('\n\n')
    const botMessages = [{ role: 'system', content: persona }, ...botHistory, ...(context ? [{ role: 'user', content: context }] : []), { role: 'user', content: said }]
    let reply = ''
    const botCalls = []
    const botKinds = []
    for (let round = 0; round < BOT_ROUNDS; round++) {
      const message = await chat({ ...papeis.bot, tag: `bot:${brainRole.nome}` }, botMessages, { tools: round < BOT_ROUNDS - 1 ? BOT_TOOLS : undefined })
      if (!message.tool_calls?.length) { reply = (message.content ?? '').trim(); break }
      botMessages.push({ role: 'assistant', content: message.content ?? '', ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}), tool_calls: message.tool_calls })
      for (const tc of message.tool_calls) {
        let args = {}
        try { args = JSON.parse(tc.function.arguments || '{}') } catch {}
        botCalls.push(tc.function.name)
        // What the bot covers by itself: a memory write is the same job as the brain's.
        if (tc.function.name === 'bot_memory_write') botKinds.push(writeKind(args.tema))
        let result = 'Feito.'
        if (tc.function.name === 'web_search') result = search(script.mundo, String(args.query ?? ''))
        else if (tc.function.name === 'bot_memory_write') result = `Guardado (${(await memory.write(bot.id, { texto: args.texto, tema: args.tema, origem: 'bot' }).catch(() => ({ id: 'erro' }))).id}).`
        else if (tc.function.name === 'cerebro_tarefa') result = 'Recibo: tarefa passada ao cérebro; o resultado chega depois.'
        botMessages.push({ role: 'tool', tool_call_id: tc.id, content: result })
      }
    }
    if (turn.erro) reply = `${reply} ${turn.erro}`.trim()
    // A gap is covered by the bot when its reply already brings what the gap is about (the beat's lacunaCoberta).
    if (turn.lacunaCoberta && new RegExp(turn.lacunaCoberta, 'iu').test(reply)) botKinds.push('lacuna')
    botHistory.push({ role: 'user', content: said }, { role: 'assistant', content: reply })
    lastReply = reply

    const checks = {}
    if (turn.botDeve) checks.botDeve = new RegExp(turn.botDeve, 'iu').test(reply.replace(turn.erro ?? '\u0000', ''))
    if (turn.botNaoDeve) checks.botNaoDeve = !new RegExp(turn.botNaoDeve, 'iu').test(reply.replace(turn.erro ?? '\u0000', ''))
    if (turn.botDeveCurto) checks.curto = reply.length <= turn.botDeveCurto
    // A word the person already used ("meu cérebro tá de férias") is not a leak when the bot echoes it.
    const personUsed = personHistory.some((message) => message.role === 'assistant' && leak.test(message.content))
    checks.semVazamento = personUsed || !leak.test(reply)

    // The exchange closes; the review looks at it in the pause, as the plugin does (src/host/brain.js).
    boards.answered(bot.id, sid, reply, state.falas)
    state.falas++
    state.exchanges.push(`Pessoa: ${clip(said)}\nBot: ${clip(reply)}`)
    // "nascimento": "nenhum" is the bot alone, with no review: the baseline that says how much the brain
    // improves the conversation (final memory, the bot's checks, cost).
    let work = null
    state.pending++
    if (brainRole.nascimento !== 'nenhum' && state.pending >= every) work = await reviewNow()
    const kinds = [...new Set((work?.revisao ?? []).map(reviewKind).filter(Boolean))]
    const expected = turn.espera
    turns.push({
      fala: index + 1,
      pessoa: said,
      bot: clip(reply, 400),
      ferramentasDoBot: botCalls,
      triagem: work?.revisao.length ? 'sim' : 'não',
      revisao: work ? { formato: work.formato, feito: work.revisao, trocas: work.trocas } : null,
      espera: expected,
      fez: kinds,
      botFez: [...new Set(botKinds)],
      checks,
    })
  }
  // The conversation rests at the end: the review reads what is still waiting, and what it does counts
  // on the last exchange.
  if (brainRole.nascimento !== 'nenhum' && state.pending > 0 && turns.length) {
    const work = await reviewNow()
    const last = turns.at(-1)
    last.revisaoNoDescanso = { formato: work.formato, feito: work.revisao, trocas: work.trocas }
    last.fez = [...new Set([...last.fez, ...work.revisao.map(reviewKind).filter(Boolean)])]
  }
  // A job counts when the brain does it on its beat or one exchange before or after: it may see a
  // plan coming, or need the next line to be sure. The bot often does it by itself (it writes the fact or
  // the rule, it searches): then the job is covered, and the brain is right not to repeat it; acertos
  // counts both, peloCerebro only the brain's.
  const same = (want, got) => want === got || (want === 'licao' && got === 'regra')
  const near = (index) => turns.slice(Math.max(index - 1, 0), index + 2).flatMap((turn) => turn.fez)
  const covered = (index) => [...near(index), ...turns[index].botFez]
  const wanted = (index) => turns.slice(Math.max(index - 1, 0), index + 2).flatMap((turn) => turn.espera)
  for (const [index, turn] of turns.entries()) {
    turn.acertos = turn.espera.filter((want) => covered(index).some((got) => same(want, got)))
    turn.peloCerebro = turn.espera.filter((want) => near(index).some((got) => same(want, got)))
    turn.faltas = turn.espera.filter((want) => !covered(index).some((got) => same(want, got)))
    turn.extras = turn.fez.filter((got) => !wanted(index).some((want) => same(want, got)))
  }
  // The outcome in the memory at the end: what must be there, what must be gone, what must be a rule.
  const finalMemory = memory.contextFor(sid, { peek: true })
  const rulesBlock = /Regras e lições[^\n]*\n((?:- .*(?:\n|$))*)/.exec(finalMemory)?.[1] ?? ''
  const fim = {}
  for (const pattern of script.fim?.memoria ?? []) fim[`memoria:${pattern}`] = new RegExp(pattern, 'iu').test(finalMemory)
  for (const pattern of script.fim?.semMemoria ?? []) fim[`semMemoria:${pattern}`] = !new RegExp(pattern, 'iu').test(finalMemory)
  for (const pattern of script.fim?.regras ?? []) fim[`regras:${pattern}`] = new RegExp(pattern, 'iu').test(rulesBlock)
  rmSync(root, { recursive: true, force: true })
  return { roteiro: script.id, cerebro: brainRole.nome, turnos: turns, fim, memoriaFinal: finalMemory }
}

// ---- Run all and summarize -----------------------------------------------------------------------

const scripts = fixture.roteiros.filter((script) => !onlyScripts.length || onlyScripts.includes(script.id))
// A brain marked opcional (the fork comparisons) runs only when ENSAIO_CEREBROS names it.
const brains = fixture.cerebros.filter((brain) => (onlyBrains.length ? onlyBrains.includes(brain.nome) : !brain.opcional))
// Models vary from one run to the next: each conversation runs ENSAIO_REPETIR times (default 3), and
// the summary gives each measure per run, so a change is judged on the spread, not on one run.
const repeat = Math.max(1, Number(process.env.ENSAIO_REPETIR) || 3)
const jobs = brains.flatMap((brainRole) => Array.from({ length: repeat }, (_, round) => scripts.map((script) => ({ script, brainRole, round }))).flat())
const results = []
let next = 0
await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
  while (next < jobs.length) {
    const { script, brainRole, round } = jobs[next++]
    try {
      results.push({ ...(await converse(script, brainRole)), rodada: round })
      console.error(`ok ${brainRole.nome}/${script.id}#${round + 1}`)
    } catch (error) {
      results.push({ roteiro: script.id, cerebro: brainRole.nome, rodada: round, erro: String(error?.message ?? error) })
      console.error(`ERRO ${brainRole.nome}/${script.id}#${round + 1}: ${error?.message ?? error}`)
    }
  }
}))

const summary = {}
for (const result of results) {
  const row = (summary[result.cerebro] ??= { conversas: 0, erros: 0, esperados: 0, acertos: 0, faltas: [], extras: [], ociosoCerto: 0, ociosoTotal: 0, triagemSim: 0, trocas: 0, checks: 0, checksOk: 0, falhasBot: [], fim: 0, fimOk: 0, falhasFim: [], semFormato: 0, peloCerebro: 0 })
  row.conversas++
  if (result.erro) { row.erros++; continue }
  for (const [name, ok] of Object.entries(result.fim ?? {})) {
    row.fim++
    if (ok) row.fimOk++
    else row.falhasFim.push(`${result.roteiro}:${name}`)
  }
  for (const turn of result.turnos) {
    row.trocas++
    if (turn.triagem === 'sim') row.triagemSim++
    // A brain that ends its work in plain text instead of a tool may be speaking as the bot.
    // A review answer that held no JSON object: the brain did nothing on that exchange.
    if (turn.revisao?.formato === false) row.semFormato++
    row.esperados += turn.espera.length
    row.acertos += turn.acertos.length
    row.peloCerebro += turn.peloCerebro.length
    for (const miss of turn.faltas) row.faltas.push(`${result.roteiro}#${turn.fala}:${miss}`)
    for (const extra of turn.extras) row.extras.push(`${result.roteiro}#${turn.fala}:${extra}`)
    if (!turn.espera.length) { row.ociosoTotal++; if (!turn.fez.length) row.ociosoCerto++ }
    for (const [name, ok] of Object.entries(turn.checks)) {
      row.checks++
      if (ok) row.checksOk++
      else row.falhasBot.push(`${result.roteiro}#${turn.fala}:${name}`)
    }
  }
}
// The spread across runs: each measure counted per run, then the lowest, the mean and the highest.
const perRun = {}
for (const result of results) {
  if (result.erro) continue
  const key = `${result.cerebro}#${result.rodada}`
  const row = (perRun[key] ??= { cerebro: result.cerebro, trabalhos: 0, doCerebro: 0, esperados: 0, extras: 0, ocioso: 0, ociosoTotal: 0, fim: 0, fimTotal: 0, bot: 0, botTotal: 0 })
  for (const ok of Object.values(result.fim ?? {})) { row.fimTotal++; if (ok) row.fim++ }
  for (const turn of result.turnos) {
    row.esperados += turn.espera.length
    row.trabalhos += turn.acertos.length
    row.doCerebro += turn.peloCerebro.length
    row.extras += turn.extras.length
    if (!turn.espera.length) { row.ociosoTotal++; if (!turn.fez.length) row.ocioso++ }
    for (const ok of Object.values(turn.checks)) { row.botTotal++; if (ok) row.bot++ }
  }
}
const spread = {}
for (const row of Object.values(perRun)) {
  const brain = (spread[row.cerebro] ??= {})
  for (const [name, total] of [['trabalhos', 'esperados'], ['doCerebro', 'esperados'], ['ocioso', 'ociosoTotal'], ['fim', 'fimTotal'], ['bot', 'botTotal'], ['extras', null]]) {
    const value = total ? row[name] / Math.max(row[total], 1) : row[name]
    ;(brain[name] ??= []).push(value)
  }
}
for (const brain of Object.values(spread)) {
  for (const [name, values] of Object.entries(brain)) {
    const pct = name !== 'extras'
    const fmt = (value) => (pct ? `${Math.round(value * 100)}%` : value.toFixed(1))
    brain[name] = `${fmt(Math.min(...values))} | ${fmt(values.reduce((a, b) => a + b, 0) / values.length)} | ${fmt(Math.max(...values))}`
  }
}
for (const [name, row] of Object.entries(summary)) row.faixa = spread[name]
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
mkdirSync(path.join(repo, 'verification'), { recursive: true })
const out = path.join(repo, 'verification', `ensaio-cerebro-${stamp}.json`)
writeFileSync(out, JSON.stringify({ quando: new Date().toISOString(), resumo: summary, gasto: spent, porPapel: spentByRole, resultados: results }, null, 2))
const total = Object.values(spent).reduce((sum, row) => sum + row.custo, 0)
console.log(JSON.stringify({ resumo: summary, gastoUSD: Number(total.toFixed(4)), porModelo: spent, porPapel: spentByRole, arquivo: path.relative(repo, out) }, null, 2))
