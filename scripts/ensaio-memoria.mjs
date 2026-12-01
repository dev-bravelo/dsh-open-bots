// Fixed memory trial run (docs/memory.md, acceptance criteria), with the plugin code and a real model.
// It uses the prompt rule (buildPersona), the saving and the automatic search of the memory module and
// the bot_memory_write tool as the bot receives them, in a temporary folder; nothing touches everyday
// data. The answer key is in test/ensaio/memoria.json, made before running.
//
// Usage:
//   node --import ./test/harness-loader.mjs scripts/ensaio-memoria.mjs
//
// Model: the root .env (template in .env.example) or the environment: ENSAIO_BASE_URL, ENSAIO_MODEL_ID,
// ENSAIO_API_KEY (or ENSAIO_API_KEY_REF, the name of the key in the Harness vault) and, optionally,
// ENSAIO_REASONING (the reasoning_effort sent to the route). It spends
// route credits: 28 questions and 12 utterances, one short call each.
//
// The trial run's memory is small and goes in whole, as in the plugin. ENSAIO_MEMORIA=busca turns off
// the whole memory and measures only the search, as in a large memory.
//
// It measures three things:
//   - search: the fact for the question reached the turn context (no model);
//   - answer: the model answered with what was stored (criterion: 80% or more);
//   - spontaneous saving: on the utterances the answer key marks, the bot saved without being asked
//     (hits), and on the others it did not save (undue).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFiles } from '../src/host/files.js'
import { createMemory } from '../src/host/memory.js'
import { buildPersona } from '../src/host/persona.js'
import * as tools from '../src/host/tools.js'
import { vaultKey } from './vault.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

function loadEnv() {
  try {
    for (const line of readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)) {
      const pair = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
      if (pair && !(pair[1] in process.env)) process.env[pair[1]] = pair[2]
    }
  } catch {}
}
loadEnv()
const baseURL = process.env.ENSAIO_BASE_URL?.trim()
const model = process.env.ENSAIO_MODEL_ID?.trim()
const keyRef = process.env.ENSAIO_API_KEY_REF?.trim()
const key = process.env.ENSAIO_API_KEY?.trim() || (keyRef ? vaultKey(keyRef) : undefined)
const reasoning = process.env.ENSAIO_REASONING?.trim()
const onlySearch = process.env.ENSAIO_MEMORIA?.trim() === 'busca'
if (!baseURL || !model) throw new Error('Fill in ENSAIO_BASE_URL and ENSAIO_MODEL_ID in the .env (see .env.example).')

const fixture = JSON.parse(readFileSync(path.join(root, 'test', 'ensaio', 'memoria.json'), 'utf8'))
const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const bot = { ...fixture.bot, sessionId: 'ensaio' }

async function ask(messages, toolList = []) {
  const body = { model, messages, max_tokens: 700 }
  if (toolList.length) body.tools = toolList.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }))
  if (reasoning) body.reasoning_effort = reasoning
  const response = await fetch(`${baseURL.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`the route answered ${response.status}: ${text.slice(0, 200)}`)
  return JSON.parse(text).choices?.[0]?.message ?? {}
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'ensaio-memoria-'))
try {
  const shared = { roster: { bySession: () => bot, get: () => bot }, warn: () => {} }
  const memory = createMemory({ root: dir, files: createFiles(), shared, ...(onlySearch ? { fullChars: 0 } : {}) })
  for (const fato of fixture.fatos) await memory.write(bot.id, { ...fato, origem: 'ensaio' })
  const persona = buildPersona({ bot, botProfile: fixture.persona })

  // 1 and 2: search and answer, each question in a new conversation, as after "Nova conversa".
  const respostas = []
  for (const [index, item] of fixture.perguntas.entries()) {
    const sessionId = `pergunta-${index}`
    memory.takeSaid(sessionId, item.pergunta)
    const context = memory.contextFor(sessionId)
    const found = item.espera.some((word) => fold(context).includes(fold(word)))
    const messages = [{ role: 'system', content: persona }]
    if (context) messages.push({ role: 'user', content: `Current runtime context.\n\n${context}` })
    messages.push({ role: 'user', content: item.pergunta })
    const reply = await ask(messages)
    const said = reply.content ?? ''
    respostas.push({ pergunta: item.pergunta, busca: found, acerto: item.espera.some((word) => fold(said).includes(fold(word))), resposta: said.replace(/\s+/g, ' ').slice(0, 160) })
  }

  // 3: spontaneous saving, with the self tools the bot has in the conversation.
  const offered = [tools.botMemoryWrite(shared), tools.botProfileUpdate(shared), tools.botMemoryRecall(shared)]
  const gravacoes = []
  for (const item of fixture.gravacao) {
    const reply = await ask([{ role: 'system', content: persona }, { role: 'user', content: item.fala }], offered)
    const calls = (reply.tool_calls ?? []).map((call) => call.function?.name)
    const gravou = calls.some((name) => name === 'bot_memory_write' || name === 'bot_profile_update')
    gravacoes.push({ fala: item.fala, grava: item.grava, gravou, ferramentas: calls })
  }

  const pct = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0)
  const buscas = respostas.filter((item) => item.busca).length
  const acertos = respostas.filter((item) => item.acerto).length
  const marcadas = gravacoes.filter((item) => item.grava)
  const livres = gravacoes.filter((item) => !item.grava)
  const espontaneas = marcadas.filter((item) => item.gravou).length
  const indevidas = livres.filter((item) => item.gravou).length
  console.log(JSON.stringify({ modelo: model, respostas, gravacoes }, null, 2))
  console.log(`\n== summary (memory ${onlySearch ? 'search only' : 'whole'})`)
  console.log(`search: the fact reached the turn in ${buscas}/${respostas.length} (${pct(buscas, respostas.length)}%)`)
  console.log(`answer: got ${acertos}/${respostas.length} right (${pct(acertos, respostas.length)}%), criterion 80%`)
  console.log(`spontaneous saving: ${espontaneas}/${marcadas.length} hits (${pct(espontaneas, marcadas.length)}%), ${indevidas}/${livres.length} undue`)
  process.exitCode = pct(acertos, respostas.length) >= 80 ? 0 : 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}
