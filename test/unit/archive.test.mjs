// Archive the conversations of a deleted bot through the official route, without stopping at the ones that fail.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createArchive } from '../../src/host/archive.js'

test('archives each conversation stopping what runs in it; the one that fails comes back in the list and does not block the others', async () => {
  const calls = []
  const warnings = []
  const archive = createArchive(
    {
      archiveSession: async (id, options) => {
        calls.push([id, options])
        if (id === 'sumiu') throw new Error('session not found')
      },
    },
    (message) => warnings.push(message),
  )
  assert.deepEqual(await archive.sessions(['s1', 'sumiu', 's2']), ['sumiu'])
  assert.deepEqual(calls, [['s1', { stopActivity: true }], ['sumiu', { stopActivity: true }], ['s2', { stopActivity: true }]])
  assert.match(warnings[0], /sumiu não foi arquivada: session not found/)
})
