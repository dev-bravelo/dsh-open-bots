// The plugin loads in the real Harness: each module waits for its services, mounts when they
// exist and unmounts along with the Harness. Run with: node scripts/harness.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mount } from '../../index.js'
import { harnessPlugin } from './harness.mjs'

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}
const states = (status) => Object.fromEntries(status.list().map((entry) => [entry.name, entry]))

async function mountIn(ctx) {
  let status
  // apply returns nothing: the Harness treats a returned value as an effect to undo.
  await ctx.plugin({
    inject: [],
    apply(scoped) {
      status = mount(scoped).status
    },
  })
  await settle()
  return status
}

test('in a Harness with no services, only the dependency-free module mounts', async () => {
  const ctx = new Context()
  const status = await mountIn(ctx)
  const byName = states(status)
  assert.equal(byName.memory.state, 'ativo')
  for (const name of ['roster', 'model', 'prompt', 'tools']) assert.equal(byName[name].state, 'esperando', name)
  assert.deepEqual(byName.roster.missing, ['agents', 'sessionController', 'storageDomain'])
  await ctx.fiber.dispose()
})

test('with the agent services, persona and tools mount; the rest waits and says what is missing', async () => {
  const ctx = new Context()
  // Default configuration of each package: the options change between Harness versions.
  for (const name of ['dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-llm', 'dsh-system-prompt', 'dsh-tools']) {
    await ctx.plugin(await harnessPlugin(name))
  }
  assert.equal(ctx.get('sessionPersistence'), undefined, 'the test never saves conversations')

  const status = await mountIn(ctx)
  const byName = states(status)
  assert.equal(byName.prompt.state, 'ativo')
  assert.equal(byName.tools.state, 'ativo')
  assert.equal(byName.memory.state, 'ativo')
  assert.equal(byName.roster.state, 'esperando')
  assert.deepEqual(byName.roster.missing, ['sessionController', 'storageDomain'])
  assert.equal(byName.model.state, 'esperando')
  assert.ok(byName.model.missing.includes('sessionController'))

  await ctx.fiber.dispose()
  await settle()
  for (const name of ['prompt', 'tools', 'memory']) assert.equal(states(status)[name].state, 'inativo', name)
})
