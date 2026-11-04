// The choice of Harness versions to test follows the semver rules.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compare, inRange } from '../../scripts/semver.mjs'

const RANGE = '>=0.2.1-rc.3 <0.3.0-0'

test('pre-releases come before the final version and are compared by parts', () => {
  assert.ok(compare('0.2.1-rc.3', '0.2.1') < 0)
  assert.ok(compare('0.2.1-rc.10', '0.2.1-rc.9') > 0)
  assert.ok(compare('0.2.1-rc.3', '0.2.1-alpha.5') > 0)
  assert.ok(compare('0.2.2-alpha.2', '0.2.1-rc.5') > 0)
  assert.equal(compare('0.2.1-rc.3', '0.2.1-rc.3'), 0)
})

test('the engines.dsh range accepts the 0.2 line from rc.3 on and refuses 0.3', () => {
  for (const version of ['0.2.1-rc.3', '0.2.1-rc.5', '0.2.1', '0.2.2-alpha.2', '0.2.9']) assert.ok(inRange(version, RANGE), version)
  for (const version of ['0.2.1-rc.2', '0.2.1-alpha.5', '0.3.0-alpha.1', '0.3.0']) assert.ok(!inRange(version, RANGE), version)
})
