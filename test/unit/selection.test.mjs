import assert from 'node:assert/strict'
import { test } from 'node:test'
import { botSelection, chatSelection, sameSelection } from '../../src/host/selection.js'

const header = (provider, model, reasoningEffort, byDefault = false) => ({
  type: 'request/header',
  data: { header: { config: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }, ...(byDefault ? { adapterDefaults: { reasoningEffort: true } } : {}) } },
})

test('the chat choice: the latest request header or pending selection; a default effort is no choice', () => {
  assert.equal(chatSelection([]), undefined)
  assert.deepEqual(chatSelection([header('claude', 'opus', 'xhigh')]), { provider: 'claude', model: 'opus', reasoningEffort: 'xhigh' })
  assert.deepEqual(chatSelection([header('claude', 'sonnet', 'medium', true)]), { provider: 'claude', model: 'sonnet' }, 'filled in by the adapter')
  assert.deepEqual(
    chatSelection([header('claude', 'opus', 'xhigh'), { type: 'model/selection', data: { provider: 'claude', model: 'sonnet', reasoningEffort: 'high' } }]),
    { provider: 'claude', model: 'sonnet', reasoningEffort: 'high' },
    'a choice made after the last request is the next one',
  )
  assert.deepEqual(chatSelection([{ type: 'model/selection', data: { provider: 'a', model: 'b' } }, header('claude', 'opus')]), { provider: 'claude', model: 'opus' })
  assert.equal(sameSelection({ provider: 'a', model: 'b' }, { provider: 'a', model: 'b', reasoningEffort: undefined }), true)
  assert.equal(sameSelection({ provider: 'a', model: 'b', reasoningEffort: 'high' }, { provider: 'a', model: 'b' }), false)
})

test("a bot's model: its live chat, else its stored chat (read once a minute), else its record, else the default", async () => {
  const live = { session: { snapshotEvents: () => [header('claude', 'opus', 'xhigh')] } }
  let reads = 0
  let clock = 0
  const ctx = { agents: { get: (id) => (id === 'vivo' ? live : undefined) } }
  const shared = { sessionLog: { read: async (id) => (reads++, id === 'parado' ? { events: [header('claude', 'sonnet', 'high')] } : { events: [] }) } }
  const now = () => clock
  assert.deepEqual(await botSelection(ctx, shared, { sessionId: 'vivo' }, { now }), { provider: 'claude', model: 'opus', reasoningEffort: 'xhigh' })
  assert.deepEqual(await botSelection(ctx, shared, { sessionId: 'parado' }, { now }), { provider: 'claude', model: 'sonnet', reasoningEffort: 'high' })
  await botSelection(ctx, shared, { sessionId: 'parado' }, { now })
  assert.equal(reads, 1, 'kept a minute')
  clock = 61_000
  await botSelection(ctx, shared, { sessionId: 'parado' }, { now })
  assert.equal(reads, 2)
  assert.deepEqual(await botSelection(ctx, shared, { sessionId: 'novo', model: { provider: 'p', model: 'm' } }, { now }), { provider: 'p', model: 'm' }, 'nothing recorded: its record')
  assert.equal(await botSelection(ctx, shared, { sessionId: 'outro' }, { now }), null, 'nothing at all: the default')
})
