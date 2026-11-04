// Brain stage A (docs/brain.md): measures each candidate model straight on the API, without the
// Harness, before putting the two layers together. Candidates, utterances, tasks and answer key live in
// test/ensaio/modelos.json (route and model, no key), written before running.
//
// Usage:
//   node --import ./test/harness-loader.mjs scripts/ensaio-modelos.mjs
//
// Keys: the root .env or the environment, with the name each route asks for in modelos.json
// (VENICE_API_KEY, NVIDIA_API_KEY). A route without a key is left out. It spends credits: 10
// utterances per conversation variant and 5 tasks per brain variant. ENSAIO_SO=id1,id2 runs only those
// variants; ENSAIO_AMOSTRA=n cuts the utterances and tasks to the first n.
//
// Conversation: the plugin persona (buildPersona) plus the brain rule, with the task tool and the
// bot's memory tools. It measures whether it delegated when it should, whether it wrote the call as
// text, how long until the first visible output (text or call, not counting reasoning) and the speed.
// Brain: a fake search returns a fixed finding, and the result comes through the structured_output
// tool, as in the Harness subagent. It measures whether it searched, whether the result is valid and
// whether the facts of the finding arrived intact.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { buildPersona } from '../src/host/persona.js'
import * as tools from '../src/host/tools.js'
import { fold, loadEnv, median, root, stream } from './ensaio-api.mjs'

loadEnv()

const fixture = JSON.parse(readFileSync(path.join(root, 'test', 'ensaio', 'modelos.json'), 'utf8'))
const memoria = JSON.parse(readFileSync(path.join(root, 'test', 'ensaio', 'memoria.json'), 'utf8'))
const only = (process.env.ENSAIO_SO ?? '').split(',').map((id) => id.trim()).filter(Boolean)
const sample = Number(process.env.ENSAIO_AMOSTRA) || Infinity
const call = (variant, messages, toolList, maxTokens) => stream(fixture.rotas[variant.rota], variant, messages, toolList, maxTokens)

async function conversation(variant) {
  const bot = { ...memoria.bot, sessionId: 'ensaio' }
  const shared = { roster: { bySession: () => bot, get: () => bot }, warn: () => {} }
  const system = `${buildPersona({ bot, botProfile: memoria.persona })}\n\n${fixture.conversa.regra}`
  const offered = [fixture.conversa.ferramenta, tools.botMemoryWrite(shared), tools.botMemoryRecall(shared)]
  const results = []
  for (const item of fixture.conversa.falas.slice(0, sample)) {
    try {
      const reply = await call(variant, [{ role: 'system', content: system }, { role: 'user', content: item.fala }], offered, 600)
      const delegated = reply.calls.some((call) => call.name === 'cerebro_tarefa')
      results.push({
        fala: item.fala,
        precisa: item.cerebro,
        delegou: delegated,
        certo: delegated === item.cerebro,
        comoTexto: /tool_call|<\||"name"\s*:|cerebro_tarefa\s*\(/i.test(reply.content),
        markdown: /\*\*|^#|^\s*[-*] /m.test(reply.content),
        primeira: reply.firstVisible,
        fim: reply.ended,
        raciocinio: reply.reasoning.length,
        velocidade: reply.speed,
        custo: reply.cost,
        resposta: reply.content.replace(/\s+/g, ' ').trim().slice(0, 240),
        chamadas: reply.calls.map((call) => `${call.name}(${call.args.slice(0, 120)})`),
      })
    } catch (error) {
      results.push({ fala: item.fala, precisa: item.cerebro, erro: String(error.message ?? error).slice(0, 200) })
    }
  }
  return results
}

function checkResult(args, task) {
  let value
  try {
    value = JSON.parse(args || '{}')
  } catch {
    return { valido: false, motivo: 'arguments are not JSON' }
  }
  const schema = fixture.cerebro.esquema
  const valid = typeof value.contar === 'string' && value.contar.trim() && Array.isArray(value.fatos) && value.fatos.every((fact) => typeof fact === 'string') && schema.properties.estado.enum.includes(value.estado)
  if (!valid) return { valido: false, motivo: 'outside the schema', value }
  const said = fold(`${value.contar} ${value.fatos.join(' ')}`)
  const kept = task.fatos.filter((fact) => said.includes(fold(fact)))
  return { valido: true, value, fatosOk: kept.length === task.fatos.length, estadoOk: task.estados.includes(value.estado), palavras: value.contar.trim().split(/\s+/).length }
}

async function brain(variant) {
  const offered = [fixture.cerebro.busca, { name: 'structured_output', description: 'Report your final structured result. Call this exactly once, when your answer is complete.', parameters: fixture.cerebro.esquema }]
  const results = []
  for (const task of fixture.cerebro.tarefas.slice(0, sample)) {
    const messages = [{ role: 'system', content: fixture.cerebro.sistema }, { role: 'user', content: task.tarefa }]
    const entry = { tarefa: task.tarefa, buscou: false, lembrete: false, voltas: 0, tempo: 0, custo: 0, raciocinio: 0, velocidades: [] }
    try {
      for (let round = 0; round < 5 && !entry.resultado; round++) {
        const reply = await call(variant, messages, offered, 4000)
        entry.voltas++
        entry.tempo += reply.ended
        entry.custo += reply.cost
        entry.raciocinio += reply.reasoning.length
        if (reply.speed) entry.velocidades.push(reply.speed)
        const final = reply.calls.find((call) => call.name === 'structured_output')
        if (final) {
          entry.resultado = checkResult(final.args, task)
          break
        }
        if (!reply.calls.length) {
          if (entry.lembrete) break
          // The Harness subagent does not accept text as a result either; one reminder, once.
          entry.lembrete = true
          messages.push({ role: 'assistant', content: reply.content }, { role: 'user', content: 'Chame structured_output com o resultado.' })
          continue
        }
        const assistant = { role: 'assistant', content: reply.content || null, tool_calls: reply.calls.map((call, index) => ({ id: call.id || `call_${round}_${index}`, type: 'function', function: { name: call.name, arguments: call.args } })) }
        if (reply.reasoning) assistant.reasoning_content = reply.reasoning
        messages.push(assistant)
        for (const call of assistant.tool_calls) {
          if (call.function.name === 'buscar') entry.buscou = true
          messages.push({ role: 'tool', tool_call_id: call.id, content: call.function.name === 'buscar' ? task.achado : 'Ferramenta desconhecida.' })
        }
      }
      if (!entry.resultado) entry.resultado = { valido: false, motivo: 'finished without structured_output' }
    } catch (error) {
      entry.erro = String(error.message ?? error).slice(0, 200)
    }
    results.push(entry)
  }
  return results
}

function summarize(variant, results) {
  const ok = results.filter((item) => !item.erro)
  if (variant.papel === 'conversa') {
    const seconds = (ms) => ms && +(ms / 1000).toFixed(2)
    const first = median(ok.map((item) => item.primeira))
    const speed = median(ok.map((item) => item.velocidade))
    const right = ok.filter((item) => item.certo).length
    const asText = ok.filter((item) => item.comoTexto).length
    return {
      id: variant.id,
      erros: results.length - ok.length,
      decisoes: `${right}/${results.length}`,
      comoTexto: asText,
      primeira: seconds(first),
      primeiraConversa: seconds(median(ok.filter((item) => !item.precisa).map((item) => item.primeira))),
      raciocinio: median(ok.map((item) => item.raciocinio)),
      velocidade: speed && Math.round(speed),
      custo: +ok.reduce((sum, item) => sum + item.custo, 0).toFixed(4),
      passa: results.length === ok.length && right >= Math.ceil(results.length * 0.9) && !asText && first !== null && first <= 1500 && speed >= 40,
    }
  }
  const valid = ok.filter((item) => item.resultado?.valido)
  const facts = valid.filter((item) => item.resultado.fatosOk && item.resultado.estadoOk).length
  const speed = median(ok.flatMap((item) => item.velocidades))
  return {
    id: variant.id,
    erros: results.length - ok.length,
    buscou: `${ok.filter((item) => item.buscou).length}/${results.length}`,
    validos: `${valid.length}/${results.length}`,
    lembretes: ok.filter((item) => item.lembrete).length,
    fatos: `${facts}/${results.length}`,
    tempo: median(ok.map((item) => item.tempo)) && +(median(ok.map((item) => item.tempo)) / 1000).toFixed(1),
    raciocinio: median(ok.map((item) => item.raciocinio)),
    velocidade: speed && Math.round(speed),
    custo: +ok.reduce((sum, item) => sum + item.custo, 0).toFixed(4),
    passa: results.length === ok.length && valid.length === results.length && facts === results.length && speed >= 20,
  }
}

const variants = fixture.variantes.filter((variant) => !only.length || only.includes(variant.id))
const missing = [...new Set(variants.filter((variant) => !process.env[fixture.rotas[variant.rota].chave]?.trim()).map((variant) => variant.rota))]
for (const route of missing) console.log(`No ${fixture.rotas[route].chave}: route ${route} is left out.`)
const runnable = variants.filter((variant) => !missing.includes(variant.rota))

// One queue per route, so no route's request limit is exceeded; the routes run together.
const report = []
await Promise.all(Object.keys(fixture.rotas).map(async (route) => {
  for (const variant of runnable.filter((item) => item.rota === route)) {
    const results = variant.papel === 'conversa' ? await conversation(variant) : await brain(variant)
    const summary = summarize(variant, results)
    report.push({ variant, results, summary })
    console.error(`done: ${variant.id} ${JSON.stringify(summary)}`)
  }
}))
report.sort((a, b) => fixture.variantes.indexOf(a.variant) - fixture.variantes.indexOf(b.variant))
console.log(JSON.stringify(report.map(({ variant, results }) => ({ id: variant.id, modelo: variant.modelo, rota: variant.rota, results })), null, 2))
console.log('\n== conversation summary (criterion: 9/10 decisions, nothing written as text, first output within 1.5 s, 40 tokens/s)')
console.table(report.filter(({ variant }) => variant.papel === 'conversa').map(({ summary }) => summary))
console.log('== brain summary (criterion: 5/5 valid, 5/5 with the right facts and state, 20 tokens/s)')
console.table(report.filter(({ variant }) => variant.papel === 'cerebro').map(({ summary }) => summary))
console.log(`total cost: US$ ${report.reduce((sum, { summary }) => sum + summary.custo, 0).toFixed(4)}`)
