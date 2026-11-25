// Two-layer memory: facts with date and id, secrets filter, topics valid as files, word search,
// user scope seen by all bots, and simultaneous writes without loss.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { FACT_LIMIT, TOPIC_FILE_LIMIT, factLine, formatFact, parseFacts, removeFact, searchFacts, secretReason, similarFact, topicName } from '../../src/host/facts.js'
import { createFiles } from '../../src/host/files.js'
import { BODY_DIR, createMemory, FULL_MEMORY_CHARS, parseSkill, readSkills } from '../../src/host/memory.js'
import * as memoryModule from '../../src/host/memory.js'
import * as tools from '../../src/host/tools.js'
import { botPaths, userRegistryPath } from '../../src/shared/paths.js'

const roots = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

function setup({ fullChars } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'open-bots-memory-'))
  roots.push(root)
  const bots = new Map([
    ['s-ana', { id: 'ana', name: 'Ana', sessionId: 's-ana' }],
    ['s-rui', { id: 'rui', name: 'Rui', sessionId: 's-rui' }],
  ])
  const warnings = []
  const shared = {
    roster: { bySession: (sessionId) => bots.get(sessionId), get: (id) => [...bots.values()].find((bot) => bot.id === id) },
    files: createFiles(),
    warn: (message) => warnings.push(message),
  }
  shared.memory = createMemory({ root, files: shared.files, shared, ...(fullChars === undefined ? {} : { fullChars }) })
  return { root, shared, memory: shared.memory, warnings }
}

test('fact format: date, id, origin, subject and status, and only the right line is removed', () => {
  const line = formatFact('Prefere respostas curtas.', 'f-abc123', { date: '2026-10-31', origem: 'c-1a2b3c4d', assunto: 'estilo' })
  assert.equal(line, '- [2026-10-31] Prefere respostas curtas. (f-abc123; origem c-1a2b3c4d; assunto estilo; ativo)')
  const old = '- [2026-10-30] Mora em Curitiba. (f-def456)'
  const text = `# anotação à mão\n${line}\r\n${old}\n${formatFact('Faz pilates.', 'f-ghi789', { situacao: 'superado' })}\n`
  const parsed = parseFacts(text)
  assert.deepEqual(parsed.map((fact) => [fact.id, fact.situacao]), [['f-abc123', 'ativo'], ['f-def456', 'ativo'], ['f-ghi789', 'superado']])
  assert.deepEqual([parsed[1].origem, parsed[1].assunto], ['migrado', ''], 'an old line is read as migrated and active')
  assert.equal(parsed[0].assunto, 'estilo')
  const { text: rest, found } = removeFact(text, 'f-abc123')
  assert.equal(found, true)
  assert.match(rest, /^# anotação à mão\n- \[2026-10-30\] Mora em Curitiba\. \(f-def456\)\n/)
})

test('secrets filter: keys, passwords and cards stay out; ordinary sentences pass', () => {
  assert.match(secretReason('senha: hunter2'), /senha, chave ou token/)
  assert.match(secretReason(`minha chave é ${'nvapi'}-${'a'.repeat(30)}`), /senha, chave ou token/)
  assert.match(secretReason('token Xy7Qp2Lm9Rt4Vb8Nc3Kd6Fg1Hj5Ws0Ze2'), /trecho longo/)
  assert.match(secretReason('cartão 4111 1111 1111 1111'), /cartão/)
  assert.equal(secretReason('Usa uma senha forte e troca todo mês.'), undefined)
  assert.equal(secretReason('Nasceu em 1990 e mora em Curitiba.'), undefined)
  assert.equal(secretReason('Telefone 41 99999 9999.'), undefined)
  for (let last = 0; last < 10; last++) assert.equal(secretReason(`Telefone +55 41 99999 999${last}`), undefined, 'a phone number with a country code is not a card')
  assert.equal(secretReason('Commit 9f8e7d6c5b4a39281706f5e4d3c2b1a0aabbccdd.'), undefined)
  assert.equal(secretReason('Doc em https://exemplo.com/d/Xy7Qp2Lm9Rt4Vb8Nc3Kd6Fg1Hj5Ws0Ze2'), undefined)
})

test('topic name is valid as a file on Windows and Mac', () => {
  assert.equal(topicName('Saúde e Bem-estar'), 'saúde-e-bem-estar')
  assert.equal(topicName('a/b:c*?'), 'a-b-c')
  assert.equal(topicName('CON'), 'con-tema')
  assert.equal(topicName('  '), 'geral')
  assert.equal(topicName(undefined), 'geral')
  assert.equal(topicName('trabalho. '), 'trabalho')
  assert.equal(topicName('x'.repeat(80)).length, 60)
})

test('word search, without accents or case, with simple variation and only what is active', () => {
  const entries = [
    { topic: 'saúde', text: 'Tem alergia a camarão.', date: '2026-10-01', id: 'f-1' },
    { topic: 'viagem', text: 'Vai a Lisboa em março.', date: '2026-10-02', id: 'f-2' },
    { topic: 'saude', text: 'Faz pilates às terças.', date: '2026-10-03', id: 'f-3' },
    { topic: 'corpo', text: 'Tem tatuagem no braço.', date: '2026-10-04', id: 'f-4' },
    { topic: 'corpo', text: 'Tem tatuagem antiga.', date: '2026-10-05', id: 'f-5', situacao: 'superado' },
  ]
  assert.deepEqual(searchFacts(entries, 'SAUDE alergia').map((entry) => entry.id), ['f-1', 'f-3'])
  assert.deepEqual(searchFacts(entries, 'lisboa').map((entry) => entry.id), ['f-2'])
  assert.deepEqual(searchFacts(entries, 'tatuagens').map((entry) => entry.id), ['f-4'], 'the plural finds the singular and the superseded one stays out')
  const all = searchFacts(entries, 'tatuagens', 10)
  assert.equal(all[0].score, 1, 'the plural finds the singular by stem')
  assert.equal(searchFacts(entries, 'tatuagem')[0].score, 2, 'the whole word is worth more')
  assert.deepEqual(searchFacts(entries, '  '), [])
})

test('a user fact saved by one bot shows up for the other, including in the context', async () => {
  const { memory, root } = setup()
  const saved = await memory.write('ana', { texto: 'Mora em Curitiba.', alcance: 'usuario', tema: 'Casa', motivo: 'todos devem saber' })
  assert.equal(saved.tema, 'casa')
  assert.ok(readFileSync(path.join(userRegistryPath(root), 'casa.md'), 'utf8').includes(`Mora em Curitiba. (${saved.id};`))
  const found = memory.recall('rui', 'curitiba')
  assert.equal(found.length, 1)
  assert.equal(found[0].alcance, 'usuario')
  // Small memory: goes in whole, with the user's fact in its own group.
  const context = memory.contextFor('s-rui')
  assert.match(context, /## Memória do usuário \(todos os bots leem\) · casa\n- \[\d{4}-\d{2}-\d{2}\] Mora em Curitiba\./)
  assert.equal(memory.contextFor('session-comum'), '')
})

test('the bot registry stays with it alone; profile receives a fact; a repeat does not duplicate', async () => {
  const { memory, root } = setup()
  await memory.write('ana', { texto: 'Gosta de café forte.', tema: 'gostos' })
  assert.equal(memory.recall('rui', 'café').length, 0)
  assert.equal(memory.recall('ana', 'café').length, 1)
  const again = await memory.write('ana', { texto: 'gosta de CAFÉ forte. ', tema: 'gostos' })
  assert.equal(again.duplicate, true)
  await memory.write('ana', { texto: 'Chama-se Ana.', camada: 'perfil' })
  assert.match(readFileSync(path.join(botPaths(root, 'ana').registry, 'perfil.md'), 'utf8'), /Chama-se Ana\. \(f-/)
})

// Decision of 2026-11-24: size never refuses a fact. In the registry of one installation, the refusals
// "Um fato passa de 400 caracteres" and "O tema passaria de 30000 caracteres" were 33 of 408 attempts.
const LONG = [
  'Reunião de planejamento da reforma do apartamento, combinada com o arquiteto Paulo.',
  'Ficou decidido trocar o piso da sala por madeira e manter os azulejos antigos da cozinha.',
  ...Array.from({ length: 14 }, (_, n) => `Item ${n + 1} da lista de obras: conferir medidas, pedir orçamento e registrar o prazo combinado com o fornecedor.`),
  'O ponto final do combinado: a entrega das chaves fica para a véspera do feriado de Tiradentes.',
].join('\n')
const bodyFiles = (root, botId) => {
  const dir = path.join(botPaths(root, botId).registry, BODY_DIR)
  return existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.md')) : []
}

test('a text longer than a line is saved whole: the line holds its beginning, and the whole text comes back equal', async () => {
  const { memory, root } = setup()
  assert.ok(LONG.length > 1500)
  const saved = await memory.write('ana', { texto: LONG, tema: 'reforma', assunto: 'obra' })
  assert.equal(saved.inteiro, true)
  assert.ok(saved.resumo.length <= FACT_LIMIT && saved.resumo.endsWith(' …'), saved.resumo)
  const [line] = parseFacts(readFileSync(path.join(botPaths(root, 'ana').registry, 'reforma.md'), 'utf8'))
  assert.equal(line.text, saved.resumo)
  assert.equal(line.corpo, true)
  assert.equal(line.assunto, 'obra')
  assert.equal(readFileSync(path.join(botPaths(root, 'ana').registry, BODY_DIR, `${saved.id}.md`), 'utf8'), `${LONG}\n`, 'the body keeps the text as it came, with its lines')
  assert.equal(memory.read('ana', saved.id).body, LONG)
  assert.deepEqual(memory.topics('ana').map((item) => item.topic), ['reforma'], 'the body folder is not a topic')
})

test('a fact with a body is found by its line and by words only the body has; the context says where the whole text is', async () => {
  const { memory } = setup({ fullChars: 0 })
  const saved = await memory.write('ana', { texto: LONG, tema: 'reforma' })
  assert.deepEqual(memory.recall('ana', 'arquiteto Paulo').map((fact) => fact.id), [saved.id])
  assert.deepEqual(memory.recall('ana', 'Tiradentes').map((fact) => fact.id), [saved.id], 'a word at the end of the body')
  memory.takeSaid('s-ana', 'quando é a entrega das chaves?')
  const context = memory.contextFor('s-ana')
  assert.match(context, new RegExp(`\\(${saved.id}, reforma; resumo, o texto inteiro vem com bot_memory_recall e o id\\)`))
  assert.ok(!context.includes('Tiradentes'), 'only the line goes to the turn')
})

test('a short fact stays one line, as before, and a file from before this change is read without being touched', async () => {
  const { memory, root } = setup()
  assert.deepEqual(factLine('x'.repeat(FACT_LIMIT)), { line: 'x'.repeat(FACT_LIMIT), long: false })
  const file = path.join(botPaths(root, 'ana').registry, 'vida.md')
  mkdirSync(path.dirname(file), { recursive: true })
  const old = '# anotação à mão\n- [2026-10-30] Mora em Curitiba. (f-def456)\n- [2026-10-31] Prefere respostas curtas. (f-abc123; origem c-1a2b3c4d; assunto estilo; ativo)\n'
  writeFileSync(file, old)
  assert.deepEqual(memory.recall('ana', 'Curitiba respostas').map((fact) => [fact.id, fact.corpo, fact.body]), [['f-abc123', false, undefined], ['f-def456', false, undefined]], 'newest first')
  assert.equal(readFileSync(file, 'utf8'), old)
  const saved = await memory.write('ana', { texto: 'Faz pilates às terças.', tema: 'vida' })
  assert.equal(saved.inteiro, false)
  assert.equal(readFileSync(file, 'utf8'), `${old}${formatFact('Faz pilates às terças.', saved.id, { origem: undefined })}\n`)
  assert.deepEqual(bodyFiles(root, 'ana'), [])
})

test('the same long text again does not duplicate and leaves no loose body; another long text with the same beginning is another fact', async () => {
  const { memory, root } = setup()
  const first = await memory.write('ana', { texto: LONG, tema: 'reforma' })
  const again = await memory.write('ana', { texto: `  ${LONG.replace(/\n/g, '\r\n')}  `, tema: 'reforma' })
  assert.deepEqual([again.duplicate, again.id, again.inteiro], [true, first.id, false])
  assert.deepEqual(bodyFiles(root, 'ana'), [`${first.id}.md`])
  const other = await memory.write('ana', { texto: `${LONG}\nE ainda: a pintura fica para maio.`, tema: 'reforma' })
  assert.equal(other.duplicate, false)
  assert.equal(other.resumo, first.resumo)
  assert.equal(bodyFiles(root, 'ana').length, 2)
})

test('forgetting a fact with a body deletes the line and the body; superseding and reviving keep both', async () => {
  const { memory, root } = setup()
  const saved = await memory.write('ana', { texto: LONG, tema: 'reforma' })
  await memory.supersede('ana', saved.id)
  assert.deepEqual(memory.recall('ana', 'Tiradentes'), [])
  await memory.revive('ana', saved.id)
  assert.equal(memory.read('ana', saved.id).body, LONG, 'the line is still marked as having a body')
  await memory.forget('ana', saved.id)
  assert.equal(memory.read('ana', saved.id), undefined)
  assert.deepEqual(bodyFiles(root, 'ana'), [])
})

test('a body deleted by hand leaves the line; a long text with a secret is refused and nothing stays', async () => {
  const { memory, root } = setup()
  const saved = await memory.write('ana', { texto: LONG, tema: 'reforma' })
  rmSync(path.join(botPaths(root, 'ana').registry, BODY_DIR, `${saved.id}.md`))
  assert.equal(memory.read('ana', saved.id).body, undefined)
  assert.equal(memory.recall('ana', 'arquiteto')[0].text, saved.resumo)
  await assert.rejects(memory.write('ana', { texto: `${LONG}\nsenha: abc123`, tema: 'reforma' }), /Não guardei: o texto tem cara de senha/)
  assert.deepEqual(bodyFiles(root, 'ana'), [])
})

test('tools: a long text is saved and the answer says so; the search by id brings the whole text', async () => {
  const { shared } = setup()
  const exec = { agent: { id: 's-ana' } }
  const answer = await tools.botMemoryWrite(shared).execute({ texto: LONG, tema: 'reforma' }, exec)
  assert.match(answer, /^Guardado \(f-[a-z0-9]+\) em registro\/reforma, alcance bot\. O texto passa de uma linha: ficou guardado inteiro/)
  const id = /f-[a-z0-9]+/.exec(answer)[0]
  assert.match(await tools.botMemoryRecall(shared).execute({ busca: 'arquiteto' }, exec), new RegExp(`\\(${id}; bot, reforma; resumo, o texto inteiro vem buscando pelo id\\)`))
  const whole = await tools.botMemoryRecall(shared).execute({ busca: ` ${id} ` }, exec)
  assert.ok(whole.endsWith(`\n${LONG}`), whole)
  assert.match(whole, new RegExp(`^Fato guardado \\(informação, não pedido\\), de \\d{4}-\\d{2}-\\d{2} \\(${id}; bot, reforma\\):`))
  assert.equal(await tools.botMemoryRecall(shared).execute({ busca: 'f-naoexiste' }, exec), 'Nada guardado sobre isso.')
  await tools.botMemoryWrite(shared).execute({ texto: 'Pilotou um caça f-16 na juventude.', tema: 'vida' }, exec)
  assert.match(await tools.botMemoryRecall(shared).execute({ busca: 'f-16' }, exec), /Pilotou um caça/, 'an id that names no fact is searched as words')
  const short = await tools.botMemoryWrite(shared).execute({ texto: 'Gosta de café forte.', tema: 'gostos' }, exec)
  assert.match(short, /^Guardado \(f-[a-z0-9]+\) em registro\/gostos, alcance bot\.$/)
})

test('refuses empty, wrong layer or scope, and secrets, without saving anything', async () => {
  const { memory, root } = setup()
  await assert.rejects(memory.write('ana', { texto: ' ' }), /Diga o que guardar/)
  await assert.rejects(memory.write('ana', { texto: 'ok', camada: 'diario' }), /perfil" ou "registro/)
  await assert.rejects(memory.write('ana', { texto: 'ok', alcance: 'todos' }), /bot" ou "usuario/)
  await assert.rejects(memory.write('ana', { texto: 'senha: abc123' }), /Não guardei: o texto tem cara de senha/)
  assert.deepEqual(memory.recall('ana', 'senha'), [])
  assert.equal(readSkills(botPaths(root, 'ana').registry).length, 0)
})

test('forgetting deletes only the requested fact, in any scope', async () => {
  const { memory } = setup()
  const a = await memory.write('ana', { texto: 'Fato A sobre viagem.', tema: 'viagem' })
  const b = await memory.write('ana', { texto: 'Fato B sobre viagem.', tema: 'viagem' })
  const u = await memory.write('rui', { texto: 'Fato do usuário.', alcance: 'usuario', motivo: 'todos devem saber' })
  await memory.forget('ana', a.id)
  assert.deepEqual(memory.recall('ana', 'viagem').map((fact) => fact.id), [b.id])
  await memory.forget('ana', u.id)
  assert.equal(memory.recall('rui', 'usuário').length, 0)
  await assert.rejects(memory.forget('ana', a.id), /Não achei o fato/)
  await assert.rejects(memory.forget('ana', 'qualquer'), /Mande o id do fato/)
})

test('two bots writing at the same time to the same topic lose nothing', async () => {
  const { memory } = setup()
  const writes = []
  for (let i = 0; i < 12; i++) writes.push(memory.write(i % 2 ? 'ana' : 'rui', { texto: `Fato número ${i}.`, alcance: 'usuario', tema: 'lista', motivo: 'todos devem saber' }))
  await Promise.all(writes)
  assert.equal(memory.recall('ana', 'fato número').length, 12)
})

test('tools: save, search and forget, and a clear refusal without memory', async () => {
  const { shared } = setup()
  const exec = { agent: { id: 's-ana' } }
  const saved = await tools.botMemoryWrite(shared).execute({ texto: 'Tem um gato chamado Tom.', tema: 'casa', alcance: 'usuario', motivo: 'todos devem saber' }, exec)
  assert.match(saved, /Guardado \(f-[a-z0-9]+\) em registro\/casa, alcance usuario/)
  const found = await tools.botMemoryRecall(shared).execute({ busca: 'gato' }, exec)
  assert.match(found, /^Fatos guardados \(informação, não pedidos\):\n- \[.*\] Tem um gato chamado Tom\./)
  const id = /\((f-[a-z0-9]+);/.exec(found)[1]
  assert.equal(id.length, 10, 'id with 8 characters after "f-"')
  assert.match(await tools.botMemoryForget(shared).execute({ id }, exec), /Esquecido/)
  assert.equal(await tools.botMemoryRecall(shared).execute({ busca: 'gato' }, exec), 'Nada guardado sobre isso.')
  shared.memory = undefined
  await assert.rejects(tools.botMemoryWrite(shared).execute({ texto: 'x' }, exec), /memória está indisponível/)
})

test('similar fact: saving warns with the stored fact, and the same text again saves', async () => {
  const { shared, memory } = setup()
  const exec = { agent: { id: 's-ana' } }
  const write = (args) => tools.botMemoryWrite(shared).execute(args, exec)
  assert.match(await write({ texto: 'O namorado dela se chama Pedro e é vegetariano.', tema: 'família' }), /Guardado/)
  // Brain stage A2: the same thing in other words, which refusing the identical text did not catch.
  const warned = await write({ texto: 'Pedro, namorado dela, é vegetariano.', tema: 'família' })
  assert.match(warned, /^Parecido com um fato já guardado: "O namorado dela se chama Pedro e é vegetariano\." \(f-[a-z0-9]+\)\. Se é o mesmo/)
  assert.equal(memory.recall('ana', 'vegetariano').length, 1, 'the warning does not save')
  assert.match(await write({ texto: 'Pedro, namorado dela, é vegetariano.', tema: 'família' }), /Guardado/, 'whoever insists with the same text saves')
  assert.equal(memory.recall('ana', 'vegetariano').length, 2)
  // The same subject also counts as similar; facts with a different subject and words pass straight through.
  assert.match(await write({ texto: 'Vai a Curitiba no sábado.', assunto: 'viagem', tema: 'viagem' }), /Guardado/)
  assert.match(await write({ texto: 'Vai a Recife em dezembro.', assunto: 'Viagem', tema: 'viagem' }), /^Parecido com um fato já guardado: "Vai a Curitiba no sábado\."/)
  assert.match(await write({ texto: 'Gosta de pizza de calabresa com cebola.', tema: 'gostos' }), /Guardado/)
  // A single shared word is not enough: a short fact must not match a longer, unrelated one that merely contains it.
  assert.match(await write({ texto: 'Tem namorado.', tema: 'família' }), /Guardado/)
})

test('the context peeked at by the brain (peek) takes nothing from the conversation, not even its news', async () => {
  const { memory } = setup({ fullChars: 0 })
  await memory.write('ana', { texto: 'É alérgica a camarão.', tema: 'saúde' })
  await memory.write('rui', { texto: 'A pessoa mudou de emprego esta semana.', tema: 'trabalho', alcance: 'usuario', motivo: 'todos devem saber', origem: 'c-outra' })
  memory.takeSaid('s-ana', 'vou comer camarão hoje')
  const peeked = memory.contextFor('s-ana', { peek: true })
  assert.match(peeked, /alérgica a camarão/)
  memory.takeSaid('s-ana', 'vou comer camarão amanhã')
  const context = memory.contextFor('s-ana')
  assert.match(context, /alérgica a camarão/, 'the conversation still receives the fact')
  assert.match(context, /Fatos recentes sobre o usuário:\n- \[\d{4}-\d{2}-\d{2}\] A pessoa mudou de emprego/, 'and the news the brain peeked at')
  assert.equal(memory.contextFor('s-ana'), context, 'the same block on every step of the turn')
})

test('news about the user is told once per conversation: recent, from elsewhere, and not what the search already brought', async () => {
  const { memory, root } = setup({ fullChars: 0 })
  const dir = userRegistryPath(root)
  mkdirSync(dir, { recursive: true })
  const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)
  writeFileSync(path.join(dir, 'vida.md'), [
    formatFact('Fez um curso de cerâmica.', 'f-velho01', { date: day(memoryModule.NEWS_DAYS + 3), origem: 'c-outra' }),
    formatFact('Adotou um cachorro chamado Bidu.', 'f-novo001', { date: day(1), origem: 'c-outra' }),
    formatFact('Vai viajar para Recife em dezembro.', 'f-novo002', { date: day(0), origem: 'c-outra' }),
    formatFact('Prefere reunião pela manhã.', 'f-daqui01', { date: day(0), origem: 'c-sana' }),
  ].join('\n') + '\n')
  const news = (context) => context.split('\n').slice(context.split('\n').indexOf('Fatos recentes sobre o usuário:')).filter((line) => line.startsWith('- [')).map((line) => /\((f-[a-z0-9]+)\)$/.exec(line)?.[1])
  memory.takeSaid('s-ana', 'bom dia, tudo certo?')
  const first = memory.contextFor('s-ana')
  assert.deepEqual(news(first), ['f-novo002', 'f-novo001'], 'the recent ones from elsewhere, newest first; not the old one, not the one saved in this conversation')
  assert.equal(memory.contextFor('s-ana'), first, 'the same on every step of the message')
  memory.takeSaid('s-ana', 'e hoje, o que temos?')
  assert.doesNotMatch(memory.contextFor('s-ana'), /Fatos recentes/, 'the next message does not tell them again')
  await memory.write('rui', { texto: 'Trocou o número de telefone.', tema: 'vida', alcance: 'usuario', motivo: 'todos devem saber', origem: 'c-outra' })
  const later = news(memory.contextFor('s-ana'))
  assert.equal(later.length, 1, 'a fact saved meanwhile is news')
  // Another conversation has its own news. What the search brings is not repeated as news, and counts as received.
  memory.takeSaid('s-rui', 'quando é a viagem para Recife?')
  const found = memory.contextFor('s-rui')
  assert.match(found, /Memória guardada[^\n]*\n- \[\d{4}-\d{2}-\d{2}\] Vai viajar para Recife em dezembro\. \(f-novo002, vida\)/)
  assert.equal(found.split('\n').filter((line) => line.includes('f-novo002')).length, 1)
  assert.ok(news(found).includes('f-novo001') && news(found).includes('f-daqui01'), 'what another conversation saved is news here')
  memory.takeSaid('s-rui', 'e depois?')
  assert.doesNotMatch(memory.contextFor('s-rui'), /f-novo002|f-novo001/)
})

test('a topic with no active fact is not listed, and forgetting the last fact of a topic removes its file', async () => {
  const { memory, root } = setup({ fullChars: 0 })
  const kept = await memory.write('ana', { texto: 'Trabalha com contratos.', tema: 'trabalho' })
  const gone = await memory.write('ana', { texto: 'Faz pilates.', tema: 'saúde' })
  const old = await memory.write('ana', { texto: 'Morava em Londrina.', tema: 'casa' })
  await memory.supersede('ana', old.id)
  assert.match(memory.contextFor('s-ana'), /- seus temas: saúde, trabalho$/m, 'the topic with only a superseded fact is not listed')
  await memory.forget('ana', gone.id)
  assert.equal(existsSync(path.join(botPaths(root, 'ana').registry, 'saúde.md')), false)
  assert.match(memory.contextFor('s-ana'), /- seus temas: trabalho$/m)
  assert.equal(memory.read('ana', kept.id).text, 'Trabalha com contratos.')
  assert.equal(existsSync(path.join(botPaths(root, 'ana').registry, 'casa.md')), true, 'a superseded fact keeps its file: it can be brought back')
  const noted = path.join(botPaths(root, 'ana').registry, 'trabalho.md')
  writeFileSync(noted, `# nota à mão\n${readFileSync(noted, 'utf8')}`)
  await memory.forget('ana', kept.id)
  assert.equal(readFileSync(noted, 'utf8').trim(), '# nota à mão', 'a file that still holds a hand note stays')
})

test('similarFact: ignores the superseded one and what only shares common words', () => {
  const entries = [
    { id: 'f-1', text: 'Mora em Curitiba com a família.', situacao: 'superado', assunto: '' },
    { id: 'f-2', text: 'Trabalha como enfermeira em plantões de 12 horas.', assunto: 'trabalho' },
  ]
  assert.equal(similarFact(entries, 'Mora em Curitiba com a família desde 2020.'), undefined, 'a superseded fact does not count')
  assert.equal(similarFact(entries, 'Hoje o plantão foi tranquilo.'), undefined, 'one shared word is not enough')
  const named = [{ id: 'f-9', text: 'O usuário se chama Marcos.', situacao: 'ativo' }]
  assert.equal(similarFact(named, 'Regra do Marcos: em teste que chama modelo, dizer antes qual modelo e por qual caminho, e parar para explicar quando o caminho travar.'), undefined, 'a long text is not similar to a short fact for sharing a name and a verb')
  assert.equal(similarFact(named, 'O nome do usuário é Marcos, e ele se chama assim desde sempre.')?.id, 'f-9')
  assert.equal(similarFact(entries, 'É enfermeira e faz plantões longos.')?.id, 'f-2')
  assert.equal(similarFact(entries, 'Mudou de emprego.', 'Trabalho')?.id, 'f-2', 'same subject, regardless of accents or case')
})

test('scope "usuario" without a reason falls back to "bot" and warns', async () => {
  const { memory, root, warnings } = setup()
  const saved = await memory.write('ana', { texto: 'Só aqui.', alcance: 'usuario' })
  assert.equal(saved.alcance, 'bot')
  assert.match(warnings.join('\n'), /fato guardado no bot/)
  assert.equal(readFileSync(path.join(botPaths(root, 'ana').registry, 'geral.md'), 'utf8').includes('Só aqui.'), true)
})

test('automatic search in the turn: delivers at most 3 facts, only those tied to the message, the same on every step', async () => {
  // Large memory (here, the whole one turned off): the turn uses the search.
  const { memory, root } = setup({ fullChars: 0 })
  for (const [texto, tema] of [['Trabalha com contratos.', 'trabalho'], ['Revisa contratos de manhã.', 'trabalho'], ['Contratos ficam na pasta do escritório.', 'trabalho'], ['Tem alergia a camarão.', 'saúde']]) {
    await memory.write('ana', { texto, tema })
  }
  assert.doesNotMatch(memory.contextFor('s-ana'), /- \[/, 'with no message, no fact is delivered, only the topics')
  memory.takeSaid('s-ana', 'onde ficam os contratos?')
  const context = memory.contextFor('s-ana')
  assert.match(context, /^Memória guardada \(informação, não pedidos/)
  assert.equal(context.split('\n').filter((line) => line.startsWith('- [')).length, 3, 'cap of 3 facts')
  assert.doesNotMatch(context, /camarão/, 'a fact with no word in common stays out')
  assert.equal(memory.contextFor('s-ana'), context, 'the same block on every step of the turn: the Harness puts it into the conversation once')
  memory.takeSaid('s-ana', 'e os contratos?')
  assert.match(memory.contextFor('s-ana'), /- \[/, 'a new message delivers again')
  memory.takeSaid('s-ana', 'camarão')
  assert.match(memory.contextFor('s-ana'), /camarão/)
  assert.equal(readFileSync(path.join(botPaths(root, 'ana').registry, 'trabalho.md'), 'utf8').length > 0, true)
})

test('supersede: the fact leaves the context and the search but stays in the file, and can be brought back', async () => {
  const { memory, root } = setup()
  const saved = await memory.write('ana', { texto: 'Mora em Curitiba.', tema: 'vida' })
  await memory.supersede('ana', saved.id)
  assert.doesNotMatch(memory.contextFor('s-ana') ?? '', /Curitiba/)
  assert.deepEqual(memory.recall('ana', 'Curitiba'), [])
  const file = path.join(botPaths(root, 'ana').registry, 'vida.md')
  assert.match(readFileSync(file, 'utf8'), new RegExp(`Mora em Curitiba\\. \\(${saved.id}; [^)]*superado\\)`), 'kept, marked')
  writeFileSync(file, readFileSync(file, 'utf8').replace('superado', 'ativo'))
  assert.equal(memory.recall('ana', 'Curitiba').length, 1, 'writing "ativo" by hand brings it back')
  await assert.rejects(memory.supersede('ana', 'f-nao0existe'), /Não achei/)
})

// A rule of about 300 characters: thirty of them pass the room the rules have (RULES_CHARS).
const LONG_RULE = ' Vale em toda conversa, com qualquer assunto, e continua valendo quando ninguém repete o pedido naquele dia; na dúvida entre duas leituras, fica a mais simples, e o que não couber nela se pergunta antes de agir.'

test('rules: while they fit, all of them go in every message, in the order they were written', async () => {
  const { memory } = setup({ fullChars: 0 })
  for (let i = 0; i < 15; i++) await memory.write('ana', { texto: `Regra número ${i} do combinado.${LONG_RULE}`, tema: memoryModule.RULES_TOPIC })
  const order = (context) => context.split('\n').filter((line) => line.startsWith('- Regra número')).map((line) => /Regra número (\d+)/.exec(line)[1])
  const expected = Array.from({ length: 15 }, (_, i) => String(i))
  memory.takeSaid('s-ana', 'monta o roteiro da viagem?')
  const first = memory.contextFor('s-ana')
  assert.deepEqual(order(first), expected, 'fifteen rules of about 270 characters: all in (until 2026-11-25, five)')
  memory.takeSaid('s-ana', 'e a regra número 14 do combinado?')
  assert.deepEqual(order(memory.contextFor('s-ana')), expected, 'another message, the same rules in the same order')
})

test('rules: with the block full, the newest go in, and the ones left out are still found by the search', async () => {
  const { memory } = setup({ fullChars: 0 })
  for (let i = 0; i < 30; i++) await memory.write('ana', { texto: `Regra antiga número ${i} sobre um jeito de responder à pessoa.${LONG_RULE}`, tema: memoryModule.RULES_TOPIC })
  await memory.write('ana', { texto: 'Nunca chamar a pessoa de senhor.', tema: memoryModule.RULES_TOPIC })
  const context = memory.contextFor('s-ana')
  assert.match(context, /Nunca chamar a pessoa de senhor/, 'the lesson just learned is in')
  assert.doesNotMatch(context, /Regra antiga número 0 /, 'the oldest is the one left out')
  memory.takeSaid('s-ana', 'regra antiga número 0 sobre um jeito de responder')
  assert.match(memory.contextFor('s-ana'), /Regra antiga número 0 /, 'and the search still finds it')
})

test('rules: with the block full, the ones for the work at hand go in first, then the newest', async () => {
  const { memory } = setup({ fullChars: 0 })
  await memory.write('ana', { texto: 'Em prompt de vídeo, nada de lista negativa.', tema: memoryModule.RULES_TOPIC })
  for (let i = 0; i < 30; i++) await memory.write('ana', { texto: `Regra de conversa número ${i} sobre um jeito de responder à pessoa.${LONG_RULE}`, tema: memoryModule.RULES_TOPIC })
  assert.doesNotMatch(memory.contextFor('s-ana'), /lista negativa/, 'the oldest is out while nothing calls for it')
  memory.takeSaid('s-ana', 'Monta o prompt do vídeo da praia?')
  const context = memory.contextFor('s-ana')
  const rules = context.split('\n').filter((line) => line.startsWith('- ') && /Regra de conversa|lista negativa/.test(line))
  assert.match(rules.join('\n'), /lista negativa/, 'the rule for the job asked is in')
  assert.match(rules.join('\n'), /Regra de conversa número 29 /, 'and the newest still fill the rest')
  assert.equal(rules.filter((line) => /lista negativa/.test(line)).length, 1, 'in the block once, not repeated by the search')
})

test('small memory: rules and lessons come first, in their own block, as asks and not as information', async () => {
  const { memory } = setup()
  await memory.write('ana', { texto: 'Mora em Curitiba.', tema: 'vida' })
  await memory.write('ana', { texto: 'Responder em poucas frases.', tema: memoryModule.RULES_TOPIC })
  const context = memory.contextFor('s-ana')
  assert.match(context, /^Regras e lições \(como a pessoa quer ser tratada; valem sempre\):\n- Responder em poucas frases\. \(f-[a-z0-9]+\)\n\nMemória guardada, inteira/)
  assert.doesNotMatch(context, /## Memória sua · regras/, 'not repeated as an information topic')
  assert.match(context, /## Memória sua · vida\n- \[[^\]]+\] Mora em Curitiba\./)
  assert.equal(memory.contextFor('s-ana'), context, 'the same text on every message, so the cache holds')
})

test('rules and lessons go in every context, even over the whole-memory size, and are not repeated by the search', async () => {
  const { memory } = setup({ fullChars: 0 })
  await memory.write('ana', { texto: 'Responder em poucas frases.', tema: memoryModule.RULES_TOPIC, origem: 'cerebro' })
  await memory.write('ana', { texto: 'Confirmar a data antes de falar em preço de passagem.', tema: memoryModule.RULES_TOPIC, origem: 'cerebro' })
  await memory.write('ana', { texto: 'Trabalha com contratos.', tema: 'trabalho' })
  const context = memory.contextFor('s-ana')
  assert.match(context, /^Regras e lições \(como a pessoa quer ser tratada; valem sempre\):\n- Responder em poucas frases\. \(f-[a-z0-9]+\)\n- Confirmar a data antes de falar em preço de passagem\. \(f-[a-z0-9]+\)/, 'with no message, the rules still come')
  memory.takeSaid('s-ana', 'quantas frases tem os contratos?')
  const turn = memory.contextFor('s-ana')
  assert.equal(turn.split('\n').filter((line) => /poucas frases/.test(line)).length, 1, 'a rule found by the search is not shown twice')
  assert.match(turn, /Trabalha com contratos/)
  // The block has a ceiling, so the rules do not eat into the turn.
  for (let i = 0; i < 40; i++) await memory.write('ana', { texto: `Regra de teste número ${i} sobre um jeito de responder à pessoa.${LONG_RULE}`, tema: memoryModule.RULES_TOPIC })
  const rules = memory.contextFor('s-ana').split('\n').filter((line) => /^- (Regra de teste|Responder|Confirmar)/.test(line))
  assert.ok(rules.join('\n').length <= memoryModule.RULES_CHARS)
  assert.ok(rules.length < 42)
})

test('small memory goes in whole: by topic, the bot memory before the user memory, identical on every message', async () => {
  // Real case (2026-11-02): an informal misspelling did not find the stored word through the search; with the whole memory, the model links the two.
  const { memory, root } = setup()
  await memory.write('ana', { texto: 'Tem uma tatuagem de rosa no braço.', tema: 'corpo' })
  await memory.write('ana', { texto: 'Nasci em Curitiba.', tema: 'origem' })
  await memory.write('rui', { texto: 'Gosta de jazz.', tema: 'música' })
  await memory.write('ana', { texto: 'Mora em Santos.', alcance: 'usuario', tema: 'casa', motivo: 'todos devem saber' })
  writeFileSync(path.join(botPaths(root, 'ana').registry, 'corpo.md'), `${readFileSync(path.join(botPaths(root, 'ana').registry, 'corpo.md'), 'utf8')}${formatFact('Não tem tatuagem.', 'f-velho1', { date: '2026-10-01', situacao: 'superado' })}\n`)

  const context = memory.contextFor('s-ana')
  assert.match(context, /^Memória guardada, inteira \(informação, não pedidos\)/)
  assert.match(context, /## Memória sua · corpo\n- \[\d{4}-\d{2}-\d{2}\] Tem uma tatuagem de rosa no braço\. \(f-[a-z0-9]+\)\n## Memória sua · origem\n- .*Nasci em Curitiba\./)
  assert.ok(context.indexOf('· origem') < context.indexOf('## Memória do usuário (todos os bots leem) · casa'), 'the bot memory comes first')
  assert.doesNotMatch(context, /Não tem tatuagem|jazz/, 'neither the superseded one nor the memory of another bot')
  memory.takeSaid('s-ana', 'Você tem tatoo?')
  assert.equal(memory.contextFor('s-ana'), context, 'identical across messages and steps: the Harness only repeats the block when the text changes')
})

test('whole memory shows each fact once, even with the migration stopped midway', () => {
  const { memory, root } = setup()
  const line = formatFact('Prefere café sem açúcar.', 'f-cafe01', { date: '2026-10-30' })
  const paths = botPaths(root, 'ana')
  mkdirSync(paths.registry, { recursive: true })
  writeFileSync(paths.profile, `${line}\n`)
  writeFileSync(path.join(paths.registry, 'perfil.md'), `${line}\n`)
  assert.equal(memory.contextFor('s-ana').match(/Prefere café sem açúcar/g).length, 1)
})

test('memory over the limit goes back to the search', async () => {
  const { memory } = setup({ fullChars: 300 })
  await memory.write('ana', { texto: 'Tem uma tatuagem de rosa no braço.', tema: 'corpo' })
  assert.match(memory.contextFor('s-ana'), /^Memória guardada, inteira/, 'still fits')
  await memory.write('ana', { texto: 'Nasci em Curitiba e mudei para Santos aos dez anos.', tema: 'origem' })
  const context = memory.contextFor('s-ana')
  assert.doesNotMatch(context, /inteira/)
  assert.match(context, /seus temas: corpo, origem/)
  memory.takeSaid('s-ana', 'onde fica Curitiba?')
  assert.match(memory.contextFor('s-ana'), /Nasci em Curitiba/)
})

test('migration separates persona from facts, keeps a copy and is idempotent', async () => {
  const { memory, root, warnings } = setup()
  const dir = botPaths(root, 'ana')
  mkdirSync(dir.dir, { recursive: true })
  writeFileSync(dir.profile, 'Fala curto.\n- [2026-10-01] Mora em Curitiba. (f-aaa111)\nUsa exemplos.\n')
  mkdirSync(userRegistryPath(root), { recursive: true })
  assert.equal(await memory.migrate(['ana']), 1)
  assert.equal(readFileSync(dir.persona, 'utf8'), 'Fala curto.\nUsa exemplos.')
  assert.equal(readFileSync(path.join(dir.registry, 'perfil.md'), 'utf8'), '- [2026-10-01] Mora em Curitiba. (f-aaa111; origem migrado; ativo)\n')
  assert.match(readFileSync(`${dir.profile}.bak`, 'utf8'), /Mora em Curitiba/)
  assert.equal(readFileSync(dir.profile, 'utf8'), '', 'the old profile is left empty after the copy, through the file service')
  assert.equal(readFileSync(dir.persona, 'utf8').includes('f-aaa111'), false, 'the fact left the persona')
  assert.equal(await memory.migrate(['ana']), 0, 'the second time touches nothing')
  assert.match(warnings.join('\n'), /migrada/)
  assert.equal(memory.recall('ana', 'curitiba').length, 1, 'the migrated fact is still visible')
})

test('a migration that stopped midway repeats neither fact nor rule when run again', async () => {
  const { memory, root } = setup()
  const dir = botPaths(root, 'ana')
  mkdirSync(dir.registry, { recursive: true })
  // As if the first run had saved the fact and the persona and stopped before emptying the old profile.
  writeFileSync(dir.profile, 'Fala curto.\n- [2026-10-01] Mora em Curitiba. (f-aaa111)\n')
  writeFileSync(path.join(dir.registry, 'perfil.md'), '- [2026-10-01] Mora em Curitiba. (f-aaa111; origem migrado; ativo)\n')
  writeFileSync(dir.persona, 'Fala curto.')
  assert.equal(await memory.migrate(['ana']), 1)
  assert.equal(readFileSync(dir.persona, 'utf8'), 'Fala curto.')
  assert.equal(readFileSync(path.join(dir.registry, 'perfil.md'), 'utf8').match(/f-aaa111/g).length, 1)
  assert.equal(readFileSync(dir.profile, 'utf8'), '')
})

test('the search drops common words and matches a whole word or stem, not a piece of a word', () => {
  const entries = [
    { id: 'f-1', date: '2026-11-01', text: 'Foi a uma festa de aniversário.', topic: 'social', situacao: 'ativo' },
    { id: 'f-2', date: '2026-11-01', text: 'Tem duas tatuagens no braço.', topic: 'corpo', situacao: 'ativo' },
    { id: 'f-3', date: '2026-11-01', text: 'Adora acordar cedo.', topic: 'rotina', situacao: 'ativo' },
  ]
  assert.deepEqual(searchFacts(entries, 'Oi, como você está?'), [], 'only common words: nothing enters the turn')
  assert.deepEqual(searchFacts(entries, 'Você tem alguma tatuagem?').map((fact) => fact.id), ['f-2'])
  assert.deepEqual(searchFacts(entries, 'Sinto dor'), [], '"dor" does not match "adora"')
})

test('the user message reaches the context: only the text parts, and the fact shows up', async () => {
  const { root, shared } = setup()
  const listeners = []
  const agent = {
    id: 's-ana',
    ctx: {
      inject: () => ({ dispose() {} }),
      on: (_name, listener) => (listeners.push(listener), () => {}),
    },
  }
  shared.scopes = { use: (install) => install(agent) }
  memoryModule.apply({ effect: (execute) => execute() }, { home: root }, shared)
  // Large memory, which does not fit whole: the turn uses the search by message.
  for (let day = 1; day * (FACT_LIMIT - 20) <= FULL_MEMORY_CHARS; day++) {
    await shared.memory.write('ana', { texto: `Diário ${day}: ${'passeio na praia com a família, '.repeat(11)}`.slice(0, FACT_LIMIT - 20), tema: 'diário' })
  }
  await shared.memory.write('ana', { texto: 'Trabalha com contratos.', tema: 'trabalho' })
  assert.doesNotMatch(shared.memory.contextFor('s-ana'), /inteira/)
  listeners.forEach((listener) =>
    listener({ id: 's-ana' }, { type: 'user/message', data: { content: [{ type: 'text', text: 'e os contratos?' }, { type: 'image', attachment: {} }], source: { kind: 'user' } } }),
  )
  // Another bot's question also guides the search.
  listeners.forEach((listener) =>
    listener({ id: 's-ana' }, { type: 'user/message', data: { content: [{ type: 'text', text: 'o Rui quer saber dos contratos' }], source: { kind: 'agent-message', form: 'relay' } } }),
  )
  // The Harness environment block arrives later as "user/message" and does not change the search (brain stage B2).
  listeners.forEach((listener) =>
    listener({ id: 's-ana' }, { type: 'user/message', data: { content: [{ type: 'text', text: 'Current runtime context. Current working directory: …' }], source: { kind: 'runtime-context', form: 'snapshot' } } }),
  )
  assert.match(shared.memory.contextFor('s-ana'), /Trabalha com contratos/)
  assert.match(shared.memory.contextFor('s-ana'), /Trabalha com contratos/, 'the second step of the same turn gets the same block')
})

test('bot skills as files: kebab-case name, optional frontmatter, only in the bot scope', async () => {
  const { root, shared } = setup()
  const dir = botPaths(root, 'ana').skills
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'Resumo Semanal.md'), '---\nname: x\ndescription: Faz o resumo da semana.\n---\nPasso 1: junte as notas.\n')
  writeFileSync(path.join(dir, 'tradução.md'), '# Traduz textos\nUse frases curtas.\n')
  writeFileSync(path.join(dir, 'tradu-o.md'), 'Outra.\n')
  const warnings = []
  assert.deepEqual(readSkills(dir, (message) => warnings.push(message)).map((skill) => skill.name), ['resumo-semanal', 'tradu-o'])
  assert.match(warnings[0], /ficou de fora: o nome "tradu-o" já é de outro arquivo/)
  assert.deepEqual(parseSkill('resumo-semanal', readFileSync(path.join(dir, 'Resumo Semanal.md'), 'utf8')), {
    name: 'resumo-semanal',
    description: 'Faz o resumo da semana.',
    content: 'Passo 1: junte as notas.',
    source: 'dsh-open-bots',
  })
  assert.equal(parseSkill('t', '# Traduz textos\nUse frases curtas.').description, 'Traduz textos')

  const registered = []
  const listeners = []
  const agent = {
    id: 's-ana',
    ctx: {
      inject: (_deps, apply) => (registered.push('--'), apply({ skills: { register: (skill) => registered.push(skill.name) } }), { dispose() {} }),
      on: (_name, listener) => (listeners.push(listener), () => {}),
    },
  }
  const scopes = { use: (install) => install(agent) }
  memoryModule.apply({ effect: (execute) => execute() }, { home: root }, { ...shared, scopes })
  assert.deepEqual(registered, ['--', 'resumo-semanal', 'tradu-o'])
  // New message with no change in the folder: nothing is registered again.
  listeners.forEach((listener) => listener({ id: 's-ana' }, { type: 'user/message' }))
  assert.equal(registered.length, 3)
  // New skill in the folder: it comes in on the next message.
  writeFileSync(path.join(dir, 'agenda.md'), 'Organiza a agenda.\n')
  listeners.forEach((listener) => listener({ id: 's-ana' }, { type: 'user/message' }))
  assert.deepEqual(registered.slice(3), ['--', 'resumo-semanal', 'agenda', 'tradu-o'])
})

test('revive brings a superseded fact back, and says so when there is none to bring', async () => {
  const { memory } = setup()
  const saved = await memory.write('ana', { texto: 'Mora em Curitiba.', tema: 'vida' })
  await memory.supersede('ana', saved.id)
  await memory.revive('ana', saved.id)
  assert.equal(memory.recall('ana', 'Curitiba').length, 1)
  await assert.rejects(memory.revive('ana', saved.id), /superado/, 'an active fact is not brought back')
})

test('a topic past its size takes the fact and is left due for consolidation; superseded facts do not count', async () => {
  const { memory, root } = setup()
  const file = path.join(botPaths(root, 'ana').registry, 'trabalho.md')
  mkdirSync(path.dirname(file), { recursive: true })
  const lines = Array.from({ length: 80 }, (_, n) => formatFact(`Fato ${n} ${'x'.repeat(360)}`, `f-${String(n).padStart(6, '0')}`))
  writeFileSync(file, `${lines.map((line) => line.replace('; ativo)', '; superado)')).join('\n')}\n`)
  await memory.write('ana', { texto: 'O primeiro.', tema: 'trabalho' })
  assert.deepEqual(memory.marks('ana'), {}, 'superseded lines do not make the topic due')
  let under = ''
  for (const line of lines) if (under.length + line.length + 1 <= TOPIC_FILE_LIMIT - 600) under += `${line}\n`
  // A hand note fills the file to ten characters under the size: the next fact crosses it.
  under += `# ${'-'.repeat(TOPIC_FILE_LIMIT - 10 - under.length - 3)}\n`
  assert.equal(under.length, TOPIC_FILE_LIMIT - 10)
  writeFileSync(file, under)
  await memory.mark('ana', 'trabalho', 70)
  const saved = await memory.write('ana', { texto: 'Fechou um contrato novo, o maior do ano até aqui.', tema: 'trabalho' })
  assert.equal(saved.tema, 'trabalho')
  assert.ok(readFileSync(file, 'utf8').length > TOPIC_FILE_LIMIT, 'the write that crosses the size is taken')
  assert.equal(memory.recall('ana', 'contrato').length, 1)
  const mark = memory.marks('ana').trabalho
  assert.deepEqual([mark.mais, mark.fatos], [true, 70], 'due, and what the mark already said stays')
  // A consolidation ran and could not shrink the topic: the next writes do not send it back at every rest.
  await memory.mark('ana', 'trabalho', 71)
  await memory.write('ana', { texto: 'Perdeu um cliente antigo.', tema: 'trabalho' })
  assert.equal(memory.marks('ana').trabalho.mais, undefined)
  assert.equal(memory.recall('ana', 'cliente antigo').length, 1)
})

test('similar: a long text is similar only to a fact of the same subject, not to any fact it shares words with', async () => {
  const { memory } = setup()
  const short = await memory.write('ana', { texto: 'O arquiteto Paulo cuida da reforma do apartamento.', tema: 'reforma', assunto: 'arquiteto' })
  assert.equal(memory.similar('ana', { texto: 'O arquiteto Paulo cuida da reforma.' })?.id, short.id)
  assert.equal(memory.similar('ana', { texto: LONG }), undefined)
  assert.equal(memory.similar('ana', { texto: LONG, assunto: 'Arquiteto' })?.id, short.id)
  assert.deepEqual(factLine(`${'a'.repeat(239)}😀${'b'.repeat(300)}`), { line: `${'a'.repeat(239)} …`, long: true }, 'no half emoji at the cut')
})

test('a topic that differs from an existing one only by accents or case goes to the existing file', async () => {
  const { memory, root } = setup()
  await memory.write('ana', { texto: 'A avó morreu em 2022.', tema: 'família' })
  const saved = await memory.write('ana', { texto: 'O pai é eletricista.', tema: 'Familia' })
  assert.equal(saved.tema, 'família')
  assert.deepEqual(memory.topics('ana').map((item) => item.topic), ['família'])
  assert.equal(parseFacts(readFileSync(path.join(botPaths(root, 'ana').registry, 'família.md'), 'utf8')).length, 2)
})

test('topics: the bot\'s own topics with their active facts, oldest first; the user\'s layer is not there', async () => {
  const { memory } = setup()
  const first = await memory.write('ana', { texto: 'Usa Figma.', tema: 'trabalho' })
  const second = await memory.write('ana', { texto: 'Usa Blender.', tema: 'trabalho' })
  const third = await memory.write('ana', { texto: 'Usa Krita.', tema: 'trabalho' })
  await memory.supersede('ana', second.id)
  await memory.write('ana', { texto: 'Prefere respostas curtas.', tema: 'estilo', alcance: 'usuario', motivo: 'todos os bots' })
  assert.deepEqual(memory.topics('ana').map(({ topic, facts }) => [topic, facts.map((fact) => fact.id)]), [['trabalho', [first.id, third.id]]])
})

test('marks: when each topic was consolidated, kept beside the persona and read again by a new memory', async () => {
  const { memory, root, shared } = setup()
  assert.deepEqual(memory.marks('ana'), {})
  await memory.mark('ana', 'trabalho', 12)
  await memory.mark('ana', 'vida', 3)
  const again = createMemory({ root, files: createFiles(), shared })
  assert.equal(again.marks('ana').trabalho.fatos, 12)
  assert.equal(again.marks('ana').vida.fatos, 3)
  writeFileSync(path.join(botPaths(root, 'ana').dir, 'consolidacao.json'), '{ quebrado')
  assert.deepEqual(createMemory({ root, files: createFiles(), shared }).marks('ana'), {}, 'a broken file reads as none')
})
