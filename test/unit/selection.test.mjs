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

test('botSelection: fresh bypasses the cache, a broken live snapshot falls back to the log, and missing logs are not cached', async () => {
  let stored = { events: [header('claude', 'sonnet', 'low')] }
  let reads = 0
  let clock = 100_000
  const now = () => clock
  const broken = {
    session: {
      snapshotEvents: () => {
        throw new Error('sessão fechada')
      },
    },
  }
  const ctx = { agents: { get: (id) => (id === 'quebrado' ? broken : undefined) } }
  const shared = { sessionLog: { read: async () => (reads++, stored) } }

  // Cached read, then fresh read sees the updated log within the same minute.
  assert.deepEqual(await botSelection(ctx, shared, { sessionId: 'parado-2' }, { now }), { provider: 'claude', model: 'sonnet', reasoningEffort: 'low' })
  stored = { events: [{ type: 'model/selection', data: { provider: 'google', model: 'neon', reasoningEffort: 'xhigh' } }] }
  assert.deepEqual(await botSelection(ctx, shared, { sessionId: 'parado-2' }, { now }), { provider: 'claude', model: 'sonnet', reasoningEffort: 'low' }, 'cached within one minute')
  assert.deepEqual(await botSelection(ctx, shared, { sessionId: 'parado-2' }, { now, fresh: true }), { provider: 'google', model: 'neon', reasoningEffort: 'xhigh' }, 'fresh reads the latest log')
  assert.equal(reads, 2)

  // Live agent whose snapshotEvents throws falls back to sessionLog.
  assert.deepEqual(await botSelection(ctx, shared, { sessionId: 'quebrado' }, { now, fresh: true }), { provider: 'google', model: 'neon', reasoningEffort: 'xhigh' })

  // A transient sessionLog failure is not cached for a minute.
  let available = false
  const flaky = {
    sessionLog: {
      read: async () => {
        if (!available) throw new Error('disco ocupado')
        return { events: [header('nvidia', 'vl', 'high')] }
      },
    },
  }
  assert.equal(await botSelection(ctx, flaky, { sessionId: 'instavel' }, { now }), null)
  available = true
  assert.deepEqual(await botSelection(ctx, flaky, { sessionId: 'instavel' }, { now }), { provider: 'nvidia', model: 'vl', reasoningEffort: 'high' })
})
