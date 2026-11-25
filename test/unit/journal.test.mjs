// The brain's journal: how an applied item is read, the entries of each kind of work, the file with
// its limit and its pages, and the route the "Cérebro" tab reads.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { createFiles } from '../../src/host/files.js'
import { KEEP, MAX_PAGE, TEXT_CHARS, consolidationEntry, createJournal, failureEntry, outcomeOf, reviewEntry, switchEntry, taskEntry } from '../../src/host/journal.js'
import { botPaths } from '../../src/shared/paths.js'

const root = mkdtempSync(path.join(os.tmpdir(), 'open-bots-journal-'))
after(() => rmSync(root, { recursive: true, force: true }))

test('how an applied item ended: done, kept when the memory already had it, refused with the reason', () => {
  assert.deepEqual(outcomeOf('f-3k9q2a'), { outcome: 'done' })
  assert.deepEqual(outcomeOf('já está: f-1'), { outcome: 'kept' })
  assert.deepEqual(outcomeOf('igual'), { outcome: 'kept' })
  assert.deepEqual(outcomeOf('recusado: traz frase pronta'), { outcome: 'refused', why: 'traz frase pronta' })
  assert.deepEqual(outcomeOf('sem prova'), { outcome: 'refused', why: 'veio sem a prova' })
  assert.deepEqual(outcomeOf('o bot não disse isso'), { outcome: 'refused', why: 'o bot não disse isso' })
})

test('a review entry: each item with what it was, how it ended and its texts; a superseded fact by what it said', () => {
  const done = [
    { kind: 'superar', args: { id: 'f-1' }, result: 'f-1' },
    { kind: 'superar', args: { id: 'f-sumiu' }, result: 'recusado: Fato não encontrado.' },
    { kind: 'gravar', args: { texto: 'Prefere  vídeos\nde 20 s.', tema: 'trabalho', assunto: 'duração' }, result: 'f-2' },
    { kind: 'gravar', args: { texto: 'Mora em Curitiba.', tema: 'perfil', assunto: '' }, result: 'já está: f-3' },
    { kind: 'corrigir', args: { assunto: 'duração', errado: 'Eram 15 s.', certo: 'São 20 s.', fonte: 'a pessoa disse 20' }, result: 'ok' },
    { kind: 'corrigir', args: { assunto: 'preço', errado: 'R$ 10', certo: '', fonte: '' }, result: 'sem prova' },
    { kind: 'conduzir', args: { assunto: 'ritmo', quando: 'só perguntou', como: 'devolver o que entendeu' }, result: 'recusado: traz frase pronta' },
  ]
  const entry = reviewEntry({ sessionId: 's-1', model: 'rota/modelo', ms: 1200, read: 3, done, textOf: (id) => (id === 'f-1' ? 'Preferia vídeos de 15 s.' : undefined) })
  assert.deepEqual(entry, {
    kind: 'review',
    sessionId: 's-1',
    model: 'rota/modelo',
    ms: 1200,
    read: 3,
    items: [
      { action: 'supersede', outcome: 'done', id: 'f-1', text: 'Preferia vídeos de 15 s.' },
      { action: 'supersede', outcome: 'refused', why: 'Fato não encontrado.', id: 'f-sumiu' },
      { action: 'save', outcome: 'done', text: 'Prefere vídeos de 20 s.', topic: 'trabalho', subject: 'duração' },
      { action: 'save', outcome: 'kept', text: 'Mora em Curitiba.', topic: 'perfil' },
      { action: 'correct', outcome: 'done', subject: 'duração', wrong: 'Eram 15 s.', right: 'São 20 s.', proof: 'a pessoa disse 20' },
      { action: 'correct', outcome: 'refused', why: 'veio sem a prova', subject: 'preço', wrong: 'R$ 10' },
      { action: 'guide', outcome: 'refused', why: 'traz frase pronta', subject: 'ritmo', when: 'só perguntou', how: 'devolver o que entendeu' },
    ],
  })
  // A review that found nothing is an entry too: it says how much it read.
  assert.deepEqual(reviewEntry({ sessionId: 's-1', model: 'rota/modelo', ms: 5, read: 2, done: [] }), { kind: 'review', sessionId: 's-1', model: 'rota/modelo', ms: 5, read: 2 })
  // A long text is kept short.
  const long = reviewEntry({ sessionId: 's-1', read: 1, done: [{ kind: 'gravar', args: { texto: 'a'.repeat(TEXT_CHARS * 2), tema: 't' }, result: 'f-9' }] })
  assert.equal(long.items[0].text.length, TEXT_CHARS)
  assert.ok(long.items[0].text.endsWith('…'))
})

test('the other entries: a consolidation with what it merged from, a task in the words of the journal, a failure with its rest', () => {
  const merged = consolidationEntry({
    model: 'rota/modelo',
    ms: 900,
    topic: 'trabalho',
    before: 6,
    after: 4,
    done: [
      { kind: 'juntar', args: { texto: 'Usa Figma e Canva.', tema: 'trabalho', de: ['f-1', 'f-2'] }, result: 'f-7' },
      { kind: 'superar', args: { id: 'f-3' }, result: 'recusado: não é deste tema' },
    ],
    textOf: (id) => ({ 'f-1': 'Usa Figma.', 'f-2': 'Usa Canva.' })[id],
  })
  assert.deepEqual(merged, {
    kind: 'consolidation',
    model: 'rota/modelo',
    ms: 900,
    topic: 'trabalho',
    items: [
      { action: 'merge', outcome: 'done', text: 'Usa Figma e Canva.', topic: 'trabalho', from: [{ id: 'f-1', text: 'Usa Figma.' }, { id: 'f-2', text: 'Usa Canva.' }] },
      { action: 'supersede', outcome: 'refused', why: 'não é deste tema', id: 'f-3' },
    ],
    before: 6,
    after: 4,
  })
  assert.deepEqual(taskEntry({ sessionId: 's-1', task: 'Horário da biblioteca.', para: 'contar', state: 'pronto', summary: 'Abre às 9h.', reason: '', ms: 4100 }), { kind: 'task', sessionId: 's-1', task: 'Horário da biblioteca.', for: 'tell', state: 'ready', summary: 'Abre às 9h.', ms: 4100 })
  assert.equal(taskEntry({ task: 't', para: 'usar', state: 'precisa_autorizacao' }).state, 'needs-authorization')
  assert.equal(taskEntry({ task: 't', para: 'usar', state: 'precisa_autorizacao' }).for, 'use')
  assert.deepEqual(['parcial', 'falhou', 'timeout', 'failed', 'canceled'].map((state) => taskEntry({ task: 't', state }).state), ['partial', 'failed', 'timeout', 'failed', 'canceled'])
  assert.deepEqual([undefined, '', 'concluído'].map((state) => taskEntry({ task: 't', state }).state), ['ended', 'ended', 'ended'], 'a state the schema does not name is not a success')
  assert.deepEqual(failureEntry({ sessionId: 's-1', what: 'review', reason: 'fora do ar', model: 'rota/modelo', restUntil: 5000 }), { kind: 'failure', sessionId: 's-1', what: 'review', reason: 'fora do ar', model: 'rota/modelo', restUntil: 5000 })
  assert.equal('restUntil' in failureEntry({ what: 'review', reason: 'x', restUntil: 0 }), false, 'no rest, no field')
  // The person's switch, and the model that did the work in place of the chosen one.
  assert.deepEqual(switchEntry({ to: 'off' }), { kind: 'switch', to: 'off' })
  assert.deepEqual(switchEntry({ to: 'on' }), { kind: 'switch', to: 'on' })
  assert.equal(reviewEntry({ sessionId: 's-1', model: 'deepseek/flash', insteadOf: 'venice/sem-saldo', read: 1 }).insteadOf, 'venice/sem-saldo')
  assert.equal('insteadOf' in reviewEntry({ sessionId: 's-1', model: 'deepseek/flash', read: 1 }), false)
  assert.equal(consolidationEntry({ model: 'deepseek/flash', insteadOf: 'venice/sem-saldo', topic: 't', before: 1, after: 1 }).insteadOf, 'venice/sem-saldo')
})

test('the file: entries in order, pages newest first, the oldest leave past the limit, a broken line is skipped', async () => {
  let clock = 1000
  let changes = 0
  const journal = createJournal({ root, files: createFiles(), now: () => clock++, onChange: () => changes++ })
  assert.deepEqual(journal.read('ana'), { entries: [], more: false, since: null })
  assert.equal(journal.lastAt('ana'), 0)

  const first = await journal.record('ana', { kind: 'review', read: 1 })
  assert.match(first.id, /^j-[0-9a-f-]{12}$/)
  assert.equal(first.v, 1)
  assert.equal(first.at, 1000)
  for (let n = 2; n <= 5; n++) await journal.record('ana', { kind: 'review', read: n })
  assert.equal(changes, 5)
  assert.equal(journal.lastAt('ana'), 1004)

  const page = journal.read('ana', { limit: 2 })
  assert.deepEqual(page.entries.map((entry) => entry.read), [5, 4])
  assert.equal(page.more, true)
  assert.equal(page.since, 1000)
  const next = journal.read('ana', { before: page.entries.at(-1).id, limit: 2 })
  assert.deepEqual(next.entries.map((entry) => entry.read), [3, 2])
  const last = journal.read('ana', { before: next.entries.at(-1).id, limit: 2 })
  assert.deepEqual(last.entries.map((entry) => entry.read), [1])
  assert.equal(last.more, false)
  assert.equal(journal.read('ana', { before: 'j-nao-existe', limit: 1 }).entries[0].read, 5, 'an unknown cursor gives the latest')
  assert.equal(journal.read('ana', { limit: 100000 }).entries.length, 5)
  assert.equal(journal.read('outro').entries.length, 0, 'each bot has its own')

  // A line broken by hand, and one that is not an entry, are skipped; the rest is read.
  const file = botPaths(root, 'ana').journal
  writeFileSync(file, `${readFileSync(file, 'utf8')}{"quebrada\n{"sem":"campos"}\n`)
  assert.equal(journal.read('ana').entries.length, 5)

  // Past the limit the oldest leave, and a page gives at most MAX_PAGE.
  const many = createJournal({ root, files: createFiles(), now: () => clock++ })
  for (let n = 0; n < KEEP + 5; n++) await many.record('bia', { kind: 'review', read: n })
  const lines = readFileSync(botPaths(root, 'bia').journal, 'utf8').trim().split('\n')
  assert.equal(lines.length, KEEP)
  assert.equal(JSON.parse(lines[0]).read, 5)
  assert.equal(many.read('bia', { limit: 100000 }).entries.length, MAX_PAGE)
  // A fresh reader finds the last moment in the file.
  assert.equal(createJournal({ root, files: createFiles() }).lastAt('bia'), clock - 1)
})

test('the journal route is on the official /api: only for a bot conversation, with the status and a page', async () => {
  const { MODULES, mount } = await import('../../index.js')
  const plugins = []
  const ctx = { plugins, get: (name) => ({ connection: {} })[name], plugin: (definition) => plugins.push(definition) }
  const shared = mount(ctx, { home: path.join(root, 'rota') })
  const routes = new Map()
  const connection = { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } }
  const cleanups = []
  ctx.plugins[MODULES.findIndex((module) => module.name === 'api')].apply({ effect: (fn) => cleanups.push(fn()), connection })
  const route = routes.get('/api/open-bots/brain')
  assert.deepEqual(route.methods, ['GET', 'HEAD'])
  const ask = async (query) => {
    const response = await route.fetch(new Request(`http://localhost/api/open-bots/brain?${query}`))
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await ask('session=s-1')).status, 404, 'with no roster, no conversation is a bot\'s')
  const bot = { id: 'ana', name: 'Ana', sessionId: 's-1' }
  shared.roster = { bySession: (id) => (id === 's-1' ? bot : undefined), list: () => [bot] }
  assert.equal((await ask('session=s-outra')).status, 404)
  await shared.journal.record('ana', { kind: 'review', read: 1 })
  await shared.journal.record('ana', { kind: 'task', task: 'Horário.' })
  const without = await ask('session=s-1')
  assert.equal(without.status, 200)
  assert.deepEqual(without.body.bot, { id: 'ana', name: 'Ana' })
  assert.equal(without.body.status, null, 'without the brain module, no status')
  assert.deepEqual(without.body.entries.map((entry) => entry.kind), ['task', 'review'])
  shared.brain = { status: (who, session) => ({ working: false, pending: 2, who: who.id, session }) }
  const page = await ask('session=s-1&limit=1')
  assert.deepEqual(page.body.status, { working: false, pending: 2, who: 'ana', session: 's-1' })
  assert.equal(page.body.entries.length, 1)
  assert.equal(page.body.more, true)
  const older = await ask(`session=s-1&limit=1&before=${page.body.entries[0].id}`)
  assert.deepEqual(older.body.entries.map((entry) => entry.kind), ['review'])
  cleanups.forEach((cleanup) => cleanup())
})
