// Media in the conversation: paths found in a reply, the real type from the first bytes, byte
// ranges, the references of one turn of the log, and the service that lists a turn's files and
// serves them by id. Files are generated here; the plugin ships no samples.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import { MAX_EXAMINED, MAX_PER_TURN, STEP_BYTES, createMedia, findPaths, parseRange, resolvePath, sniffMedia, turnReferences } from '../../src/host/media.js'

const root = mkdtempSync(path.join(os.tmpdir(), 'open-bots-media-'))
after(() => rmSync(root, { recursive: true, force: true }))

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)])
/** An ISO media file header with the given brand, then filler up to `size` bytes. */
const isoMedia = (brand, size = 4096) => {
  const head = Buffer.alloc(16)
  head.writeUInt32BE(16, 0)
  head.write('ftyp', 4, 'latin1')
  head.write(brand, 8, 'latin1')
  return Buffer.concat([head, Buffer.alloc(size - 16, 9)])
}
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(60)])
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')

/** Writes a file under the test folder (creating its folder) and returns the absolute path. */
const put = (relative, data) => {
  const file = path.join(root, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, data)
  return file
}

test('paths in a reply: Markdown, angle brackets, inline code, file:// and plain paths with spaces', () => {
  const text = [
    '![capa](<C:\\Projetos\\pasta com espaco\\capa.png>)',
    'Veja [o clipe](videos/clipe.mp4) e `saida/quadro.jpg`.',
    'Também <D:\\renders\\final cut.webm> e file:///C:/x/y%20z.gif.',
    'Salvei em C:\\saidas\\cena final.mp4. E em /srv/midia/meu video.mov, depois (veja ~/fotos/a.webp)',
    'Nada aqui: C:\\docs\\relatorio.pdf, https://site.com/foto.png, foto.png e and/or b.png',
    'Repetido: C:\\saidas\\cena final.mp4',
  ].join('\n')
  const found = findPaths(text)
  assert.deepEqual(
    found.map((item) => item.raw),
    [
      'C:\\Projetos\\pasta com espaco\\capa.png',
      'videos/clipe.mp4',
      'saida/quadro.jpg',
      'D:\\renders\\final cut.webm',
      'file:///C:/x/y%20z.gif',
      'C:\\saidas\\cena final.mp4',
      '/srv/midia/meu video.mov',
      '~/fotos/a.webp',
    ],
  )
  assert.equal(found[0].embed, 'image')
  assert.equal(found[1].embed, 'link')
  assert.equal(found[2].embed, null)
})

test('broken Markdown: a bare target with spaces is read but is not an image the Harness draws; parentheses in a name', () => {
  const found = findPaths(
    [
      '![copia](saida/foto copiada.png) e ![capa](C:\\x\\pasta nova\\capa.jpg "titulo")',
      '![ok](C:\\x\\foto(1).png) ![quebrada](C:\\x\\foto (1).png) [video](D:\\clipes\\take (2).mp4) [doc](C:\\x\\notas finais.pdf)',
      '[a](x) ![b](y.png)',
    ].join('\n'),
  )
  assert.deepEqual(
    found.map((item) => [item.raw, item.embed]),
    [
      ['saida/foto copiada.png', null],
      ['C:\\x\\pasta nova\\capa.jpg', null],
      ['C:\\x\\foto(1).png', 'image'],
      ['C:\\x\\foto (1).png', null],
      ['D:\\clipes\\take (2).mp4', 'link'],
      ['y.png', 'image'],
    ],
  )
})

test('a path ends at the first media extension followed by a boundary', () => {
  assert.deepEqual(findPaths('C:\\x\\foto.png.bak e C:\\x\\a.png, C:\\x\\b.png) C:\\x\\c.png.').map((item) => item.raw), ['C:\\x\\a.png', 'C:\\x\\b.png', 'C:\\x\\c.png'])
  assert.deepEqual(findPaths('sem nada'), [])
  assert.deepEqual(findPaths(undefined), [])
})

test('resolving: file://, ~, relative to the turn folder; network paths and a relative path with no folder are refused', () => {
  const cwd = path.join(root, 'trabalho')
  assert.equal(resolvePath('videos/a.mp4', cwd), path.join(cwd, 'videos', 'a.mp4'))
  assert.equal(resolvePath('videos/a.mp4', undefined), undefined)
  assert.equal(resolvePath('~/a.png', cwd), path.join(os.homedir(), 'a.png'))
  const absolute = path.join(root, 'x y', 'a.png')
  assert.equal(resolvePath(pathToFileURL(absolute).href, cwd), absolute)
  assert.equal(resolvePath('\\\\servidor\\pasta\\a.png', cwd), undefined)
  assert.equal(resolvePath('//servidor/pasta/a.png', cwd), undefined)
  assert.equal(resolvePath('', cwd), undefined)
})

test('the type comes from the bytes: raster images and videos; SVG and HEIC are refused', () => {
  assert.deepEqual(sniffMedia(PNG), { kind: 'image', mime: 'image/png' })
  assert.deepEqual(sniffMedia(JPEG), { kind: 'image', mime: 'image/jpeg' })
  assert.deepEqual(sniffMedia(isoMedia('avif')), { kind: 'image', mime: 'image/avif' })
  assert.deepEqual(sniffMedia(isoMedia('isom')), { kind: 'video', mime: 'video/mp4' })
  assert.deepEqual(sniffMedia(isoMedia('mp42')), { kind: 'video', mime: 'video/mp4' })
  assert.deepEqual(sniffMedia(isoMedia('qt  ')), { kind: 'video', mime: 'video/quicktime' })
  assert.deepEqual(sniffMedia(WEBM), { kind: 'video', mime: 'video/webm' })
  assert.equal(sniffMedia(isoMedia('heic')), undefined)
  assert.equal(sniffMedia(SVG), undefined)
  assert.equal(sniffMedia(Buffer.alloc(0)), undefined)
})

test('byte ranges: start-end, open end, suffix, an open end that reaches the end of a long file, and unsatisfiable ones', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 })
  assert.deepEqual(parseRange('bytes=900-', 1000), { start: 900, end: 999 })
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 })
  assert.deepEqual(parseRange('bytes=-5000', 1000), { start: 0, end: 999 })
  assert.deepEqual(parseRange('bytes=10-5000', 1000), { start: 10, end: 999 })
  // Never a shorter piece: off HTTP, Chromium takes the end of the answer for the end of the file.
  assert.deepEqual(parseRange('bytes=0-', 3_000_000_000), { start: 0, end: 2_999_999_999 })
  assert.deepEqual(parseRange('bytes=7-', 3_000_000_000), { start: 7, end: 2_999_999_999 })
  assert.equal(parseRange('bytes=1000-', 1000), 'unsatisfiable')
  assert.equal(parseRange('bytes=50-10', 1000), 'unsatisfiable')
  assert.equal(parseRange('bytes=-0', 1000), 'unsatisfiable')
  assert.equal(parseRange(null, 1000), null)
  assert.equal(parseRange('bytes=0-1,5-9', 1000), null, 'several ranges are ignored: the whole file goes')
  assert.equal(parseRange('items=0-1', 1000), null)
})

/** Log events in the format seen in a real session (dsh web, 2026-11-09). */
const runtime = (cwd) => ({
  type: 'user/message',
  data: {
    content: [{ type: 'text', text: `Current runtime context.\n\nCurrent working directory: ${JSON.stringify(cwd)}.` }],
    source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'working-directory:current', text: `Current working directory: ${JSON.stringify(cwd)}.` }] },
  },
})
const assistant = (turn, text) => ({ type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'C:\\pensado\\nao.png' }, { type: 'text', text }] } } })
const toolResult = (turn, text, isError = false) => ({ type: 'tool/result', data: { turn, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text }], isError } } })
const presented = (turn, files) => ({ type: 'deliverables/presented', data: { turn, callId: 'c2', files: files.map((file) => ({ path: file, description: '' })) } })
const fromUser = (text, source = { kind: 'user' }) => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source } })

test('one turn of the log: its folder, its start and each mention with where it came from', () => {
  const events = [
    { type: 'session', cwd: 'C:\\inicio' },
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    runtime('C:\\primeiro'),
    assistant(1, 'turno um: C:\\um\\a.png'),
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', time: 5000, data: { turn: 2 } },
    fromUser('a pessoa cita C:\\pessoa\\p.png'),
    fromUser('outro bot mandou C:\\bot\\b.png', { kind: 'agent-message', form: 'relay', senderSessionId: 's9' }),
    // A brain task result in a conversation from before 0.3.0: its media still counts.
    fromUser('o cérebro achou C:\\cerebro\\c.mp4', { kind: 'open-bots-cerebro', form: 'notice' }),
    fromUser('subagente terminou: C:\\sub\\s.webm', { kind: 'subagent-settled', form: 'notice', senderSessionId: 'filho' }),
    fromUser('job pronto, saída: C:\\job\\j.mp4', { kind: 'tool-jobs', form: 'notice' }),
    fromUser('contexto: C:\\ctx\\k.png', { kind: 'time-context' }),
    runtime('C:\\segundo'),
    toolResult(2, 'Salvei C:\\gerado\\v.mp4'),
    toolResult(2, 'falhou em C:\\erro\\e.png', true),
    presented(2, ['C:\\entregue\\d.png']),
    assistant(2, 'Pronto: ![x](imagens/r.png)'),
    { type: 'turn/end', data: { turn: 2 } },
    { type: 'turn/start', time: 9000, data: { turn: 3 } },
    assistant(3, 'turno três: C:\\tres\\t.png'),
  ]
  const one = turnReferences(events, 1)
  assert.equal(one.cwd, 'C:\\primeiro')
  assert.equal(one.startedAt, 1000)
  assert.deepEqual(one.refs.map((ref) => ref.raw), ['C:\\um\\a.png'])
  const two = turnReferences(events, 2)
  assert.equal(two.cwd, 'C:\\segundo', "the folder of the turn, not the session's first one")
  assert.equal(two.startedAt, 5000)
  assert.equal(two.sessionStartedAt, 1000, 'the conversation began with its first turn')
  assert.deepEqual(
    two.refs.map((ref) => [ref.raw, ref.from]),
    [
      ['C:\\bot\\b.png', 'delivery'],
      ['C:\\cerebro\\c.mp4', 'delivery'],
      ['C:\\sub\\s.webm', 'delivery'],
      ['C:\\job\\j.mp4', 'tool'],
      ['C:\\gerado\\v.mp4', 'tool'],
      ['C:\\entregue\\d.png', 'present'],
      ['imagens/r.png', 'text'],
    ],
  )
  assert.equal(turnReferences(events, 3).cwd, 'C:\\segundo', 'the folder carries over to later turns')
  assert.deepEqual(turnReferences(events, 7).refs, [])
  assert.equal(turnReferences([{ type: 'session', cwd: 'C:\\inicio' }, { type: 'turn/start', data: { turn: 1 } }], 1).cwd, 'C:\\inicio')
})

/** A media service over a log built in the test. */
function service(events, { inlineBytes } = {}) {
  const reads = []
  const media = createMedia({
    readSession: async (sessionId) => {
      reads.push(sessionId)
      return sessionId === 'sessao' ? { events } : undefined
    },
    inlineBytes: inlineBytes ? () => inlineBytes : undefined,
  })
  return { media, reads }
}

test("a turn's list: what the reply and the deliveries name, made-by-the-turn tool files, real types and inline marks", async () => {
  const startedAt = Date.now() - 60_000
  const image = put('lista/imagem boa.png', PNG)
  const big = put('lista/grande.png', Buffer.concat([PNG, Buffer.alloc(5000)]))
  const relative = put('lista/trabalho/imagens/rel.jpg', JPEG)
  const video = put('lista/clipe.mp4', isoMedia('isom'))
  const fresh = put('lista/gerado agora.webm', WEBM)
  const old = put('lista/antigo.png', PNG)
  const oldPresented = put('lista/antigo entregue.png', PNG)
  for (const file of [old, oldPresented]) utimesSync(file, new Date(startedAt - 3_600_000), new Date(startedAt - 3_600_000))
  const svg = put('lista/desenho.svg.png', SVG)
  const events = [
    { type: 'session', cwd: path.join(root, 'lista', 'trabalho') },
    { type: 'turn/start', time: startedAt, data: { turn: 1 } },
    toolResult(1, `Gerei ${fresh}\nLi ${old}\nEntreguei ${oldPresented}`),
    presented(1, [oldPresented]),
    assistant(1, `![boa](<${image}>) ![grande](<${big}>) ![rel](imagens/rel.jpg) [clipe](<${video}>) ${svg} ${path.join(root, 'lista', 'nao existe.png')} ${path.join(root, 'lista')}`),
  ]
  const { media } = service(events, { inlineBytes: PNG.length + 10 })
  const result = await media.list('sessao', 1)
  const byName = Object.fromEntries(result.items.map((item) => [item.name, item]))
  assert.deepEqual(Object.keys(byName).sort(), ['antigo entregue.png', 'clipe.mp4', 'gerado agora.webm', 'grande.png', 'imagem boa.png', 'rel.jpg'].sort())
  assert.equal(byName['clipe.mp4'].kind, 'video')
  assert.equal(byName['clipe.mp4'].mime, 'video/mp4')
  assert.equal(byName['gerado agora.webm'].from, 'tool')
  assert.equal(byName['antigo entregue.png'].from, 'present', 'presented by the turn, though old')
  assert.equal(byName['imagem boa.png'].rendersInline, true)
  assert.equal(byName['grande.png'].rendersInline, false, 'over the inline cap')
  assert.equal(byName['rel.jpg'].rendersInline, false, 'a relative embed does not render inline')
  assert.equal(byName['rel.jpg'].path, relative)
  assert.equal(byName['clipe.mp4'].rendersInline, false)
  assert.equal(result.more, 0)
  assert.equal(result.truncated, false)
  for (const item of result.items) assert.match(item.url, /^\/api\/open-bots\/media\/file\?id=[0-9a-f]{24}&v=[0-9a-z]+-[0-9a-z]+-[0-9a-z]+$/)
  await assert.rejects(media.list('', 1), /conversa/)
  await assert.rejects(media.list('sessao', 0), /turno/)
  assert.deepEqual((await media.list('outra', 1)).items, [], 'an unknown conversation has no media')
})

test('a background job that finishes in a later turn: its output counts, an input older than the conversation does not', async () => {
  const began = Date.now() - 600_000
  const before = put('jobs/foto do usuario.png', PNG)
  utimesSync(before, new Date(began - 3_600_000), new Date(began - 3_600_000))
  // Written while turn 1 ran, reported only by the job notice in turn 3.
  const made = put('jobs/clipe gerado.mp4', isoMedia('isom'))
  utimesSync(made, new Date(began + 60_000), new Date(began + 60_000))
  const events = [
    { type: 'turn/start', time: began, data: { turn: 1 } },
    assistant(1, 'Disparei a geração em segundo plano.'),
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', time: began + 300_000, data: { turn: 3 } },
    fromUser(`Job terminou. Saída:\nLi ${before}\nSalvei ${made}`, { kind: 'tool-jobs', form: 'notice' }),
    assistant(3, 'Pronto.'),
  ]
  const { items } = await service(events).media.list('sessao', 3)
  assert.deepEqual(items.map((item) => [item.name, item.from]), [['clipe gerado.mp4', 'tool']])
})

test('AVIF declared as mif1, percent escapes, and an absolute embed after a relative one', async () => {
  const avif = Buffer.concat([Buffer.from([0, 0, 0, 28]), Buffer.from('ftypmif1\0\0\0\0mif1avifmiaf', 'latin1'), Buffer.alloc(40)])
  assert.deepEqual(sniffMedia(avif), { kind: 'image', mime: 'image/avif' })
  const heif = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmif1\0\0\0\0mif1heic', 'latin1'), Buffer.alloc(40)])
  assert.equal(sniffMedia(heif), undefined)

  const spaced = put('extra/meu clipe.mp4', isoMedia('isom'))
  const twice = put('extra/trabalho/imagens/duas.png', PNG)
  const events = [
    { type: 'session', cwd: path.join(root, 'extra', 'trabalho') },
    { type: 'turn/start', time: Date.now(), data: { turn: 1 } },
    assistant(1, `[clipe](${pathToFileURL(spaced).pathname.replace(/^\/([A-Za-z]:)/, '$1')}) ![a](imagens/duas.png) ![a](<${twice}>)`),
  ]
  const { items } = await service(events).media.list('sessao', 1)
  const byName = Object.fromEntries(items.map((item) => [item.name, item]))
  assert.equal(byName['meu clipe.mp4']?.path, spaced, 'meu%20clipe.mp4 is found decoded')
  assert.equal(byName['duas.png'].rendersInline, true, 'the absolute embed is drawn by the Harness')
})

test(`references past ${MAX_EXAMINED} are not examined, and several turns come from one read of the log`, async () => {
  const real = put('varios/real.png', PNG)
  const missing = Array.from({ length: MAX_EXAMINED + 5 }, (_, i) => path.join(root, 'varios', `falta-${i}.png`))
  const events = [
    { type: 'turn/start', time: Date.now(), data: { turn: 1 } },
    assistant(1, [real, ...missing].join('\n')),
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', time: Date.now(), data: { turn: 2 } },
    assistant(2, `<${real}>`),
  ]
  const { media, reads } = service(events)
  const [one, two] = await media.listTurns('sessao', [1, 2, 2])
  assert.equal(one.items.length, 1)
  assert.equal(one.truncated, true)
  assert.equal(two.turn, 2)
  assert.equal(two.items[0].path, real)
  assert.equal(reads.length, 1, 'the log is read once for both turns')
  await assert.rejects(media.listTurns('sessao', []), /turnos/)
})

test(`at most ${MAX_PER_TURN} files per turn; the rest are counted`, async () => {
  const files = Array.from({ length: MAX_PER_TURN + 3 }, (_, i) => put(`muitos/f${String(i).padStart(2, '0')}.png`, PNG))
  const events = [{ type: 'turn/start', time: Date.now(), data: { turn: 1 } }, assistant(1, files.join('\n'))]
  const result = await service(events).media.list('sessao', 1)
  assert.equal(result.items.length, MAX_PER_TURN)
  assert.equal(result.more, 3)
  assert.equal(result.items[0].name, 'f00.png', 'in the order of the reply')
})

test('the file route: whole file, byte ranges, HEAD, 416, and refusal of unknown ids and changed files', async () => {
  const video = put('rota/clipe.mp4', isoMedia('isom', 20_000))
  const events = [{ type: 'turn/start', time: Date.now(), data: { turn: 1 } }, assistant(1, `<${video}>`)]
  const { media } = service(events)
  const [item] = (await media.list('sessao', 1)).items
  const at = (url, init) => media.serve(new Request(`http://localhost${url}`, init))

  const whole = await at(item.url)
  assert.equal(whole.status, 200)
  assert.equal(whole.headers.get('content-type'), 'video/mp4')
  assert.equal(whole.headers.get('accept-ranges'), 'bytes')
  assert.equal(whole.headers.get('content-length'), '20000')
  assert.equal(whole.headers.get('x-content-type-options'), 'nosniff')
  assert.match(whole.headers.get('cache-control'), /immutable/)
  assert.equal((await whole.arrayBuffer()).byteLength, 20_000)

  const part = await at(item.url, { headers: { range: 'bytes=4-11' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), 'bytes 4-11/20000')
  assert.equal(Buffer.from(await part.arrayBuffer()).toString('latin1'), 'ftypisom')

  const tail = await at(item.url, { headers: { range: 'bytes=19990-' } })
  assert.equal(tail.status, 206)
  assert.equal((await tail.arrayBuffer()).byteLength, 10)

  const head = await at(item.url, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), '20000')
  assert.equal(head.body, null)
  const headPart = await at(item.url, { method: 'HEAD', headers: { range: 'bytes=0-99' } })
  assert.equal(headPart.status, 206)
  assert.equal(headPart.headers.get('content-range'), 'bytes 0-99/20000')
  assert.equal(headPart.body, null)

  const beyond = await at(item.url, { headers: { range: 'bytes=20000-' } })
  assert.equal(beyond.status, 416)
  assert.equal(beyond.headers.get('content-range'), 'bytes */20000')

  assert.equal((await at('/api/open-bots/media/file?id=000000000000000000000000&v=1-1')).status, 404)
  assert.equal((await at(item.url.replace(/v=[^&]+/, 'v=0-0'))).status, 404, 'an old version is refused')

  // The file changed after the list: the address is no longer valid until the list is asked again.
  writeFileSync(video, isoMedia('isom', 30_000))
  assert.equal((await at(item.url)).status, 404)
  const [again] = (await media.list('sessao', 1)).items
  assert.notEqual(again.url, item.url)
  assert.equal((await at(again.url)).status, 200)
})

test('a video longer than one step: an open range is answered to the end, read as it is asked for, with no file left open', async () => {
  const size = STEP_BYTES * 3 + 100
  const bytes = isoMedia('isom', size)
  for (let at = 16; at < size; at++) bytes[at] = at % 251
  const folder = 'longo'
  const video = put(`${folder}/clipe.mp4`, bytes)
  const events = [{ type: 'turn/start', time: Date.now(), data: { turn: 1 } }, assistant(1, `<${video}>`)]
  const { media } = service(events)
  const [item] = (await media.list('sessao', 1)).items
  const at = (range) => media.serve(new Request(`http://localhost${item.url}`, range ? { headers: { range } } : undefined))

  // The player's first request. The whole rest of the file comes, declared as such.
  const open = await at('bytes=0-')
  assert.equal(open.status, 206)
  assert.equal(open.headers.get('content-range'), `bytes 0-${size - 1}/${size}`)
  assert.equal(open.headers.get('content-length'), String(size))
  assert.ok(Buffer.from(await open.arrayBuffer()).equals(bytes))

  // A seek: from the middle of a step to the end.
  const from = STEP_BYTES + 10
  const seek = await at(`bytes=${from}-`)
  assert.equal(seek.headers.get('content-range'), `bytes ${from}-${size - 1}/${size}`)
  assert.ok(Buffer.from(await seek.arrayBuffer()).equals(bytes.subarray(from)))

  // A bounded range across two steps, and the whole file with no range.
  const across = await at(`bytes=${STEP_BYTES - 5}-${STEP_BYTES * 2 + 4}`)
  assert.ok(Buffer.from(await across.arrayBuffer()).equals(bytes.subarray(STEP_BYTES - 5, STEP_BYTES * 2 + 5)))
  const whole = await at()
  assert.equal(whole.status, 200)
  assert.equal((await whole.arrayBuffer()).byteLength, size)

  /** Reads an answer to its end or to its failure; gives the bytes received before either. */
  const drain = async (reader, received = 0) => {
    for (let step = await reader.read(); !step.done; step = await reader.read()) received += step.value.length
    return received
  }

  // The file changes while a paused answer waits: the rest fails, it is never padded or mixed.
  const paused = (await at('bytes=0-')).body.getReader()
  const first = await paused.read()
  assert.equal(first.value.length, STEP_BYTES, 'one step at a time')
  writeFileSync(video, isoMedia('isom', size + 1))
  await assert.rejects(drain(paused), /mudou/)

  // A paused answer holds no open file: the folder can go (on Windows an open file would keep it),
  // and the rest of that answer fails.
  const [again] = (await media.list('sessao', 1)).items
  const waiting = (await media.serve(new Request(`http://localhost${again.url}`, { headers: { range: 'bytes=0-' } }))).body.getReader()
  await waiting.read()
  // The step being read ahead closes the file when it is done; the retries wait for that, not for a
  // file held for as long as the answer lasts, which would outlive them.
  rmSync(path.join(root, folder), { recursive: true, maxRetries: 20, retryDelay: 25 })
  assert.equal(existsSync(path.join(root, folder)), false)
  await assert.rejects(drain(waiting), /mudou/)
})

test('the media and file routes are on the official /api and answer what the service says', async () => {
  const { MODULES, mount } = await import('../../index.js')
  // Minimal context, as in modules.test.mjs: keeps the sub-plugins and answers ctx.get.
  const plugins = []
  const ctx = { plugins, get: (name) => ({ connection: {} })[name], plugin: (definition) => plugins.push(definition) }
  const shared = mount(ctx)
  const routes = new Map()
  const connection = { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } }
  const cleanups = []
  ctx.plugins[MODULES.findIndex((module) => module.name === 'api')].apply({ effect: (fn) => cleanups.push(fn()), connection })
  const list = routes.get('/api/open-bots/media')
  const file = routes.get('/api/open-bots/media/file')
  assert.deepEqual(list.methods, ['GET', 'HEAD'])
  assert.deepEqual(file.methods, ['GET', 'HEAD'])
  assert.equal((await list.fetch(new Request('http://localhost/api/open-bots/media?session=s&turn=1'))).status, 503, 'without the module, it says so')
  shared.media = {
    list: async (sessionId, turn) => ({ turn, items: [{ id: 'x', sessionId }], more: 0 }),
    listTurns: async (sessionId, turns) => turns.map((turn) => ({ turn, items: [], more: 0, sessionId })),
    serve: async () => new Response('bytes', { status: 206 }),
  }
  const listed = await (await list.fetch(new Request('http://localhost/api/open-bots/media?session=s1&turn=2'))).json()
  assert.deepEqual(listed, { turn: 2, items: [{ id: 'x', sessionId: 's1' }], more: 0 })
  const several = await (await list.fetch(new Request('http://localhost/api/open-bots/media?session=s1&turns=3,5'))).json()
  assert.deepEqual(several, { turns: [{ turn: 3, items: [], more: 0, sessionId: 's1' }, { turn: 5, items: [], more: 0, sessionId: 's1' }] })
  assert.equal((await file.fetch(new Request('http://localhost/api/open-bots/media/file?id=x&v=1'))).status, 206)
  shared.media.list = async () => {
    throw new Error('o turno precisa ser um número inteiro positivo')
  }
  const refused = await list.fetch(new Request('http://localhost/api/open-bots/media?session=s1&turn=abc'))
  assert.equal(refused.status, 400)
  assert.match((await refused.json()).error, /turno/)
  cleanups.forEach((cleanup) => cleanup())
})
