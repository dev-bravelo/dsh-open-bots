// The bot's brain (docs/brain.md): in each pause of a bot conversation, one review call returns what to
// save, supersede, correct with proof, check with a search or use for the conduct, and the plugin applies it
// with the tools' checks; the requested task returns a receipt and
// delivers the result in the conversation that asked. The children are born through the official path with
// the reserved id, get their own prompt and tools, use the bot's model or the chosen one, and, if they fail,
// the conversation goes on alone (decisions 17 to 19).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import {
  BOARD_CONTEXT,
  BRAIN_LIMIT,
  CONSOLIDATE_GROWTH,
  CONSOLIDATE_ITEMS,
  CONSOLIDATE_MIN,
  CONSOLIDATE_REST_MAX,
  CONSOLIDATE_TOKENS,
  PAUSE_MS,
  REVIEW_ITEMS,
  REVIEW_KIND,
  REVIEW_TOKENS,
  SLEEP_AFTER_MS,
  SLEEP_EVERY,
  RESULT_SCHEMA,
  SOURCE_KIND,
  apply,
  applyConsolidation,
  applyReview,
  brainCancel,
  brainOptions,
  brainOptionsFor,
  brainTask,
  consolidationInput,
  consolidationRules,
  createBrain,
  dueTopic,
  identity,
  parseConsolidation,
  parseReview,
  resultMessage,
  reviewInput,
  retryNote,
  reviewRules,
  sleepCadence,
} from '../../src/host/brain.js'
import { createBoards, scripted, tookUp } from '../../src/host/board.js'
import { createFiles } from '../../src/host/files.js'
import { createMemory } from '../../src/host/memory.js'
import { createScopes } from '../../src/host/scopes.js'

/** A fake activation: the result comes out when the test calls finish(result) or fail(error). */
function activation(childId) {
  let finish
  let fail
  const result = new Promise((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  return { childId, result, finish, fail, disposed: 0, async dispose() { this.disposed++ } }
}

/** Global tools the brain inherits from the conversation. */
const GLOBALS = ['web_search', 'web_fetch', 'pwsh', 'ask_user_question', 'send_message', 'schedule_create']
/** From the child's scope: visible in it, outside the global list (the task's structured_output and subagent). */
const SCOPED = ['structured_output', 'subagent']
/** Tools the agent mode assembles on the child; in the Harness, some arrive after it is born. */
const preset = []
/** What each child sees, like `ctx.tools.schemas(agent)`: globals, mode, scope and the ones registered on it. */
const seen = new Map()
/** The denials in effect on each child, if the plugin ever restricted one (it must not). */
const denied = new Map()

/** The child the Harness creates inside startActivation; the plugin prepares it at agent/created. */
function child(id) {
  const made = { id, sections: [], restrictions: [], guards: [], tools: [], listeners: new Map() }
  made.ctx = {
    // Every listener the plugin puts on the child, such as agent/pre-step, shows up here.
    on: (name, listener) => {
      if (!made.listeners.has(name)) made.listeners.set(name, [])
      made.listeners.get(name).push(listener)
      return () => made.listeners.get(name).splice(made.listeners.get(name).indexOf(listener), 1)
    },
    systemPrompt: {
      section: (section) => {
        // As in the Harness: a section without a numeric order is refused (stage B2 finding).
        if (!Number.isFinite(section.order)) throw new Error(`prompt section "${section.name}" order must be a finite number`)
        made.sections.push(section)
      },
    },
    tools: {
      restrict: (filter) => {
        // As in the Harness (stage B2): a child-scope name in the restriction is refused, with the list of globals.
        const known = [...GLOBALS, ...preset]
        const unknown = filter.deny?.find((name) => !known.includes(name))
        if (unknown) throw new Error(`tools.restrict() names unknown global tool "${unknown}"; known global tools: ${known.join(', ')}`)
        made.restrictions.push(filter)
        denied.set(made, filter.deny)
        return () => denied.get(made) === filter.deny && denied.delete(made)
      },
      guard: (guard) => made.guards.push(guard),
      register: (tool) => made.tools.push(tool),
    },
  }
  // As in the Harness (dsh-tools `schemas(scope)`): a restricted global tool is no longer visible;
  // the scope's own tools stay visible.
  seen.set(made, () => [...[...GLOBALS, ...preset].filter((name) => !denied.get(made)?.includes(name)), ...SCOPED, ...made.tools.map((tool) => tool.name)])
  return made
}

// The existing tests review each exchange (`sono.trocas: 1`); the sleep tests set their own cadence.
function setup({ config = { cerebro: { sono: { trocas: 1 } } }, cold = false, brain = null } = {}) {
  // The fake Harness state starts clean in each test, even if a previous one failed midway.
  preset.length = 0
  seen.clear()
  denied.clear()
  const bot = { id: 'ana', name: 'Ana', sessionId: 's-ana', brain }
  const received = []
  const conversation = { id: 's-ana', followup: (input) => received.push(input) }
  const agents = new Map(cold ? [] : [['s-ana', conversation]])
  const started = []
  const resolved = []
  const renamed = []
  const warnings = []
  const memoryWrites = []
  const review = { answers: [], calls: [] }
  const shared = {
    roster: { get: (id) => (id === bot.id ? bot : undefined), bySession: (id) => (id === bot.sessionId ? bot : undefined) },
    memory: {
      contextFor: () => 'Memória guardada, inteira:\n- É alérgica a camarão. (f-1)',
      similar: (_botId, args) => (/vegetariano/.test(args.texto) ? { id: 'f-9', text: 'O namorado é vegetariano.' } : undefined),
      write: async (botId, args) => (memoryWrites.push({ botId, ...args }), { id: 'f-10', duplicate: false }),
    },
    warn: (message) => warnings.push(message),
  }
  const ctx = {
    agents: { get: (id) => agents.get(id) },
    tools: { schemas: (scope) => (scope ? seen.get(scope)() : GLOBALS).map((name) => ({ name })) },
    sessionController: {
      async rename(request) {
        renamed.push(request)
        agents.set('s-ana', conversation)
      },
    },
    llm: {
      async resolveCallConfig(options) {
        resolved.push(options)
        if (options.provider === 'sem-rota') throw new Error('LLM provider "sem-rota" is not registered')
      },
      // The review: each call takes the next answer from the queue (text, promise of text or error); with an empty queue, nothing to do.
      async prepareCall(config, _signal, configure) {
        const controls = configure ? configure({ ...config }, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }) : config
        // `review.byModel` answers by model (and by what was asked) instead of from the queue: for a model that always fails.
        const byModel = review.byModel
        const next = byModel ? undefined : review.answers.length ? review.answers.shift() : '{}'
        return {
          config: controls,
          async *stream(options) {
            review.calls.push({ config: controls, options })
            const answer = await (byModel ? byModel(config.model, options) : next)
            if (answer instanceof Error) {
              yield { type: 'finish', reason: { kind: 'error', failure: { message: answer.message, code: 'X' } } }
              return
            }
            yield { type: 'reasoning-delta', index: 0, text: 'sim? não?' }
            // { cut: text }: an answer the provider cut at the size limit.
            const cut = answer && typeof answer === 'object'
            yield { type: 'text-delta', index: 1, text: cut ? answer.cut : answer }
            yield { type: 'finish', reason: { kind: cut ? 'max-tokens' : 'stop' } }
          },
        }
      },
    },
    subagents: {
      async startActivation(spec) {
        const kid = child(spec.childId)
        shared.brain.setupChild(kid)
        const run = activation(spec.childId)
        started.push({ spec, run, kid })
        return run
      },
    },
  }
  shared.brain = createBrain(ctx, config, shared)
  const exec = { agent: conversation, signal: new AbortController().signal }
  return { bot, ctx, shared, exec, started, resolved, received, renamed, warnings, memoryWrites, conversation, review }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
}
const done = (structured) => ({ stopReason: 'completed', output: [], ...(structured ? { structured } : {}) })
const person = (text, source) => ({ type: 'user/message', data: { content: [{ type: 'text', text }], ...(source ? { source } : {}) } })
const reply = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
/** The header of the request the conversation made to the model, as the Harness log carries it. */
const header = (provider, model) => ({ type: 'request/header', data: { header: { config: { provider, model } } } })

/** An exchange between the person and the bot, until the conversation stops working. */
function exchange({ shared, bot, conversation }, said, answer) {
  shared.brain.heard(bot, person(said))
  shared.brain.heard(bot, reply(answer))
  shared.brain.idle(bot, conversation)
}

/** The resident finished what fit in the exchange and calls aguardar_troca: the promise brings the next exchange. */
/** A task child, to reach the board and memory tools the check and the task get. */
async function kidOf(h, tarefa = 'Pesquisar.') {
  await brainTask(h.shared).execute({ tarefa }, h.exec)
  const child = h.started.at(-1)
  // Finished, so no task in progress shows up in the context; its tools still answer.
  child.run.finish(done())
  await settle()
  return child
}
/** The text the review received and its system, from the fake call. */
const reviewed = (call) => ({ system: call.options.system, input: call.options.messages[0].content[0].text })
/** A review answer, as the model would write it. */
const answer = (value) => JSON.stringify({ gravar: [], superar: [], corrigir: [], conduzir: [], ...value })

test('the task is born through the official path, with a reserved id, schema, plugin delivery, and the receipt comes out right away', async () => {
  const { exec, shared, started, resolved } = setup()
  const receipt = await brainTask(shared).execute({ tarefa: 'Ver se chove amanhã em Curitiba.' }, exec)
  const [{ spec, run }] = started
  assert.match(spec.childId, /^[0-9a-f-]{36}$/, 'the plugin reserves the id to recognize the child at birth')
  assert.equal(run.childId, spec.childId)
  assert.match(receipt, new RegExp(`^Tarefa em andamento \\(id ${spec.childId}\\)`))
  assert.match(receipt, /Não conte resultado nenhum antes/)
  assert.match(receipt, /diga do seu jeito que vai ver, sem falar em cérebro/, 'the receipt does not tell the bot to announce the brain (leak fix)')
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.signal, exec.signal)
  assert.equal(spec.request.parent, exec.agent)
  assert.deepEqual(spec.request.outputSchema, RESULT_SCHEMA)
  assert.notEqual(spec.request.signal, exec.signal, 'stopping the bot turn does not stop the brain')
  assert.equal(spec.request.prompt[0].text, 'O bot: Ana\n\nTarefa (para contar: a pessoa pediu este dado): Ver se chove amanhã em Curitiba.')
  assert.equal(spec.request.agentOptions, undefined, 'with no choice, the brain uses the bot model')
  assert.deepEqual(resolved, [])
  assert.equal(shared.brain.list({ id: 'ana' }).length, 1)
})

test('when born, the brain gets its whole prompt, the board and memory tools, and keeps every tool of the conversation', async () => {
  const { exec, shared, started } = setup()
  await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec)
  const { kid } = started[0]
  assert.equal(kid.sections.length, 1)
  assert.equal(kid.sections[0].complete, true, 'in place of the inherited coding-agent prompt')
  const prompt = kid.sections[0].text()
  assert.match(prompt, /nunca fala com ela/)
  assert.match(prompt, /chame structured_output uma única vez/)
  assert.match(prompt, /Hoje é /)
  // No tool is hidden (user, 2026-11-11): its prompt says what is its work, and a hidden list that
  // changed from step to step cost the whole provider cache.
  assert.deepEqual(kid.restrictions, [], 'no restriction')
  assert.deepEqual(kid.tools.map((tool) => tool.name), ['nota_escrever', 'conducao_escrever', 'nota_apagar', 'memoria_gravar', 'correcao_escrever', 'memoria_esquecer'])
  assert.deepEqual(kid.guards, [], 'nothing checked or refused at execution')
  assert.match(identity('tarefa'), /Sem pedido, nada que mexa fora do bot/, 'the prompt says what is its work')
})

test('the brain sees the same tools as the conversation on every step, also when the mode adds tools later', async () => {
  const { exec, shared, started } = setup()
  await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec)
  const { kid } = started[0]
  preset.push('workflow')
  assert.deepEqual(kid.restrictions, [], 'nothing is hidden, so the tool list does not flip and the provider cache holds')
  assert.ok(seen.get(kid)().includes('workflow'))
  preset.length = 0
})

test('brain model: the roster one, the setting one or the bot one; one that does not answer falls back to the bot one with a notice', async () => {
  const route = { provider: 'nvidia', model: 'nemotron', reasoningEffort: 'high' }
  assert.deepEqual(brainOptionsFor({ brain: { provider: 'venice', model: 'flash' } }, { cerebro: route }), { provider: 'venice', model: 'flash' })
  assert.deepEqual(brainOptionsFor({ brain: null }, { cerebro: route }), route)
  assert.equal(brainOptionsFor({ brain: null }, {}), undefined)
  assert.equal(brainOptions({ cerebro: { provider: 'nvidia' } }), undefined, 'with no model, the bot one applies')

  const chosen = setup({ brain: { provider: 'nvidia', model: 'nemotron' } })
  await brainTask(chosen.shared).execute({ tarefa: 'Pesquisar.' }, chosen.exec)
  assert.deepEqual(chosen.resolved, [{ provider: 'nvidia', model: 'nemotron' }], 'the route is checked beforehand')
  assert.deepEqual(chosen.started[0].spec.request.agentOptions, { provider: 'nvidia', model: 'nemotron' })

  const broken = setup({ brain: { provider: 'sem-rota', model: 'x' } })
  await brainTask(broken.shared).execute({ tarefa: 'Pesquisar.' }, broken.exec)
  assert.equal(broken.started.length, 1, 'the task goes on, without friction')
  assert.equal(broken.started[0].spec.request.agentOptions, undefined, 'on the bot model')
  assert.match(broken.shared.brain.contextFor(broken.bot), /O modelo escolhido para o seu cérebro \(sem-rota\/x\) não respondeu agora .*usa o seu modelo/)
  assert.match(broken.warnings.at(-1), /usa o modelo do bot: sem-rota\/x não respondeu/)
  // One warning per reason, not one per piece of work: the configuration keeps failing at every pause and task.
  broken.shared.brain.heard(broken.bot, header('deepseek', 'deepseek-v4-flash'))
  for (let n = 0; n < 3; n++) {
    exchange(broken, 'Oi.', 'Oi!')
    await settle()
  }
  await brainTask(broken.shared).execute({ tarefa: 'Pesquisar de novo.' }, broken.exec)
  assert.equal(broken.warnings.filter((message) => /usa o modelo do bot: sem-rota\/x não respondeu/.test(message)).length, 1)
  assert.match(broken.shared.brain.contextFor(broken.bot), /sem-rota\/x\) não respondeu agora/, 'the bot keeps being told')
  // The configuration resolves again (another model chosen): the note leaves.
  broken.bot.brain = { provider: 'nvidia', model: 'nemotron' }
  exchange(broken, 'Oi.', 'Oi!')
  await settle()
  assert.doesNotMatch(broken.shared.brain.contextFor(broken.bot), /não respondeu agora/)
})

test('brain model with a reasoning level the model does not offer: the brain keeps the model, without the level, and is not refused', async () => {
  const h = setup({ brain: { provider: 'nvidia', model: 'nemotron', reasoningEffort: 'max' } })
  h.shared.model = { withSupportedEffort: async ({ reasoningEffort: _dropped, ...rest }) => rest }
  await brainTask(h.shared).execute({ tarefa: 'Pesquisar.' }, h.exec)
  assert.deepEqual(h.resolved, [{ provider: 'nvidia', model: 'nemotron' }], 'checked without the level')
  assert.deepEqual(h.started[0].spec.request.agentOptions, { provider: 'nvidia', model: 'nemotron' }, 'on the chosen model, not the bot one')
  assert.doesNotMatch(h.shared.brain.contextFor(h.bot), /não respondeu/, 'no false notice that the model failed')
})

test('working: the brain icon shows only while the brain does something, and the interface pulse is bumped when it flips', async () => {
  const h = setup()
  let bumps = 0
  h.shared.pulse = { bump: () => bumps++ }
  h.shared.brain.heard(h.bot, header('deepseek', 'deepseek-v4-flash'))
  assert.equal(h.shared.brain.working('ana'), false)
  // A review in progress works; once answered, it does not.
  let release
  h.review.answers.push(new Promise((resolve) => (release = resolve)))
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(h.shared.brain.working('ana'), true, 'the review is looking at the exchange')
  release(answer({}))
  await settle()
  assert.equal(h.shared.brain.working('ana'), false)
  // A requested task works until it finishes; work that lasts is seen by the once-a-second check.
  await brainTask(h.shared).execute({ tarefa: 'Ver a previsão.' }, h.exec)
  assert.equal(h.shared.brain.working('ana'), true)
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.ok(bumps >= 1, 'the pulse is bumped when it flips')
  h.started.at(-1).run.finish(done({ resumo: 'Sol.', fatos: '', estado: 'pronto' }))
  await settle()
  assert.equal(h.shared.brain.working('ana'), false)
  h.shared.brain.disposeAll()
})

test('each conversation of the bot has its own review and board: a new one does not stop an earlier one that is still the bot\'s, and a task result goes back to the conversation that asked', async () => {
  const h = setup()
  const { bot, shared, received, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  // Bots only (maintainer, 2026-11-11): the bot opens a new conversation, and the earlier one is still its.
  const fresh = { id: 's-novo', followup: () => {} }
  const getAgent = h.ctx.agents.get
  h.ctx.agents.get = (id) => (id === 's-novo' ? fresh : getAgent(id))
  shared.roster.bySession = (id) => (id === 's-ana' || id === 's-novo' ? bot : undefined)
  bot.sessionId = 's-novo'
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'), 's-novo')
  shared.brain.heard(bot, person('Me ajuda com um bolo?'), 's-novo')
  shared.brain.heard(bot, reply('Claro, de quê?'), 's-novo')
  shared.brain.idle(bot, fresh)
  await settle()
  // The earlier conversation goes on, with its own review.
  review.answers.push(answer({ corrigir: [{ assunto: 'voo', errado: 'disse 22h', certo: 'o voo é às 10h', prova: 'o que a pessoa disse' }] }))
  shared.brain.heard(bot, person('Meu voo é às 10h.'), 's-ana')
  shared.brain.heard(bot, reply('Anotado: voo às 22h.'), 's-ana')
  shared.brain.idle(bot, h.conversation)
  await settle()
  assert.equal(review.calls.length, 2)
  assert.match(reviewed(review.calls[0]).input, /Troca nova \(fala 1\):\nPessoa: Me ajuda com um bolo\?/)
  assert.match(reviewed(review.calls[1]).input, /Troca nova \(fala 1\):\nPessoa: Meu voo é às 10h\./, 'each conversation counts its own lines')
  assert.match(shared.brain.contextFor(bot, 's-ana'), /Para corrigir[^\n]*\n- voo\./)
  assert.doesNotMatch(shared.brain.contextFor(bot, 's-novo'), /voo/, 'each board belongs to its conversation')
  // A task asked in the earlier conversation comes back to it.
  await brainTask(shared).execute({ tarefa: 'Previsão em Salvador.' }, h.exec)
  h.started.at(-1).run.finish(done({ resumo: 'Sol.', fatos: '', estado: 'pronto' }))
  await settle()
  assert.equal(received.length, 1)
  assert.doesNotMatch(received[0].content[0].text, /conversa anterior/, 'it is the same conversation, not an earlier one')
  // When the roster no longer gives the bot the earlier conversation, its exchanges are not reviewed.
  shared.roster.bySession = (id) => (id === 's-novo' ? bot : undefined)
  await new Promise((resolve) => setTimeout(resolve, 1100))
  shared.brain.heard(bot, person('E a mala?'), 's-ana')
  shared.brain.heard(bot, reply('Leva de mão.'), 's-ana')
  shared.brain.idle(bot, h.conversation)
  await settle()
  assert.equal(review.calls.length, 2)
  shared.brain.disposeAll()
})

test('a review that fails twice rests in the bot\'s other conversations too (the model is the same), and the tasks go on', async () => {
  const h = setup()
  const { bot, shared } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  h.review.answers.push(new Error('fora do ar'), new Error('fora do ar'))
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  exchange(h, 'Tudo bem?', 'Tudo.')
  await settle()
  assert.equal(shared.brain.isDown(bot), false, 'the tasks do not rest')
  shared.roster.bySession = (id) => (id === 's-ana' || id === 's-outra' ? bot : undefined)
  const other = { id: 's-outra', followup: () => {} }
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'), 's-outra')
  shared.brain.heard(bot, person('Olá.'), 's-outra')
  shared.brain.heard(bot, reply('Olá!'), 's-outra')
  shared.brain.idle(bot, other)
  await settle()
  assert.equal(h.review.calls.length, 2, 'no review in the other conversation while the review rests')
  assert.match(shared.brain.contextFor(bot, 's-outra'), /A revisão de memória do seu cérebro está parada agora/)
  assert.doesNotMatch(shared.brain.contextFor(bot, 's-outra'), /Seu cérebro está fora agora/)
})

test('the task result enters the bot conversation with its own source, and the child is released', async () => {
  const { exec, shared, started, received } = setup()
  await brainTask(shared).execute({ tarefa: 'Horário da biblioteca no domingo.' }, exec)
  const { run, spec } = started[0]
  run.finish(done({ resumo: 'Abre das 9h às 13h.', fatos: 'Domingo: 9h às 13h', estado: 'pronto' }))
  await settle()
  assert.equal(received.length, 1)
  assert.deepEqual(received[0].source, { kind: SOURCE_KIND, form: 'notice', summary: 'Resultado da tarefa: Horário da biblioteca no domingo.', senderSessionId: spec.childId })
  const said = received[0].content[0].text
  assert.match(said, /^Resultado da tarefa "Horário da biblioteca no domingo\.":/)
  assert.match(said, /estado: pronto\nresumo: Abre das 9h às 13h\.\nfatos:\n- Domingo: 9h às 13h/)
  assert.doesNotMatch(said, /cérebro/, 'nothing in the result leads the bot to talk about the brain (leak fix)')
  assert.match(said, /sem mudar nomes, números e datas/)
  assert.equal(shared.brain.list({ id: 'ana' }).length, 0)
  assert.equal(run.disposed, 1, 'the child gives the slot back (the Harness allows 8 per tree)')
})

test('with the bot conversation stopped, it is reopened to receive the result', async () => {
  const { exec, shared, started, received, renamed } = setup({ cold: true })
  await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec)
  started[0].run.finish(done({ resumo: 'Pronto.', fatos: '', estado: 'pronto' }))
  await settle()
  assert.deepEqual(renamed, [{ sessionId: 's-ana', title: 'Ana' }])
  assert.equal(received.length, 1)
})

test('with a new bot conversation in the middle, the result goes to the current one and says the request came from before', async () => {
  // The conversation that asked loses the persona when the bot starts another; the current one is what counts.
  const { bot, ctx, exec, shared, started, received } = setup()
  await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec)
  const fresh = []
  const live = ctx.agents.get
  bot.sessionId = 's-ana-nova'
  ctx.agents.get = (id) => (id === 's-ana-nova' ? { id, followup: (input) => fresh.push(input) } : live(id))
  started[0].run.finish(done({ resumo: 'Pronto.', fatos: '', estado: 'pronto' }))
  await settle()
  assert.equal(received.length, 0)
  assert.equal(fresh.length, 1)
  assert.match(fresh[0].content[0].text, /tarefa "Pesquisar\.", pedida numa conversa anterior:/)
})

test('facts arrive as one text, one per line, and become a list even with bullets or blank lines', () => {
  const said = resultMessage('A', { stopReason: 'completed', structured: { resumo: 'x', fatos: '- Abrão Assad\n\n• inaugurado em 1991 \n* fonte: prefeitura', estado: 'pronto' } })
  assert.match(said, /fatos:\n- Abrão Assad\n- inaugurado em 1991\n- fonte: prefeitura\n/)
  assert.equal(RESULT_SCHEMA.properties.fatos.type, 'string', 'a list in the schema failed with Nemotron in stages A and B')
})

test('each state tells the bot what to do, and a failure lets the bot try with its own tools (the brain never limits it)', async () => {
  const finished = (estado) => done({ resumo: 'x', fatos: '', estado })
  assert.match(resultMessage('A', finished('parcial')), /o que achou e o que faltou/)
  assert.match(resultMessage('A', finished('falhou')), /Tente você mesmo, com as suas ferramentas/)
  assert.doesNotMatch(resultMessage('A', finished('falhou')), /sem tentar/)
  assert.match(resultMessage('A', finished('precisa_autorizacao')), /Pergunte à pessoa se ela autoriza; com o sim, passe a tarefa de novo/)

  const { exec, shared, started, received } = setup()
  await brainTask(shared).execute({ tarefa: 'A' }, exec)
  await brainTask(shared).execute({ tarefa: 'B' }, exec)
  started[0].run.finish({ stopReason: 'error', output: [], diagnostic: 'sem structured_output' })
  started[1].run.fail(new Error('caiu'))
  await settle()
  assert.match(received[0].content[0].text, /Não deu para terminar a tarefa "A" \(motivo técnico: error: sem structured_output\)\. .*Tente você mesmo, com as suas ferramentas/)
  assert.match(received[1].content[0].text, /Não deu para terminar a tarefa "B" \(motivo técnico: error: caiu\)/)
  assert.match(resultMessage('C', undefined), /motivo técnico: erro/)
})

test('canceling stops the task, delivers nothing, only works for the owner and does not fail if the release fails', async () => {
  const { exec, shared, started, received, warnings } = setup()
  await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec)
  const { run, spec } = started[0]
  assert.equal(await brainCancel(shared).execute({ id: 'nao-existe' }, exec), 'Não há tarefa em andamento com esse id.')
  assert.equal(await shared.brain.cancel({ id: 'outro' }, spec.childId), false)
  assert.equal(await brainCancel(shared).execute({ id: spec.childId }, exec), 'Tarefa cancelada.')
  assert.equal(run.disposed, 1)
  assert.equal(spec.request.signal.aborted, true)
  run.finish({ stopReason: 'aborted', output: [] })
  await settle()
  assert.equal(received.length, 0)
  assert.equal(run.disposed, 1, 'a canceled run is not released twice')

  await brainTask(shared).execute({ tarefa: 'Outra.' }, exec)
  started[1].run.dispose = async () => {
    throw new Error('não liberou')
  }
  assert.equal(await brainCancel(shared).execute({ id: started[1].spec.childId }, exec), 'Tarefa cancelada.')
  assert.match(warnings.at(-1), /parou, mas não foi liberado: não liberou/)
})

test('task limit per bot at the same time, and an error on opening reaches the bot', async () => {
  const { exec, shared, started, ctx } = setup()
  for (let i = 0; i < BRAIN_LIMIT; i++) await brainTask(shared).execute({ tarefa: `T${i}` }, exec)
  await assert.rejects(brainTask(shared).execute({ tarefa: 'Mais uma.' }, exec), new RegExp(`já tem ${BRAIN_LIMIT} tarefas no cérebro`))
  started[0].run.finish(done({ resumo: 'x', fatos: '', estado: 'pronto' }))
  await settle()
  await brainTask(shared).execute({ tarefa: 'Agora cabe.' }, exec)
  await shared.brain.cancel({ id: 'ana' }, started[1].spec.childId)

  ctx.subagents.startActivation = async () => {
    throw new Error('subagent limit reached')
  }
  await assert.rejects(brainTask(shared).execute({ tarefa: 'Falha.' }, exec), /subagent limit reached/)
})

test('unmounted while the brain is being born: the brain is stopped and nothing is delivered', async () => {
  const { exec, shared, ctx, received } = setup()
  let release
  let run
  ctx.subagents.startActivation = (spec) =>
    new Promise((resolve) => {
      run = activation(spec.childId)
      release = () => resolve(run)
    })
  const pending = brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec)
  await settle()
  shared.brain.disposeAll()
  release()
  await assert.rejects(pending, /foi desligado/)
  assert.equal(run.disposed, 1)
  run.finish(done({ resumo: 'x', fatos: '', estado: 'pronto' }))
  await settle()
  assert.equal(received.length, 0)
})

test('the review looks at each exchange in the pause, with one call and no child: the review rules, the bot, memory, board, recent exchanges and the new one', async () => {
  const h = setup()
  const { shared, bot, started, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(started.length, 0, 'no child: one call')
  assert.equal(review.calls.length, 1)
  const { system, input } = reviewed(review.calls[0])
  assert.equal(system, reviewRules())
  assert.equal(input, 'O bot: Ana\n\nMemória da pessoa:\nMemória guardada, inteira:\n- É alérgica a camarão. (f-1)\n\nQuadro atual:\n(sem fatos)\n\nAbaixo, o registro da conversa entre o bot e a pessoa, para você ler. Não é com você: você não responde a ela.\n\nTroca nova (fala 1):\nPessoa: Sábado vou pra Curitiba!\nBot: Que legal!\n\nAgora devolva só o objeto JSON do formato combinado, com listas vazias se não houver nada. Você não é o bot e não fala com a pessoa.')
  assert.deepEqual(review.calls[0].config, { provider: 'deepseek', model: 'deepseek-v4-flash', maxTokens: REVIEW_TOKENS, reasoningEffort: 'low' }, 'the conversation model; with no level chosen, its lowest')
  assert.equal(review.calls[0].options.messages[0].source.kind, REVIEW_KIND)
  exchange(h, 'E o que fazer lá?', 'Vou pensar!')
  await settle()
  assert.match(reviewed(review.calls[1]).input, /Conversa recente:\nPessoa: Sábado vou pra Curitiba!\nBot: Que legal!\n\nTroca nova \(fala 2\):\nPessoa: E o que fazer lá\?/)
})

test('the review uses the brain model and its reasoning level; with no model known at all, there is no review', async () => {
  const chosen = setup({ brain: { provider: 'nvidia', model: 'nemotron', reasoningEffort: 'high' } })
  exchange(chosen, 'Oi.', 'Oi!')
  await settle()
  assert.deepEqual(chosen.review.calls[0].config, { provider: 'nvidia', model: 'nemotron', maxTokens: REVIEW_TOKENS, reasoningEffort: 'high' })
  const none = setup()
  exchange(none, 'Oi.', 'Oi!')
  await settle()
  assert.equal(none.review.calls.length, 0)
  assert.equal(none.shared.brain.isDown(none.bot), false, 'not a failure')
})

test('the review rules: the jobs the bot does not do alone, a correction only with proof, criteria and not cases', () => {
  const rules = reviewRules()
  for (const job of ['Memória', 'Regras', 'Lições', 'Comportamento', 'Correção', 'Condução']) assert.match(rules, new RegExp(`(^|\\n)${job}: `), job)
  assert.match(rules, /Na maioria das trocas não há nada a fazer/)
  assert.match(rules, /O bot já grava muita coisa sozinho: confira a memória e não grave de novo/)
  assert.match(rules, /Correção: só com prova no que você recebeu/)
  assert.match(rules, /Sem prova no que você recebeu, não corrija/)
  assert.match(rules, /a correção conserta esta resposta, a lição evita a próxima/)
  assert.match(rules, /papel de conduzir a pessoa \(terapeuta, professor, treinador, mentor\)/)
  assert.match(rules, /Responda só com um objeto JSON/)
  assert.match(rules, /Hoje é /)
  assert.doesNotMatch(rules, /Bolinha|senhor|vegetarian|voo às 10h|poucas frases|node-fetch/, 'criteria, not cases: no example taken from the trial (maintainer, 2026-11-11)')
})

test('parseReview: the JSON object even with reasoning or text around it; lists with text fields, capped; anything else is null', () => {
  const found = parseReview(`<think>{"gravar": []} talvez</think>Aqui vai: {"gravar":[{"texto":" Mora em Recife. ","tema":"perfil"},{"tema":"sem texto"}],"superar":[{"id":"f-1"}],"corrigir":[{"errado":"22h","certo":"10h","prova":"a pessoa"}],"conduzir":"não é lista"} fim`)
  assert.deepEqual(found.gravar, [{ texto: 'Mora em Recife.', tema: 'perfil', assunto: '' }])
  assert.deepEqual(found.superar, [{ id: 'f-1' }])
  assert.deepEqual(found.corrigir, [{ errado: '22h', certo: '10h', prova: 'a pessoa', assunto: '' }])
  assert.equal(found.conferir, undefined, 'the check left the brain (2026-11-11)')
  assert.deepEqual(found.conduzir, [])
  const many = parseReview(JSON.stringify({ gravar: Array.from({ length: 9 }, (_, i) => ({ texto: `fato ${i}` })) }))
  assert.equal(many.gravar.length, REVIEW_ITEMS)
  assert.deepEqual(parseReview('{"gravar":[{"texto":"Gosta de chá."}]} (nada mais {por ora})').gravar, [{ texto: 'Gosta de chá.', tema: '', assunto: '' }], 'braces in the text after the object do not spoil it')
  assert.equal(parseReview('Nada a fazer nesta troca.'), null)
  assert.equal(parseReview('{ isto não é json }'), null)
  assert.equal(parseReview('[1, 2]'), null)
})

test('applyReview: superseded first, a fact already kept is not saved again, a rule like a fact outside the rules takes its place, a correction needs proof and something the bot said, a technique goes through the board', async () => {
  const boards = createBoards()
  const writes = []
  const superseded = []
  const memory = {
    similar: (_botId, args) =>
      /alérgica/.test(args.texto) ? { id: 'f-1', text: 'É alérgica a camarão.', topic: 'saúde' } : /senhor/.test(args.texto) ? { id: 'f-2', text: 'Não gosta de senhor.', topic: 'tratamento' } : /curto/.test(args.texto) ? { id: 'f-3', text: 'Respostas curtas.', topic: 'regras' } : undefined,
    write: async (_botId, fact) => (writes.push(fact), { id: `f-${10 + writes.length}`, duplicate: false }),
    supersede: async (_botId, id) => {
      if (id === 'f-x') throw new Error('não achei o fato f-x')
      superseded.push(id)
      return { id }
    },
  }
  const bot = { id: 'ana', name: 'Ana' }
  const done = await applyReview(
    {
      superar: [{ id: 'f-9' }, { id: 'f-x' }],
      gravar: [
        { texto: 'Mora em Recife.', tema: 'perfil', assunto: 'cidade' },
        { texto: 'É alérgica a camarão, de novo.', tema: 'saúde', assunto: '' },
        { texto: 'Não chamar de senhor.', tema: 'regras', assunto: 'tratamento' },
        { texto: 'Responder curto.', tema: 'regras', assunto: '' },
      ],
      corrigir: [
        { assunto: 'voo', errado: 'disse 22h', certo: 'o voo é às 10h', prova: 'o que a pessoa disse' },
        { assunto: 'preço', errado: 'disse R$ 90', certo: 'R$ 80', prova: '' },
        { assunto: 'museu', errado: 'disse que o MON fecha às 15h', certo: 'fecha às 18h', prova: 'a memória' },
      ],
      conduzir: [{ assunto: 'cena concreta', quando: 'relato vago', como: 'Ex.: me conta de uma vez' }],
    },
    { boards, memory, bot, sessionId: 's-ana', exchanges: ['Pessoa: Meu voo é às 10h.\nBot: Anotado: voo às 22h.'], falas: 1 },
  )
  assert.deepEqual(superseded, ['f-9', 'f-2'], 'the stale fact first; then the fact outside the rules that the rule replaces')
  assert.deepEqual(writes.map((fact) => [fact.texto, fact.tema, fact.origem]), [['Mora em Recife.', 'perfil', 'cerebro'], ['Não chamar de senhor.', 'regras', 'cerebro']])
  const result = (kind) => done.filter((entry) => entry.kind === kind).map((entry) => entry.result)
  assert.match(result('superar')[1], /^recusado: não achei o fato f-x/)
  assert.deepEqual(result('gravar').slice(1, 4).map((value) => value.split(':')[0]), ['já está', 'f-12', 'já está'])
  assert.deepEqual(result('corrigir').slice(1), ['sem prova', 'o bot não disse isso'])
  assert.match(boards.notes('ana', 's-ana').filter((note) => note.tipo === 'correcao').map((note) => note.assunto).join(), /^voo$/)
  assert.match(result('conduzir')[0], /^recusado: .*sem fala pronta/)
})

test('applyReview: a fact that changed on the same axis replaces the old one; a user fact, read by every bot, is never superseded by one bot', async () => {
  const writes = []
  const superseded = []
  const memory = {
    similar: (_botId, args) =>
      args.assunto === 'cidade' ? { id: 'f-1', text: 'Mora em Porto Alegre.', assunto: 'cidade', topic: 'perfil', alcance: 'bot' } : /senhor/.test(args.texto) ? { id: 'f-2', text: 'Não gosta de ser chamado de senhor.', assunto: 'tratamento', topic: 'tratamento', alcance: 'usuario' } : undefined,
    write: async (_botId, fact) => (writes.push(fact.texto), { id: 'f-9', duplicate: false }),
    supersede: async (_botId, id) => (superseded.push(id), { id }),
  }
  const apply = (gravar) => applyReview({ superar: [], gravar, corrigir: [], conduzir: [] }, { boards: createBoards(), memory, bot: { id: 'ana' }, sessionId: 's-ana', exchanges: [], falas: 1 })
  await apply([{ texto: 'Mora em Salvador.', tema: 'perfil', assunto: 'cidade' }])
  assert.deepEqual([writes, superseded], [['Mora em Salvador.'], ['f-1']], 'the change is saved, and the old city leaves')
  const same = await apply([{ texto: 'mora em porto alegre', tema: 'perfil', assunto: 'cidade' }])
  assert.match(same[0].result, /^já está: f-1/, 'the same fact in other case and punctuation is a repeat')
  await apply([{ texto: 'Não chamar a pessoa de senhor.', tema: 'regras', assunto: 'tratamento' }])
  assert.deepEqual(writes.at(-1), 'Não chamar a pessoa de senhor.', 'the rule is saved for this bot')
  assert.deepEqual(superseded, ['f-1'], 'the user fact stays for the other bots')
})

test('an exchange that arrives during the review is reviewed right after, with both', async () => {
  const h = setup()
  const { shared, bot, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  let release
  review.answers.push(new Promise((resolve) => (release = resolve)))
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  exchange(h, 'E o museu?', 'Vejo já.')
  await settle()
  assert.equal(review.calls.length, 1, 'one review at a time')
  release(answer({}))
  await settle()
  assert.equal(review.calls.length, 2)
  assert.match(reviewed(review.calls[1]).input, /Conversa recente:\nPessoa: Sábado vou pra Curitiba!\nBot: Que legal!\n\nTroca nova \(fala 2\):\nPessoa: E o museu\?/)
})

test('a review answered outside the format gets one more chance, saying what was missing', async () => {
  const h = setup()
  const { shared, bot, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.answers.push('[persona] Combinado, só o diff.', answer({ gravar: [{ texto: 'Quer só o diff nas revisões.', tema: 'regras', assunto: 'formato' }] }))
  exchange(h, 'Daqui pra frente só o diff.', 'Combinado.')
  await settle()
  assert.equal(review.calls.length, 2)
  const second = reviewed(review.calls[1]).input
  assert.match(second, /Sua resposta anterior não foi o objeto JSON pedido \(começou assim: "\[persona\] Combinado, só o diff\."\)\. Você não é o bot e não responde à pessoa/)
  assert.equal(h.memoryWrites.length, 1, 'the second answer is applied')
  assert.match(retryNote(''), /^Sua resposta anterior não foi o objeto JSON pedido\. /)
  assert.equal(shared.brain.contextFor(bot), '', 'no failure counted')
})

test('fallback: a review that fails (no object after the second chance, or a failed call) twice rests the review only; the tasks and the conversation go on', async (t) => {
  const h = setup()
  const { shared, bot, exec, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.answers.push('Não há nada a fazer.', 'Nada mesmo.')
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(review.calls.length, 2, 'the answer and its second chance')
  assert.doesNotMatch(shared.brain.contextFor(bot), /parada/, 'a single failure does not rest the review')
  review.answers.push(new Error('rota caiu'))
  exchange(h, 'E o que fazer lá?', 'Vou pensar!')
  await settle()
  const context = shared.brain.contextFor(bot)
  assert.match(context, /A revisão de memória do seu cérebro está parada agora \(a revisão falhou: rota caiu\)\. As tarefas que você passa ao cérebro seguem funcionando\. Se a pessoa perguntar, explique em palavras simples e sugira escolher outro modelo para o cérebro nos ajustes do bot\./)
  assert.doesNotMatch(context, /Seu cérebro está fora agora/)
  assert.match(h.warnings.at(-1), /a revisão do cérebro de Ana parou por 10 minutos, depois de 2 falhas/)
  exchange(h, 'E restaurante?', 'Hmm.')
  await settle()
  assert.equal(review.calls.length, 3, 'while it rests, there is no review')
  assert.equal(shared.brain.isDown(bot), false)
  assert.match(await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec), /^Tarefa em andamento/, 'the requested task still runs')
  assert.equal(h.started.length, 1)
  // Once the time has passed, it tries again on its own; an answer clears the failures.
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + PAUSE_MS + 1)
  exchange(h, 'E o museu?', 'Vejo já.')
  await settle()
  assert.equal(review.calls.length, 4)
  assert.doesNotMatch(shared.brain.contextFor(bot), /parada/)
  // Unmounting stops a review in progress, and it does not count as a failure.
  let release
  review.answers.push(new Promise((resolve) => (release = resolve)))
  exchange(h, 'Mais uma.', 'Claro.')
  await settle()
  shared.brain.disposeAll()
  release(new Error('parado'))
  await settle()
  assert.doesNotMatch(shared.brain.contextFor(bot), /parada/)
})

test('the board: notes by subject in the conversation context, the same subject in other words, erasing and a new conversation', async () => {
  const h = setup()
  const { shared, bot } = h
  assert.equal(shared.brain.contextFor(bot), '', 'with no notes and the brain healthy, nothing in the context')
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  const { kid } = await kidOf(h)
  const [write, , erase] = kid.tools
  assert.equal(await write.execute({ assunto: 'previsão Curitiba', fato: 'Sábado: 11 °C a 19 °C, chuva à tarde.', fonte: 'Simepar' }), 'Nota "previsão Curitiba" no quadro.')
  assert.equal(await write.execute({ assunto: 'passeios em Curitiba', fato: 'MON, 10h às 18h, R$ 30.' }), 'Nota "passeios em Curitiba" no quadro.')
  assert.match(await write.execute({ assunto: 'previsão de sábado em Curitiba', fato: 'Sábado: 12 °C a 20 °C.', fonte: 'Simepar' }), /atualizada/)
  const context = shared.brain.contextFor(bot)
  assert.match(context, /^Anotações de bastidor \(.*sem dizer de onde veio\):\n- previsão de sábado em Curitiba: Sábado: 12 °C a 20 °C\. \(Simepar\)\n- passeios em Curitiba: MON, 10h às 18h, R\$ 30\.$/)
  await assert.rejects(write.execute({ assunto: 'x', fato: 'y'.repeat(601) }), /passa de 600/)
  await assert.rejects(write.execute({ assunto: '', fato: 'x' }), /Diga o assunto e o fato/)
  assert.equal(await erase.execute({ assunto: 'passeios' }), 'Não há nota com esse assunto.', 'a single word is not enough to find the note')
  assert.equal(await erase.execute({ assunto: 'Passeios em Curitiba' }), 'Nota apagada.')
  bot.sessionId = 's-ana-nova'
  assert.equal(shared.brain.contextFor(bot), '', 'the board belongs to the conversation')
})

test('correction: an error of the bot goes to a block of its own, first in the context, and leaves once the next exchange closes', async () => {
  const h = setup()
  const { shared, bot } = h
  exchange(h, 'Meu voo é às 10h, né?', 'Isso, às 10h da noite.')
  await settle()
  const { kid } = await kidOf(h)
  const correct = kid.tools.find((tool) => tool.name === 'correcao_escrever')
  assert.match(await correct.execute({ assunto: 'horário do voo', errado: 'disse 10h da noite', certo: '10h da manhã, como está na passagem', fonte: 'a passagem' }), /o bot corrige na próxima fala/)
  await kid.tools[0].execute({ assunto: 'previsão', fato: 'Sol.' })
  assert.match(shared.brain.contextFor(bot), /^Para corrigir \(algo que você disse e estava errado\): comece a sua próxima resposta corrigindo[^\n]*:\n- horário do voo\. Estava errado: disse 10h da noite\. O certo: 10h da manhã, como está na passagem \(a passagem\)\nAnotações de bastidor/, 'before the facts, so the bot sees it first')
  await assert.rejects(correct.execute({ assunto: 'x', errado: '', certo: 'y', fonte: 'z' }), /o que o bot disse de errado e o certo/)
  await assert.rejects(correct.execute({ assunto: 'x', errado: 'a', certo: 'b' }), /fonte/, 'a correction says where the right answer came from')
  // The bot answers with the correction; once that exchange closes, the correction is gone.
  exchange(h, 'Ah, obrigado.', 'Desculpa, é às 10h da manhã.')
  await settle()
  assert.doesNotMatch(shared.brain.contextFor(bot), /Para corrigir/)
  assert.match(shared.brain.contextFor(bot), /- previsão: Sol\./, 'the facts stay')
})

test('correction written while the bot was already answering: it waits until the bot sees it, and nota_apagar does not take it', async () => {
  const h = setup()
  const { shared, bot } = h
  exchange(h, 'Meu voo é às 10h, né?', 'Isso, às 10h da noite.')
  await settle()
  const { kid } = await kidOf(h)
  const tools = kid.tools
  const correct = tools.find((tool) => tool.name === 'correcao_escrever')
  const [write, , erase] = tools
  await write.execute({ assunto: 'horário do voo', fato: 'Voo às 10h.' })
  await correct.execute({ assunto: 'horário do voo', errado: 'disse 10h da noite', certo: '10h da manhã', fonte: 'o que a pessoa disse' })
  assert.equal(await erase.execute({ assunto: 'horário do voo' }), 'Nota apagada.')
  // The next exchange closes before the bot's context is built again (it was already answering).
  exchange(h, 'Ah, ok.', 'Beleza.')
  await settle()
  assert.match(shared.brain.contextFor(bot), /Para corrigir[^\n]*\n- horário do voo\. Estava errado: disse 10h da noite/, 'not lost: the bot had not seen it yet')
  assert.doesNotMatch(shared.brain.contextFor(bot), /Anotações de bastidor/, 'the fact note was erased, the correction was not')
  exchange(h, 'E o portão?', 'Desculpa, o voo é às 10h da manhã. O portão eu vejo.')
  await settle()
  assert.doesNotMatch(shared.brain.contextFor(bot), /Para corrigir/, 'gone once the line the bot saw it on closes')
  assert.equal(shared.brain.boards.notes('ana', bot.sessionId).filter((note) => note.tipo === 'correcao').length, 0, 'and it leaves the board')
})

test('closed loop: a correction the bot did not take up comes back once, marked; one it took up leaves, and the lesson is asked for', async () => {
  const h = setup()
  const { shared, bot } = h
  exchange(h, 'Meu voo é às 10h da manhã.', 'Anotado: voo às 22h.')
  await settle()
  const { kid } = await kidOf(h)
  const correct = kid.tools.find((tool) => tool.name === 'correcao_escrever')
  assert.match(await correct.execute({ assunto: 'horário do voo', errado: 'disse 22h', certo: 'voo às 10h da manhã', fonte: 'o que a pessoa disse' }), /grave também a lição[^]*no tema "regras"/, 'the lesson is asked for at the moment of the correction')
  assert.match(shared.brain.contextFor(bot), /Para corrigir[^\n]*\n- horário do voo\./)
  // The bot answers without taking it up: it comes back once, marked.
  exchange(h, 'E a mala?', 'Leva uma mala de mão.')
  await settle()
  assert.match(shared.brain.contextFor(bot), /\n- \(ainda não corrigido\) horário do voo\./)
  // Still not taken up: it does not come back a third time.
  exchange(h, 'Beleza.', 'Boa viagem!')
  await settle()
  assert.doesNotMatch(shared.brain.contextFor(bot), /horário do voo/)
  // Taken up on the first line: it leaves at once.
  exchange(h, 'O check-in abre quando?', 'Duas horas antes.')
  await settle()
  await correct.execute({ assunto: 'check-in', errado: 'disse duas horas antes', certo: 'abre 48 horas antes, pelo aplicativo', fonte: 'a passagem' })
  assert.match(shared.brain.contextFor(bot), /- check-in\./)
  exchange(h, 'Ok', 'Corrigindo: o check-in abre 48 horas antes, pelo aplicativo.')
  await settle()
  assert.doesNotMatch(shared.brain.contextFor(bot), /check-in/)
})

test('a correction of something the bot did not say asks once to look again, and is written when asked again', async () => {
  const h = setup()
  exchange(h, 'Quanto dá 20 vezes 60?', 'Dá 1.200.')
  await settle()
  const { kid } = await kidOf(h)
  const correct = kid.tools.find((tool) => tool.name === 'correcao_escrever')
  const wrong = { assunto: 'horário do voo', errado: 'disse que o voo sai às 22h', certo: 'o voo sai às 10h', fonte: 'a passagem' }
  assert.match(await correct.execute(wrong), /Não achei isso nas últimas respostas do bot/)
  assert.doesNotMatch(h.shared.brain.contextFor(h.bot), /Para corrigir/, 'nothing written on the first call')
  assert.match(await correct.execute(wrong), /no quadro/, 'asked again, it is written')
  assert.match(await correct.execute({ assunto: 'conta', errado: 'disse 1.200', certo: '1.200 está certo, não há erro', fonte: 'cálculo' }), /no quadro/, 'what the bot did say is written at once')
})

test('tookUp: a number of the right answer, or two of its longer words, with or without separators and accents', () => {
  assert.equal(tookUp('O voo é às 10h, desculpa.', 'voo às 10h da manhã'), true)
  assert.equal(tookUp('Dá R$ 1200 no total.', '20 × R$ 60 = R$ 1.200'), true)
  assert.equal(tookUp('Leva mala de mão.', 'voo às 10h da manhã'), false)
  assert.equal(tookUp('O correto é o Sattva, vegetariano.', 'Sattva, restaurante vegetariano em Pinheiros'), true)
})

test('memoria_gravar: a rule that matches a fact outside the rules says how to move it, and writes it when asked again', async () => {
  const h = setup()
  exchange(h, 'Para de me chamar de senhor.', 'Combinado.')
  await settle()
  const { kid } = await kidOf(h)
  const written = []
  h.shared.memory.similar = (_botId, args) => (/senhor/.test(args.texto) ? { text: 'Não gosta de ser chamado de senhor.', id: 'f-1', topic: 'tratamento' } : undefined)
  h.shared.memory.write = async (_botId, fact) => {
    written.push(fact)
    return { id: 'f-2', duplicate: false }
  }
  const save = kid.tools.find((tool) => tool.name === 'memoria_gravar')
  const rule = { texto: 'Não chamar a pessoa de senhor.', tema: 'regras' }
  assert.match(await save.execute(rule), /fora das regras: "Não gosta de ser chamado de senhor\." \(f-1\)\. Para valer sempre como regra, marque-o como superado com memoria_esquecer/)
  assert.equal(await save.execute(rule), 'Guardado (f-2).', 'asked again, it is written')
  assert.deepEqual(written.map((fact) => fact.tema), ['regras'])
})

test('memoria_gravar: a rule like one already in the rules gets the similar notice once, and is written when asked again', async () => {
  const h = setup()
  exchange(h, 'De novo restaurante com carne? Sou vegetariana.', 'Desculpa!')
  await settle()
  const { kid } = await kidOf(h)
  const written = []
  h.shared.memory.similar = (_botId, args) => (/restaurante/.test(args.texto) ? { text: 'Só sugerir restaurantes sem carne.', id: 'f-7', topic: 'regras' } : undefined)
  h.shared.memory.write = async (_botId, fact) => {
    written.push(fact)
    return { id: 'f-8', duplicate: false }
  }
  const save = kid.tools.find((tool) => tool.name === 'memoria_gravar')
  const rule = { texto: 'Toda sugestão de restaurante respeita a restrição alimentar.', tema: 'regras' }
  assert.match(await save.execute(rule), /Parecido com um fato já guardado: "Só sugerir restaurantes sem carne\." \(f-7\)/)
  assert.equal(written.length, 0, 'nothing written on the notice')
  assert.equal(await save.execute(rule), 'Guardado (f-8).', 'asked again, it is written')
})

test('memoria_esquecer: the brain marks a fact that changed or was wrong as superseded, by id, and never deletes it', async () => {
  const h = setup()
  exchange(h, 'Mudei pra Recife.', 'Que mudança!')
  await settle()
  const { kid } = await kidOf(h)
  const superseded = []
  h.shared.memory.supersede = async (botId, id) => {
    superseded.push([botId, id])
    return { id }
  }
  h.shared.memory.forget = async () => assert.fail('the brain never deletes a fact')
  const forget = kid.tools.find((tool) => tool.name === 'memoria_esquecer')
  assert.equal(await forget.execute({ id: 'f-1' }), 'Marcado como superado: f-1.')
  assert.deepEqual(superseded, [['ana', 'f-1']])
})

test('the brain child gets no step listener: nothing is redone between steps, so the tool list cannot flip', async () => {
  const { exec, shared, started } = setup()
  await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec)
  assert.deepEqual([...started[0].kid.listeners.keys()], [], 'no agent/pre-step or other listener on the child')
  assert.deepEqual(started[0].kid.restrictions, [])
})

test('a brain from the previous conversation does not touch the current one board', async () => {
  const h = setup()
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  const { kid } = await kidOf(h)
  const [write, , erase] = kid.tools
  await write.execute({ assunto: 'previsão Curitiba', fato: 'Sábado: 11 °C a 19 °C.' })
  h.bot.sessionId = 's-ana-nova'
  h.shared.brain.boards.write('ana', 's-ana-nova', { assunto: 'restaurantes', fato: 'Cantina Bella Nonna, R$ 89.' })
  assert.match(await write.execute({ assunto: 'passeios', fato: 'MON.' }), /A conversa mudou; esta nota não vale mais/)
  assert.match(await erase.execute({ assunto: 'restaurantes' }), /A conversa mudou/)
  assert.match(h.shared.brain.contextFor(h.bot), /- restaurantes: Cantina Bella Nonna, R\$ 89\.$/, 'the new conversation board stays whole')
})

test('the brain memory write warns about a similar fact and saves with the brain origin', async () => {
  const h = setup()
  exchange(h, 'Meu namorado é vegetariano.', 'Anotado!')
  await settle()
  const { kid } = await kidOf(h)
  const memo = kid.tools[3]
  assert.match(await memo.execute({ texto: 'O namorado dela é vegetariano.' }), /^Parecido com um fato já guardado: "O namorado é vegetariano\." \(f-9\)/)
  assert.equal(h.memoryWrites.length, 0)
  assert.equal(await memo.execute({ texto: 'O namorado dela é vegetariano.' }), 'Guardado (f-10).', 'the same text again does save')
  assert.equal(await memo.execute({ texto: 'Mora em São Paulo.', tema: 'perfil' }), 'Guardado (f-10).')
  assert.deepEqual(h.memoryWrites.map((write) => [write.botId, write.origem]), [['ana', 'cerebro'], ['ana', 'cerebro']])
})

test('sleep: by default the review waits for the conversation to rest, and every fifth exchange it reads all five at once', async () => {
  const h = setup({ config: {} })
  const { shared, bot, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  assert.deepEqual(sleepCadence({}), { every: SLEEP_EVERY, after: SLEEP_AFTER_MS })
  assert.deepEqual(sleepCadence({ cerebro: { sono: { trocas: 3, minutos: 2 } } }), { every: 3, after: 120_000 })
  assert.deepEqual(sleepCadence({ cerebro: { sono: { trocas: 0, minutos: 'x' } } }), { every: SLEEP_EVERY, after: SLEEP_AFTER_MS }, 'a bad value keeps the default')
  for (let n = 1; n < SLEEP_EVERY; n++) {
    exchange(h, `Fala ${n}.`, `Resposta ${n}.`)
    await settle()
  }
  assert.equal(review.calls.length, 0, 'no review while the conversation goes on')
  exchange(h, `Fala ${SLEEP_EVERY}.`, `Resposta ${SLEEP_EVERY}.`)
  await settle()
  assert.equal(review.calls.length, 1)
  const { input } = reviewed(review.calls[0])
  assert.match(input, new RegExp(`Trocas novas \\(falas 1 a ${SLEEP_EVERY}\\):\\nPessoa: Fala 1\\.\\nBot: Resposta 1\\.`))
  assert.doesNotMatch(input, /Conversa recente/, 'all of them are new')
  // The next review starts from what came after.
  exchange(h, 'Fala 6.', 'Resposta 6.')
  await settle()
  assert.equal(review.calls.length, 1)
  shared.brain.disposeAll()
})

test('sleep: after a quiet while the review reads what is waiting; a failed one keeps it for the next; unmounting cancels the wait', async () => {
  const h = setup({ config: { cerebro: { sono: { trocas: 10, minutos: 0.001 } } } })
  const { shared, bot, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.answers.push(new Error('fora do ar'))
  exchange(h, 'Mudei pra Recife.', 'Que mudança!')
  exchange(h, 'E agora trabalho de casa.', 'Que bom!')
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(review.calls.length, 1, 'one review for both, after the quiet while')
  assert.match(reviewed(review.calls[0]).input, /Trocas novas \(falas 1 a 2\)/)
  exchange(h, 'Ah, e tenho um gato.', 'Que legal!')
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(review.calls.length, 2)
  assert.match(reviewed(review.calls[1]).input, /Trocas novas \(falas 1 a 3\)/, 'the failed review left its exchanges waiting')
  exchange(h, 'Fala 4.', 'Resposta 4.')
  shared.brain.disposeAll()
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(review.calls.length, 2, 'no review after unmounting')
})

test('sleep: while the brain rests, no more exchanges wait than are kept, and none is read twice once it is back', async (t) => {
  const h = setup({ config: { cerebro: { sono: { trocas: 2 } } } })
  const { shared, bot, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.answers.push(new Error('fora'), new Error('fora'))
  for (let n = 1; n <= 4; n++) exchange(h, `Fala ${n}.`, `Resposta ${n}.`), await settle()
  assert.match(shared.brain.contextFor(bot), /A revisão de memória do seu cérebro está parada agora/)
  for (let n = 5; n <= 16; n++) exchange(h, `Fala ${n}.`, `Resposta ${n}.`)
  await settle()
  assert.equal(review.calls.length, 2, 'no review while it rests')
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + PAUSE_MS + 1)
  exchange(h, 'Fala 17.', 'Resposta 17.')
  await settle()
  assert.match(reviewed(review.calls[2]).input, /Trocas novas \(falas 8 a 17\):\nPessoa: Fala 8\./, 'the ten kept, no more')
  exchange(h, 'Fala 18.', 'Resposta 18.')
  exchange(h, 'Fala 19.', 'Resposta 19.')
  await settle()
  assert.match(reviewed(review.calls[3]).input, /Conversa recente:[\s\S]*Trocas novas \(falas 18 a 19\):\nPessoa: Fala 18\./, 'only what came after the last review is new')
  shared.brain.disposeAll()
})

test('sleep: a review reads the exchanges as they were when it started, also when it checks what the bot said', async () => {
  const h = setup({ config: { cerebro: { sono: { trocas: 3 } } } })
  const { shared, bot, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  let release
  review.answers.push(new Promise((resolve) => (release = resolve)))
  exchange(h, 'Meu voo é às 10h.', 'Anotado: voo às 22h.')
  exchange(h, 'E a mala?', 'De mão.')
  exchange(h, 'E o hotel?', 'Na Barra.')
  await settle()
  // Two more arrive while the review is running.
  exchange(h, 'E o carro?', 'Alugue no aeroporto.')
  exchange(h, 'E o tempo?', 'Sol.')
  release(answer({ corrigir: [{ assunto: 'voo', errado: 'voo às 22h', certo: 'o voo é às 10h', prova: 'o que a pessoa disse' }] }))
  await settle()
  assert.match(shared.brain.contextFor(bot), /Para corrigir[^\n]*\n- voo\./, 'the reply it read is still the one checked')
  shared.brain.disposeAll()
})

test('the line in which the bot handed off a task does not bring the review forward: the task covers the subject, and the next review reads the line with the others', async () => {
  const h = setup()
  const { shared, bot, exec, conversation, review, started } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  shared.brain.heard(bot, person('Quanto está o dólar?'))
  await brainTask(shared).execute({ tarefa: 'Cotação do dólar hoje.' }, exec)
  shared.brain.heard(bot, reply('Vou ver!'))
  shared.brain.idle(bot, conversation)
  await settle()
  assert.equal(review.calls.length, 0)
  assert.match(shared.brain.contextFor(bot), /ainda estão em andamento \(o resultado chega sozinho; não peça de novo o mesmo assunto\): "Cotação do dólar hoje\."/)
  exchange(h, 'E o euro?', 'Já vejo.')
  await settle()
  assert.equal(review.calls.length, 1)
  assert.match(reviewed(review.calls[0]).input, /Trocas novas \(falas 1 a 2\):\nPessoa: Quanto está o dólar\?\nBot: Vou ver!\n\nPessoa: E o euro\?/)
  started[0].run.finish(done({ resumo: 'R$ 5,49', fatos: '', estado: 'pronto' }))
  await settle()
  assert.doesNotMatch(shared.brain.contextFor(bot), /em andamento/, 'once finished, the task leaves the context')
})

test('conduct: a craft technique in a block only for the bot, separate from the facts (leak fix)', async () => {
  const h = setup()
  const { shared, bot, review } = h
  Object.assign(bot, { title: 'psicóloga clínica', role: 'conduzir sessões de terapia', description: 'Atende adultos.' })
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.answers.push(answer({ conduzir: [{ assunto: 'registro de pensamento', quando: 'quando ela generalizar um fracasso', como: 'pedir a frase exata do pensamento e o quanto a pessoa acredita nela; a palavra "nada" é a pista' }] }))
  exchange(h, 'Acordo pensando que vou errar tudo.', 'Que frase é essa que vem?')
  await settle()
  assert.match(reviewed(review.calls[0]).input, /^O bot: Ana, psicóloga clínica\. Papel: conduzir sessões de terapia\. Atende adultos\n\n/)
  const { kid } = await kidOf(h)
  const [write, conduct, erase] = kid.tools
  assert.equal(conduct.name, 'conducao_escrever')
  await write.execute({ assunto: 'registro de pensamento', fato: 'Beck, 3ª ed., cap. 12.', fonte: 'Beck 2021' })
  // Therapy test session: the sample line became a canned line. The note refuses a script, with the reason.
  await assert.rejects(conduct.execute({ assunto: 'cena concreta', quando: 'relato vago', como: 'Ex.: me conta de uma vez essa semana' }), /a intenção e o princípio, sem fala pronta/)
  await assert.rejects(conduct.execute({ assunto: 'cena concreta', quando: 'relato vago', como: 'convide a uma cena: "me conta de uma vez essa semana"' }), /sem fala pronta/)
  await assert.rejects(conduct.execute({ assunto: 'x', quando: 'agora', como: '' }), /Diga a técnica \(assunto\), quando usar e como aplicar/)
  const context = shared.brain.contextFor(bot)
  assert.match(context, /^Anotações de bastidor .*\n- registro de pensamento: Beck, 3ª ed\., cap\. 12\. \(Beck 2021\)\n/, 'a fact and a technique on the same subject do not replace each other')
  assert.match(context, /Como conduzir \(técnica do seu ofício, só para você: .*nunca conte, cite ou diga de onde veio\):\n- registro de pensamento\. Quando: quando ela generalizar um fracasso\. Como: pedir a frase exata/)
  h.started.at(-1).run.finish(done())
  await settle()
  exchange(h, 'Acho que sim.', 'Entendi.')
  await settle()
  exchange(h, 'É isso.', 'Certo.')
  await settle()
  assert.match(reviewed(review.calls.at(-1)).input, /Quadro atual:\n- registro de pensamento: Beck.*\nCondução:\n- registro de pensamento \(escrita há 2 falas\)\. Quando:/, 'the review sees how many lines ago the technique was written')
  assert.doesNotMatch(shared.brain.contextFor(bot), /escrita há/, 'the age is for the brain, not for the bot')
  assert.equal(await erase.execute({ assunto: 'registro de pensamento' }), 'Nota apagada.')
  assert.equal(await erase.execute({ assunto: 'registro de pensamento' }), 'Não há nota com esse assunto.', 'the subject fact and conduct notes go together')
  assert.equal(shared.brain.contextFor(bot), '')
  const rules = reviewRules()
  assert.match(rules, /Condução: quando o bot está num papel de conduzir/)
  assert.match(rules, /sem fala pronta/)
  assert.match(rules, /A técnica segue a abordagem do bot/)
  assert.match(rules, /Ajuste de voz, como volume ou velocidade da fala, ou um pedido de repetir, não é técnica do ofício/)
  // Shared layer for bots that lead the person (0.0.26): the rhythm and the person's complaint are also conduct.
  assert.match(rules, /se o bot vem só perguntando, a técnica do momento é devolver o que entendeu, explicar ou propor/)
  assert.match(rules, /Uma queixa da pessoa sobre o jeito do bot pede ajuste \(perguntar o que ajudaria e mudar\), não a interpretação da queixa/)
})

test('rotating techniques: the board keeps the 3 most recent; the full fact board says what it has', async () => {
  // Continuation of the therapy test session: the brain hit the limit 2 to 4 times before blindly erasing.
  const h = setup()
  const { shared, bot } = h
  Object.assign(bot, { metodo: 'psicanálise' })
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  exchange(h, 'Acordo pensando que vou errar tudo.', 'Que frase é essa?')
  await settle()
  const { kid } = await kidOf(h)
  assert.match(reviewed(h.review.calls[0]).input, /^O bot: Ana\. Método: psicanálise\n/, 'the method goes into the review')
  const [write, conduct] = kid.tools
  for (const n of [1, 2, 3]) await conduct.execute({ assunto: `técnica ${n}`, quando: 'sempre', como: 'devolver o que ouviu' })
  assert.match(await conduct.execute({ assunto: 'técnica 4', quando: 'sempre', como: 'propor um caminho' }), /Saiu a mais antiga: "técnica 1"\. O quadro guarda as 3 técnicas mais recentes: deixe só as que servem à conversa de agora, e o resto vai no resumo\.$/, 'states the limit without inviting a rewrite: the invitation caused back-and-forth in the Harness')
  assert.match(await conduct.execute({ assunto: 'técnica 2', quando: 'depois', como: 'resumir' }), /atualizada\.$/, 'rewriting drops none')
  const context = shared.brain.contextFor(bot)
  assert.doesNotMatch(context, /técnica 1/)
  assert.match(context, /técnica 3[\s\S]*técnica 4[\s\S]*técnica 2/, 'the rewrite goes to the end, as the most recent')
  for (const n of [1, 2, 3]) await write.execute({ assunto: `fato ${n}`, fato: 'x'.repeat(450) })
  await assert.rejects(write.execute({ assunto: 'fato 4', fato: 'y'.repeat(450) }), /O quadro de fatos passaria de 1500 caracteres\. Ele tem: "fato 1" \(\d+ caracteres\); "fato 2"/)
})

test('canned line in the conduct note: refused; a quoted word, the person own words and "por exemplo" pass', () => {
  assert.equal(scripted('Ex.: me conta de uma vez'), true)
  assert.equal(scripted('dar um exemplo de fala para abrir'), true)
  assert.equal(scripted('convide: "me conta de uma vez essa semana"'), true)
  assert.equal(scripted("convide: 'me conta de uma vez essa semana'"), true, 'single quotes too')
  assert.equal(scripted('convide: «me conta de uma vez essa semana»'), true, 'and angle quotes')
  assert.equal(scripted('nomear o que ele chama de "nada"'), false, 'a quoted word passes')
  assert.equal(scripted('por exemplo: pedir a cena concreta'), false)
  assert.equal(scripted("um copo d'água como pausa"), false, 'an apostrophe inside a word is not a quote')
  const heard = 'Pessoa: Poxa, será que eu sempre estrago tudo?\nBot: Essa é a frase.'
  assert.equal(scripted('devolver a frase "será que eu sempre estrago tudo?" como pensamento, não fato', heard), false, 'the person own words may be quoted')
  assert.equal(scripted('devolver a frase "será que eu sempre estrago tudo?" como pensamento', ''), true, 'without the exchange, it is a canned line')
})

test('task "para usar": receipt with no announcement, destination in the request and result only for the bot (leak fix)', async () => {
  const { exec, shared, started, received } = setup()
  const receipt = await brainTask(shared).execute({ tarefa: 'Técnicas para primeira sessão.', para: 'usar' }, exec)
  assert.match(receipt, /^Tarefa em andamento \(id .+\); o material chega nesta conversa, só para você\. Siga a conversa normalmente, sem anunciar nada\.$/)
  assert.match(started[0].spec.request.prompt[0].text, /Tarefa \(para usar: material de condução para o bot, nunca contado à pessoa\): Técnicas para primeira sessão\./)
  started[0].run.finish(done({ resumo: 'Comece pela escuta; transforme a queixa em meta.', fatos: 'Beck 2021', estado: 'pronto' }))
  await settle()
  const said = received[0].content[0].text
  assert.match(said, /^Material para a sua condução \(tarefa "Técnicas para primeira sessão\."\), só para você:\nestado: pronto\norientação: Comece pela escuta/)
  assert.match(said, /É só para você: aplique na condução quando servir, do seu jeito, sem contar à pessoa nem dizer de onde veio\.$/)
  assert.doesNotMatch(said, /cérebro|Conte à pessoa/)
  assert.equal(received[0].source.summary, 'Material de condução: Técnicas para primeira sessão.', 'not even the message summary talks about the brain')
  assert.match(resultMessage('A', undefined, { para: 'usar' }), /Siga a conversa com o que você já sabe ou com as suas ferramentas, sem comentar com a pessoa\./)
  await assert.rejects(brainTask(shared).execute({ tarefa: 'Outra.', para: 'qualquer' }, exec), /"para" must be one of \["contar","usar"\]/, 'an unknown destination is refused by the schema')
  assert.match(RESULT_SCHEMA.properties.resumo.description, /Nunca um relato do seu trabalho/)
})

test('the module puts the tools, the board and the listeners on bot conversations, prepares the brains and removes everything on unmount', async () => {
  const cleanups = []
  const bot = { id: 'ana', name: 'Ana', sessionId: 's-ana' }
  const shared = { scopes: createScopes(), roster: { bySession: (id) => (id === 's-ana' ? bot : undefined), get: () => bot } }
  const tools = []
  const contexts = []
  const listeners = new Map()
  const rootListeners = new Map()
  const on = (map) => (event, listener) => (map.set(event, listener), () => map.delete(event))
  const agent = {
    id: 's-ana',
    ctx: {
      tools: { register: (tool) => (tools.push(tool.name), () => tools.splice(tools.indexOf(tool.name), 1)) },
      systemPrompt: { context: (entry) => (contexts.push(entry), () => contexts.splice(contexts.indexOf(entry), 1)) },
      on: on(listeners),
    },
  }
  apply({ effect: (execute) => cleanups.push(execute()), on: on(rootListeners) }, {}, shared)
  shared.scopes.attach(agent)
  assert.deepEqual(tools, ['cerebro_tarefa', 'cerebro_cancelar'])
  assert.deepEqual(contexts.map((entry) => [entry.name, entry.order, entry.interpolate]), [[BOARD_CONTEXT, 310, false]])
  assert.equal(contexts[0].text(), '')
  assert.deepEqual([...listeners.keys()], ['session/event', 'agent/status'])
  assert.ok(rootListeners.has('agent/created'), 'the reserved brain is prepared at birth')
  assert.deepEqual([...rootListeners.keys()], ['agent/created'], 'no tool restriction to redo: no tools/change, no agent/disposed')
  assert.ok(shared.brain)
  cleanups.forEach((cleanup) => cleanup?.())
  assert.deepEqual(tools, [])
  assert.deepEqual(contexts, [])
  assert.equal(listeners.size, 0)
  assert.equal(rootListeners.size, 0)
  assert.equal(shared.brain, undefined)
})

test('the tool refuses a conversation that is not a bot one, an empty task and a task that is too long', async () => {
  const { shared, exec } = setup()
  await assert.rejects(brainTask(shared).execute({ tarefa: 'x' }, { agent: { id: 'outra' }, signal: exec.signal }), /não é de um bot/)
  await assert.rejects(brainTask(shared).execute({ tarefa: '  ' }, exec), /Diga a tarefa/)
  await assert.rejects(brainTask(shared).execute({ tarefa: 'x'.repeat(4001) }, exec), /passa de 4000/)
})

// ---- Consolidation of a whole topic in the pause (docs/brain.md, 2026-11-12) ---------------------

const memoryRoots = []
after(() => memoryRoots.forEach((root) => rmSync(root, { recursive: true, force: true })))

/** A real memory on a temporary folder, for the consolidation checks. */
function realMemory() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'open-bots-consolidacao-'))
  memoryRoots.push(root)
  const shared = { roster: { bySession: () => undefined, get: () => undefined }, files: createFiles(), warn: () => {} }
  return createMemory({ root, files: shared.files, shared })
}

const consolidation = (value) => JSON.stringify({ juntar: [], superar: [], ...value })

test('applying a consolidation brings the replaced facts back when the write fails, and leaves a fact with a body alone', async () => {
  const memory = realMemory()
  const own = await memory.write('ana', { texto: 'Usa Figma para os cartazes.', tema: 'trabalho' })
  const long = await memory.write('ana', { texto: `Roteiro do trabalho com cartazes. ${'Cada cartaz passa por rascunho, cor e revisão com o cliente. '.repeat(12)}`, tema: 'trabalho' })
  assert.equal(long.inteiro, true)
  const facts = memory.topics('ana').find((item) => item.topic === 'trabalho').facts
  assert.deepEqual(facts.map((fact) => fact.id), [own.id], 'a consolidation rewrites lines: the fact with a body is not offered to it')
  const failing = { ...memory, write: async () => { throw new Error('disco cheio') } }
  const done = await applyConsolidation({ juntar: [{ texto: 'Usa Figma nos cartazes.', tema: 'trabalho', de: [own.id] }], superar: [long.id] }, { memory: failing, bot: { id: 'ana' }, topic: 'trabalho', facts })
  assert.match(done[0].result, /^recusado: disco cheio/)
  assert.match(done[1].result, /não é deste tema/)
  assert.deepEqual(memory.recall('ana', 'Figma').map((fact) => fact.id), [own.id], 'the fact of the failed write is back')
  assert.equal(memory.read('ana', long.id).situacao, 'ativo')
})

test('consolidation: the rules ask for the topic arranged and the object only; the input gives the topic\'s facts, oldest first, with id and subject', () => {
  const rules = consolidationRules()
  assert.match(rules, /recebe um tema inteiro da memória do bot/)
  assert.match(rules, /vale o mais novo/)
  assert.match(rules, /Não invente: tudo o que você escrever vem dos fatos que ele substitui/)
  assert.match(rules, /tema "regras"/)
  assert.match(rules, /\{"juntar":\[\{"texto"/)
  const input = consolidationInput({
    bot: { name: 'Ana', title: 'designer' },
    topic: 'trabalho',
    facts: [
      { date: '2026-11-01', text: 'Usa Figma.', id: 'f-1', assunto: 'ferramenta' },
      { date: '2026-11-02', text: 'Trocou para Penpot.', id: 'f-2', assunto: '' },
    ],
  })
  assert.equal(input, 'O bot: Ana, designer\n\nTema "trabalho", 2 fatos ativos, do mais antigo ao mais novo:\n- [2026-11-01] Usa Figma. (f-1; assunto ferramenta)\n- [2026-11-02] Trocou para Penpot. (f-2)\n\nAgora devolva só o objeto JSON do formato combinado, com listas vazias se o tema já estiver arrumado.')
})

test('consolidation: the answer is read with text around it, ids as text or { id }, and at most CONSOLIDATE_ITEMS facts', () => {
  const found = parseConsolidation(`<think>{rascunho}</think> Pronto: {"juntar":[{"texto":" Usa Penpot. ","assunto":"ferramenta","tema":"trabalho","de":["f-1",{"id":"f-2"}]},{"texto":""}],"superar":["f-3",{"id":"f-4"}]} fim`)
  assert.deepEqual(found, { juntar: [{ texto: 'Usa Penpot.', assunto: 'ferramenta', tema: 'trabalho', de: ['f-1', 'f-2'] }], superar: ['f-3', 'f-4'], cheio: false })
  assert.equal(parseConsolidation('Não há o que juntar.'), null)
  const many = parseConsolidation(consolidation({ juntar: Array.from({ length: CONSOLIDATE_ITEMS + 5 }, (_, n) => ({ texto: `Fato ${n}.`, de: ['f-1'] })) }))
  assert.equal(many.juntar.length, CONSOLIDATE_ITEMS)
  assert.equal(many.cheio, true, 'the model may have left part of the topic for the next pause')
})

test('the topic due: enough facts, grown since its last consolidation, the one that grew most, and none resting', () => {
  const facts = (count) => Array.from({ length: count }, (_, n) => ({ id: `f-${n}` }))
  const topics = [
    { topic: 'pequeno', facts: facts(CONSOLIDATE_MIN - 1) },
    { topic: 'parado', facts: facts(20) },
    { topic: 'cresceu', facts: facts(30) },
    { topic: 'novo', facts: facts(CONSOLIDATE_MIN) },
  ]
  const marks = { parado: { fatos: 20 - CONSOLIDATE_GROWTH + 1 }, cresceu: { fatos: 30 - CONSOLIDATE_GROWTH - 4 } }
  assert.equal(dueTopic(topics, marks).topic, 'cresceu', 'grew by 8, more than the new topic with 8')
  assert.equal(dueTopic(topics, marks, { skip: (topic) => topic === 'cresceu' }).topic, 'novo')
  assert.equal(dueTopic(topics.slice(0, 2), marks), undefined, 'too small, or grew too little')
  assert.equal(dueTopic([{ topic: 'grande', facts: facts(104) }], { grande: { fatos: 100 } }), undefined, 'a big topic waits for a tenth of its size')
  assert.equal(dueTopic([{ topic: 'grande', facts: facts(110) }], { grande: { fatos: 100 } }).topic, 'grande')
  assert.equal(dueTopic([{ topic: 'grande', facts: facts(100) }], { grande: { fatos: 100, mais: true } }).topic, 'grande', 'one left unfinished comes back at once')
})

test('applying a consolidation: duplicates become one, the newer state holds, a rule moves to the rules, and the superseded stay in the file', async () => {
  const memory = realMemory()
  const write = (texto, assunto = '') => memory.write('ana', { texto, tema: 'trabalho', assunto })
  const a = await write('Orçamento máximo da reforma: R$ 40 mil.', 'orçamento')
  const b = await write('A reforma não pode passar de 40 mil reais.', 'teto')
  const c = await write('A tinta escolhida é a fosca da marca Aurora.', 'tinta')
  const d = await write('Trocou a tinta para a acetinada da marca Brisa.', 'tinta nova')
  const e = await write('Regra da Ana: mandar sempre o orçamento por escrito.', 'orçamento escrito')
  const facts = memory.topics('ana')[0].facts
  const done = await applyConsolidation(
    {
      juntar: [
        { texto: 'O orçamento máximo da reforma é R$ 40 mil.', assunto: 'orçamento', tema: 'trabalho', de: [a.id, b.id] },
        { texto: 'Mandar sempre o orçamento por escrito.', assunto: 'orçamento escrito', tema: 'regras', de: [e.id] },
      ],
      superar: [c.id],
    },
    { memory, bot: { id: 'ana' }, topic: 'trabalho', facts },
  )
  assert.deepEqual(done.map((item) => item.result.startsWith('f-')), [true, true, true], JSON.stringify(done))
  const now = Object.fromEntries(memory.topics('ana').map(({ topic, facts: list }) => [topic, list.map((fact) => fact.text)]))
  assert.deepEqual(now, {
    regras: ['Mandar sempre o orçamento por escrito.'],
    trabalho: ['Trocou a tinta para a acetinada da marca Brisa.', 'O orçamento máximo da reforma é R$ 40 mil.'],
  })
  assert.equal(memory.recall('ana', 'fosca').length, 0)
  await memory.revive('ana', c.id)
  assert.equal(memory.recall('ana', 'fosca').length, 1, 'what was superseded can come back')
  assert.ok(d.id)
})

test('applying a consolidation: a fact already merged in this pass is not merged again into a second fact', async () => {
  const memory = realMemory()
  const write = (texto, assunto) => memory.write('ana', { texto, tema: 'trabalho', assunto })
  const a = await write('Orçamento máximo da reforma: R$ 40 mil.', 'orçamento')
  const b = await write('A reforma não pode passar de 40 mil reais.', 'teto')
  const facts = memory.topics('ana')[0].facts
  const done = await applyConsolidation(
    {
      juntar: [
        { texto: 'O orçamento máximo da reforma é R$ 40 mil.', assunto: 'orçamento', tema: 'trabalho', de: [a.id, b.id] },
        { texto: 'A reforma tem teto de 40 mil reais.', assunto: 'teto', tema: 'trabalho', de: [b.id] },
      ],
      superar: [],
    },
    { memory, bot: { id: 'ana' }, topic: 'trabalho', facts },
  )
  assert.ok(done[0].result.startsWith('f-'), JSON.stringify(done))
  assert.match(done[1].result, /^recusado: .* já entrou noutra junção desta arrumação$/)
  assert.deepEqual(memory.topics('ana')[0].facts.map((fact) => fact.text), ['O orçamento máximo da reforma é R$ 40 mil.'])
})

test('applying a consolidation refuses what it cannot prove: no replaced facts, facts of another topic, new content, a merge longer than a line', async () => {
  const memory = realMemory()
  const own = await memory.write('ana', { texto: 'Usa Figma para os cartazes.', tema: 'trabalho' })
  const other = await memory.write('ana', { texto: 'Mora em Curitiba.', tema: 'vida' })
  const facts = memory.topics('ana').find((item) => item.topic === 'trabalho').facts
  const done = await applyConsolidation(
    {
      juntar: [
        { texto: 'Usa Figma.', tema: 'trabalho', de: [] },
        { texto: 'Mora em Curitiba e usa Figma.', tema: 'trabalho', de: [other.id] },
        { texto: 'Cobra R$ 300 por cartaz e atende em Londrina.', tema: 'trabalho', de: [own.id] },
        { texto: `Usa Figma para os cartazes ${'e mais detalhes '.repeat(30)}`, tema: 'trabalho', de: [own.id] },
        { texto: 'Usa Figma para os cartazes.', tema: 'trabalho', de: [own.id] },
      ],
      superar: [other.id],
    },
    { memory, bot: { id: 'ana' }, topic: 'trabalho', facts },
  )
  assert.deepEqual(
    done.map((item) => item.result.replace(/:.*/s, '')),
    ['recusado', 'recusado', 'recusado', 'recusado', 'igual', 'recusado'],
    JSON.stringify(done),
  )
  assert.match(done[2].result, /traz o que não está nos fatos que substitui/)
  assert.match(done[3].result, /passa de 400 caracteres/)
  assert.match(done[5].result, /não é deste tema/)
  assert.deepEqual(memory.recall('ana', 'Figma').map((fact) => fact.id), [own.id], 'the fact is still there, and nothing new was saved')
  assert.equal(memory.recall('ana', 'Curitiba').length, 1)
})

test('the pause consolidates the bot\'s topic that grew, after the review, with its own call, and marks it', async () => {
  const h = setup()
  const { shared, bot, review } = h
  const facts = Array.from({ length: CONSOLIDATE_MIN }, (_, n) => ({ date: '2026-11-12', text: `Usa a ferramenta ${n}.`, id: `f-${n}`, assunto: '' }))
  const marked = []
  const superseded = []
  Object.assign(shared.memory, {
    topics: () => [{ topic: 'trabalho', facts }],
    marks: () => ({}),
    mark: async (...args) => marked.push(args),
    supersede: async (_botId, id) => (superseded.push(id), { id }),
    revive: async () => {},
  })
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.answers.push(answer({}), consolidation({ juntar: [{ texto: 'Usa a ferramenta 0 e a ferramenta 1.', tema: 'trabalho', de: ['f-0', 'f-1'] }] }))
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  assert.equal(review.calls.length, 2)
  const call = review.calls[1]
  assert.match(reviewed(call).system, /recebe um tema inteiro da memória do bot/)
  assert.match(reviewed(call).input, /Tema "trabalho", 8 fatos ativos/)
  assert.equal(call.config.maxTokens, CONSOLIDATE_TOKENS)
  assert.deepEqual(superseded, ['f-0', 'f-1'])
  assert.equal(h.memoryWrites.at(-1).texto, 'Usa a ferramenta 0 e a ferramenta 1.')
  assert.deepEqual(marked.map(([botId, topic]) => [botId, topic]), [['ana', 'trabalho']])
})

test('a consolidation that fails rests that topic for 10 minutes, with a warning, and the review goes on', async (t) => {
  const h = setup()
  const { shared, bot, review } = h
  const facts = Array.from({ length: CONSOLIDATE_MIN }, (_, n) => ({ date: '2026-11-12', text: `Fato ${n}.`, id: `f-${n}`, assunto: '' }))
  Object.assign(shared.memory, { topics: () => [{ topic: 'trabalho', facts }], marks: () => ({}), mark: async () => {}, supersede: async () => ({}), revive: async () => {} })
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.answers.push(answer({}), 'Sem objeto.', 'De novo sem objeto.')
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  assert.equal(review.calls.length, 3, 'the review, the consolidation and its second chance')
  assert.match(h.warnings.at(-1), /a arrumação do tema "trabalho" da memória de Ana falhou e espera 10 minutos/)
  assert.doesNotMatch(shared.brain.contextFor(bot), /parada/, 'the review does not rest')
  review.answers.push(answer({}))
  exchange(h, 'Tudo bem?', 'Tudo.')
  await settle()
  assert.equal(review.calls.length, 4, 'the next pause reviews and leaves the resting topic alone')
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + PAUSE_MS + 1)
  review.answers.push(answer({}), consolidation({}))
  exchange(h, 'E aí?', 'Tudo certo.')
  await settle()
  assert.equal(review.calls.length, 6, 'after the rest, the topic is tried again')
})

test('a topic that keeps failing rests longer each time, and the reason says how the answer came, without quoting it', async (t) => {
  const h = setup()
  const { shared, bot, review } = h
  const entries = journalOf(shared)
  const facts = Array.from({ length: CONSOLIDATE_MIN }, (_, n) => ({ date: '2026-11-12', text: `Fato ${n}.`, id: `f-${n}`, assunto: '' }))
  Object.assign(shared.memory, { topics: () => [{ topic: 'trabalho', facts }], marks: () => ({}), mark: async () => {}, supersede: async () => ({}), revive: async () => {} })
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const lastFailure = () => entries.filter((entry) => entry.kind === 'failure').at(-1)
  const failing = async (first, second) => {
    review.answers.push(answer({}), first, second)
    exchange(h, 'Oi.', 'Oi!')
    await settle()
    return lastFailure()
  }
  // Cut at the size limit, twice: it is said as a cut, with its size, and never as the text itself.
  const cut = await failing({ cut: '{"juntar":[{"texto":"segredo da pessoa' }, { cut: '{"juntar":[' })
  assert.match(cut.reason, /tema "trabalho": o modelo do cérebro \(deepseek\/deepseek-v4-flash\) não respondeu no formato combinado \(um objeto JSON\): a resposta foi cortada pelo limite de tamanho, com 11 caracteres/)
  assert.doesNotMatch(cut.reason, /segredo/)
  assert.equal(cut.model, 'deepseek/deepseek-v4-flash')
  assert.equal(cut.restUntil, now + PAUSE_MS)
  // The second failure in a row, after the first rest: the rest doubles. An empty answer says so.
  now += PAUSE_MS + 1
  const empty = await failing('Sem objeto nenhum.', '   ')
  assert.match(empty.reason, /a resposta veio vazia/)
  assert.equal(empty.restUntil, now + PAUSE_MS * 2)
  now += PAUSE_MS * 2 + 1
  const plain = await failing('Um.', 'Texto sem objeto.')
  assert.match(plain.reason, /vieram 17 caracteres, sem objeto/)
  assert.equal(plain.restUntil, now + PAUSE_MS * 4)
  assert.match(h.warnings.at(-1), /falhou e espera 40 minutos/)
  // A consolidation that works clears the count: the next failure rests the short time again.
  now += PAUSE_MS * 4 + 1
  review.answers.push(answer({}), consolidation({}))
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  const again = await failing('Um.', 'Dois.')
  assert.equal(again.restUntil, now + PAUSE_MS)
  // The ceiling: many failures in a row never rest a topic for more than a day.
  for (let n = 0; n < 12; n++) {
    now = lastFailure().restUntil + 1
    await failing('Um.', 'Dois.')
  }
  assert.equal(lastFailure().restUntil, now + CONSOLIDATE_REST_MAX)
})

test('applying a consolidation refuses a changed number, a dropped fact and a source that changed during the call; a number from the fact\'s date is fine', async () => {
  const memory = realMemory()
  const write = (texto) => memory.write('ana', { texto, tema: 'trabalho' })
  const budget = await write('O orçamento da reforma é de R$ 40 mil.')
  const cap = await write('A reforma não pode passar de 40 mil reais.')
  const oven = await write('O forno é um Venâncio de 4 câmaras.')
  const gone = await write('O fornecedor de farinha é o Moinho Serra Azul.')
  const flour = await write('O Moinho Serra Azul entrega às quintas.')
  const facts = memory.topics('ana')[0].facts
  const today = facts[0].date.slice(8, 10)
  await memory.forget('ana', gone.id)
  const done = await applyConsolidation(
    {
      juntar: [
        { texto: 'O orçamento máximo da reforma é de R$ 45 mil.', tema: 'trabalho', de: [budget.id, cap.id] },
        { texto: 'O orçamento máximo da reforma é de R$ 40 mil.', tema: 'trabalho', de: [budget.id, cap.id, oven.id] },
        { texto: 'O Moinho Serra Azul fornece a farinha e entrega às quintas.', tema: 'trabalho', de: [flour.id, gone.id] },
        { texto: `Desde o dia ${today}, o orçamento máximo da reforma é de R$ 40 mil.`, tema: 'trabalho', de: [budget.id, cap.id] },
      ],
      superar: [],
    },
    { memory, bot: { id: 'ana' }, topic: 'trabalho', facts },
  )
  assert.match(done[0].result, /^recusado: traz números que não estão nos fatos que substitui \(45\)/)
  assert.match(done[1].result, new RegExp(`^recusado: deixa de fora o que diziam ${oven.id}`))
  assert.match(done[2].result, /^recusado: a memória mudou durante a arrumação/)
  assert.match(done[3].result, /^f-/, JSON.stringify(done[3]))
  assert.deepEqual(memory.recall('ana', 'Moinho').map((fact) => fact.id), [flour.id], 'the source taken before the change is back')
  assert.equal(memory.recall('ana', 'Venâncio').length, 1)
})

test('a fact superseded alone needs a newer one about the same thing that stays, and at most half of the topic goes that way', async () => {
  const memory = realMemory()
  const write = (texto) => memory.write('ana', { texto, tema: 'trabalho' })
  const green = await write('A fachada da padaria vai ser verde-musgo.')
  const red = await write('A fachada da padaria vai ser terracota.')
  const oven = await write('O forno é um Venâncio de 4 câmaras.')
  const flour = await write('O fornecedor de farinha é o Moinho Serra Azul.')
  const facts = memory.topics('ana')[0].facts
  const done = await applyConsolidation({ juntar: [], superar: [green.id, red.id, oven.id, flour.id, 'f-outro0'] }, { memory, bot: { id: 'ana' }, topic: 'trabalho', facts })
  assert.deepEqual(
    done.map((item) => item.result),
    [green.id, 'recusado: não há um fato mais novo sobre o mesmo assunto que fique', 'recusado: não há um fato mais novo sobre o mesmo assunto que fique', 'recusado: não há um fato mais novo sobre o mesmo assunto que fique', 'recusado: não é deste tema'],
  )
  const many = realMemory()
  const ids = []
  for (let n = 1; n <= 6; n++) ids.push((await many.write('ana', { texto: `A fachada da padaria vai ser da cor ${'abcdef'[n - 1]}.`, tema: 'trabalho' })).id)
  const result = await applyConsolidation({ juntar: [], superar: ids.slice(0, 5) }, { memory: many, bot: { id: 'ana' }, topic: 'trabalho', facts: many.topics('ana')[0].facts })
  assert.equal(result.filter((item) => item.result.startsWith('f-')).length, 3, 'half of the 6')
  assert.match(result.at(-1).result, /passaria de metade do tema numa vez/)
})

test('archive: the superseded facts of a topic move to registro/arquivo, the active stay, and the archive is not a topic', async () => {
  const memory = realMemory()
  const one = await memory.write('ana', { texto: 'Usa Figma.', tema: 'trabalho' })
  const two = await memory.write('ana', { texto: 'Usa Penpot.', tema: 'trabalho' })
  await memory.supersede('ana', one.id)
  assert.equal(await memory.archive('ana', 'trabalho'), 1)
  assert.equal(await memory.archive('ana', 'trabalho'), 0, 'nothing left to move')
  assert.deepEqual(memory.topics('ana').map(({ topic, facts }) => [topic, facts.map((fact) => fact.id)]), [['trabalho', [two.id]]])
  await assert.rejects(memory.revive('ana', one.id), /superado/, 'out of the topic file')
  await memory.supersede('ana', two.id)
  await memory.archive('ana', 'trabalho')
  assert.deepEqual(memory.topics('ana'), [{ topic: 'trabalho', facts: [] }])
})

test('the pause archives what the consolidation superseded and marks a topic left unfinished', async () => {
  const h = setup()
  const { shared, bot, review } = h
  const facts = Array.from({ length: CONSOLIDATE_MIN }, (_, n) => ({ date: '2026-11-12', text: `Usa a ferramenta ${n}.`, id: `f-${n}`, assunto: '' }))
  const marked = []
  const archived = []
  Object.assign(shared.memory, {
    topics: () => [{ topic: 'trabalho', facts }],
    marks: () => ({}),
    mark: async (...args) => marked.push(args),
    archive: async (...args) => archived.push(args),
    supersede: async (_botId, id) => ({ id }),
    revive: async () => {},
  })
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  const full = Array.from({ length: CONSOLIDATE_ITEMS }, () => ({ texto: 'Usa a ferramenta 0 e a ferramenta 1.', tema: 'trabalho', de: ['f-0', 'f-1'] }))
  review.answers.push(answer({}), consolidation({ juntar: full }))
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  assert.deepEqual(archived, [['ana', 'trabalho']])
  assert.deepEqual(marked.at(-1).slice(1), ['trabalho', CONSOLIDATE_MIN, { mais: true }])
})

/** A journal that keeps what the brain writes in it. */
function journalOf(shared) {
  const entries = []
  shared.journal = { record: async (botId, entry) => (entries.push({ botId, ...entry }), entry) }
  return entries
}

test('the journal: a review writes what it did, also when it found nothing; a failed one writes the failure and the rest', async () => {
  const h = setup()
  const { bot, shared } = h
  const entries = journalOf(shared)
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  h.review.answers.push(JSON.stringify({ superar: [], gravar: [{ texto: 'Mora em Curitiba.', tema: 'perfil', assunto: 'cidade' }], corrigir: [{ assunto: 'preço', errado: 'Custa R$ 10.', certo: '', prova: '' }], conduzir: [] }))
  exchange(h, 'Moro em Curitiba.', 'Anotado!')
  await settle()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].botId, 'ana')
  assert.equal(entries[0].kind, 'review')
  assert.equal(entries[0].sessionId, 's-ana')
  assert.equal(entries[0].model, 'deepseek/deepseek-v4-flash')
  assert.equal(entries[0].read, 1)
  assert.ok(entries[0].ms >= 0)
  assert.deepEqual(entries[0].items, [
    { action: 'save', outcome: 'done', text: 'Mora em Curitiba.', topic: 'perfil', subject: 'cidade' },
    { action: 'correct', outcome: 'refused', why: 'veio sem a prova', subject: 'preço', wrong: 'Custa R$ 10.' },
  ])

  // Nothing to do: the entry says it read the exchange.
  exchange(h, 'Tudo bem?', 'Tudo.')
  await settle()
  assert.equal(entries.length, 2)
  assert.equal(entries[1].kind, 'review')
  assert.equal(entries[1].read, 1)
  assert.equal(entries[1].items, undefined)

  // Two failures in a row: each one is written, and the second says until when the review rests.
  h.review.answers.push(new Error('fora do ar'), new Error('fora do ar'))
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  exchange(h, 'Olá.', 'Olá!')
  await settle()
  const failures = entries.slice(2)
  assert.deepEqual(failures.map((entry) => [entry.kind, entry.what, entry.model]), [['failure', 'review', 'deepseek/deepseek-v4-flash'], ['failure', 'review', 'deepseek/deepseek-v4-flash']])
  assert.match(failures[0].reason, /fora do ar/)
  assert.equal(failures[0].restUntil, undefined)
  assert.ok(failures[1].restUntil > Date.now())
})

test('the journal: a task that ends, one that fails and one that is canceled; a journal that cannot be written holds nothing back', async () => {
  const h = setup()
  const { bot, exec, shared, started, received, warnings } = h
  const entries = journalOf(shared)
  await brainTask(shared).execute({ tarefa: 'Horário da biblioteca no domingo.' }, exec)
  started[0].run.finish(done({ resumo: 'Abre das 9h às 13h.', fatos: 'Domingo: 9h às 13h', estado: 'pronto' }))
  await settle()
  assert.deepEqual({ ...entries[0], ms: 0 }, { botId: 'ana', kind: 'task', sessionId: 's-ana', task: 'Horário da biblioteca no domingo.', for: 'tell', state: 'ready', summary: 'Abre das 9h às 13h.', ms: 0 })

  await brainTask(shared).execute({ tarefa: 'Técnica para ansiedade.', para: 'usar' }, exec)
  started[1].run.finish({ stopReason: 'error', diagnostic: 'sem rede' })
  await settle()
  assert.equal(entries[1].state, 'failed')
  assert.equal(entries[1].for, 'use')
  assert.equal(entries[1].reason, 'error: sem rede')

  const childId = await shared.brain.start(bot, h.conversation, 'Previsão do tempo.')
  assert.equal(await shared.brain.cancel(bot, childId), true)
  await settle()
  assert.equal(entries[2].state, 'canceled')
  assert.equal(entries[2].task, 'Previsão do tempo.')

  // The disk refuses the journal: the task's result still reaches the conversation, and a notice says so.
  shared.journal = { record: async () => Promise.reject(new Error('disco cheio')) }
  const before = received.length
  await brainTask(shared).execute({ tarefa: 'Cotação do dólar.' }, exec)
  started.at(-1).run.finish(done({ resumo: 'R$ 5,00.', fatos: '', estado: 'pronto' }))
  await settle()
  assert.equal(received.length, before + 1)
  assert.ok(warnings.some((message) => /o diário do cérebro de ana não foi gravado: disco cheio/.test(message)), warnings.join(' | '))
})

test('the status of a conversation\'s brain: what waits, what runs and what rests', async () => {
  const h = setup({ config: { cerebro: { sono: { trocas: 5 } } } })
  const { bot, exec, shared, started } = h
  assert.deepEqual(shared.brain.status(bot, 's-ana'), { off: false, working: false, reviewing: false, pending: 0, cadence: { every: 5, afterMs: 5 * 60_000 }, tasks: [], reviewRest: null, taskRest: null })
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  exchange(h, 'Oi.', 'Oi!')
  exchange(h, 'Tudo bem?', 'Tudo.')
  assert.equal(shared.brain.status(bot, 's-ana').pending, 2)
  assert.equal(shared.brain.status(bot, 's-outra').pending, 0, 'another conversation has its own count, and asking creates nothing')
  await brainTask(shared).execute({ tarefa: 'Horário da biblioteca.' }, exec)
  const running = shared.brain.status(bot, 's-ana')
  assert.equal(running.working, true)
  assert.deepEqual(running.tasks.map((task) => [task.task, task.para, task.here]), [['Horário da biblioteca.', 'contar', true]])
  assert.equal(shared.brain.status(bot, 's-outra').tasks[0].here, false)
  started[0].run.finish({ stopReason: 'error', diagnostic: 'sem rede' })
  await settle()
  await brainTask(shared).execute({ tarefa: 'Outra.' }, exec)
  started[1].run.finish({ stopReason: 'error', diagnostic: 'sem rede' })
  await settle()
  const resting = shared.brain.status(bot, 's-ana')
  assert.equal(resting.working, false)
  assert.ok(resting.taskRest.until > Date.now())
  assert.match(resting.taskRest.reason, /sem rede/)
  assert.equal(resting.reviewRest, null)
  shared.brain.disposeAll()
})

test('a brain model that fails the call: the bot\'s model does the work in the same pause, the chosen one rests, and the bot is told', async (t) => {
  // In use (2026-11-25): a brain model with no balance at its provider passed the configuration check
  // and failed every review; nothing fell back.
  const h = setup({ brain: { provider: 'venice', model: 'sem-saldo' } })
  const { bot, shared, review, warnings } = h
  const entries = journalOf(shared)
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.byModel = (model) => (model === 'sem-saldo' ? new Error('402 Insufficient balance') : '{}')
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  exchange(h, 'Moro em Curitiba.', 'Anotado!')
  await settle()
  assert.deepEqual(review.calls.map((call) => call.config.model), ['sem-saldo', 'deepseek-v4-flash'], 'the chosen one, then the bot\'s')
  assert.equal(entries.length, 1)
  assert.deepEqual([entries[0].kind, entries[0].model, entries[0].insteadOf], ['review', 'deepseek/deepseek-v4-flash', 'venice/sem-saldo'])
  assert.match(shared.brain.contextFor(bot), /O modelo escolhido para o seu cérebro \(venice\/sem-saldo\) não respondeu agora \(a revisão falhou: 402 Insufficient balance\); por enquanto ele usa o seu modelo/)
  assert.equal(warnings.filter((message) => /usa o modelo do bot: venice\/sem-saldo não respondeu/.test(message)).length, 1)
  assert.doesNotMatch(shared.brain.contextFor(bot), /parada/, 'the review did its work: it does not rest')

  // While the chosen one rests, the bot's model is asked directly: no call wasted, no new warning.
  exchange(h, 'Tudo bem?', 'Tudo.')
  await settle()
  assert.deepEqual(review.calls.slice(2).map((call) => call.config.model), ['deepseek-v4-flash'])
  assert.equal(entries[1].insteadOf, undefined, 'the fallback was already said once')
  assert.equal(warnings.filter((message) => /usa o modelo do bot/.test(message)).length, 1)
  // A task started meanwhile runs on the bot's model too.
  await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, h.exec)
  assert.equal(h.started[0].spec.request.agentOptions, undefined)

  // After the rest, the chosen one is tried again; working, it is the brain's model again.
  now += PAUSE_MS + 1
  review.byModel = () => '{}'
  exchange(h, 'E aí?', 'Tudo certo.')
  await settle()
  assert.equal(review.calls.at(-1).config.model, 'sem-saldo')
  assert.equal(entries.at(-1).model, 'venice/sem-saldo')
  assert.doesNotMatch(shared.brain.contextFor(bot), /não respondeu agora/)

  // Still failing at each retry: the person is told once, not every ten minutes.
  review.byModel = (model) => (model === 'sem-saldo' ? new Error('402 Insufficient balance') : '{}')
  const told = () => warnings.filter((message) => /usa o modelo do bot/.test(message)).length
  const before = told()
  for (let n = 0; n < 3; n++) {
    exchange(h, 'Oi.', 'Oi!')
    await settle()
    now += PAUSE_MS + 1
  }
  assert.equal(told() - before, 1)
  assert.match(shared.brain.contextFor(bot), /não respondeu agora/, 'the bot keeps being told while it lasts')

  // The person takes the model away from the brain: the note about it leaves with the next piece of work.
  bot.brain = null
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  assert.equal(review.calls.at(-1).config.model, 'deepseek-v4-flash')
  assert.doesNotMatch(shared.brain.contextFor(bot), /não respondeu agora/)
  // Chosen again, it is tried at once: what was known of it was dropped.
  bot.brain = { provider: 'venice', model: 'sem-saldo' }
  review.byModel = () => '{}'
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  assert.equal(review.calls.at(-1).config.model, 'sem-saldo')
})

test('a brain model that never answers in the format: the bot\'s model does the work; when both fail, the failure is written and the review rests', async () => {
  const h = setup({ brain: { provider: 'nvidia', model: 'conversador' } })
  const { bot, shared, review } = h
  const entries = journalOf(shared)
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.byModel = (model) => (model === 'conversador' ? 'Olá! Como posso ajudar?' : '{}')
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  assert.deepEqual(review.calls.map((call) => call.config.model), ['conversador', 'conversador', 'deepseek-v4-flash'], 'two chances, then the bot\'s model')
  assert.deepEqual([entries[0].kind, entries[0].model, entries[0].insteadOf], ['review', 'deepseek/deepseek-v4-flash', 'nvidia/conversador'])

  // Both down: the failure names the model it happened on last (the bot's), and two in a row rest the review.
  const both = setup({ brain: { provider: 'venice', model: 'sem-saldo' } })
  const failures = journalOf(both.shared)
  both.shared.brain.heard(both.bot, header('deepseek', 'deepseek-v4-flash'))
  both.review.byModel = () => new Error('fora do ar')
  exchange(both, 'Oi.', 'Oi!')
  await settle()
  assert.deepEqual(both.review.calls.map((call) => call.config.model), ['sem-saldo', 'deepseek-v4-flash'])
  assert.deepEqual([failures[0].kind, failures[0].what, failures[0].model], ['failure', 'review', 'deepseek/deepseek-v4-flash'])
  exchange(both, 'Olá.', 'Olá!')
  await settle()
  assert.deepEqual(both.review.calls.slice(2).map((call) => call.config.model), ['deepseek-v4-flash'], 'the chosen one rests: only the bot\'s is asked')
  assert.ok(failures[1].restUntil > Date.now())
  assert.match(both.shared.brain.contextFor(both.bot), /A revisão de memória do seu cérebro está parada agora/)
})

test('the same model is not asked twice as its own fallback, and a task that errors on the chosen model sends the next one to the bot\'s', async () => {
  // The brain's model is the bot's own: nothing to fall back to.
  const same = setup({ brain: { provider: 'deepseek', model: 'deepseek-v4-flash' } })
  same.shared.brain.heard(same.bot, header('deepseek', 'deepseek-v4-flash'))
  same.review.byModel = () => new Error('fora do ar')
  exchange(same, 'Oi.', 'Oi!')
  await settle()
  assert.equal(same.review.calls.length, 1)

  const h = setup({ brain: { provider: 'venice', model: 'sem-saldo' } })
  const { exec, shared, started, bot } = h
  await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec)
  assert.deepEqual(started[0].spec.request.agentOptions, { provider: 'venice', model: 'sem-saldo' })
  started[0].run.finish({ stopReason: 'error', diagnostic: '402 Insufficient balance' })
  await settle()
  await brainTask(shared).execute({ tarefa: 'Pesquisar de novo.' }, exec)
  assert.equal(started[1].spec.request.agentOptions, undefined, 'on the bot\'s model')
  assert.match(shared.brain.contextFor(bot), /O modelo escolhido para o seu cérebro \(venice\/sem-saldo\) não respondeu agora \(error: 402 Insufficient balance\)/)
})

test('the brain turned off: nothing is heard, reviewed or started, the bot is told, and turning it on brings it back', async () => {
  // What waited for a review is let go when the brain goes off.
  const slow = setup({ config: { cerebro: { sono: { trocas: 5 } } } })
  slow.shared.brain.heard(slow.bot, header('deepseek', 'deepseek-v4-flash'))
  exchange(slow, 'Oi.', 'Oi!')
  assert.equal(slow.shared.brain.status(slow.bot).pending, 1)
  slow.bot.brainMode = 'off'
  slow.shared.brain.switched(slow.bot)
  assert.deepEqual([slow.shared.brain.status(slow.bot).off, slow.shared.brain.status(slow.bot).pending], [true, 0])
  slow.shared.brain.disposeAll()

  const h = setup()
  const { bot, exec, shared, review, started, received } = h
  const entries = journalOf(shared)
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  // A task running when the brain goes off still ends and delivers.
  await brainTask(shared).execute({ tarefa: 'Horário da biblioteca.' }, exec)
  bot.brainMode = 'off'
  shared.brain.switched(bot)
  exchange(h, 'Moro em Curitiba.', 'Anotado!')
  exchange(h, 'Tudo bem?', 'Tudo.')
  await settle()
  assert.equal(review.calls.length, 0, 'no call to the model')
  assert.equal(entries.length, 0)
  assert.deepEqual([shared.brain.status(bot).off, shared.brain.status(bot).pending], [true, 0])
  const context = shared.brain.contextFor(bot)
  assert.match(context, /Seu cérebro está desligado, por escolha da pessoa/)
  assert.match(context, /Tarefas que você já tinha passado ao cérebro e ainda estão em andamento.*"Horário da biblioteca\."/)
  await assert.rejects(brainTask(shared).execute({ tarefa: 'Outra pesquisa.' }, exec), /O cérebro está desligado, por escolha da pessoa\. Faça a tarefa por conta própria/)
  assert.equal(started.length, 1)
  started[0].run.finish(done({ resumo: 'Abre às 9h.', fatos: '', estado: 'pronto' }))
  await settle()
  assert.equal(received.length, 1, 'the task that was running delivers')
  assert.doesNotMatch(shared.brain.contextFor(bot), /em andamento/)

  // On again: only what is said from now on is reviewed.
  bot.brainMode = null
  shared.brain.switched(bot)
  assert.equal(shared.brain.status(bot).off, false)
  exchange(h, 'Voltei.', 'Que bom!')
  await settle()
  assert.equal(review.calls.length, 1)
  const sent = review.calls[0].options.messages[0].content[0].text
  assert.match(sent, /Voltei\./)
  assert.doesNotMatch(sent, /Curitiba/)
  assert.doesNotMatch(shared.brain.contextFor(bot), /desligado/)
})

test('the brain turned off in the middle of a review: its result is applied, and the consolidation that would follow does not run', async () => {
  const h = setup()
  const { bot, shared, review } = h
  const facts = Array.from({ length: CONSOLIDATE_MIN }, (_, n) => ({ date: '2026-11-12', text: `Fato ${n}.`, id: `f-${n}`, assunto: '' }))
  Object.assign(shared.memory, { topics: () => [{ topic: 'trabalho', facts }], marks: () => ({}), mark: async () => {}, supersede: async () => ({}), revive: async () => {} })
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  let release
  review.answers.push(new Promise((resolve) => (release = resolve)))
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  bot.brainMode = 'off'
  shared.brain.switched(bot)
  release(answer({}))
  await settle()
  assert.equal(review.calls.length, 1, 'the review ended; the consolidation was not asked')
})

test('a topic that fails on the chosen model and on the bot\'s rests all the same, until another model is chosen for the brain', async () => {
  const h = setup({ brain: { provider: 'venice', model: 'sem-saldo' } })
  const { shared, bot, review } = h
  const facts = Array.from({ length: CONSOLIDATE_MIN }, (_, n) => ({ date: '2026-11-12', text: `Fato ${n}.`, id: `f-${n}`, assunto: '' }))
  Object.assign(shared.memory, { topics: () => [{ topic: 'trabalho', facts }], marks: () => ({}), mark: async () => {}, supersede: async () => ({}), revive: async () => {} })
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  // The consolidation's call is the one that carries the topic's facts.
  const consolidating = (options) => /Fato 0\./.test(options.messages[0].content[0].text)
  const asked = () => review.calls.filter((call) => consolidating(call.options)).map((call) => call.config.model)
  // The chosen model has no balance; the bot's reviews well, and cannot consolidate this topic.
  let unreadable = true
  review.byModel = (model, options) => (model === 'sem-saldo' ? new Error('402 Insufficient balance') : unreadable && consolidating(options) ? 'Sem objeto.' : '{}')
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  assert.deepEqual(asked(), ['deepseek-v4-flash', 'deepseek-v4-flash'], 'the chosen one already rests: the bot\'s model is asked, with its second chance')
  exchange(h, 'Tudo bem?', 'Tudo.')
  await settle()
  assert.equal(asked().length, 2, 'the topic rests: the next pause does not ask again')
  // Another model chosen for the brain: the topic is tried again at once, and its count starts from one.
  bot.brain = { provider: 'nvidia', model: 'outro' }
  const entries = journalOf(shared)
  exchange(h, 'E aí?', 'Tudo certo.')
  await settle()
  assert.deepEqual(asked().slice(2, 4), ['outro', 'outro'])
  const failure = entries.filter((entry) => entry.kind === 'failure').at(-1)
  assert.ok(failure.restUntil - Date.now() <= PAUSE_MS, 'the first failure on the new model rests the short time')
})
