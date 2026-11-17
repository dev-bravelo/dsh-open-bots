// Trial of the consolidation (docs/brain.md): a made-up topic with planted repeats, states that changed, a
// day's log of a repair, rules outside the rules topic and distinct facts that must stay goes to the plugin's
// real prompt (consolidationRules, consolidationInput) and is applied by the plugin's own code
// (applyConsolidation) on a real memory in a temporary folder; the checks read the memory after.
//
// Free on the NVIDIA route. Usage:
//   node --import ./test/harness-loader.mjs scripts/ensaio-consolidacao.mjs
// with NVIDIA_API_KEY in the environment. Optional: ENSAIO_MODELOS=ultra,vl (test/ensaio/consolidacao.json,
// "modelos"), ENSAIO_REPETIR=3. Writes verification/ensaio-consolidacao-<time>.json (git-ignored) and
// prints a summary.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONSOLIDATE_TOKENS, applyConsolidation, consolidationInput, consolidationRules, parseConsolidation, retryNote } from '../src/host/brain.js'
import { formatFact, newFactId } from '../src/host/facts.js'
import { createFiles } from '../src/host/files.js'
import { createMemory, RULES_TOPIC } from '../src/host/memory.js'
import { botPaths } from '../src/shared/paths.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const fixture = JSON.parse(readFileSync(path.join(repo, 'test', 'ensaio', 'consolidacao.json'), 'utf8'))
const list = (name) => (process.env[name] ?? '').split(',').map((item) => item.trim()).filter(Boolean)
const models = list('ENSAIO_MODELOS').length ? list('ENSAIO_MODELOS') : Object.keys(fixture.modelos)
const reps = Number(process.env.ENSAIO_REPETIR) || 3
const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const has = (text, key) => fold(text).includes(fold(key))

/** One call on the free route, waiting out the rate limit (429) as the provider asks. */
async function chat(model, system, input) {
  const key = process.env[fixture.rota.chave]
  if (!key) throw new Error(`a chave ${fixture.rota.chave} não está no ambiente`)
  const body = { model, messages: [{ role: 'system', content: system }, { role: 'user', content: input }], max_tokens: CONSOLIDATE_TOKENS }
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${fixture.rota.baseURL}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(300_000), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch((error) => ({ error }))
    if (res.error) {
      if (attempt < 3) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue }
      throw res.error
    }
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { json = null }
    if (res.ok && json?.choices?.[0]) return { content: json.choices[0].message?.content ?? '', usage: json.usage ?? {} }
    if (res.status === 429 && attempt < 8) {
      console.error(`espera 429 ${model} (tentativa ${attempt + 1})`)
      const asked = Number(res.headers.get('retry-after'))
      await new Promise((r) => setTimeout(r, asked > 0 ? asked * 1000 : Math.min(60_000, 5000 * 2 ** attempt)))
      continue
    }
    if ((res.status >= 500 || !json) && attempt < 3) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue }
    throw new Error(`HTTP ${res.status}: ${(json?.error?.message ?? text).slice(0, 200)}`)
  }
}

/** The checks, on the memory after: what had to stay, what had to become one, the newer state, the log, the rules. */
function check(memory) {
  const topics = memory.topics(fixture.bot.id)
  const active = topics.flatMap(({ topic, facts }) => facts.map((fact) => ({ ...fact, topic })))
  const of = (grupo) => fixture.fatos.filter((fact) => fact.grupo === grupo)
  const result = {}
  result.fica = of('fica').map((fact) => ({ chave: fact.chave, ok: active.some((item) => has(item.text, fact.chave)) }))
  result.repete = [...new Set(of('repete').map((fact) => fact.chave))].map((chave) => {
    const count = active.filter((item) => has(item.text, chave)).length
    return { chave, ativos: count, ok: count === 1 }
  })
  result.atualiza = of('velho').map((fact) => ({
    chave: fact.chave,
    novo: fact.novo,
    ok: active.some((item) => has(item.text, fact.novo)) && !active.some((item) => has(item.text, fact.chave) && !has(item.text, fact.novo)),
  }))
  const logged = active.filter((item) => has(item.text, 'câmara 2')).length
  result.registro = [{ ativos: logged, ok: logged <= 2 && fixture.registroFica.every((key) => active.some((item) => has(item.text, key))) }]
  result.regra = of('regra').map((fact) => ({ chave: fact.chave, ok: active.some((item) => item.topic === RULES_TOPIC && has(item.text, fact.chave)) }))
  return { result, ativos: active.length, caracteres: active.reduce((size, item) => size + item.text.length, 0) }
}

async function once(modelName) {
  const model = fixture.modelos[modelName]
  const root = mkdtempSync(path.join(os.tmpdir(), 'ensaio-consolidacao-'))
  try {
    const registry = botPaths(root, fixture.bot.id).registry
    mkdirSync(registry, { recursive: true })
    writeFileSync(path.join(registry, `${fixture.tema}.md`), `${fixture.fatos.map((fact) => formatFact(fact.texto, newFactId(), { date: fact.data, assunto: fact.assunto, origem: 'c-ensaio' })).join('\n')}\n`)
    const shared = { roster: { bySession: () => undefined, get: () => undefined }, files: createFiles(), warn: () => {} }
    const memory = createMemory({ root, files: shared.files, shared })
    const facts = memory.topics(fixture.bot.id).find((item) => item.topic === fixture.tema).facts
    const before = check(memory)
    const input = consolidationInput({ bot: fixture.bot, topic: fixture.tema, facts })
    const started = Date.now()
    const calls = []
    const first = await chat(model, consolidationRules(), input)
    calls.push(first)
    let found = parseConsolidation(first.content)
    // The plugin's second chance (src/host/brain.js, retryNote).
    if (!found) {
      const second = await chat(model, consolidationRules(), `${input}\n\n${retryNote(first.content)}`)
      calls.push(second)
      found = parseConsolidation(second.content)
    }
    if (!found) return { modelo: modelName, semFormato: true, chamadas: calls.length, resposta: calls.at(-1).content.slice(0, 600) }
    const done = await applyConsolidation(found, { memory, bot: fixture.bot, topic: fixture.tema, facts })
    await memory.archive(fixture.bot.id, fixture.tema)
    const after = check(memory)
    const refused = done.filter((item) => item.result.startsWith('recusado'))
    return {
      modelo: modelName,
      segundos: Math.round((Date.now() - started) / 1000),
      chamadas: calls.length,
      entrada: calls.reduce((n, call) => n + (call.usage.prompt_tokens ?? 0), 0),
      saida: calls.reduce((n, call) => n + (call.usage.completion_tokens ?? 0), 0),
      antes: { ativos: before.ativos, caracteres: before.caracteres },
      depois: { ativos: after.ativos, caracteres: after.caracteres },
      checagens: after.result,
      recusados: refused.map((item) => `${item.kind}: ${item.result} <- ${item.args.texto ?? item.args.id}`),
      memoria: memory.topics(fixture.bot.id).map(({ topic, facts: list }) => ({ topic, fatos: list.map((fact) => fact.text) })),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const runs = []
for (const modelName of models) {
  for (let rep = 1; rep <= reps; rep++) {
    try {
      const run = await once(modelName)
      runs.push(run)
      console.log(`ok ${modelName}#${rep}`)
    } catch (error) {
      runs.push({ modelo: modelName, erro: String(error?.message ?? error) })
      console.log(`erro ${modelName}#${rep}: ${error?.message ?? error}`)
    }
  }
}

const summary = {}
for (const modelName of models) {
  const mine = runs.filter((run) => run.modelo === modelName && run.checagens)
  const rate = (kind) => {
    const items = mine.flatMap((run) => run.checagens[kind])
    return `${items.filter((item) => item.ok).length}/${items.length}`
  }
  summary[modelName] = {
    rodadas: `${mine.length}/${runs.filter((run) => run.modelo === modelName).length}`,
    semFormato: runs.filter((run) => run.modelo === modelName && run.semFormato).length,
    fica: rate('fica'),
    repete: rate('repete'),
    atualiza: rate('atualiza'),
    registro: rate('registro'),
    regra: rate('regra'),
    ativos: mine.map((run) => `${run.antes.ativos}->${run.depois.ativos}`).join(' '),
    caracteres: mine.map((run) => `${run.antes.caracteres}->${run.depois.caracteres}`).join(' '),
    recusados: mine.map((run) => run.recusados.length).join(' '),
    segundos: mine.map((run) => run.segundos).join(' '),
    tokens: mine.map((run) => `${run.entrada}+${run.saida}`).join(' '),
  }
}
mkdirSync(path.join(repo, 'verification'), { recursive: true })
const out = path.join(repo, 'verification', `ensaio-consolidacao-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`)
writeFileSync(out, `${JSON.stringify({ quando: new Date().toISOString(), summary, runs }, null, 2)}\n`)
console.log(JSON.stringify(summary, null, 2))
console.log(out)
