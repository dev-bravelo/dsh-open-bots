// Same data folders on Windows and Mac, from DSH_HOME or from ~/.dsh.
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { botPaths, dataRoot, dshHome } from '../../src/shared/paths.js'

test('in tests, the default data folder is temporary, never the everyday one', () => {
  // The test loader (test/harness-loader.mjs) swaps the DSH_HOME of each process.
  const real = path.join(os.homedir(), '.dsh')
  assert.notEqual(dshHome(), real)
  assert.ok(dshHome().startsWith(path.resolve(os.tmpdir())), dshHome())
  assert.ok(!dataRoot().startsWith(real), dataRoot())
})

test('a filled-in DSH_HOME applies; an empty one falls back to ~/.dsh', () => {
  const custom = path.join(os.tmpdir(), 'dsh-teste')
  assert.equal(dshHome({ DSH_HOME: custom }), path.resolve(custom))
  assert.equal(dshHome({ DSH_HOME: '   ' }), path.join(os.homedir(), '.dsh'))
  assert.equal(dshHome({}), path.join(os.homedir(), '.dsh'))
})

test('data lives in <DSH_HOME>/open-bots, or in the folder given in the configuration', () => {
  const custom = path.join(os.tmpdir(), 'dsh-teste')
  assert.equal(dataRoot({}, { DSH_HOME: custom }), path.join(path.resolve(custom), 'open-bots'))
  const own = path.join(os.tmpdir(), 'bots-proprios')
  assert.equal(dataRoot({ home: own }, { DSH_HOME: custom }), path.resolve(own))
})

test('botPaths exposes work and work/tmp inside the bot directory', () => {
  const root = path.join(os.tmpdir(), 'dsh-bots-root')
  const paths = botPaths(root, 'b1234567890ab')
  assert.equal(paths.work, path.join(root, 'bots', 'b1234567890ab', 'trabalho'))
  assert.equal(paths.tmp, path.join(root, 'bots', 'b1234567890ab', 'trabalho', 'tmp'))
})
