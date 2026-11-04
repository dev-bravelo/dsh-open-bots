// The bot's brain (docs/brain.md): the active one follows each exchange and feeds the conversation
// through a board of notes; the requested task returns a receipt and delivers the result in the
// current conversation. Both are born through the official path with the reserved id, get their own
// prompt and tools, use the bot's model or the chosen one, and, if they fail, the conversation goes
// on alone (decisions 17 to 19). The active one is only born after a session-less triage says there
// is something to get ahead on (accumulation review).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ACTIVE_TIME_LIMIT,
  BOARD_CONTEXT,
  BRAIN_LIMIT,
  FETCHES_PER_RUN,
  PAUSE_MS,
  RESIDENT_IDLE_MS,
  RESIDENT_MESSAGES,
  RESULT_SCHEMA,
  SEARCH_BUDGET,
  SEARCHES_PER_RUN,
  SOURCE_KIND,
  TRIAGE_KIND,
  TRIAGE_TOKENS,
  WAIT_TOOL,
  apply,
  brainCancel,
  brainOptions,
  brainOptionsFor,
  brainTask,
  createBrain,
  identity,
  resultMessage,
  triageAnswer,
  triageRules,
} from '../../src/host/brain.js'
import { scripted } from '../../src/host/board.js'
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

/** Global tools the brain would inherit: the restriction leaves only search and reading. */
const GLOBALS = ['web_search', 'web_fetch', 'pwsh', 'ask_user_question', 'send_message', 'schedule_create']
/** From the child's scope: visible in it, outside the global list (the task's structured_output and subagent). */
const SCOPED = ['structured_output', 'subagent']
/** Tools the agent mode assembles on the child; in the Harness, some arrive after it is born. */
const preset = []
/** What each child sees, like `ctx.tools.schemas(agent)`: globals, mode, scope and the ones registered on it. */
const seen = new Map()
/** The denials in effect on each child: an undone restriction leaves here. */
const denied = new Map()

/** The child the Harness creates inside startActivation; the plugin prepares it at agent/created. */
function child(id) {
  const made = { id, sections: [], restrictions: [], guards: [], tools: [] }
  made.ctx = {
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
  seen.set(made, () => [...GLOBALS, ...preset, ...SCOPED, ...made.tools.map((tool) => tool.name)])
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
  const triage = { answers: [], calls: [] }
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
      // The triage: each call takes the next answer from the queue (text, promise of text or error); with an empty queue, "sim".
      async prepareCall(config, _signal, configure) {
        const controls = configure ? configure({ ...config }, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }) : config
        const next = triage.answers.length ? triage.answers.shift() : 'sim'
        return {
          config: controls,
          async *stream(options) {
            triage.calls.push({ config: controls, options })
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
  return { bot, ctx, shared, exec, started, resolved, received, renamed, warnings, memoryWrites, conversation, triage }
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
const wait = (kid) => kid.tools.find((tool) => tool.name === WAIT_TOOL).execute({ fala: 1 }, { signal: new AbortController().signal })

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

test('when born, the brain gets its whole prompt and only the search, reading, board and memory tools', async () => {
  const { exec, shared, started } = setup()
  await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec)
  const { kid } = started[0]
  assert.equal(kid.sections.length, 1)
  assert.equal(kid.sections[0].complete, true, 'in place of the inherited coding-agent prompt')
  const prompt = kid.sections[0].text()
  assert.match(prompt, /nunca fala com ela/)
  assert.match(prompt, /chame structured_output uma única vez/)
  assert.match(prompt, /Hoje é /)
  assert.deepEqual(kid.restrictions, [{ deny: ['ask_user_question', 'pwsh', 'schedule_create', 'send_message'] }], 'no asking the person, sending messages, scheduling or pwsh')
  assert.deepEqual(kid.tools.map((tool) => tool.name), ['nota_escrever', 'conducao_escrever', 'nota_apagar', 'memoria_gravar'])
  const [guard] = kid.guards
  assert.match(guard({ name: 'ask_user_question', arguments: {} }), /não faz parte do trabalho do cérebro/, 'the second net, at execution')
  assert.match(guard({ name: 'subagent', arguments: {} }), /não faz parte/, 'the lock blocks the scope tool, which the restriction does not hide')
  assert.equal(guard({ name: 'structured_output', arguments: {} }), undefined)
  assert.equal(guard({ name: 'nota_escrever', arguments: {} }), undefined)
  assert.equal(guard({ name: 'glob', arguments: {} }), undefined, 'the requested task reads files')

  // Tools the agent mode assembles after it is born also drop out (tools/change).
  preset.push('workflow', 'schedule_list')
  shared.brain.recontain()
  assert.deepEqual(kid.restrictions.at(-1), { deny: ['ask_user_question', 'pwsh', 'schedule_create', 'schedule_list', 'send_message', 'workflow'] })
  assert.equal(denied.get(kid), kid.restrictions.at(-1).deny, 'the old restriction was undone')
  shared.brain.recontain()
  assert.equal(kid.restrictions.length, 2, 'with no change, it does not restrict again')
  preset.length = 0
  assert.match(identity('ativo'), /"comprei um tênis novo hoje" não pede nada/)
  assert.match(identity('ativo'), /"quer jantar num lugar bom lá" é detalhe do mesmo plano/)
  assert.doesNotMatch(identity('ativo'), /structured_output/)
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

test('each state tells the bot what to do, and a failure never tells the bot to do the task itself', async () => {
  const finished = (estado) => done({ resumo: 'x', fatos: '', estado })
  assert.match(resultMessage('A', finished('parcial')), /o que achou e o que faltou/)
  assert.match(resultMessage('A', finished('falhou')), /sem tentar fazer a tarefa você mesmo/)
  assert.match(resultMessage('A', finished('precisa_autorizacao')), /Pergunte à pessoa se ela autoriza; com o sim, passe a tarefa de novo/)

  const { exec, shared, started, received } = setup()
  await brainTask(shared).execute({ tarefa: 'A' }, exec)
  await brainTask(shared).execute({ tarefa: 'B' }, exec)
  started[0].run.finish({ stopReason: 'error', output: [], diagnostic: 'sem structured_output' })
  started[1].run.fail(new Error('caiu'))
  await settle()
  assert.match(received[0].content[0].text, /Não deu para terminar a tarefa "A" \(motivo técnico: error: sem structured_output\)\. .*sem tentar fazer a tarefa você mesmo/)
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

test('the active one looks at each exchange with the person: memory, board, searches and the exchange, with no schema', async () => {
  const h = setup()
  const { shared, bot, started } = h
  // A message from another bot or from the brain itself is not an exchange with the person.
  shared.brain.heard(bot, person('Oi, sou o Rui.', { kind: 'agent-message' }))
  shared.brain.heard(bot, reply('Oi, Rui!'))
  shared.brain.heard(bot, person('Resultado do seu cérebro…', { kind: SOURCE_KIND }))
  shared.brain.idle(bot, h.conversation)
  assert.equal(started.length, 0)
  // No bot reply yet (only tool calls): nothing.
  shared.brain.heard(bot, person('Sábado vou pra Curitiba!'))
  shared.brain.idle(bot, h.conversation)
  assert.equal(started.length, 0)
  // The log also carries the Harness blocks as "user/message" (stage B2): they are not the person.
  shared.brain.heard(bot, person('Current runtime context. Current working directory: …', { kind: 'runtime-context', form: 'snapshot' }))
  shared.brain.heard(bot, person('Time sampled while preparing turn 2…', { kind: 'time-context', form: 'snapshot' }))
  shared.brain.heard(bot, reply('Que legal! Primeira vez?'))
  shared.brain.idle(bot, h.conversation)
  await settle()
  assert.equal(started.length, 1)
  const { spec, kid } = started[0]
  assert.equal(spec.label, 'Cérebro acompanhando a conversa')
  assert.equal(spec.request.outputSchema, undefined)
  const prompt = spec.request.prompt[0].text
  assert.match(prompt, /^O bot: Ana\n\nMemória da pessoa:\nMemória guardada, inteira:\n- É alérgica a camarão\./, 'the bot role comes first: it says whether there is conduct work')
  assert.match(prompt, /Quadro atual:\n\(sem fatos\)\n\n/)
  assert.match(prompt, new RegExp(`Buscas já feitas nesta conversa: nenhuma\\. Restam ${SEARCH_BUDGET} de ${SEARCH_BUDGET}\\.`))
  assert.match(prompt, /Troca nova \(fala 1\):\nPessoa: Sábado vou pra Curitiba!\nBot: Que legal! Primeira vez\?$/)
  assert.doesNotMatch(prompt, /Conversa recente/)
  assert.match(kid.sections[0].text(), /A cada troca nova, faça só o que couber/)
  assert.deepEqual(kid.restrictions, [{ deny: ['ask_user_question', 'pwsh', 'schedule_create', 'send_message'] }])
})

test('the resident that stops without waiting for the next exchange: the one that arrived in the middle goes through the triage, with both', async () => {
  const h = setup()
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  exchange(h, 'Queria conhecer um museu.', 'Boa, tem vários.')
  await settle()
  assert.equal(h.started.length, 1, 'never two active brains for the same bot')
  h.started[0].run.finish(done())
  await settle()
  assert.equal(h.started.length, 2)
  const prompt = h.started[1].spec.request.prompt[0].text
  assert.match(prompt, /Conversa recente:\nPessoa: Sábado vou pra Curitiba!\nBot: Que legal!/)
  assert.match(prompt, /Troca nova \(fala 2\):\nPessoa: Queria conhecer um museu\.\nBot: Boa, tem vários\.$/)
  assert.equal(h.started[0].run.disposed, 1)
})

// The resident brain (0.0.27): in a therapy test session, 15 brains were born in 17 lines, each with
// a tiny technique for the current line.
test('the resident: one child per conversation; the next exchange arrives through the wait, with no triage or new child', async () => {
  const h = setup()
  const { shared, bot, started, triage } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(started.length, 1)
  const { kid, run } = started[0]
  assert.deepEqual(kid.tools.map((tool) => tool.name), ['nota_escrever', 'conducao_escrever', 'nota_apagar', 'memoria_gravar', WAIT_TOOL])
  assert.equal(kid.guards[0]({ name: WAIT_TOOL, arguments: {} }), undefined)
  assert.match(kid.sections[0].text(), new RegExp(`Ao terminar o que couber em cada troca, chame ${WAIT_TOOL}`))
  assert.match(kid.sections[0].text(), new RegExp(`Quando ${WAIT_TOOL} disser para encerrar, responda só "fim"`))
  await kid.tools[0].execute({ assunto: 'previsão Curitiba', fato: 'Sábado: 11 °C a 19 °C.' })
  await kid.tools[1].execute({ assunto: 'acolher a dúvida', quando: 'quando ela hesitar', como: 'devolver a hesitação com calma' })
  let answered = false
  const waiting = wait(kid).then((message) => ((answered = true), message))
  await settle()
  assert.equal(answered, false, 'with no new exchange, it waits')
  exchange(h, 'Queria conhecer um museu.', 'Boa, tem vários.')
  const message = await waiting
  assert.equal(started.length, 1, 'no new child')
  assert.equal(triage.calls.length, 1, 'no triage either: the resident decides')
  assert.equal(
    message,
    'Troca nova (fala 2):\nPessoa: Queria conhecer um museu.\nBot: Boa, tem vários.\n\nQuadro atual:\n- previsão Curitiba: Sábado: 11 °C a 19 °C.\nCondução:\n- acolher a dúvida (escrita há 1 fala). Quando: quando ela hesitar. Como: devolver a hesitação com calma\n\nBuscas já feitas nesta conversa: nenhuma. Restam 15 de 15.',
    'memory that did not change is not sent again',
  )
  assert.equal(run.disposed, 0)
})

test('the resident: the exchanges in the middle go together, with the task flagged and the memory that changed; each handoff restarts the job limits', async () => {
  const h = setup()
  const { shared, bot, started, exec } = h
  exchange(h, 'Tô entre o iPhone 17 e o Galaxy S26.', 'Boa dúvida!')
  await settle()
  const { kid } = started[0]
  const [guard] = kid.guards
  for (let i = 0; i < SEARCHES_PER_RUN.ativo; i++) assert.equal(guard({ name: 'web_search', arguments: { query: `preço ${i}` } }), undefined)
  assert.match(guard({ name: 'web_search', arguments: { query: 'mais' } }), /Limite de buscas deste trabalho/)
  // Two exchanges while it works; in the second, the bot handed off a task.
  exchange(h, 'Qual tem a câmera melhor?', 'Vou te dizer.')
  shared.brain.heard(bot, person('Pesquisa as lojas?'))
  await brainTask(shared).execute({ tarefa: 'Lojas com o melhor preço.' }, exec)
  shared.brain.heard(bot, reply('Vou ver.'))
  shared.brain.idle(bot, h.conversation)
  shared.memory.contextFor = () => 'Memória guardada, inteira:\n- É alérgica a camarão. (f-1)\n- Quer trocar de celular. (f-2)'
  const message = await wait(kid)
  assert.match(message, /^Trocas novas \(falas 2 a 3\):\nPessoa: Qual tem a câmera melhor\?\nBot: Vou te dizer\.\n\nPessoa: Pesquisa as lojas\?\nBot: Vou ver\.\n\(Nesta troca o bot passou uma tarefa ao cérebro sobre o assunto: não pesquise o mesmo\.\)\n\n/)
  assert.match(message, /Buscas já feitas nesta conversa: "preço 0"; "preço 1"; "preço 2"\. Restam 12 de 15\./)
  assert.match(message, /Memória da pessoa, que mudou:\nMemória guardada, inteira:\n- É alérgica a camarão\. \(f-1\)\n- Quer trocar de celular\. \(f-2\)$/)
  assert.equal(guard({ name: 'web_search', arguments: { query: 'preço 3' } }), undefined, 'the new handoff restarts the job limit')
  assert.equal(started.length, 2, 'only the requested task opened another child')
})

test('the resident renews: after 30 exchanges it finishes, and the next one goes through the triage', async () => {
  const h = setup()
  exchange(h, 'Oi!', 'Oi, tudo bem?')
  await settle()
  const { kid, run } = h.started[0]
  for (let i = 0; i < RESIDENT_MESSAGES; i++) {
    const waiting = wait(kid)
    exchange(h, `Fala ${i}.`, `Resposta ${i}.`)
    assert.match(await waiting, new RegExp(`^Troca nova \\(fala ${i + 2}\\):\\nPessoa: Fala ${i}\\.`))
  }
  assert.match(await wait(kid), /^Encerre agora: responda só "fim"/)
  exchange(h, 'E agora?', 'Agora sigo.')
  await settle()
  assert.equal(h.started.length, 2, 'the next one is born through the triage')
  assert.match(h.started[1].spec.request.prompt[0].text, /Troca nova \(fala 32\):\nPessoa: E agora\?\nBot: Agora sigo\.$/)
  // The one that left finishes on its own and is released, without touching the new one.
  run.finish(done())
  await settle()
  assert.equal(run.disposed, 1)
  const waiting = wait(h.started[1].kid)
  exchange(h, 'Beleza.', 'Combinado.')
  assert.match(await waiting, /^Troca nova \(fala 33\):\nPessoa: Beleza\./, 'the new one keeps receiving')
})

test('wait edge cases: after leaving, two calls together, an interrupted call and a brain that finishes before being born', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = setup()
  exchange(h, 'Oi!', 'Oi!')
  await settle()
  const { kid, run } = h.started[0]
  // Two waits together: the earlier one returns right away, and only the last one receives the exchange.
  const first = wait(kid)
  const second = wait(kid)
  assert.match(await first, /trocada por outra chamada/)
  exchange(h, 'Fala um.', 'Resposta um.')
  assert.match(await second, /^Troca nova \(fala 2\):\nPessoa: Fala um\./)
  // An interrupted wait does not receive the next exchange: it is kept for the next wait.
  const controller = new AbortController()
  const aborted = kid.tools.find((tool) => tool.name === WAIT_TOOL).execute({ fala: 2 }, { signal: controller.signal })
  controller.abort()
  assert.match(await aborted, /^Encerre agora/)
  exchange(h, 'Fala dois.', 'Resposta dois.')
  assert.match(await wait(kid), /^Troca nova \(fala 3\):\nPessoa: Fala dois\./)
  // After leaving for idle time, calling again does not clear the time limit to stop.
  const idle = wait(kid)
  t.mock.timers.tick(RESIDENT_IDLE_MS)
  assert.match(await idle, /^Encerre agora/)
  assert.match(await wait(kid), /^Encerre agora/)
  t.mock.timers.tick(ACTIVE_TIME_LIMIT)
  assert.equal(run.disposed, 1, 'one that ignores the notice is stopped at the time limit')

  // A brain that finishes before launch returns does not leave two triages standing.
  const n = setup()
  const launch = n.ctx.subagents.startActivation
  n.ctx.subagents.startActivation = async (spec) => {
    const made = await launch(spec)
    made.finish(done())
    return made
  }
  n.shared.brain.heard(n.bot, header('deepseek', 'deepseek-v4-flash'))
  let answer
  n.triage.answers.push('sim', new Promise((resolve) => (answer = resolve)))
  exchange(n, 'Oi!', 'Oi!')
  exchange(n, 'Tudo bem?', 'Tudo!')
  await settle()
  // The first one finished and opened the triage for the middle exchange; the next arrives while it is still thinking.
  exchange(n, 'E aí?', 'Aqui.')
  await settle()
  assert.equal(n.triage.calls.length, 2, 'one triage at a time')
  assert.equal(n.started.length, 1)
  answer('sim')
  await settle()
  assert.equal(n.started.length, 3, 'the exchange that waited goes in the next triage')
})

test('the resident with no exchange for 20 minutes finishes; if it does not finish in time, it is stopped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = setup()
  exchange(h, 'Oi!', 'Oi!')
  await settle()
  const { kid, run } = h.started[0]
  const waiting = wait(kid)
  t.mock.timers.tick(RESIDENT_IDLE_MS)
  assert.match(await waiting, /^Encerre agora/)
  assert.equal(run.disposed, 0, 'first it gets the chance to finish on its own')
  t.mock.timers.tick(ACTIVE_TIME_LIMIT)
  assert.equal(run.disposed, 1)
  exchange(h, 'Voltei.', 'Que bom!')
  await settle()
  assert.equal(h.started.length, 2)
  assert.equal(h.shared.brain.isDown(h.bot), false, 'leaving for idle time is not a failure')
})

test('the work of an exchange has a time limit; while waiting, it does not: going past the limit counts as a failure, and the next exchange goes through the triage', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = setup()
  exchange(h, 'Oi!', 'Oi!')
  await settle()
  const { kid, run, spec } = h.started[0]
  const waiting = wait(kid)
  t.mock.timers.tick(ACTIVE_TIME_LIMIT)
  assert.equal(spec.request.signal.aborted, false, 'while waiting, the time limit does not run')
  exchange(h, 'Vou pra Recife.', 'Que demais!')
  await waiting
  t.mock.timers.tick(ACTIVE_TIME_LIMIT)
  assert.equal(spec.request.signal.aborted, true, 'the work of the exchange has a time limit')
  run.finish({ stopReason: 'aborted', output: [] })
  await settle()
  assert.equal(run.disposed, 1)
  exchange(h, 'E o que fazer lá?', 'Vou ver.')
  await settle()
  assert.equal(h.started.length, 2)
  // One more failure in a row takes the brain out: the first one counted.
  h.started[1].run.fail(new Error('rota caiu'))
  await settle()
  assert.equal(h.shared.brain.isDown(h.bot), true)
  assert.match(h.warnings.at(-1), /passou do tempo|rota caiu/)
})

test('the resident stops right away when the conversation changes and when the module leaves; if being born, it stops without counting a failure', async () => {
  const h = setup()
  exchange(h, 'Oi!', 'Oi!')
  await settle()
  const first = h.started[0]
  const waiting = wait(first.kid)
  h.bot.sessionId = 's-ana-nova'
  h.shared.brain.heard(h.bot, person('Começando outra conversa.'))
  assert.match(await waiting, /^Encerre agora/)
  assert.equal(first.run.disposed, 1)
  assert.match(await wait(first.kid), /^Encerre agora/, 'the wait of a resident that left ends right away')

  const g = setup()
  exchange(g, 'Oi!', 'Oi!')
  await settle()
  const pending = wait(g.started[0].kid)
  g.shared.brain.disposeAll()
  assert.match(await pending, /^Encerre agora/)
  assert.equal(g.started[0].run.disposed, 1)

  // The conversation changes while the resident is being born: the one born afterwards is released, and that is not a failure.
  const n = setup()
  let open
  const gate = new Promise((resolve) => (open = resolve))
  const launch = n.ctx.subagents.startActivation
  n.ctx.subagents.startActivation = async (spec) => {
    await gate
    return launch(spec)
  }
  exchange(n, 'Oi!', 'Oi!')
  await settle()
  n.bot.sessionId = 's-ana-nova'
  n.shared.brain.heard(n.bot, person('Outra conversa.'))
  open()
  await settle()
  assert.equal(n.started.length, 1)
  assert.equal(n.started[0].run.disposed, 1)
  n.conversation.id = 's-ana-nova'
  exchange(n, 'Oi de novo!', 'Oi!')
  await settle()
  n.started[1].run.fail(new Error('rota caiu'))
  await settle()
  assert.equal(n.shared.brain.isDown(n.bot), false, 'only one failure counted: the interrupted birth did not')
})

test('the board: notes by subject in the conversation context, the same subject in other words, erasing and a new conversation', async () => {
  const h = setup()
  const { shared, bot } = h
  assert.equal(shared.brain.contextFor(bot), '', 'with no notes and the brain healthy, nothing in the context')
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  const [write, , erase] = h.started[0].kid.tools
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

test('a brain from the previous conversation does not touch the current one board', async () => {
  const h = setup()
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  const [write, , erase] = h.started[0].kid.tools
  await write.execute({ assunto: 'previsão Curitiba', fato: 'Sábado: 11 °C a 19 °C.' })
  h.bot.sessionId = 's-ana-nova'
  h.shared.brain.boards.write('ana', 's-ana-nova', { assunto: 'restaurantes', fato: 'Cantina Bella Nonna, R$ 89.' })
  assert.match(await write.execute({ assunto: 'passeios', fato: 'MON.' }), /A conversa mudou; esta nota não vale mais/)
  assert.match(await erase.execute({ assunto: 'restaurantes' }), /A conversa mudou/)
  assert.match(h.shared.brain.contextFor(h.bot), /- restaurantes: Cantina Bella Nonna, R\$ 89\.$/, 'the new conversation board stays whole')
})

test('an active brain that finishes right away does not leave the bot stuck as "working"', async () => {
  const h = setup()
  const launch = h.ctx.subagents.startActivation
  h.ctx.subagents.startActivation = async (spec) => {
    const run = await launch(spec)
    run.finish(done())
    return run
  }
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  exchange(h, 'E o museu?', 'Vejo já.')
  await settle()
  assert.equal(h.started.length, 2, 'the next exchange gets its own brain')
})

test('search budget: the brain counts the searches, sees how many remain and stops at the limit', async () => {
  const h = setup()
  exchange(h, 'Tô entre o iPhone 17 e o Galaxy S26.', 'Boa dúvida!')
  await settle()
  const [guard] = h.started[0].kid.guards
  // The active one only searches and reads pages (in stage B2 it looked for files for no reason); the task reads files.
  assert.match(guard({ name: 'glob', arguments: {} }), /não faz parte do trabalho do cérebro/)
  for (let i = 0; i < FETCHES_PER_RUN.ativo; i++) assert.equal(guard({ name: 'web_fetch', arguments: { url: `x${i}` } }), undefined, 'pages do not count as searches')
  assert.match(guard({ name: 'web_fetch', arguments: { url: 'mais' } }), /Limite de páginas deste trabalho/)
  // Brave's search sends several queries in one call: the job counts the call (in stage B2, counting
  // queries refused a call with four and the brain gave up), the conversation counts the queries.
  assert.equal(guard({ name: 'web_search', arguments: { queries: ['preço 0', 'preço 1', 'preço 2', 'preço 3'] } }), undefined)
  for (let i = 4; i < SEARCHES_PER_RUN.ativo + 3; i++) assert.equal(guard({ name: 'web_search', arguments: { query: `preço ${i}` } }), undefined)
  assert.match(guard({ name: 'web_search', arguments: { query: 'mais uma' } }), /Limite de buscas deste trabalho/)
  h.started[0].run.finish(done())
  await settle()
  exchange(h, 'Qual tem a câmera melhor?', 'Vou te dizer.')
  await settle()
  assert.match(h.started[1].spec.request.prompt[0].text, new RegExp(`Buscas já feitas nesta conversa: "preço 0"; "preço 1"; "preço 2"; "preço 3"; "preço 4"; "preço 5"\\. Restam ${SEARCH_BUDGET - 6} de ${SEARCH_BUDGET}\\.`))
})

test('the brain memory write warns about a similar fact and saves with the brain origin', async () => {
  const h = setup()
  exchange(h, 'Meu namorado é vegetariano.', 'Anotado!')
  await settle()
  const memo = h.started[0].kid.tools[3]
  assert.match(await memo.execute({ texto: 'O namorado dela é vegetariano.' }), /^Parecido com um fato já guardado: "O namorado é vegetariano\." \(f-9\)/)
  assert.equal(h.memoryWrites.length, 0)
  assert.equal(await memo.execute({ texto: 'O namorado dela é vegetariano.' }), 'Guardado (f-10).', 'the same text again does save')
  assert.equal(await memo.execute({ texto: 'Mora em São Paulo.', tema: 'perfil' }), 'Guardado (f-10).')
  assert.deepEqual(h.memoryWrites.map((write) => [write.botId, write.origem]), [['ana', 'cerebro'], ['ana', 'cerebro']])
})

test('fallback: two failures in a row leave the brain out for a while, and the conversation does everything as before', async (t) => {
  const h = setup()
  const { shared, bot, exec } = h
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  h.started[0].run.finish({ stopReason: 'error', output: [], diagnostic: 'rota caiu' })
  await settle()
  assert.equal(shared.brain.isDown(bot), false, 'a single failure does not take the brain out')
  exchange(h, 'E o que fazer lá?', 'Vou pensar!')
  await settle()
  h.started[1].run.fail(new Error('rota caiu de novo'))
  await settle()
  assert.equal(shared.brain.isDown(bot), true)
  assert.match(shared.brain.contextFor(bot), /Seu cérebro está fora agora \(error: rota caiu de novo\)\. Responda e faça as tarefas por conta própria/)
  assert.match(h.warnings.at(-1), /o cérebro de Ana está fora por 10 minutos, depois de 2 falhas/)
  exchange(h, 'E restaurante?', 'Hmm.')
  await settle()
  assert.equal(h.started.length, 2, 'when out, the brain does not follow')
  assert.match(await brainTask(shared).execute({ tarefa: 'Pesquisar.' }, exec), /^Seu cérebro está fora agora\. Faça a tarefa por conta própria/)
  assert.equal(h.started.length, 2, 'the requested task does not open a brain either')

  // Once the time has passed, it tries again on its own; a successful job clears the failures.
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + PAUSE_MS + 1)
  exchange(h, 'E o museu?', 'Vejo já.')
  await settle()
  assert.equal(h.started.length, 3)
  h.started[2].run.finish(done())
  await settle()
  assert.equal(shared.brain.isDown(bot), false)
  assert.equal(shared.brain.contextFor(bot), '')
})

test('the triage decides before the brain is born: no work, no child; with work, the child gets the same input', async () => {
  const h = setup()
  const { shared, bot, started, triage } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  triage.answers.push('Não.')
  exchange(h, 'Que dia lindo!', 'Lindo mesmo!')
  await settle()
  assert.equal(started.length, 0, 'no work, no child, no session, nothing in the list')
  const [first] = triage.calls
  assert.deepEqual(first.config, { provider: 'deepseek', model: 'deepseek-v4-flash', maxTokens: TRIAGE_TOKENS, reasoningEffort: 'low' }, 'the conversation model, at the lowest reasoning')
  assert.equal(first.options.sessionId, undefined, 'no session')
  assert.equal(first.options.system, triageRules())
  assert.equal(first.options.messages[0].source.kind, TRIAGE_KIND)
  assert.match(first.options.messages[0].content[0].text, /Troca nova \(fala 1\):\nPessoa: Que dia lindo!\nBot: Lindo mesmo!$/)
  assert.equal(shared.brain.isDown(bot), false, '"não" is not a failure')

  triage.answers.push('Sim')
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(started.length, 1)
  assert.equal(started[0].spec.request.prompt[0].text, triage.calls[1].options.messages[0].content[0].text, 'the brain gets the same input as the triage')
  assert.match(started[0].spec.request.prompt[0].text, /Conversa recente:\nPessoa: Que dia lindo!/, 'the exchange with no work stays in the recent conversation')
  assert.equal(started[0].spec.request.agentOptions, undefined, 'with no choice, the brain uses the bot model')

  // The triage criteria are the active brain ones.
  assert.match(triageRules(), /"comprei um tênis novo hoje" não pede nada/)
  assert.match(triageRules(), /"quer jantar num lugar bom lá" é detalhe do mesmo plano/)
  assert.equal(triageAnswer('<think>sim ou não?</think>NÃO'), false)
  assert.equal(triageAnswer('Sim, a viagem.'), true)
  assert.equal(triageAnswer('simples'), undefined)
})

test('the triage uses the model chosen for the brain; an answer with neither sim nor não opens the brain', async () => {
  const h = setup({ brain: { provider: 'venice', model: 'flash' } })
  const { shared, bot, started, triage } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  triage.answers.push('Talvez a previsão do tempo.')
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(triage.calls[0].config.provider, 'venice')
  assert.equal(started.length, 1, 'in doubt, the brain is born and decides on its own')
  assert.deepEqual(started[0].spec.request.agentOptions, { provider: 'venice', model: 'flash' })
})

test('the triage sees how many lines ago each technique was written', async () => {
  // Measured with the 23 lines of a real therapy test session: with the technique age, the triage
  // opened 6 brains instead of 9, and said "sim" where it should have said "não" 2 times instead of 4.
  const h = setup()
  const { shared, bot, started, triage } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  exchange(h, 'Acordo pensando que vou errar tudo.', 'Que frase é essa?')
  await settle()
  const [, conduct] = started[0].kid.tools
  await conduct.execute({ assunto: 'pensamento automático', quando: 'ele generalizar', como: 'devolver a frase como pensamento' })
  started[0].run.finish(done())
  await settle()
  triage.answers.push('não')
  exchange(h, 'É, parece verdade.', 'Parece verdade como?')
  await settle()
  assert.match(triage.calls.at(-1).options.messages[0].content[0].text, /Condução:\n- pensamento automático \(escrita há 1 fala\)\./)
})

test('a new exchange during the triage goes next time, with both', async () => {
  const h = setup()
  const { shared, bot, started, triage } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  let answer
  triage.answers.push(new Promise((resolve) => (answer = resolve)))
  exchange(h, 'Que dia lindo!', 'Lindo!')
  await settle()
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(triage.calls.length, 1, 'one triage at a time')
  answer('não')
  await settle()
  assert.equal(triage.calls.length, 2)
  assert.match(triage.calls[1].options.messages[0].content[0].text, /Conversa recente:\nPessoa: Que dia lindo!\nBot: Lindo!\n\nTroca nova \(fala 2\):\nPessoa: Sábado vou pra Curitiba!/)
  assert.equal(started.length, 1)
})

test('a triage that fails counts as a brain failure; a full slot does not', async () => {
  const h = setup()
  const { shared, bot, started, triage } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  triage.answers.push(new Error('provedor fora'), new Error('provedor fora'))
  exchange(h, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(shared.brain.isDown(bot), false)
  exchange(h, 'E o que fazer lá?', 'Vou pensar!')
  await settle()
  assert.equal(started.length, 0)
  assert.equal(shared.brain.isDown(bot), true)
  assert.match(shared.brain.contextFor(bot), /Seu cérebro está fora agora \(a triagem falhou: provedor fora\)/)

  // Full slot: the 8 live children of the tree are shared with team mode.
  const full = setup()
  full.shared.brain.heard(full.bot, header('deepseek', 'deepseek-v4-flash'))
  full.ctx.subagents.startActivation = async () => {
    throw Object.assign(new Error('subagent limit reached (active child limit: 8)'), { code: 'ACTIVATION_LIMIT_REACHED' })
  }
  exchange(full, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  exchange(full, 'E o que fazer lá?', 'Vou pensar!')
  await settle()
  assert.equal(full.shared.brain.isDown(full.bot), false, 'the brain just was not born this time')
  assert.deepEqual(full.warnings, [])
})

test('the triage failure clears when it answers again; going past the time limit counts as a failure; unmounting stops the triage', async () => {
  const h = setup()
  const { shared, bot, started, triage } = h
  shared.brain.heard(bot, header('deepseek', 'deepseek-v4-flash'))
  triage.answers.push(new Error('provedor fora'), 'não', new Error('provedor fora'))
  for (const said of ['Oi!', 'Que dia lindo!', 'Tudo bem?']) {
    exchange(h, said, 'Oi!')
    await settle()
  }
  assert.equal(shared.brain.isDown(bot), false, 'two failures, but with an answer in between: not in a row')
  assert.equal(triageAnswer('Não sei, talvez a previsão.'), undefined, 'in doubt, the brain decides')

  // Time limit exceeded or canceled: the adapter closes with "aborted".
  const late = setup()
  late.shared.brain.heard(late.bot, header('deepseek', 'deepseek-v4-flash'))
  late.ctx.llm.prepareCall = async (config) => ({
    config,
    async *stream() {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'tempo esgotado', code: 'ABORTED' } } }
    },
  })
  exchange(late, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  assert.equal(late.started.length, 0)
  assert.match(late.shared.brain.contextFor(late.bot), /^$/, 'a single failure does not show up for the bot')

  // Unmounted in the middle of the triage: the call receives the cancellation and nothing is born.
  const gone = setup()
  gone.shared.brain.heard(gone.bot, header('deepseek', 'deepseek-v4-flash'))
  let seen
  gone.ctx.llm.prepareCall = async (config, signal) => {
    seen = signal
    return { config, async *stream() { await new Promise((resolve) => signal.addEventListener('abort', resolve)); yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'parado' } } } } }
  }
  exchange(gone, 'Sábado vou pra Curitiba!', 'Que legal!')
  await settle()
  gone.shared.brain.disposeAll()
  await settle()
  assert.equal(seen.aborted, true)
  assert.equal(gone.started.length, 0)
  assert.equal(gone.shared.brain.isDown(gone.bot), false)
  assert.equal(started.length, 0)
})

test('the line in which the bot handed off a task is not followed: the task already covers the subject', async () => {
  const h = setup()
  const { shared, bot, started, exec, conversation } = h
  shared.brain.heard(bot, person('Quanto está o dólar?'))
  await brainTask(shared).execute({ tarefa: 'Cotação do dólar hoje.' }, exec)
  shared.brain.heard(bot, reply('Vou ver!'))
  shared.brain.idle(bot, conversation)
  await settle()
  assert.equal(started.length, 1, 'only the task, with no follow-up researching the same dollar rate')
  assert.match(shared.brain.contextFor(bot), /ainda estão em andamento \(o resultado chega sozinho; não peça de novo o mesmo assunto\): "Cotação do dólar hoje\."/)
  exchange(h, 'E o euro?', 'Já vejo.')
  await settle()
  assert.equal(started.length, 2)
  assert.match(started[1].spec.request.prompt[0].text, /Conversa recente:\nPessoa: Quanto está o dólar\?\nBot: Vou ver!/)
  started[0].run.finish(done({ resumo: 'R$ 5,49', fatos: '', estado: 'pronto' }))
  await settle()
  assert.doesNotMatch(shared.brain.contextFor(bot), /em andamento/, 'once finished, the task leaves the context')
})

test('conduct: a craft technique in a block only for the bot, separate from the facts (leak fix)', async () => {
  const h = setup()
  const { shared, bot } = h
  Object.assign(bot, { title: 'psicóloga clínica', role: 'conduzir sessões de terapia', description: 'Atende adultos.' })
  exchange(h, 'Acordo pensando que vou errar tudo.', 'Que frase é essa que vem?')
  await settle()
  const { kid, spec } = h.started[0]
  assert.match(spec.request.prompt[0].text, /^O bot: Ana, psicóloga clínica\. Papel: conduzir sessões de terapia\. Atende adultos\n\n/)
  const [write, conduct, erase] = kid.tools
  assert.equal(conduct.name, 'conducao_escrever')
  await write.execute({ assunto: 'registro de pensamento', fato: 'Beck, 3ª ed., cap. 12.', fonte: 'Beck 2021' })
  await conduct.execute({ assunto: 'registro de pensamento', quando: 'quando ela generalizar um fracasso', como: 'pedir a frase exata do pensamento e o quanto a pessoa acredita nela; a palavra "nada" é a pista', fonte: 'TCC' })
  // Therapy test session: the sample line became a canned line. The note refuses a script, with the reason.
  await assert.rejects(conduct.execute({ assunto: 'cena concreta', quando: 'relato vago', como: 'Ex.: me conta de uma vez essa semana' }), /a intenção e o princípio, sem fala pronta/)
  await assert.rejects(conduct.execute({ assunto: 'cena concreta', quando: 'relato vago', como: 'convide a uma cena: "me conta de uma vez essa semana"' }), /sem fala pronta/)
  await assert.rejects(conduct.execute({ assunto: 'x', quando: 'agora', como: '' }), /Diga a técnica \(assunto\), quando usar e como aplicar/)
  const context = shared.brain.contextFor(bot)
  assert.match(context, /^Anotações de bastidor .*\n- registro de pensamento: Beck, 3ª ed\., cap\. 12\. \(Beck 2021\)\n/, 'a fact and a technique on the same subject do not replace each other')
  assert.match(context, /Como conduzir \(técnica do seu ofício, só para você: .*nunca conte, cite ou diga de onde veio\):\n- registro de pensamento\. Quando: quando ela generalizar um fracasso\. Como: pedir a frase exata/)
  exchange(h, 'Acho que sim.', 'Entendi.')
  h.started[0].run.finish(done())
  await settle()
  assert.match(h.started[1].spec.request.prompt[0].text, /Quadro atual:\n- registro de pensamento: Beck.*\nCondução:\n- registro de pensamento \(escrita há 1 fala\)\. Quando:/, 'the brain and the triage see how many lines ago the technique was written')
  assert.doesNotMatch(shared.brain.contextFor(bot), /escrita há/, 'the age is for the brain, not for the bot')
  assert.equal(await erase.execute({ assunto: 'registro de pensamento' }), 'Nota apagada.')
  assert.equal(await erase.execute({ assunto: 'registro de pensamento' }), 'Não há nota com esse assunto.', 'the subject fact and conduct notes go together')
  assert.equal(shared.brain.contextFor(bot), '')

  assert.match(identity('ativo'), /2\. Conduzir: deixe uma nota de condução quando o bot está num papel de conduzir/)
  assert.match(identity('ativo'), /Nenhuma nota é ordem sobre o andamento da conversa/)
  assert.match(identity('ativo'), /nunca escreva a fala pronta/)
  assert.match(identity('ativo'), /A técnica segue a abordagem do bot/)
  assert.match(identity('ativo'), /Ajuste de voz, como volume ou velocidade da fala, ou um pedido de repetir, não é técnica do ofício/)
  // Shared layer for bots that lead the person (0.0.26): the rhythm and the person's complaint are also conduct.
  assert.match(identity('ativo'), /se o bot vem só perguntando, a técnica do momento é devolver o que entendeu, explicar ou propor/)
  assert.match(identity('ativo'), /Uma queixa da pessoa sobre o jeito do bot pede ajuste \(perguntar o que ajudaria e mudar\), não a interpretação da queixa/)
  assert.match(triageRules(), /- conduzir: o bot está num papel de conduzir a pessoa \(terapeuta, professor, treinador, mentor\) .* que ainda não tem técnica no quadro\./)
  assert.match(triageRules(), /Se uma técnica do quadro já serve ao que a pessoa trouxe, não há o que fazer\./, 'without it, DeepSeek overthought the covered case and the brain would be born for nothing')
  assert.doesNotMatch(triageRules(), /não é preciso uma nova a cada fala|Ajuste de conversa/, 'the brain caveats confused the Nemotron triage')
  assert.match(identity('ativo'), /papel de conduzir a pessoa \(terapeuta, professor, treinador, mentor\)/, 'the same roles in the brain and in the triage')
})

test('rotating techniques: the board keeps the 3 most recent; the full fact board says what it has', async () => {
  // Continuation of the therapy test session: the brain hit the limit 2 to 4 times before blindly erasing.
  const h = setup()
  const { shared, bot } = h
  Object.assign(bot, { metodo: 'psicanálise' })
  exchange(h, 'Acordo pensando que vou errar tudo.', 'Que frase é essa?')
  await settle()
  assert.match(h.started[0].spec.request.prompt[0].text, /^O bot: Ana\. Método: psicanálise\n/, 'the method goes into the brain and the triage')
  const [write, conduct] = h.started[0].kid.tools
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
  assert.match(resultMessage('A', undefined, { para: 'usar' }), /Siga a conversa com o que você já sabe, sem comentar com a pessoa\./)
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
  assert.ok(rootListeners.has('tools/change'), 'and the restriction is redone when the tools change')
  assert.ok(rootListeners.has('agent/disposed'))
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
