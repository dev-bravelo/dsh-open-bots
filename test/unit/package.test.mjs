// The package has the format the Harness expects: two parts, patch, version lock and peers.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as host from '../../index.js'

const root = fileURLToPath(new URL('../../', import.meta.url))
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const RANGE = '>=0.2.1-rc.3 <0.3.0-0'

test('two parts: Host in "." and Client in "./client", found through the dsh.client field', () => {
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
})

test('Harness version lock and peers in the same range', () => {
  assert.equal(pkg.engines.dsh, RANGE)
  const peers = Object.entries(pkg.peerDependencies)
  assert.ok(peers.length > 0)
  for (const [name, range] of peers) {
    assert.ok(name.startsWith('@deepseek-ai/'), name)
    assert.equal(range, RANGE, name)
  }
  assert.equal(pkg.dependencies, undefined, 'no third-party dependency')
})

test('the patch mounts the Host part with the package name', () => {
  const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /^\s+name: dsh-open-bots$/m)
  assert.equal(host.name, pkg.name)
})

test('everything that goes in the package exists', () => {
  for (const entry of pkg.files) assert.ok(existsSync(path.join(root, entry)), entry)
})

test('does not publish by mistake before the first version', () => {
  assert.equal(pkg.private, true)
})
