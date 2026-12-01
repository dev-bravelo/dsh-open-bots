// The roster validator accepts format 1, keeps fields from future versions and refuses what would
// break the roster.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DOMAIN, parseBot, parseSetup } from '../../src/host/storage.js'

const bot = { id: 'b123', name: 'Ana', createdAt: '2026-10-31T00:00:00.000Z' }

test('fills in the optional fields and keeps the ones it does not know', () => {
  const parsed = parseBot({ ...bot, aparenciaFutura: { cor: 'azul' } })
  assert.equal(parsed.title, '')
  assert.equal(parsed.leader, false)
  assert.equal(parsed.sessionId, '')
  assert.deepEqual(parsed.previousSessions, [])
  assert.equal(parsed.updatedAt, bot.createdAt)
  assert.deepEqual(parsed.aparenciaFutura, { cor: 'azul' })
})

test('a record from before 0.3.0 loses the brain fields and keeps the rest', () => {
  const parsed = parseBot({ ...bot, brain: { provider: 'nvidia', model: 'vl' }, brainMode: 'off', model: { provider: 'nvidia', model: 'vl' } })
  assert.equal('brain' in parsed, false)
  assert.equal('brainMode' in parsed, false)
  assert.deepEqual(parsed.model, { provider: 'nvidia', model: 'vl' })
  assert.equal(parsed.name, 'Ana')
})

test('fixes a corrupted record, so it does not keep the roster from opening', () => {
  assert.equal(parseBot({ ...bot, name: '  ' }).name, 'Bot b123')
  assert.equal(parseBot({ ...bot, name: 'x'.repeat(61) }).name.length, 60)
  assert.equal(parseBot({ ...bot, title: 7 }).title, '')
  assert.equal(parseBot({ ...bot, model: { provider: 7 } }).model, null)
  assert.equal(parseBot({ ...bot, createdAt: undefined }).createdAt, '1970-01-01T00:00:00.000Z')
})

test('refuses only what cannot be a bot: no id or no object', () => {
  assert.throws(() => parseBot({ ...bot, id: '' }), /id vazio/)
  assert.throws(() => parseBot(null), /não é um objeto/)
  assert.throws(() => parseBot([]), /não é um objeto/)
})

test('the general state never accepts null, which the storage uses as "never written"', () => {
  assert.deepEqual(parseSetup({ leaderCreated: true }), { leaderCreated: true })
  assert.equal(DOMAIN.global.schema.safeParse(null).success, false)
  assert.equal(DOMAIN.global.schema.safeParse({}).success, true)
})

test('the domain name follows the Harness storage rule', () => {
  assert.match(DOMAIN.name, /^[a-z][a-z0-9_]*$/)
  assert.deepEqual(Object.keys(DOMAIN.tables), ['bots'])
})
