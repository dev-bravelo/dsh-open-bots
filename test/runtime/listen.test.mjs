// The second pass of "Listen" against the real LLM service of the Harness (@deepseek-ai/dsh-llm), with a fake
// adapter behind it: the call goes through ctx.llm.prepareCall and the prepared call's stream, the way the
// official session title package makes its auxiliary call. No network and no credit.
// Run with: node scripts/harness.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { DELIVERY } from '../../src/host/delivery.js'
import { createListen } from '../../src/host/listen.js'
import { harnessPlugin } from './harness.mjs'

const SOURCE = 'Eu não acredito que você fez isso. Depois de tudo que eu te disse, de novo.'
const MARKED = 'Eu não acredito [stunned] que você fez isso. Depois de tudo que eu te disse, [sighs] de novo.'

/** The adapter behind the real service: records each request it is handed and answers with the given text. */
function adapterAnswering(text, { efforts } = {}) {
  const requests = []
  class Fake extends LlmAdapter {
    async listModels(provider) {
      return [{ provider, id: 'modelo-x', name: 'modelo-x', ...(efforts ? { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } } : {}) }]
    }
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, defaultMaxTokens: 5000, ...(efforts ? { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } } : {}) }
    }
    async *stream(options) {
      requests.push(options)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  return { adapter: new Fake(), requests }
}

async function llmWith(adapter) {
  const ctx = new Context()
  await ctx.plugin(await harnessPlugin('dsh-llm'))
  ctx.llm.registerAdapter(['rota'], adapter)
  return ctx
}

const BOT = { id: 'b1', name: 'Ana', sessionId: 's1' }
const choose = async () => ({ provider: 'rota', model: 'modelo-x' })

test('the second pass goes through the real ctx.llm.prepareCall and stream, and the real request carries only the system text and the reply', async () => {
  const { adapter, requests } = adapterAnswering(MARKED, { efforts: ['low', 'high'] })
  const ctx = await llmWith(adapter)
  const warnings = []
  const listen = createListen({ llm: ctx.llm, selectionOf: choose, settings: { listen: true }, warn: (message) => warnings.push(message) })
  const result = await listen.annotate({ bot: BOT, capability: DELIVERY['audio-tags'], text: SOURCE })
  assert.deepEqual(warnings, [])
  assert.deepEqual(result, { text: MARKED, marked: true, failed: false })
  assert.equal(requests.length, 1)
  const request = requests[0]
  assert.deepEqual([request.provider, request.model], ['rota', 'modelo-x'])
  assert.equal(request.reasoningEffort, 'low', 'the lightest level the exact model offers')
  assert.equal(request.maxTokens, 5000, "the exact model's own output cap, which the real service validated and kept")
  assert.match(request.system, /mesmas palavras, na mesma ordem/)
  const user = request.messages.at(-1)
  assert.equal(user.role, 'user')
  assert.equal(user.content[0].text, SOURCE)
  assert.equal(request.tools, undefined)
  await ctx.fiber.dispose()
})

test('the real service refuses a model it does not know, and the pass leaves the plain text with the reason', async () => {
  const { adapter } = adapterAnswering(MARKED)
  const ctx = await llmWith(adapter)
  const warnings = []
  const listen = createListen({ llm: ctx.llm, selectionOf: async () => ({ provider: 'outra-rota', model: 'x' }), settings: { listen: true }, warn: (message) => warnings.push(message) })
  const result = await listen.annotate({ bot: BOT, capability: DELIVERY['audio-tags'], text: SOURCE })
  assert.deepEqual([result.text, result.failed], [SOURCE, true])
  assert.equal(warnings.length, 1)
  await ctx.fiber.dispose()
})

test('a model of the real service that changes a word is not spoken', async () => {
  const { adapter } = adapterAnswering(MARKED.replace('fez', 'fiz'))
  const ctx = await llmWith(adapter)
  const listen = createListen({ llm: ctx.llm, selectionOf: choose, settings: { listen: true } })
  const result = await listen.annotate({ bot: BOT, capability: DELIVERY['audio-tags'], text: SOURCE })
  assert.deepEqual([result.text, result.marked, result.failed], [SOURCE, false, true])
  await ctx.fiber.dispose()
})
