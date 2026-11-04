// The scope registry installs in each bot conversation what the modules ask for, and undoes it
// when the conversation leaves or the module stops.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createScopes } from '../../src/host/scopes.js'

function recorder() {
  const log = []
  const handler = (agent) => {
    log.push(`+${agent.id}`)
    return () => log.push(`-${agent.id}`)
  }
  return { log, handler }
}

test('installs in the present conversations and in the ones that arrive later', () => {
  const scopes = createScopes()
  const { log, handler } = recorder()
  scopes.attach({ id: 'a' })
  scopes.use(handler)
  const b = { id: 'b' }
  scopes.attach(b)
  scopes.attach(b)
  assert.deepEqual(log, ['+a', '+b'])
})

test('undoes when the conversation leaves and when the module stops', () => {
  const scopes = createScopes()
  const { log, handler } = recorder()
  const stop = scopes.use(handler)
  scopes.attach({ id: 'a' })
  scopes.attach({ id: 'b' })
  scopes.detach('a')
  assert.equal(scopes.has('a'), false)
  stop()
  scopes.attach({ id: 'c' })
  assert.deepEqual(log, ['+a', '+b', '-a', '-b'])
})

test('an install that fails warns and does not stop the others', () => {
  const warnings = []
  const scopes = createScopes((message) => warnings.push(message))
  const { log, handler } = recorder()
  scopes.use(() => {
    throw new Error('quebrou')
  })
  scopes.use(handler)
  scopes.attach({ id: 'a' })
  assert.deepEqual(log, ['+a'])
  assert.match(warnings[0], /conversa a: quebrou/)
})

test('the same conversation reopened as another object gets everything again', () => {
  const scopes = createScopes()
  const { log, handler } = recorder()
  scopes.use(handler)
  scopes.attach({ id: 'a' })
  scopes.attach({ id: 'a' })
  assert.deepEqual(log, ['+a', '-a', '+a'])
})

test('undoing in an already closed conversation does not bring anything down', () => {
  const scopes = createScopes()
  scopes.use(() => () => {
    throw new Error('conversa já fechada')
  })
  scopes.attach({ id: 'a' })
  assert.doesNotThrow(() => scopes.detachAll())
})
