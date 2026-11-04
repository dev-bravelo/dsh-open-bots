// The plugin's recognizers registered in the official dictation service of the separately installed
// Harness: the service accepts each provider's contract, lists them and resolves a request in Portuguese.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { adoptIfUnusable, adoption, createSpeechProvider, ownId, voiceEntries } from '../../src/host/voice.js'

const [ELEVENLABS, OPENAI] = voiceEntries()
const PROVIDER_ID = ownId(ELEVENLABS)
import { harnessPlugin } from './harness.mjs'

test('the official dictation service accepts one recognizer per provider and Portuguese', async (t) => {
  const ctx = new Context()
  let service
  try {
    await ctx.plugin(await harnessPlugin('dsh-experimental-speech-to-text'), { defaultProvider: PROVIDER_ID, language: 'pt' })
    service = ctx.get('speechToText')
  } catch (error) {
    t.skip(`dictation service unavailable in this separately installed Harness: ${error.message}`)
    return
  }
  if (!service) {
    t.skip('dictation service did not mount in this separately installed Harness')
    return
  }
  const reply = async () => ({ ok: true, status: 200, json: async () => ({ text: 'Olá' }) })
  const dispose = service.register(createSpeechProvider({ entry: ELEVENLABS, resolveKey: async () => 'k', fetchImpl: reply }))
  const disposeOther = service.register(createSpeechProvider({ entry: OPENAI, resolveKey: async () => 'k', fetchImpl: reply }))
  assert.deepEqual(service.listProviders().map((info) => info.id), [PROVIDER_ID, ownId(OPENAI)])
  const spec = service.resolve({ audio: new Uint8Array(44 + 32000), language: 'pt' })
  assert.equal(spec.provider.info.id, PROVIDER_ID)
  assert.equal(spec.language, 'pt')
  await disposeOther()
  await dispose()
  await ctx.fiber.dispose()
})

test('with the official service, an unprepared local leads the plugin to select itself through the screen configure', async (t) => {
  const ctx = new Context()
  let service
  try {
    await ctx.plugin(await harnessPlugin('dsh-experimental-speech-to-text'), { defaultProvider: 'local-falso', language: 'pt' })
    service = ctx.get('speechToText')
  } catch (error) {
    t.skip(`dictation service unavailable in this separately installed Harness: ${error.message}`)
    return
  }
  if (!service) {
    t.skip('dictation service did not mount in this separately installed Harness')
    return
  }
  // A local recognizer that needs to download models, like SenseVoice before preparation.
  const local = {
    info: { id: 'local-falso', name: 'Local', location: 'host-local', languages: ['auto', 'pt'] },
    preparation: { snapshot: () => ({ phase: 'unprepared' }), subscribe: () => () => {}, prepare() {}, cancel: async () => {} },
    transcribe: async () => ({ text: '', audioSeconds: 0, inferenceSeconds: 0 }),
  }
  const disposeLocal = service.register(local)
  const disposeOwn = service.register(createSpeechProvider({ entry: ELEVENLABS, resolveKey: async () => 'k' }))
  assert.equal(adoption(service.snapshot()), 'assumir')
  // The official configure writes to the profile; without the profile loader it refuses, and the reason
  // is the Harness's. What matters is that the plugin reached it, with the right request.
  const asked = []
  const speech = { follow: (signal) => service.follow(signal), configure: (patch) => (asked.push(patch), service.configure(patch)) }
  await adoptIfUnusable({ speech, pick: async () => ELEVENLABS, signal: new AbortController().signal, waitMs: 1000 }).catch(() => {})
  assert.deepEqual(asked, [{ providerId: PROVIDER_ID }])
  await disposeOwn()
  await disposeLocal()
  await ctx.fiber.dispose()
})
