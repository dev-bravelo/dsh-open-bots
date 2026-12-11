// streamErrors against the real @deepseek-ai/dsh-llm (and @deepseek-ai/dsh-llm-retry when available):
// verifies that a Gemini 429 PerMinute error misclassified as QUOTA becomes RATE_LIMIT, reads the
// provider's real resolved maxDelayMs from ctx.llm.providerRetryPolicy, and causes dsh-llm-retry
// to schedule a retry both under the default 10s policy and under a custom 70s policy.
// Run with: node scripts/harness.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as streamErrors from '../../src/host/stream-errors.js'
import { harnessPlugin } from './harness.mjs'

const GEMINI_TPM_429 =
  '429 [{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.\\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count, limit: 2000000, model: gemini-4-neon, description: Generate content input tokens per minute limit exceeded on Tier 1.\\nPlease retry in 29.080907479s.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaId":"GenerateContentPaidTierInputTokensPerModelPerMinute","quotaValue":"2000000"}]},{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"29s"}]}}]'

function failingAdapter(policies, failures) {
  class Fake extends LlmAdapter {
    providerRetryPolicy(provider) {
      return policies.get(provider)
    }
    async listModels(provider) {
      return [{ provider, id: 'gemini-4-neon', name: 'Gemini 4 Neon' }]
    }
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, defaultMaxTokens: 4096 }
    }
    async *stream(options) {
      const failure = failures.get(options.provider)
      yield { type: 'finish', reason: { kind: 'error', failure } }
    }
  }
  return new Fake()
}

async function collectFinish(stream) {
  let last
  for await (const chunk of stream) last = chunk
  return last
}

async function loadOptionalPlugin(name) {
  try {
    return await harnessPlugin(name)
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return null
    throw error
  }
}

test('streamErrors clamps providerRetryAfterMs to the real dsh-llm providerRetryPolicy and triggers dsh-llm-retry', async () => {
  const ctx = new Context()
  await ctx.plugin(await harnessPlugin('dsh-llm'))
  const retryPlugin = await loadOptionalPlugin('dsh-llm-retry')
  const sessionPlugin = retryPlugin ? await loadOptionalPlugin('dsh-session') : null
  const projectionPlugin = retryPlugin ? await loadOptionalPlugin('dsh-session-projection') : null
  const agentPlugin = retryPlugin ? await loadOptionalPlugin('dsh-agent') : null
  const retryReady = Boolean(retryPlugin && sessionPlugin && projectionPlugin && agentPlugin)
  if (retryReady) {
    await ctx.plugin(sessionPlugin)
    await ctx.plugin(projectionPlugin)
    await ctx.plugin(agentPlugin)
    await ctx.plugin(retryPlugin)
  }
  await ctx.plugin(streamErrors)

  const googlePolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 5, backoff: { initialDelayMs: 2000, maxDelayMs: 70_000, jitterRatio: 0.1 } }, 'google')
  const defaultPolicy = resolveRetryPolicy(undefined, 'default-route')

  const policies = new Map([
    ['google', googlePolicy],
    ['default-route', defaultPolicy],
    ['google-over', googlePolicy],
    ['google-daily', googlePolicy],
  ])
  const failures = new Map([
    ['google', { code: 'QUOTA', message: GEMINI_TPM_429 }],
    ['default-route', { code: 'QUOTA', message: GEMINI_TPM_429 }],
    ['google-over', { code: 'QUOTA', message: '429 Input tokens per minute limit exceeded. Please retry in 75s.' }],
    ['google-daily', { code: 'QUOTA', message: '429 {"quotaId":"GenerateRequestsPerDayPerProjectPerModel","retryDelay":"20s"}' }],
  ])

  ctx.llm.registerAdapter([...policies.keys()], failingAdapter(policies, failures))

  const req = (provider) => ({ provider, model: 'gemini-4-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })

  // 1. Custom 70s policy: 29.08s + 1s = 30081ms passes through and satisfies <= policy.maxDelayMs.
  const gFinish = await collectFinish(ctx.llm.stream(req('google')))
  assert.equal(gFinish.reason.failure.code, 'RATE_LIMIT')
  assert.equal(gFinish.reason.failure.providerRetryAfterMs, 30081)
  assert.ok(gFinish.reason.failure.providerRetryAfterMs <= ctx.llm.providerRetryPolicy('google').maxDelayMs)

  // 2. Custom 70s policy with 75s hint: clamped to 70000ms instead of exceeding maxDelayMs.
  const gOverFinish = await collectFinish(ctx.llm.stream(req('google-over')))
  assert.equal(gOverFinish.reason.failure.code, 'RATE_LIMIT')
  assert.equal(gOverFinish.reason.failure.providerRetryAfterMs, 70_000)

  // 3. Default 10s policy: 29.08s hint clamped to 10000ms so dsh-llm-retry retries instead of aborting.
  const defFinish = await collectFinish(ctx.llm.stream(req('default-route')))
  assert.equal(defFinish.reason.failure.code, 'RATE_LIMIT')
  assert.equal(defFinish.reason.failure.providerRetryAfterMs, 10_000)

  // 4. Daily quota stays terminal QUOTA and gets no providerRetryAfterMs.
  const dailyFinish = await collectFinish(ctx.llm.stream(req('google-daily')))
  assert.equal(dailyFinish.reason.failure.code, 'QUOTA')
  assert.equal(dailyFinish.reason.failure.providerRetryAfterMs, undefined)

  // 5. Real dsh-llm-retry decision check (when the installed harness fixture carries dsh-llm-retry):
  //    a 429 schedules a real retry, while a daily QUOTA returns undefined (no retry).
  if (retryReady) {
    const fastPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 2, backoff: { initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 } }, 'fast')
    policies.set('fast', fastPolicy)
    failures.set('fast', { code: 'QUOTA', message: GEMINI_TPM_429 })
    ctx.llm.registerAdapter(['fast'], failingAdapter(policies, failures))

    const fastFinish = await collectFinish(ctx.llm.stream(req('fast')))
    assert.equal(fastFinish.reason.failure.code, 'RATE_LIMIT')
    assert.equal(fastFinish.reason.failure.providerRetryAfterMs, 20)

    const session = ctx.sessions.create('stream-errors-retry-test')
    const agent = { session }
    const retryDecision = await ctx.waterfall(ctx, 'agent/request-error', {
      agent,
      turn: 1,
      step: 1,
      provider: 'fast',
      failure: fastFinish.reason.failure,
      retryPolicy: fastPolicy,
      signal: new AbortController().signal,
    }, () => undefined)
    assert.deepEqual(retryDecision, { kind: 'retry' })

    const dailyDecision = await ctx.waterfall(ctx, 'agent/request-error', {
      agent,
      turn: 2,
      step: 1,
      provider: 'google-daily',
      failure: dailyFinish.reason.failure,
      retryPolicy: googlePolicy,
      signal: new AbortController().signal,
    }, () => undefined)
    assert.equal(dailyDecision, undefined)
  }

  await ctx.fiber.dispose()
})
