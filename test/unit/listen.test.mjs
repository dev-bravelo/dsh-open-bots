// The second pass of "Listen": the deterministic lock (no word may change), the density ceiling, the prompt
// (assembled from data, no vocabulary of its own) and the call to the bot's model through the runtime contract.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DELIVERY, deliveryLines } from '../../src/host/delivery.js'
import { LISTEN_MAX_TAGS, LISTEN_MAX_TOKENS, createListen, hasTags, limitTags, listenPrompt, lockTags, tagBudget, tagsIn } from '../../src/host/listen.js'

const SOURCE = 'Eu não acredito que você fez isso. Depois de tudo que eu te disse, de novo. Tá bom, eu aceito.'

test('lock: the model text is accepted only when it is the source plus marks, character by character', () => {
  const ok = 'Eu não acredito [stunned] que você fez isso. Depois de tudo que eu te disse, [sighs] de novo. [softly] Tá bom, eu aceito.'
  assert.equal(lockTags(SOURCE, ok), ok)
  // Marks combined and described in natural language are marks too.
  assert.equal(lockTags('Cheguei.', '[out of breath, low] Cheguei.'), '[out of breath, low] Cheguei.')
  // Only runs of white space may differ: a mark brings its own spaces, and a line break is white space.
  assert.equal(lockTags('Oi. Tudo bem?', '[warm]   Oi.\n\n[curious] Tudo   bem?'), '[warm] Oi.\n[curious] Tudo bem?')
  // The model found nothing to mark: the same words come back, and that is accepted (the caller sees no marks).
  assert.equal(lockTags('Oi.', 'Oi.'), 'Oi.')

  const reject = (candidate, why) => assert.equal(lockTags(SOURCE, candidate), null, why)
  reject(ok.replace('fez', 'fiz'), 'a changed word')
  reject(ok.replace('Depois de tudo que eu te disse, ', '[sighs] '), 'a dropped passage')
  reject(`${ok} Obrigada.`, 'an added word')
  reject(ok.replace('Tá bom, eu aceito.', 'eu aceito. Tá bom,'), 'reordered words')
  reject(ok.replace('isso.', 'isso!'), 'changed punctuation')
  reject(ok.replace('Eu não', 'eu não'), 'changed capitalization')
  reject(ok.replace('Tá bom,', 'Tá bom'), 'a dropped comma')
  reject('', 'empty')
  reject(`"${ok}"`, 'quotes around the text')
  reject(`\`\`\`\n${ok}\n\`\`\``, 'a code fence')
  reject('Aqui está o texto marcado:\n' + ok, 'a preamble')
  reject(ok.replace('[stunned]', '[stunned'), 'a mark left open')
  reject(ok.replace('[stunned] que', '[stunned]que'), 'a mark glued to the next word')
  reject(ok.replace('Eu não acredito [stunned]', 'Eu não acre[stunned]dito'), 'a mark inside a word')
  reject(ok.replace('[stunned]', '[stunned 😮]'), 'what is not a mark shape stays in the text and breaks the comparison')
})

test('lock: a mark may open or close the text, and two marks in a row need a space between them', () => {
  assert.equal(lockTags('Oi.', '[warm] Oi. [sighs]'), '[warm] Oi. [sighs]')
  assert.equal(lockTags('Oi.', '[warm] [low] Oi.'), '[warm] [low] Oi.')
  assert.equal(lockTags('Oi.', '[warm][low] Oi.'), null)
})

test('density: the ceiling follows the intensity and the length, and the marks kept are spread over the text', () => {
  assert.equal(tagBudget('um dois três', 'natural'), 1)
  assert.equal(tagBudget('palavra '.repeat(24).trim(), 'natural'), 2)
  assert.equal(tagBudget('palavra '.repeat(24).trim(), 'sparse'), 1)
  assert.equal(tagBudget('palavra '.repeat(24).trim(), 'rich'), 4)
  assert.equal(tagBudget('palavra '.repeat(24).trim(), 'qualquer'), 2, 'an unknown intensity is the natural one')
  assert.equal(tagBudget('palavra '.repeat(5000), 'rich'), LISTEN_MAX_TAGS, 'never past the hard ceiling')
  assert.equal(tagBudget('', 'natural'), 1)

  const dense = '[a] um [b] dois [c] três [d] quatro [e] cinco [f] seis [g] sete'
  assert.equal(limitTags(dense, 7), dense)
  assert.deepEqual(tagsIn(limitTags(dense, 3)), ['[a]', '[d]', '[g]'], 'first, middle and last')
  assert.deepEqual(tagsIn(limitTags(dense, 2)), ['[a]', '[g]'])
  assert.deepEqual(tagsIn(limitTags(dense, 1)), ['[a]'])
  // Dropping marks never touches a word.
  assert.equal(limitTags(dense, 2).replace(/\[[a-z]\]\s*/g, ''), 'um dois três quatro cinco seis sete')
  // The lock applies the ceiling too: a model that marks every word keeps only its budget.
  const every = SOURCE.split(' ').map((word) => `[x] ${word}`).join(' ')
  const locked = lockTags(SOURCE, every, { maxTags: 3 })
  assert.equal(tagsIn(locked).length, 3)
  assert.equal(locked.replace(/\[x\]\s*/g, ''), SOURCE)
})

test('the prompt is assembled from data: the rules about the words first, the delivery direction from deliveryLines, no list of its own', () => {
  const prompt = listenPrompt({ capability: DELIVERY['audio-tags'], extra: { shy: '[timid, hesitant]' }, intensity: 'sparse', maxTags: 3 })
  assert.match(prompt, /mesmas palavras, na mesma ordem, com a mesma pontuação/)
  assert.match(prompt, /nunca dentro de uma palavra/)
  assert.match(prompt, /No máximo 3 marcações/)
  // The delivery direction is deliveryLines itself, line by line (intensity and the user's own marks included),
  // so whatever that module says about the marks, the second pass says: no wording of its own to drift.
  const direction = deliveryLines({ capability: DELIVERY['audio-tags'], extra: { shy: '[timid, hesitant]' }, intensity: 'sparse' })
  assert.ok(direction.length > 5)
  for (const line of direction) assert.ok(prompt.includes(line), line.slice(0, 60))
  assert.match(prompt, /shy → \[timid, hesitant\]/, "the user's own marks")
  assert.ok(prompt.indexOf('Devolva exatamente o mesmo texto') < prompt.indexOf(direction[0]), 'the rules about the words come before the direction')
  // Directive 2026-12-07: nothing in the pass maps an emoji or a punctuation mark to a delivery mark.
  assert.doesNotMatch(prompt, /\p{Extended_Pictographic}/u)
  assert.doesNotMatch(prompt, /emoji|reticências → |exclamação → /i)
  // The prompt is the delivery direction plus the lock rules, nothing else of its own.
  assert.equal(listenPrompt({ capability: null, maxTags: 1 }).includes('Para dirigir a entrega'), false)
})

/** A fake runtime llm: records the call and streams the given chunks. */
function fakeLlm({ chunks, efforts, defaultMaxTokens, throws, hang = false } = {}) {
  const seen = { prepared: [], options: [] }
  const llm = {
    async prepareCall(config, signal, configure) {
      if (throws) throw new Error(throws)
      const model = { id: config.model, ...(defaultMaxTokens ? { defaultMaxTokens } : {}), ...(efforts ? { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } } : {}) }
      const concrete = configure ? configure({}, model) : {}
      seen.prepared.push({ config, signal, concrete })
      return {
        config: { provider: config.provider, model: config.model, ...concrete },
        stream(options) {
          seen.options.push(options)
          return (async function* () {
            if (hang === 'ignore') await new Promise(() => {})
            else if (hang) await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)))
            for (const chunk of chunks) yield chunk
          })()
        },
      }
    },
  }
  return { llm, seen }
}
/** The chunks of an answer: a reasoning delta (never spoken), the text in two deltas, and the finish. */
const reply = (text, finish = { kind: 'stop' }) => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'reasoning-delta', index: 1, text: 'pensando' },
  { type: 'text-delta', index: 0, text: text.slice(0, 10) },
  { type: 'text-delta', index: 0, text: text.slice(10) },
  { type: 'finish', reason: finish },
]

const BOT = { id: 'b1', name: 'Ana', sessionId: 's1' }
const SETTINGS = { listen: true }
const capability = DELIVERY['audio-tags']
const choose = async () => ({ provider: 'rota', model: 'modelo-x' })

test('annotate: the bot model is asked once with the lowest reasoning, the lock passes, and the text comes back marked', async () => {
  const marked = 'Eu não acredito [stunned] que você fez isso. Depois de tudo que eu te disse, [sighs] de novo. Tá bom, eu aceito.'
  const { llm, seen } = fakeLlm({ chunks: reply(marked), efforts: ['low', 'medium', 'high'] })
  const warnings = []
  const listen = createListen({ llm, selectionOf: choose, settings: SETTINGS, warn: (message) => warnings.push(message) })
  const result = await listen.annotate({ bot: BOT, capability, text: SOURCE })
  assert.deepEqual(result, { text: marked, marked: true, failed: false })
  assert.equal(seen.prepared.length, 1)
  assert.deepEqual([seen.prepared[0].config.provider, seen.prepared[0].config.model], ['rota', 'modelo-x'])
  assert.equal(seen.prepared[0].concrete.reasoningEffort, 'low', 'the lightest level the model offers')
  const options = seen.options[0]
  assert.deepEqual(options.messages, [{ role: 'user', content: [{ type: 'text', text: SOURCE }] }], 'the text itself is the whole user message')
  assert.match(options.system, /No máximo \d+ marcações/)
  assert.equal(options.tools, undefined, 'no tools, no conversation, no memory')
  assert.equal(options.signal instanceof AbortSignal, true)
  assert.deepEqual(warnings, [])
  // A model with no reasoning levels gets none asked.
  const plain = fakeLlm({ chunks: reply(marked) })
  await createListen({ llm: plain.llm, selectionOf: choose, settings: SETTINGS }).annotate({ bot: BOT, capability, text: SOURCE })
  assert.equal('reasoningEffort' in plain.seen.prepared[0].concrete, false)
  // The output cap leaves room for a model that thinks first (real case, 2026-12-07: a reasoning model that
  // cannot be turned down used up a cap of ~1,600 tokens on its thoughts and never answered): the model's own
  // cap when it announces one, a generous one when not, and never more than 16,384.
  assert.equal(plain.seen.prepared[0].concrete.maxTokens, LISTEN_MAX_TOKENS)
  const own = fakeLlm({ chunks: reply(marked), defaultMaxTokens: 4000 })
  await createListen({ llm: own.llm, selectionOf: choose, settings: SETTINGS }).annotate({ bot: BOT, capability, text: SOURCE })
  assert.equal(own.seen.prepared[0].concrete.maxTokens, 4000)
  const huge = fakeLlm({ chunks: reply(marked), defaultMaxTokens: 65_536 })
  await createListen({ llm: huge.llm, selectionOf: choose, settings: SETTINGS }).annotate({ bot: BOT, capability, text: SOURCE })
  assert.equal(huge.seen.prepared[0].concrete.maxTokens, 16_384)
})

test('annotate: a model that changes a word, or is cut, leaves the plain text and says why once; nothing throws', async () => {
  const warnings = []
  // One instance, whose model is swapped between calls: the "once per reason" memory lives in the instance.
  let current
  const listen = createListen({ llm: { prepareCall: (...args) => current.prepareCall(...args) }, selectionOf: choose, settings: SETTINGS, warn: (message) => warnings.push(message) })
  const run = async (llm) => {
    current = llm
    return listen.annotate({ bot: BOT, capability, text: SOURCE })
  }
  const changed = await run(fakeLlm({ chunks: reply(SOURCE.replace('fez', 'fiz').replace('Tá bom', '[soft] Tá bom')) }).llm)
  assert.deepEqual(changed, { text: SOURCE, marked: false, failed: true })
  assert.match(warnings[0], /mexeu no texto/)
  // The same reason is told once.
  await run(fakeLlm({ chunks: reply(SOURCE.replace('fez', 'fiz').replace('Tá bom', '[soft] Tá bom')) }).llm)
  assert.equal(warnings.length, 1)
  // Cut at the token limit: never spoken, however good it looks.
  const cut = await run(fakeLlm({ chunks: reply(SOURCE.replace('Tá bom', '[soft] Tá bom'), { kind: 'max-tokens' }) }).llm)
  assert.equal(cut.failed, true)
  assert.match(warnings[1], /não terminou: chegou ao limite de tokens/, 'the warning says why: the cap, with the hint that thoughts count')
  // The provider failing, the runtime refusing and an error mid-stream are all the same: the plain text.
  const error = await run(fakeLlm({ throws: 'UNSUPPORTED_REASONING_EFFORT' }).llm)
  assert.deepEqual([error.text, error.failed], [SOURCE, true])
  assert.match(warnings[2], /UNSUPPORTED_REASONING_EFFORT/)
  const failedFinish = await run(fakeLlm({ chunks: reply('', { kind: 'error', failure: { message: 'HTTP 429 muitas chamadas', code: 'RATE_LIMITED' } }) }).llm)
  assert.equal(failedFinish.text, SOURCE)
  assert.match(warnings[3], /não terminou: error: HTTP 429 muitas chamadas/, 'the provider reason reaches the warning')
  const none = await createListen({ llm: undefined, selectionOf: choose, settings: SETTINGS, warn: (message) => warnings.push(message) }).annotate({ bot: BOT, capability, text: SOURCE })
  assert.equal(none.text, SOURCE, 'no llm service at all')
  // A model that finds nothing to mark and returns the same words is an answer, not a failure.
  const same = await createListen({ llm: fakeLlm({ chunks: reply(SOURCE) }).llm, selectionOf: choose, settings: SETTINGS }).annotate({ bot: BOT, capability, text: SOURCE })
  assert.deepEqual(same, { text: SOURCE, marked: false, failed: false })
})

test('annotate: a model that does not answer in time leaves the plain text', async () => {
  const warnings = []
  const listen = createListen({ llm: fakeLlm({ hang: true, chunks: [] }).llm, selectionOf: choose, settings: SETTINGS, timeoutMs: 40, warn: (message) => warnings.push(message) })
  const result = await listen.annotate({ bot: BOT, capability, text: SOURCE })
  assert.deepEqual([result.text, result.failed], [SOURCE, true])
  assert.match(warnings[0], /não respondeu em/)
  // An adapter that ignores the cancellation signal does not hold the button forever: the wait races the deadline.
  const stubborn = createListen({ llm: fakeLlm({ hang: 'ignore', chunks: [] }).llm, selectionOf: choose, settings: SETTINGS, timeoutMs: 40 })
  const late = await stubborn.annotate({ bot: BOT, capability, text: SOURCE })
  assert.deepEqual([late.text, late.failed], [SOURCE, true])
})

test('annotate: it only asks the model when it applies (turned on, a voice with marks, a bot, a text worth it, no marks yet)', async () => {
  const calls = []
  const llm = { prepareCall: async () => { calls.push(1); throw new Error('não devia ser chamado') } }
  const ask = (settings, request) => createListen({ llm, selectionOf: choose, settings }).annotate({ bot: BOT, capability, text: SOURCE, ...request })
  assert.equal((await ask({}, {})).text, SOURCE, 'off by default')
  assert.equal((await ask({ listen: false }, {})).text, SOURCE)
  assert.equal((await ask({ listen: 'sim' }, {})).text, SOURCE, 'only a true boolean turns it on')
  assert.equal((await ask({ listen: true, off: true }, {})).text, SOURCE, 'off: true turns every delivery direction off')
  assert.equal((await ask(SETTINGS, { capability: null })).text, SOURCE, 'a voice that would read the brackets aloud')
  assert.equal((await ask(SETTINGS, { bot: undefined })).text, SOURCE, 'an ordinary conversation has no bot model to ask')
  assert.equal((await ask(SETTINGS, { text: 'Oi!' })).text, 'Oi!', 'too short to be worth a call')
  assert.equal((await ask(SETTINGS, { text: 'x '.repeat(2100) })).failed, false, 'too long: spoken plain, with no fuss')
  assert.equal((await ask(SETTINGS, { text: 'Oi, [sighs] tudo bem com você hoje?' })).marked, false, 'the bot already directed it in the chat')
  assert.equal(calls.length, 0, 'none of those reached the model')
  assert.equal(createListen({ llm, selectionOf: choose, settings: SETTINGS }).enabled, true)
  assert.equal(createListen({ llm, selectionOf: choose, settings: {} }).enabled, false)
  assert.equal(hasTags('Oi [sighs] tudo'), true)
  assert.equal(hasTags('Veja [1] e [2] aqui'), false, 'a numbered footnote is not a delivery mark')
  // A bot with no model to ask: the plain text and a reason, not a crash.
  const noModel = await createListen({ llm, selectionOf: async () => null, settings: SETTINGS }).annotate({ bot: BOT, capability, text: SOURCE })
  assert.deepEqual([noModel.text, noModel.failed], [SOURCE, true])
})
