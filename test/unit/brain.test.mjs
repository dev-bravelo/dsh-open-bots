// The bot's brain (docs/brain.md): in each pause of a bot conversation, one review call returns what to
// save, supersede, correct with proof, check with a search or use for the conduct, and the plugin applies it
// with the tools' checks; the requested task returns a receipt and
// delivers the result in the conversation that asked. The children are born through the official path with
// the reserved id, get their own prompt and tools, use the bot's model or the chosen one, and, if they fail,
// the conversation goes on alone (decisions 17 to 19).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BOARD_CONTEXT,
  BRAIN_LIMIT,
  PAUSE_MS,
  REVIEW_ITEMS,
  REVIEW_KIND,
  REVIEW_TOKENS,
  RESULT_SCHEMA,
  SOURCE_KIND,
  apply,
  applyReview,
  brainCancel,
  brainOptions,
  brainOptionsFor,
  brainTask,
  createBrain,
  identity,
  parseReview,
  resultMessage,
  reviewInput,
  reviewRules,
} from '../../src/host/brain.js'
import { createBoards, scripted, tookUp } from '../../src/host/board.js'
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

function setup({ config = {}, cold = false, brain = null } = {}) {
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
        const next = review.answers.length ? review.answers.shift() : '{}'
        return {
          config: controls,
          async *stream(options) {
            review.calls.push({ config: controls, options })
            const answer = await next
            if (answer instanceof Error) {
              yield { type: 'finish', reason: { kind: 'error', failure: { message: answer.message, code: 'X' } } }
              return
            }
            yield { type: 'reasoning-delta', index: 0, text: 'sim? não?' }
            yield { type: 'text-delta', index: 1, text: answer }
            yield { type: 'finish', reason: { kind: 'stop' } }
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

test('a brain that fails twice rests for the bot\'s other conversations too: the model is the same', async () => {
  const h = setup()
  const { bot, shared } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  h.review.answers.push(new Error('fora do ar'), new Error('fora do ar'))
  exchange(h, 'Oi.', 'Oi!')
  await settle()
  exchange(h, 'Tudo bem?', 'Tudo.')
  await settle()
  assert.equal(shared.brain.isDown(bot), true)
  shared.roster.bySession = (id) => (id === 's-ana' || id === 's-outra' ? bot : undefined)
  const other = { id: 's-outra', followup: () => {} }
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'), 's-outra')
  shared.brain.heard(bot, person('Olá.'), 's-outra')
  shared.brain.heard(bot, reply('Olá!'), 's-outra')
  shared.brain.idle(bot, other)
  await settle()
  assert.equal(h.review.calls.length, 2, 'no review in the other conversation while the brain rests')
  assert.match(shared.brain.contextFor(bot, 's-outra'), /Seu cérebro está fora agora/)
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
  assert.equal(input, 'O bot: Ana\n\nMemória da pessoa:\nMemória guardada, inteira:\n- É alérgica a camarão. (f-1)\n\nQuadro atual:\n(sem fatos)\n\nTroca nova (fala 1):\nPessoa: Sábado vou pra Curitiba!\nBot: Que legal!')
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

test('fallback: an answer that is not JSON or a failed call counts; two in a row rest the brain, and the conversation does everything as before', async (t) => {
  const h = setup()
  const { shared, bot, exec, review } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  review.answers.push('Não há nada a fazer.')
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(shared.brain.isDown(bot), false, 'a single failure does not take the brain out')
  review.answers.push(new Error('rota caiu'))
  exchange(h, 'E o que fazer lá?', 'Vou pensar!')
  await settle()
  assert.equal(shared.brain.isDown(bot), true)
  assert.match(shared.brain.contextFor(bot), /Seu cérebro está fora agora \(a revisão falhou: rota caiu\)\. Responda e faça as tarefas por conta própria/)
  assert.match(h.warnings.at(-1), /o cérebro de Ana está fora por 10 minutos, depois de 2 falhas/)
  exchange(h, 'E restaurante?', 'Hmm.')
  await settle()
  assert.equal(review.calls.length, 2, 'when out, there is no review')
  assert.match(await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec), /^Seu cérebro está fora agora\. Faça a tarefa por conta própria/)
  assert.equal(h.started.length, 0, 'the requested task does not open a child either')
  // Once the time has passed, it tries again on its own; an answer clears the failures.
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + PAUSE_MS + 1)
  exchange(h, 'E o museu?', 'Vejo já.')
  await settle()
  assert.equal(review.calls.length, 3)
  assert.equal(shared.brain.isDown(bot), false)
  assert.equal(shared.brain.contextFor(bot), '')
  // Unmounting stops a review in progress, and it does not count as a failure.
  let release
  review.answers.push(new Promise((resolve) => (release = resolve)))
  exchange(h, 'Mais uma.', 'Claro.')
  await settle()
  shared.brain.disposeAll()
  release(new Error('parado'))
  await settle()
  assert.equal(shared.brain.isDown(bot), false)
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

test('the line in which the bot handed off a task is not reviewed now: the task covers the subject, and the next review sees the line', async () => {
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
  assert.match(reviewed(review.calls[0]).input, /Conversa recente:\nPessoa: Quanto está o dólar\?\nBot: Vou ver!/)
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
